import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { readImport, type ImportEntry, type ImportSource } from "./import.js";
import { probeMcpServer } from "./diagnostics.js";

const PREVIEW_TTL_MS = 5 * 60_000;

export class McpImportSession {
  private current?: { id: string; expires: number; entries: ImportEntry[] };
  private generation = 0;
  private probing = false;

  constructor(private readonly home = homedir()) {}

  async preview(source: ImportSource) {
    const generation = ++this.generation;
    this.current = undefined;
    const result = await readImport(source, this.home);
    if (generation !== this.generation) return { status: "superseded" as const, entries: [] };
    if (result.status !== "ready") return { status: result.status, entries: [] };
    const previewId = randomUUID();
    this.current = { id: previewId, expires: Date.now() + PREVIEW_TTL_MS, entries: result.entries };
    return {
      status: result.status,
      previewId,
      skipped: result.skipped,
      entries: result.entries.map(({ name, config }, index) => ({
        index,
        name,
        transport: config.type,
      })),
    };
  }

  async probe(previewId: string, index: number) {
    const preview = this.current;
    if (!preview || preview.id !== previewId || preview.expires <= Date.now()) {
      return { status: "preview_expired" as const };
    }
    const entry = preview.entries[index];
    if (!entry) return { status: "preview_expired" as const };
    if (this.probing) return { status: "busy" as const };
    this.probing = true;
    try {
      return await probeMcpServer(entry, this.home);
    } catch {
      return { status: "connection_failed" as const };
    } finally {
      this.probing = false;
    }
  }
}

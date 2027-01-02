import { open, constants } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import type { McpServerConfig } from "../server/agent/agent-sdk-types.js";

export type ImportSource = "desktop" | "cli_json" | "toml" | "editor";
export interface ImportEntry {
  name: string;
  config: McpServerConfig;
  bearerEnv?: string;
  headerEnv?: Record<string, string>;
}

const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 100;

function configPath(source: ImportSource, home: string) {
  switch (source) {
    case "toml":
      return join(home, ".codex", "config.toml");
    case "cli_json":
      return join(home, ".claude.json");
    case "editor":
      return join(home, ".cursor", "mcp.json");
    case "desktop": {
      let root = join(home, ".config");
      if (platform() === "darwin") root = join(home, "Library", "Application Support");
      else if (platform() === "win32") root = join(home, "AppData", "Roaming");
      return join(root, "Claude", "claude_desktop_config.json");
    }
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function strings(value: unknown): Record<string, string> {
  const entries = Object.entries(record(value));
  if (entries.some(([, item]) => typeof item !== "string")) throw new Error("Invalid values");
  return Object.fromEntries(entries) as Record<string, string>;
}

function normalize(value: unknown, toml: boolean): Omit<ImportEntry, "name"> | undefined {
  const entry = record(value);
  if (entry.enabled === false || entry.disabled === true) return;
  if (typeof entry.command === "string" && entry.command && entry.url === undefined) {
    if (entry.type !== undefined && entry.type !== "stdio") return;
    if (
      entry.args !== undefined &&
      (!Array.isArray(entry.args) || entry.args.some((arg) => typeof arg !== "string"))
    )
      return;
    return {
      config: {
        type: "stdio",
        command: entry.command,
        args: entry.args as string[] | undefined,
        env: strings(entry.env),
      },
    };
  }
  return normalizeRemote(entry, toml);
}

function normalizeRemote(
  entry: Record<string, unknown>,
  toml: boolean,
): Omit<ImportEntry, "name"> | undefined {
  if (typeof entry.url !== "string" || entry.command !== undefined) return;
  if (entry.type !== undefined && !["http", "streamable-http", "sse"].includes(String(entry.type)))
    return;
  const url = new URL(entry.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
    return;
  const headers = strings(toml ? entry.http_headers : entry.headers);
  const headerEnv = toml ? strings(entry.env_http_headers) : undefined;
  const bearerEnv =
    toml && typeof entry.bearer_token_env_var === "string" ? entry.bearer_token_env_var : undefined;
  return {
    config: { type: entry.type === "sse" ? "sse" : "http", url: url.href, headers },
    bearerEnv,
    headerEnv,
  };
}

export async function readImport(source: ImportSource, home = homedir()) {
  const path = configPath(source, home);
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES)
        return { status: "unreadable" as const, entries: [] };
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > MAX_BYTES) return { status: "unreadable" as const, entries: [] };
      const toml = source === "toml";
      const input = bytes.toString("utf8", 0, size).replace(/^\uFEFF/, "");
      return parseEntries(input, toml);
    } finally {
      await file.close();
    }
  } catch (error) {
    return {
      status:
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? ("missing" as const)
          : ("unreadable" as const),
      entries: [],
    };
  }
}

function parseEntries(input: string, toml: boolean) {
  const root = record(toml ? parse(input) : JSON.parse(input));
  const entries: ImportEntry[] = [];
  let skipped = 0;
  for (const [name, value] of Object.entries(record(root[toml ? "mcp_servers" : "mcpServers"]))) {
    try {
      const entry =
        /^[a-zA-Z0-9_-]{1,64}$/.test(name) && name !== "paseo" && entries.length < MAX_ENTRIES
          ? normalize(value, toml)
          : undefined;
      if (entry) entries.push({ name, ...entry });
      else skipped++;
    } catch {
      skipped++;
    }
  }
  return { status: "ready" as const, entries, skipped };
}

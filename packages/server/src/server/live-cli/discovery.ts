import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { readdir, realpath } from "node:fs/promises";
import type { LiveCliSession } from "@getpaseo/protocol/messages";
import type {
  AgentManager,
  ManagedImportableProviderSession as Descriptor,
} from "../agent/agent-manager.js";
import { providerSessionHandles, type AgentStorage } from "../agent/agent-storage.js";
import { isMetadataGenerationSession } from "../agent/import-sessions.js";
import { processes, type ProcessRow } from "./processes.js";
import { snapshot } from "./history.js";
import { claudeTranscriptPath } from "../agent/providers/claude/project-dir.js";

export interface Context {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
}

type Running = ProcessRow & { provider: string };
export interface Candidate {
  row: Running;
  session: Descriptor;
  file?: string;
  inferred?: boolean;
  expires: number;
}

function flag(args: string[], names: string[]) {
  for (const [i, arg] of args.entries()) {
    if (names.includes(arg)) return args[i + 1];
    for (const name of names) if (arg.startsWith(name + "=")) return arg.slice(name.length + 1);
  }
}

function matchesFile(file: string, handle: string) {
  return path.isAbsolute(handle)
    ? path.relative(handle, file) === ""
    : path.basename(file) === handle + ".jsonl" ||
        path.basename(file).endsWith("-" + handle + ".jsonl");
}

export function correlate(row: Running, descriptors: Descriptor[]) {
  const sessions = descriptors.filter((s) => s.provider === row.provider);
  const cwd = flag(row.argv, ["--cwd", "--cd", "-C", "--project-path"]) ?? row.cwd;
  const id = flag(row.argv, ["--resume", "--session-id", "-r", "--session", "resume"]);
  const open = sessions.filter((s) => row.files?.some((f) => matchesFile(f, s.providerHandleId)));
  const exact =
    id && !id.startsWith("-")
      ? sessions.filter((s) => s.providerHandleId === id || matchesFile(s.providerHandleId, id))
      : undefined;
  const candidates =
    exact ??
    (open.length
      ? open
      : sessions
          .filter(
            (s) =>
              cwd &&
              path.relative(s.cwd, cwd) === "" &&
              s.lastActivityAt.getTime() >= row.startedAt,
          )
          .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime()));
  const session = candidates[0];
  if (!session || (open.length && !open.includes(session)) || (open.length > 1 && !exact)) return;
  return { session, strong: !!exact || !!open.length, ambiguous: candidates.length > 1 };
}

export async function owned(ctx: Context, session: Descriptor) {
  const providers = ctx.agentManager.getSessionStoreProviders(session.provider);
  const handle = session.providerHandleId;
  if (
    ctx.agentManager
      .listAgents()
      .some(
        (agent) =>
          providers.includes(agent.provider) &&
          agent.persistence &&
          providerSessionHandles(agent.persistence).some((item) => item.handle === handle),
      )
  )
    return true;
  return (
    (
      await ctx.agentStorage.listByProviderSession(providers, handle, {
        includePreviousSessions: true,
      })
    ).length > 0
  );
}

function storeRoot(provider: string) {
  if (provider === "claude")
    return path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude"), "projects");
  if (provider === "codex")
    return path.join(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"), "sessions");
  if (provider === "pi" || provider === "omp")
    return path.join(homedir(), "." + provider, "agent", "sessions");
}

// Only open files under known provider roots. Never read a path supplied by a client.
async function logFile(row: Running, session: Descriptor) {
  const base = storeRoot(row.provider);
  if (!base) return;
  const root = await realpath(base).catch(() => undefined);
  if (!root) return;
  const handle = session.providerHandleId;
  async function safe(file: string) {
    const resolved = await realpath(file).catch(() => undefined);
    if (
      resolved?.startsWith(root + path.sep) &&
      resolved.endsWith(".jsonl") &&
      matchesFile(resolved, handle)
    )
      return resolved;
  }
  if (path.isAbsolute(handle)) return safe(handle);
  for (const file of row.files ?? []) {
    const hit = await safe(file);
    if (hit) return hit;
  }
  if (row.provider === "claude") {
    const file = await claudeTranscriptPath({
      cwd: session.cwd,
      sessionId: handle,
      configDir: path.dirname(root),
    });
    return safe(file);
  }
  const files = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  const matching = files.filter((f) => f.isFile() && matchesFile(f.name, handle));
  if (matching.length === 1) return safe(path.join(matching[0]!.parentPath, matching[0]!.name));
}

async function describeLog(row: Running, session: Descriptor) {
  const file = await logFile(row, session);
  const history = file && (await snapshot(file).catch(() => undefined));
  const canClose = !!history && !!history.messages.length && !history.partial;
  return {
    file: canClose ? file : undefined,
    details: {
      sessionId: session.providerHandleId,
      title: (session.title ?? session.firstPromptPreview)?.slice(0, 240),
      lastActivityAt: session.lastActivityAt.toISOString(),
      messageCount: history ? history.messages.length : undefined,
      importable: true,
      canClose,
      reason: canClose ? undefined : "Snapshot only. No verifiable session log for graceful close.",
    },
  };
}

export class LiveSessions {
  private readonly candidates = new Map<string, Candidate>();

  take(token: string) {
    const candidate = this.candidates.get(token);
    this.candidates.delete(token);
    if (!candidate || candidate.expires < Date.now())
      throw new Error("Session selection expired. Re-scan and retry.");
    return candidate;
  }

  async discover(ctx: Context) {
    const rows = await processes();
    const sessions: LiveCliSession[] = [];
    const warnings: string[] = [];
    if (!rows.length) return { sessions };
    const listing = await ctx.agentManager.listImportableSessions({
      providerFilter: new Set(rows.map((row) => row.provider)),
      limit: 500,
      scanLimit: 500,
    });
    for (const err of listing.providerErrors)
      warnings.push("Could not read " + err.provider + " sessions. Check the CLI and re-scan.");
    for (const [key, value] of this.candidates)
      if (value.expires < Date.now()) this.candidates.delete(key);
    const matches = rows.map((row) => correlate(row, listing.sessions));
    for (const [i, row] of rows.entries()) {
      const match = matches[i];
      const session = match?.session;
      const token = randomUUID();
      const base = {
        pid: row.pid,
        provider: row.provider,
        token,
        cwd: session?.cwd ?? row.cwd ?? "",
      };
      if (!session) {
        sessions.push({
          ...base,
          importable: false,
          canClose: false,
          reason: "No saved session found. Finish a turn and re-scan.",
        });
        continue;
      }
      if (isMetadataGenerationSession(session) || (await owned(ctx, session))) continue;
      if (match.ambiguous || matches.filter((m) => m?.session === session).length > 1) {
        sessions.push({
          ...base,
          importable: false,
          canClose: false,
          reason: "Multiple sessions match. Close the terminal and import from history.",
        });
        continue;
      }
      const { file, details } = await describeLog(row, session);
      sessions.push({ ...base, ...details });
      this.candidates.set(token, {
        row,
        session,
        file,
        inferred: !match.strong,
        expires: Date.now() + 15 * 60_000,
      });
      if (this.candidates.size > 512) this.candidates.delete(this.candidates.keys().next().value!);
    }
    return { sessions, warnings };
  }
}

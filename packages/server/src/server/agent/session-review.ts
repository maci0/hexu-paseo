import { lstat, open, opendir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ImportableProviderSession as Session } from "./agent-sdk-types.js";

type Provider = "claude" | "codex" | "grok";
type RecordValue = Record<string, unknown>;
const SAMPLE = 128 * 1024;
const MAX_FILES = 5000;
const MAX_VISITS = 30000;
const MAX_DEPTH = 8;
const CONCURRENCY = 6;
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {};
}

function text(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  let time = NaN;
  if (typeof value === "number") time = value < 1e11 ? value * 1000 : value;
  else if (typeof value === "string") time = Date.parse(value);
  return Number.isFinite(new Date(time).getTime()) ? time : undefined;
}

function preview(content: unknown): string | undefined {
  if (!Array.isArray(content)) return text(content);
  for (const block of content) {
    const part = record(block);
    if (part.type === "tool_result") continue;
    const body = text(part.text, part.content, block);
    if (body) return body;
  }
  return undefined;
}

// The original spelling is passed to the CLI. Only Windows paths fold case.
export function folderKey(folder: string): string {
  if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(folder)) return path.posix.normalize(folder);
  return path.win32
    .normalize(folder.replace(/^[/\\]{2}\?[/\\](UNC[/\\])?/i, (_, unc) => (unc ? "\\\\" : "")))
    .toLowerCase()
    .replace(/\\$/, "");
}

export function historyHomes(provider: Provider, env: NodeJS.ProcessEnv): string[] {
  const home =
    (process.platform === "win32" ? env.USERPROFILE : env.HOME) ||
    env.USERPROFILE ||
    env.HOME ||
    homedir();
  const override = {
    claude: env.CLAUDE_CONFIG_DIR,
    codex: env.CODEX_HOME,
    grok: env.GROK_HOME || env.GROK_CONFIG_DIR,
  }[provider];
  // A configured profile must never pick up another profile's transcripts.
  if (override) return path.isAbsolute(override) ? [override] : [];
  const homes = [path.join(home, "." + provider)];
  for (const base of [
    env.XDG_CONFIG_HOME,
    path.join(home, ".config"),
    env.APPDATA,
    env.LOCALAPPDATA,
  ]) {
    if (base && path.isAbsolute(base)) homes.push(path.join(base, provider));
  }
  return [...new Map(homes.map((dir) => [folderKey(dir), dir])).values()];
}

function problem(error: unknown): string {
  switch (record(error).code) {
    case "EBUSY":
    case "ETXTBSY":
    case "ERROR_SHARING_VIOLATION":
      return "File in use. Close the other app and refresh.";
    case "EACCES":
    case "EPERM":
      return "Access denied. Check file permissions.";
    case "ENOENT":
      return "File moved during scan.";
    default:
      return "Could not read this file.";
  }
}

function skipped(name: string, reason: string): Session {
  return {
    providerHandleId: "",
    cwd: "",
    title: path.basename(name).slice(0, 160),
    firstPromptPreview: null,
    lastPromptPreview: null,
    lastActivityAt: new Date(0),
    skipped: reason,
  };
}

async function sample(file: string, size: number): Promise<Buffer[]> {
  const handle = await open(file, "r");
  try {
    const read = async (offset: number, length: number) => {
      const bytes = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(bytes, 0, length, offset);
      return bytes.subarray(0, bytesRead);
    };
    if (size <= SAMPLE * 2) return [await read(0, size)];
    const head = await read(0, SAMPLE);
    const tail = await read(size - SAMPLE, SAMPLE);
    const first = tail.indexOf(10);
    return [
      head.subarray(0, head.lastIndexOf(10) + 1),
      tail.subarray(first < 0 ? tail.length : first + 1),
    ];
  } finally {
    await handle.close();
  }
}

function isSidechain(provider: Provider, row: RecordValue, payload: RecordValue): boolean {
  return Boolean(
    row.isSidechain ||
    row.is_sidechain ||
    row.parentSessionId ||
    record(payload.source).subagent ||
    (provider === "codex" &&
      row.type === "session_meta" &&
      payload.model_provider &&
      payload.model_provider !== "openai"),
  );
}

function sessionId(row: RecordValue, payload: RecordValue, meta: RecordValue) {
  const isMeta = row.type === "session_meta" || row.type === "session" || row.type === "metadata";
  const header = isMeta || Array.isArray(row.messages) || Array.isArray(row.history);
  return text(
    row.sessionId,
    row.session_id,
    row.thread_id,
    row.threadId,
    row.conversationId,
    meta.id,
    meta.sessionId,
    payload.sessionId,
    payload.session_id,
    header && row.id,
    isMeta && payload.id,
  );
}

function rowTime(row: RecordValue, payload: RecordValue, meta: RecordValue) {
  return timestamp(
    row.timestamp ??
      row.updatedAt ??
      row.updated_at ??
      row.createdAt ??
      row.created_at ??
      row.ts ??
      payload.timestamp ??
      meta.updatedAt,
  );
}

function userPreview(row: RecordValue, message: RecordValue, payload: RecordValue) {
  if (
    row.isMeta ||
    row.isSynthetic ||
    row.toolUseResult ||
    row.noCommandRan ||
    record(row.origin).kind === "task-notification"
  )
    return;
  const role = text(row.role, message.role, payload.role, payload.type, row.type, row.sender);
  if (role !== "user" && role !== "user_message" && role !== "human") return;
  return preview(
    message.content ??
      payload.content ??
      payload.message ??
      row.content ??
      row.text ??
      row.message ??
      row.prompt,
  );
}

function parseTranscriptParts(file: string, parts: Buffer[], accept: (row: unknown) => void) {
  let invalid = 0;
  const decode = new TextDecoder("utf-8", { fatal: true });
  const parse = (bytes: Buffer) => {
    const line = decode.decode(bytes).trim();
    if (!line) return;
    const value: unknown = JSON.parse(line);
    const row = record(value);
    accept(value);
    const rows = Array.isArray(value) ? value : (row.messages ?? row.history);
    if (Array.isArray(rows)) for (const entry of rows) accept(entry);
  };
  for (const part of parts) {
    if (/\.json$/i.test(file) && parts.length === 1) {
      try {
        parse(part);
        continue;
      } catch {
        // Some releases wrote newline-delimited records with a .json suffix.
      }
    }
    for (let start = 0; start < part.length; ) {
      const end = part.indexOf(10, start);
      try {
        parse(part.subarray(start, end < 0 ? part.length : end));
      } catch {
        invalid++;
      }
      start = end < 0 ? part.length : end + 1;
    }
  }

  return invalid;
}

function validHandle(handle: string | undefined): handle is string {
  if (!handle || handle.length > 256 || handle === "." || handle === "..") return false;
  for (const char of handle) {
    if (char === "/" || char === "\\" || char.charCodeAt(0) < 32) return false;
  }
  return true;
}

function partialNotice(invalid: number, count: number) {
  return [
    invalid ? "Unreadable records skipped." : "",
    count > 1 ? "Large file. Only the beginning and end were checked." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function transcriptHandle(fork: string | undefined, id: string | undefined, stem: string) {
  return fork ?? id ?? (UUID.test(stem) ? stem : undefined);
}

function validFolder(cwd: string | undefined): cwd is string {
  return Boolean(cwd && path.isAbsolute(cwd) && !cwd.includes("\0"));
}

export async function reviewTranscript(provider: Provider, file: string): Promise<Session | null> {
  const info = await lstat(file);
  if (!info.isFile()) return null;
  if (!info.size) return skipped(file, "Empty file.");
  const parts = await sample(file, info.size);
  const stem = path.parse(file).name;
  const fork = provider === "claude" && UUID.test(stem) ? stem : undefined;
  let id: string | undefined;
  let cwd: string | undefined;
  let model: string | undefined;
  let title: string | undefined;
  let first: string | undefined;
  let last: string | undefined;
  let at: number | undefined;
  let messages = 0;
  let sidechain = false;
  let mixed = false;
  const accept = (raw: unknown) => {
    const row = record(raw);
    const payload = record(row.payload);
    const message = record(row.message ?? payload.message);
    const meta = record(row.session ?? row.metadata);
    if (isSidechain(provider, row, payload)) {
      sidechain = true;
      return;
    }
    const next = sessionId(row, payload, meta) ?? id;
    // Global command logs can contain multiple unrelated IDs. Never attach
    // one session's prompt to another handle. Claude forks use their filename.
    if (!fork && id && next !== id) mixed = true;
    id = next;
    cwd ??= text(
      row.cwd,
      row.workingDirectory,
      row.working_directory,
      row.workingDir,
      row.projectPath,
      payload.cwd,
      payload.working_directory,
      meta.cwd,
      meta.workingDirectory,
    );
    model = text(row.model, row.modelId, message.model, payload.model, meta.model, model);
    const time = rowTime(row, payload, meta);
    if (time !== undefined) at = Math.max(at ?? time, time);
    title = text(row.customTitle, row.title, meta.title, title, row.aiTitle);
    const body = userPreview(row, message, payload);
    if (body) {
      messages++;
      last = body.slice(0, 480);
      first ??= last;
    }
  };
  const invalid = parseTranscriptParts(file, parts, accept);
  if (sidechain) return null;
  if (mixed) return skipped(file, "Shared history contains multiple session IDs.");
  const handle = transcriptHandle(fork, id, stem);
  const partial = partialNotice(invalid, parts.length);
  if (!first || !validHandle(handle) || !validFolder(cwd)) {
    const why = !first ? "No user messages." : "Missing or invalid session ID or folder.";
    return skipped(file, partial ? why + " " + partial : why);
  }
  return {
    providerHandleId: handle,
    cwd,
    title: (title ?? first).slice(0, 240),
    firstPromptPreview: first,
    lastPromptPreview: last ?? null,
    lastActivityAt: at === undefined ? info.mtime : new Date(at),
    ...(partial ? { partial } : {}),
    ...(model ? { model: model.slice(0, 120) } : {}),
    tiny: messages < 2 && parts.length === 1,
  };
}

async function parallel<T>(items: T[], apply: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) await apply(items[next++]!);
    }),
  );
}

function scanLimitReached(visited: number, count: number) {
  return visited > MAX_VISITS || count >= MAX_FILES;
}

// Walk only provider history trees. Never open settings, credentials, pipes or directory links.
export async function reviewHistory(
  provider: Provider,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Session[]> {
  const results: Session[] = [];
  const files: string[] = [];
  let visited = 0;
  let truncated = false;
  const walk = async (dir: string, depth: number, history: boolean): Promise<void> => {
    if (depth > MAX_DEPTH) {
      results.push(skipped(dir, "History folder is nested too deeply."));
      return;
    }
    if (truncated) return;
    try {
      if (!(await lstat(dir)).isDirectory()) return;
      for await (const item of await opendir(dir)) {
        signal?.throwIfAborted();
        if (scanLimitReached(++visited, files.length)) {
          truncated = true;
          break;
        }
        const name = item.name;
        const file = path.join(dir, name);
        if (item.isDirectory() && !/^(subagents|agents|node_modules|\.git)$/i.test(name)) {
          const tree =
            history || /^(projects|sessions|history|rollouts|conversations)$/i.test(name);
          if (tree || /^v?\d+([.-]\d+)*$/i.test(name)) await walk(file, depth + 1, tree);
        } else if (
          item.isFile() &&
          !/^(agent-|sessions-index\.json$)/i.test(name) &&
          (history ? /\.jsonl?$/i : /^(?:history|sessions?|rollout-[\w.-]+)\.jsonl?$/i).test(name)
        ) {
          files.push(file);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (depth || record(error).code !== "ENOENT") results.push(skipped(dir, problem(error)));
    }
  };
  for (const root of historyHomes(provider, env)) await walk(root, 0, false);
  if (truncated) {
    const notice = skipped("History", "Scan limit reached. Some files were not checked.");
    notice.lastActivityAt = new Date();
    results.push(notice);
  }
  await parallel(files, async (file) => {
    signal?.throwIfAborted();
    try {
      const item = await reviewTranscript(provider, file);
      if (item) results.push(item);
    } catch (error) {
      results.push(skipped(file, problem(error)));
    }
  });
  return results;
}

// A CLI can know about sessions outside the sampled files. Keep its authoritative handles.
export async function withHistory(
  provider: Provider,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  native: () => Promise<Session[]>,
): Promise<Session[]> {
  const [disk, listed] = await Promise.all([
    reviewHistory(provider, env, signal),
    native().catch(() => [skipped(provider, "CLI unavailable. Showing local history.")]),
  ]);
  signal?.throwIfAborted();
  const sessions = new Map<string, Session>();
  const issues: Session[] = [];
  const confirmed = new Set(listed.map((item) => item?.providerHandleId));
  for (const item of [...disk, ...listed]) {
    if (
      !item ||
      !(item.lastActivityAt instanceof Date) ||
      !Number.isFinite(item.lastActivityAt.getTime())
    ) {
      issues.push(skipped(provider, "Invalid session date."));
      continue;
    }
    const key = item.providerHandleId;
    if (!key || item.skipped || !item.cwd) {
      issues.push(item.skipped ? item : skipped(provider, "Missing session ID or folder."));
      continue;
    }
    if (provider !== "claude" && !confirmed.has(key)) {
      item.partial ??= "Found on disk only. The CLI may not be able to resume this session.";
    }
    const previous = sessions.get(key);
    if (!previous || item.lastActivityAt >= previous.lastActivityAt) {
      sessions.set(key, { ...previous, ...item });
    }
  }
  return [...sessions.values(), ...issues];
}

export async function markMissingFolders(sessions: Session[]): Promise<void> {
  const folders = new Map<string, Session[]>();
  for (const session of sessions) {
    if (session.skipped || !session.cwd) continue;
    const key = folderKey(session.cwd);
    const group = folders.get(key) ?? [];
    group.push(session);
    folders.set(key, group);
  }
  await parallel([...folders.values()], async (group) => {
    const folder = group[0]!.cwd;
    // Do not trigger network authentication by probing a UNC path from a transcript.
    if (folderKey(folder).startsWith("\\\\")) {
      for (const item of group) item.partial ??= "Network folder not checked.";
      return;
    }
    const exists = await stat(folder).then(
      (s) => s.isDirectory(),
      () => false,
    );
    if (!exists) for (const item of group) item.missingFolder = true;
  });
}

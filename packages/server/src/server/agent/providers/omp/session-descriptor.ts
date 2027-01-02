import { existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type {
  ImportableProviderSession,
  ListImportableSessionsOptions,
} from "../../agent-sdk-types.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { isRecord } from "../pi-shared/record.js";
import {
  acquireHeadBuffer,
  acquireTailBuffer,
  EMPTY_BUFFER,
  extractBaseModel,
  extractJsonObjectLine,
  extractMessageText,
  hasJsonStringField,
  listPiLikeImportableSessions,
  NEEDLE_KEY_ROLE,
  NEEDLE_SESSION_INFO,
  NEEDLE_VAL_USER,
  parseJsonRecord,
  parseSessionHeadFromBuffer,
  parseSessionHeader,
  parseSessionTailFromBuffer,
  type RankedSessionFile,
  readFileMtime,
  readNonEmptyString,
  readTailSliceFromHandle,
  releaseHeadBuffer,
  releaseTailBuffer,
  resolveConfigPath,
  resolvePiLikeSessionsDir,
  selectTopRankedSessionFiles,
  SESSION_HEAD_BYTES,
  type SessionDescriptorDialect,
  type SessionHead,
  type SessionHeader,
  type SessionTail,
  toImportableProviderSession,
  walkJsonlFiles,
} from "../pi-shared/session-descriptor.js";
import { resolveOmpProfile } from "./provider-config.js";

export type { RankedSessionFile };
export { selectTopRankedSessionFiles as selectTopRankedOmpSessionFiles };

const OMP_CONFIG_DIR_NAME = ".omp";
const OMP_SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

const NEEDLE_SESSION = Buffer.from('"session"');
const NEEDLE_TITLE = Buffer.from('"title"');

export interface OmpSessionDescriptorOptions extends ListImportableSessionsOptions {
  sessionDir?: string;
  runtimeSettings?: ProviderRuntimeSettings;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  reader?: OmpSessionFileReader;
}

interface OmpSessionDescriptor {
  cwd: string;
  explicitTitle: string | null;
  title: string | null;
  firstUserMessage: string | null;
  lastUserMessage: string | null;
  lastActivityAt: Date;
  model: string | null;
  thinkingOptionId: string | null;
}

interface OmpSessionFileReader {
  readHead(filePath: string): Promise<string | null>;
  readTail(filePath: string): Promise<string>;
}

interface OmpSessionDescriptorReadOptions {
  filePath: string;
  reader?: OmpSessionFileReader;
  matchesCwd?: ((cwd: string) => boolean) | null;
}

export interface OmpImportSessionConfig {
  title?: string;
  model?: string;
  thinkingOptionId?: string;
}

const OMP_DIALECT: SessionDescriptorDialect = {
  hasTitleNeedle: (lineBuf) =>
    lineBuf.includes(NEEDLE_SESSION_INFO) || lineBuf.includes(NEEDLE_TITLE),
  extractTitle(entry) {
    if (entry.type === "session_info") return readNonEmptyString(entry.name);
    if (entry.type === "title") return readNonEmptyString(entry.title);
    return null;
  },
  extractModel(entry) {
    // Pi records provider + modelId; OMP records a combined model string.
    return (
      extractBaseModel(entry) ??
      (entry.type === "model_change" ? readNonEmptyString(entry.model) : null)
    );
  },
};

export async function listOmpImportableSessions(
  options: OmpSessionDescriptorOptions = {},
): Promise<ImportableProviderSession[]> {
  const sessionsDir = await resolveOmpSessionsDir(options);
  return listPiLikeImportableSessions(sessionsDir, options, async ({ filePath, matchesCwd }) => {
    const descriptor = await readOmpSessionDescriptor({
      filePath,
      reader: options.reader,
      matchesCwd,
    });
    return descriptor ? toImportableProviderSession(filePath, descriptor) : null;
  });
}

/**
 * Reads the model/thinking config of an OMP session for import.
 *
 * `handle` is either an absolute path to the session `.jsonl` (what the
 * importable-sessions list hands back) or a bare OMP session id (what
 * `paseo import <id>` supplies). Ids are resolved against the configured
 * sessions directory; an unresolvable handle yields `{}`.
 */
export async function readOmpImportSessionConfig(
  handle: string,
  options: OmpSessionDescriptorOptions = {},
): Promise<OmpImportSessionConfig> {
  const filePath = await resolveOmpSessionFile(handle, options);
  if (!filePath) return {};
  const descriptor = await readOmpSessionDescriptor({ filePath });
  if (!descriptor) return {};
  return toOmpImportSessionConfig(descriptor);
}

/**
 * Resolves an import handle to a session file path. Returns the handle itself
 * when it already names a readable file; otherwise searches the sessions
 * directory for a file whose header `id` matches. Rewind writes a new session
 * file, so the newest file is not authoritative.
 */
export async function resolveOmpSessionFile(
  handle: string,
  options: OmpSessionDescriptorOptions = {},
): Promise<string | null> {
  const trimmed = handle.trim();
  if (!trimmed) return null;
  if (await isReadableFile(trimmed)) return trimmed;

  const sessionsDir = await resolveOmpSessionsDir(options);
  const files = await walkJsonlFiles(sessionsDir);
  // OMP names session files `<timestamp>_<id>.jsonl`; try those first so the
  // common case opens a single file instead of scanning the directory.
  const nameSuffix = `_${trimmed}.jsonl`;
  const byName = files.filter((file) => path.basename(file).endsWith(nameSuffix));
  for (const file of byName) {
    if (await headerSessionIdMatches(file, trimmed)) return file;
  }
  const byNameSet = byName.length > 0 ? new Set(byName) : null;
  const rest = byNameSet ? files.filter((file) => !byNameSet.has(file)) : files;
  for (const file of rest) {
    if (await headerSessionIdMatches(file, trimmed)) return file;
  }
  return null;
}

async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function headerSessionIdMatches(filePath: string, sessionId: string): Promise<boolean> {
  const handle = await open(filePath, "r").catch(() => null);
  if (!handle) return false;
  const headBuf = acquireHeadBuffer();
  try {
    const { bytesRead } = await handle.read(headBuf, 0, SESSION_HEAD_BYTES, 0);
    if (bytesRead <= 0) return false;
    return parseSessionHeaderFromBuffer(headBuf.subarray(0, bytesRead))?.sessionId === sessionId;
  } finally {
    releaseHeadBuffer(headBuf);
    await handle.close().catch(() => undefined);
  }
}

async function resolveOmpSessionsDir(options: OmpSessionDescriptorOptions): Promise<string> {
  const baseEnv = options.env ?? process.env;
  const env = options.runtimeSettings?.env
    ? { ...baseEnv, ...options.runtimeSettings.env }
    : baseEnv;
  const homeDir = options.homeDir ?? homedir();
  const agentDir = resolveOmpAgentDir({ env, homeDir });
  return resolvePiLikeSessionsDir({
    sessionDir: options.sessionDir,
    cwd: options.cwd,
    env,
    homeDir,
    sessionDirEnvKey: OMP_SESSION_DIR_ENV,
    configDirName: OMP_CONFIG_DIR_NAME,
    agentDir,
    defaultSessionsDir: () => resolveOmpDefaultSessionsDir(env, agentDir),
  });
}

function resolveOmpDefaultSessionsDir(env: NodeJS.ProcessEnv, agentDir: string): string {
  const profile = resolveOmpProfile(env);
  const xdgDataHome = env.XDG_DATA_HOME;
  if (
    xdgDataHome &&
    (process.platform === "linux" || process.platform === "darwin") &&
    (profile || !env.PI_CODING_AGENT_DIR?.trim())
  ) {
    const xdgRoot = path.join(xdgDataHome, "omp", ...(profile ? ["profiles", profile] : []));
    if (existsSync(xdgRoot)) return path.join(xdgRoot, "sessions");
  }
  return path.join(agentDir, "sessions");
}

function resolveOmpAgentDir(input: { env: NodeJS.ProcessEnv; homeDir: string }): string {
  const env = input.env;
  const profile = resolveOmpProfile(env);
  if (!profile) {
    const configured = env.PI_CODING_AGENT_DIR;
    if (configured?.trim()) {
      return resolveConfigPath(configured, { baseDir: process.cwd(), homeDir: input.homeDir });
    }
  }
  const configRoot = path.join(input.homeDir, env.PI_CONFIG_DIR || OMP_CONFIG_DIR_NAME);
  const profileRoot = profile ? path.join(configRoot, "profiles", profile) : configRoot;
  return path.join(profileRoot, "agent");
}

async function readOmpSessionDescriptor({
  filePath,
  reader,
  matchesCwd,
}: OmpSessionDescriptorReadOptions): Promise<OmpSessionDescriptor | null> {
  if (reader) {
    return scanOmpSession(
      filePath,
      {
        async readHead() {
          const headChunk = await reader.readHead(filePath);
          return headChunk ? Buffer.from(headChunk, "utf8") : null;
        },
        async readTail() {
          const tail = await reader.readTail(filePath).catch(() => "");
          return {
            tailSlice: tail ? Buffer.from(tail, "utf8") : EMPTY_BUFFER,
            wholeFileInHead: false,
          };
        },
        mtime: () => readFileMtime(filePath),
      },
      matchesCwd,
    );
  }

  const handle = await open(filePath, "r").catch(() => null);
  if (!handle) return null;

  const headBuf = acquireHeadBuffer();
  let tailBuf: Buffer | null = null;
  let fileStats: Awaited<ReturnType<typeof handle.stat>> | null = null;
  try {
    return await scanOmpSession(
      filePath,
      {
        async readHead() {
          const headRead = await handle.read(headBuf, 0, SESSION_HEAD_BYTES, 0);
          return headRead.bytesRead > 0 ? headBuf.subarray(0, headRead.bytesRead) : null;
        },
        async readTail(headSlice) {
          if (headSlice.length < SESSION_HEAD_BYTES) {
            return { tailSlice: headSlice, wholeFileInHead: true };
          }
          fileStats = await handle.stat().catch(() => null);
          if (
            fileStats &&
            fileStats.size <= SESSION_HEAD_BYTES &&
            headSlice.length === fileStats.size
          ) {
            return { tailSlice: headSlice, wholeFileInHead: true };
          }
          if (!fileStats) {
            return { tailSlice: EMPTY_BUFFER, wholeFileInHead: false };
          }
          tailBuf = acquireTailBuffer();
          return {
            tailSlice: await readTailSliceFromHandle(handle, fileStats.size, tailBuf),
            wholeFileInHead: false,
          };
        },
        async mtime() {
          const stats = fileStats ?? (await handle.stat().catch(() => null));
          return stats?.mtime ?? null;
        },
      },
      matchesCwd,
    );
  } finally {
    releaseHeadBuffer(headBuf);
    if (tailBuf) {
      releaseTailBuffer(tailBuf);
    }
    await handle.close().catch(() => undefined);
  }
}

async function scanOmpSession(
  filePath: string,
  io: {
    readHead(): Promise<Buffer | null>;
    readTail(headSlice: Buffer): Promise<{ tailSlice: Buffer; wholeFileInHead: boolean }>;
    mtime(): Promise<Date | null>;
  },
  matchesCwd?: ((cwd: string) => boolean) | null,
): Promise<OmpSessionDescriptor | null> {
  const headSlice = await io.readHead();
  if (!headSlice) return null;

  // OMP may emit title/session_info lines before the session header.
  const header = parseSessionHeaderFromBuffer(headSlice);
  if (!header) return null;
  // Workspace misses need only the header, even when the match is an older file.
  if (matchesCwd && !matchesCwd(header.cwd)) return null;

  const { tailSlice, wholeFileInHead } = await io.readTail(headSlice);
  const tailInfo = parseSessionTailFromBuffer(tailSlice, OMP_DIALECT);
  const headInfo = resolveOmpHeadInfo(headSlice, tailInfo, wholeFileInHead);
  const lastActivityAt =
    tailInfo.lastActivityAt ?? (await io.mtime()) ?? header.createdAt ?? new Date(0);
  const explicitTitle = tailInfo.title ?? headInfo.title;

  return {
    cwd: header.cwd,
    explicitTitle,
    title: explicitTitle ?? readReadableSessionTitleFromPath(filePath) ?? headInfo.firstUserMessage,
    firstUserMessage: headInfo.firstUserMessage,
    lastUserMessage: tailInfo.lastUserMessage,
    lastActivityAt,
    model: tailInfo.model ?? headInfo.model,
    thinkingOptionId: tailInfo.thinkingOptionId ?? headInfo.thinkingOptionId,
  };
}

function resolveOmpHeadInfo(
  headSlice: Buffer,
  tailInfo: SessionTail,
  wholeFileInHead: boolean,
): SessionHead {
  if (wholeFileInHead) {
    return {
      title: null,
      firstUserMessage: tailInfo.lastUserMessage
        ? parseFirstUserMessageFromBuffer(headSlice)
        : null,
      model: null,
      thinkingOptionId: null,
    };
  }
  if (tailInfo.title && tailInfo.model && tailInfo.thinkingOptionId) {
    return {
      title: null,
      firstUserMessage: parseFirstUserMessageFromBuffer(headSlice),
      model: null,
      thinkingOptionId: null,
    };
  }
  return parseSessionHeadFromBuffer(headSlice, OMP_DIALECT);
}

function toOmpImportSessionConfig(descriptor: OmpSessionDescriptor): OmpImportSessionConfig {
  return {
    ...(descriptor.explicitTitle ? { title: descriptor.explicitTitle } : {}),
    ...(descriptor.model ? { model: descriptor.model } : {}),
    ...(descriptor.thinkingOptionId ? { thinkingOptionId: descriptor.thinkingOptionId } : {}),
  };
}

function parseSessionHeaderFromBuffer(head: Buffer): SessionHeader | null {
  let lineStart = 0;
  const len = head.length;
  while (lineStart < len) {
    const nl = head.indexOf(0x0a, lineStart);
    const end = nl === -1 ? len : nl;
    const lineBuf = extractJsonObjectLine(head, lineStart, end);
    lineStart = nl === -1 ? len : nl + 1;
    if (!lineBuf || !lineBuf.includes(NEEDLE_SESSION)) continue;

    const header = parseSessionHeader(lineBuf.toString("utf8").trim());
    if (header) return header;
  }
  return null;
}

function parseFirstUserMessageFromBuffer(head: Buffer): string | null {
  let lineStart = 0;
  const len = head.length;
  while (lineStart < len) {
    const nl = head.indexOf(0x0a, lineStart);
    const end = nl === -1 ? len : nl;
    const lineBuf = extractJsonObjectLine(head, lineStart, end);
    lineStart = nl === -1 ? len : nl + 1;
    if (!lineBuf) continue;
    if (
      !lineBuf.includes(NEEDLE_VAL_USER) ||
      !hasJsonStringField(lineBuf, NEEDLE_KEY_ROLE, NEEDLE_VAL_USER)
    ) {
      continue;
    }

    const entry = parseJsonRecord(lineBuf.toString("utf8").trim());
    if (
      entry &&
      entry.type === "message" &&
      isRecord(entry.message) &&
      entry.message.role === "user"
    ) {
      const text = extractMessageText(entry.message.content);
      if (text) return text;
    }
  }
  return null;
}

function readReadableSessionTitleFromPath(filePath: string): string | null {
  const stem = path.basename(filePath, ".jsonl").trim();
  if (!stem) {
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}[-:]\d{2}[-:]\d{2}/u.test(stem)) {
    return null;
  }
  if (/^[0-9a-f]{8,}$/iu.test(stem)) {
    return null;
  }
  return stem;
}

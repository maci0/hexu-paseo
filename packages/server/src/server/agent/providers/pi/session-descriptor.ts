import { createReadStream, createWriteStream } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import type {
  ImportableProviderSession,
  ListImportableSessionsOptions,
} from "../../agent-sdk-types.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import {
  acquireHeadBuffer,
  acquireTailBuffer,
  EMPTY_BUFFER,
  extractBaseModel,
  extractJsonObjectLine,
  listPiLikeImportableSessions,
  NEEDLE_SESSION_INFO,
  parseJsonRecord,
  parseSessionHeadFromBuffer,
  parseSessionHeader,
  parseSessionTailFromBuffer,
  readFileMtime,
  readNonEmptyString,
  readTailSliceFromHandle,
  releaseHeadBuffer,
  releaseTailBuffer,
  resolveConfigPath,
  resolvePiLikeSessionsDir,
  SESSION_HEAD_BYTES,
  type SessionDescriptorDialect,
  type SessionHeader,
  toImportableProviderSession,
} from "../pi-shared/session-descriptor.js";

const PI_CONFIG_DIR_NAME = ".pi";
const PI_AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";
const PI_SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";
const PREVIEW_SCAN_BYTES = 1024 * 1024;
const PI_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;
// JSON can encode any character in a field name or value as a Unicode escape.
const UNICODE_ESCAPE = Buffer.from("\\u");

interface PiSessionDescriptorOptions extends ListImportableSessionsOptions {
  sessionDir?: string;
  runtimeSettings?: ProviderRuntimeSettings;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  reader?: PiSessionFileReader;
}

interface PiSessionDescriptor {
  cwd: string;
  title: string | null;
  firstUserMessage: string | null;
  lastUserMessage: string | null;
  lastActivityAt: Date;
  model: string | null;
  thinkingOptionId: string | null;
}

interface PiSessionFileReader {
  readHead(filePath: string, maxBytes: number): Promise<string | null>;
  readTail(filePath: string): Promise<string>;
}

interface PiSessionDescriptorReadOptions {
  filePath: string;
  reader?: PiSessionFileReader;
  matchesCwd?: ((cwd: string) => boolean) | null;
}

export interface PiImportSessionConfig {
  title?: string;
  model?: string;
  thinkingOptionId?: string;
}

const PI_DIALECT: SessionDescriptorDialect = {
  matchEscapedLine: (lineBuf) => lineBuf.includes(UNICODE_ESCAPE),
  hasTitleNeedle: (lineBuf) => lineBuf.includes(NEEDLE_SESSION_INFO),
  extractTitle: explicitSessionName,
  extractModel: extractBaseModel,
};

export async function listPiImportableSessions(
  options: PiSessionDescriptorOptions = {},
): Promise<ImportableProviderSession[]> {
  const sessionsDir = await resolvePiSessionsDir(options);
  return listPiLikeImportableSessions(sessionsDir, options, async ({ filePath, matchesCwd }) => {
    const descriptor = await readPiSessionDescriptor({
      filePath,
      reader: options.reader,
      matchesCwd,
    });
    return descriptor ? toImportableProviderSession(filePath, descriptor) : null;
  });
}

export async function copyPiSessionFileWithCwd(input: {
  sourceFile: string;
  targetFile: string;
  cwd: string;
}): Promise<void> {
  const found = findSessionHeaderLine(
    await readSessionFileStart(input.sourceFile, PI_SESSION_HEADER_SCAN_BYTES),
  );
  if (!found) {
    throw new Error(`Pi session file has no session header: ${input.sourceFile}`);
  }
  await writeFile(input.targetFile, `${JSON.stringify({ ...found.header, cwd: input.cwd })}\n`, {
    mode: 0o600,
  });
  await pipeline(
    createReadStream(input.sourceFile, { start: found.bodyStart }),
    createWriteStream(input.targetFile, { flags: "a" }),
  );
}

function findSessionHeaderLine(
  scanned: Buffer,
): { header: Record<string, unknown>; bodyStart: number } | null {
  let lineStart = 0;
  while (lineStart < scanned.length) {
    const newline = scanned.indexOf(0x0a, lineStart);
    const bodyStart = newline === -1 ? scanned.length : newline + 1;
    const line = scanned.subarray(lineStart, bodyStart).toString("utf8").trim();
    if (line) {
      const header = parseJsonRecord(line);
      return header?.type === "session" ? { header, bodyStart } : null;
    }
    lineStart = bodyStart;
  }
  return null;
}

async function readSessionFileStart(filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(filePath, "r").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Pi session file is missing: ${filePath}`);
    }
    throw error;
  });
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readPiImportSessionConfig(filePath: string): Promise<PiImportSessionConfig> {
  const descriptor = await readPiSessionDescriptor({ filePath });
  const title = await readExplicitSessionName(filePath);
  return {
    ...(title ? { title } : {}),
    ...(descriptor?.model ? { model: descriptor.model } : {}),
    ...(descriptor?.thinkingOptionId ? { thinkingOptionId: descriptor.thinkingOptionId } : {}),
  };
}

// The preview only samples the head and tail, and Pi's RPC omits autoTitle.
async function readExplicitSessionName(filePath: string): Promise<string | null> {
  const file = await open(filePath, "r").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (!file) return null;
  let title: string | null = null;
  try {
    for await (const line of file.readLines()) {
      if (!line.includes("session_info") && !line.includes("\\u")) continue;
      const entry = parseJsonRecord(line);
      title = explicitSessionName(entry) ?? title;
    }
    return title;
  } finally {
    await file.close();
  }
}

async function resolvePiSessionsDir(options: PiSessionDescriptorOptions): Promise<string> {
  const baseEnv = options.env ?? process.env;
  const env = options.runtimeSettings?.env
    ? { ...baseEnv, ...options.runtimeSettings.env }
    : baseEnv;
  const homeDir = options.homeDir ?? homedir();
  const agentDir = resolvePiAgentDir({ env, homeDir });
  return resolvePiLikeSessionsDir({
    sessionDir: options.sessionDir,
    cwd: options.cwd,
    env,
    homeDir,
    sessionDirEnvKey: PI_SESSION_DIR_ENV,
    configDirName: PI_CONFIG_DIR_NAME,
    agentDir,
  });
}

function resolvePiAgentDir(input: { env: NodeJS.ProcessEnv; homeDir: string }): string {
  const configured = input.env[PI_AGENT_DIR_ENV];
  if (configured?.trim()) {
    return resolveConfigPath(configured, { baseDir: process.cwd(), homeDir: input.homeDir });
  }
  return path.join(input.homeDir, PI_CONFIG_DIR_NAME, "agent");
}

async function readPiSessionDescriptor({
  filePath,
  reader,
  matchesCwd,
}: PiSessionDescriptorReadOptions): Promise<PiSessionDescriptor | null> {
  if (reader)
    return scanSession(
      {
        readHead: async (size) => Buffer.from((await reader.readHead(filePath, size)) ?? ""),
        readTail: async () => Buffer.from(await reader.readTail(filePath).catch(() => "")),
        mtime: () => readFileMtime(filePath),
      },
      matchesCwd,
    );
  const handle = await open(filePath, "r").catch(() => null);
  if (!handle) return null;
  const head = acquireHeadBuffer();
  let tail: Buffer | null = null;
  try {
    return await scanSession(
      {
        async readHead(size) {
          const buffer = size === SESSION_HEAD_BYTES ? head : Buffer.allocUnsafe(size);
          const { bytesRead } = await handle.read(buffer, 0, size, 0);
          return buffer.subarray(0, bytesRead);
        },
        async readTail() {
          const stats = await handle.stat().catch(() => null);
          if (!stats) return EMPTY_BUFFER;
          tail = acquireTailBuffer();
          return readTailSliceFromHandle(handle, stats.size, tail);
        },
        mtime: async () => (await handle.stat().catch(() => null))?.mtime ?? null,
      },
      matchesCwd,
    );
  } finally {
    releaseHeadBuffer(head);
    if (tail) releaseTailBuffer(tail);
    await handle.close().catch(() => undefined);
  }
}

async function scanSession(
  reader: {
    readHead(size: number): Promise<Buffer>;
    readTail(): Promise<Buffer>;
    mtime(): Promise<Date | null>;
  },
  matchesCwd: PiSessionDescriptorReadOptions["matchesCwd"],
): Promise<PiSessionDescriptor | null> {
  const head = await reader.readHead(SESSION_HEAD_BYTES);
  const header = parseSessionHeaderFromFirstLine(head);
  if (!header || (matchesCwd && !matchesCwd(header.cwd))) return null;
  const complete = head.length < SESSION_HEAD_BYTES;
  const tailInfo = parseSessionTailFromBuffer(
    complete ? head : await reader.readTail(),
    PI_DIALECT,
  );
  const headInfo = parseSessionHeadFromBuffer(head, PI_DIALECT);
  let preview = headInfo;
  if (!headInfo.firstUserMessage && !complete) {
    const extended = await reader.readHead(PREVIEW_SCAN_BYTES);
    if (extended.length) preview = parseSessionHeadFromBuffer(extended, PI_DIALECT);
  }
  return {
    cwd: header.cwd,
    title: tailInfo.title ?? preview.title ?? preview.firstUserMessage,
    firstUserMessage: preview.firstUserMessage,
    lastUserMessage: tailInfo.lastUserMessage,
    lastActivityAt:
      tailInfo.lastActivityAt ?? (await reader.mtime()) ?? header.createdAt ?? new Date(0),
    model: tailInfo.model ?? headInfo.model,
    thinkingOptionId: tailInfo.thinkingOptionId ?? headInfo.thinkingOptionId,
  };
}

function parseSessionHeaderFromFirstLine(head: Buffer): SessionHeader | null {
  const nl = head.indexOf(0x0a);
  const lineBuf = extractJsonObjectLine(head, 0, nl === -1 ? head.length : nl);
  if (!lineBuf) return null;
  return parseSessionHeader(lineBuf.toString("utf8").trim());
}

function explicitSessionName(entry: Record<string, unknown> | null): string | null {
  return entry?.type === "session_info" && entry.autoTitle !== true
    ? readNonEmptyString(entry.name)
    : null;
}

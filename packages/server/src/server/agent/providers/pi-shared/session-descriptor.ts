import type { Dirent } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import type {
  ImportableProviderSession,
  ListImportableSessionsOptions,
} from "../../agent-sdk-types.js";
import { createRealpathAwarePathMatcher } from "../../../../utils/path.js";
import { isRecord } from "./record.js";

export const SESSION_HEAD_BYTES = 64 * 1024;
export const SESSION_TAIL_BYTES = 256 * 1024;
const FULL_SCAN_LINE_LIMIT = 2_000;
// Rank all discovered files cheaply, then parse only a bounded recent window.
const IMPORT_CANDIDATE_OVERSCAN = 40;
const IMPORT_CANDIDATE_MIN = 400;

export interface SessionHeader {
  sessionId: string;
  cwd: string;
  createdAt: Date | null;
}

export interface SessionTail {
  title: string | null;
  lastActivityAt: Date | null;
  lastUserMessage: string | null;
  model: string | null;
  thinkingOptionId: string | null;
}

export interface SessionHead {
  title: string | null;
  firstUserMessage: string | null;
  model: string | null;
  thinkingOptionId: string | null;
}

export interface RankedSessionFile {
  file: string;
  mtime: Date;
}

export interface SessionDescriptorDialect {
  matchEscapedLine?(lineBuf: Buffer): boolean;
  hasTitleNeedle(lineBuf: Buffer): boolean;
  extractTitle(entry: Record<string, unknown>): string | null;
  extractModel(entry: Record<string, unknown>): string | null;
}

const MAX_POOLED_BUFFERS = 8;
const headBufferPool: Buffer[] = [];
const tailBufferPool: Buffer[] = [];
export const EMPTY_BUFFER = Buffer.alloc(0);

export const NEEDLE_SESSION_INFO = Buffer.from('"session_info"');
const NEEDLE_MODEL_CHANGE = Buffer.from('"model_change"');
const NEEDLE_THINKING_LEVEL_CHANGE = Buffer.from('"thinking_level_change"');
const NEEDLE_PROVIDER = Buffer.from('"provider"');
const NEEDLE_TIMESTAMP = Buffer.from('"timestamp"');
export const NEEDLE_KEY_ROLE = Buffer.from('"role"');
export const NEEDLE_VAL_USER = Buffer.from('"user"');
const NEEDLE_MESSAGE = Buffer.from('"message"');

function acquireBuffer(pool: Buffer[], size: number): Buffer {
  return pool.pop() ?? Buffer.allocUnsafe(size);
}

function releaseBuffer(pool: Buffer[], buffer: Buffer): void {
  if (pool.length < MAX_POOLED_BUFFERS) {
    pool.push(buffer);
  }
}

export function acquireHeadBuffer(): Buffer {
  return acquireBuffer(headBufferPool, SESSION_HEAD_BYTES);
}

export function releaseHeadBuffer(buffer: Buffer): void {
  releaseBuffer(headBufferPool, buffer);
}

export function acquireTailBuffer(): Buffer {
  return acquireBuffer(tailBufferPool, SESSION_TAIL_BYTES);
}

export function releaseTailBuffer(buffer: Buffer): void {
  releaseBuffer(tailBufferPool, buffer);
}

function isAsciiWhitespace(byte: number): boolean {
  return (
    byte === 0x20 ||
    byte === 0x09 ||
    byte === 0x0d ||
    byte === 0x0a ||
    byte === 0x0b ||
    byte === 0x0c
  );
}

export function hasJsonStringField(
  lineBuf: Buffer,
  keyNeedle: Buffer,
  valueNeedle: Buffer,
): boolean {
  const len = lineBuf.length;
  const keyLen = keyNeedle.length;
  const valLen = valueNeedle.length;
  let pos = 0;
  while (pos < len) {
    const idx = lineBuf.indexOf(keyNeedle, pos);
    if (idx === -1) return false;
    let cursor = idx + keyLen;
    while (cursor < len && isAsciiWhitespace(lineBuf[cursor]!)) {
      cursor += 1;
    }
    if (cursor < len && lineBuf[cursor] === 0x3a /* : */) {
      cursor += 1;
      while (cursor < len && isAsciiWhitespace(lineBuf[cursor]!)) {
        cursor += 1;
      }
      if (
        cursor + valLen <= len &&
        lineBuf.compare(valueNeedle, 0, valLen, cursor, cursor + valLen) === 0
      ) {
        return true;
      }
    }
    pos = idx + keyLen;
  }
  return false;
}

export function extractJsonObjectLine(
  buf: Buffer,
  rawStart: number,
  rawEnd: number,
): Buffer | null {
  let start = rawStart;
  let end = rawEnd;
  while (start < end && isAsciiWhitespace(buf[start]!)) start += 1;
  while (end > start && isAsciiWhitespace(buf[end - 1]!)) end -= 1;
  if (start >= end) return null;
  const first = buf[start]!;
  const last = buf[end - 1]!;
  if ((first < 0x80 && first !== 0x7b) || (last < 0x80 && last !== 0x7d)) {
    return null;
  }
  return buf.subarray(start, end);
}

export async function resolvePiLikeSessionsDir(input: {
  sessionDir?: string;
  cwd?: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  sessionDirEnvKey: string;
  configDirName: string;
  agentDir: string;
  defaultSessionsDir?: () => string;
}): Promise<string> {
  const baseDir = input.cwd ?? process.cwd();
  if (input.sessionDir?.trim()) {
    return resolveConfigPath(input.sessionDir, { baseDir, homeDir: input.homeDir });
  }
  const envSessionDir = input.env[input.sessionDirEnvKey];
  if (envSessionDir?.trim()) {
    return resolveConfigPath(envSessionDir, { baseDir, homeDir: input.homeDir });
  }
  const settingsSessionDir = await readConfiguredSessionDir({
    agentDir: input.agentDir,
    cwd: input.cwd,
    configDirName: input.configDirName,
  });
  if (settingsSessionDir?.trim()) {
    return resolveConfigPath(settingsSessionDir, { baseDir, homeDir: input.homeDir });
  }
  return input.defaultSessionsDir
    ? input.defaultSessionsDir()
    : path.join(input.agentDir, "sessions");
}

async function readConfiguredSessionDir(input: {
  agentDir: string;
  cwd: string | undefined;
  configDirName: string;
}): Promise<string | null> {
  const values = await Promise.all([
    readSessionDirFromSettings(path.join(input.agentDir, "settings.json")),
    input.cwd
      ? readSessionDirFromSettings(path.join(input.cwd, input.configDirName, "settings.json"))
      : null,
  ]);
  return values[1] ?? values[0] ?? null;
}

async function readSessionDirFromSettings(settingsPath: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(settingsPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const sessionDir = Reflect.get(parsed, "sessionDir");
    return typeof sessionDir === "string" && sessionDir.trim() ? sessionDir : null;
  } catch {
    return null;
  }
}

export function resolveConfigPath(
  value: string,
  options: { baseDir: string; homeDir: string },
): string {
  if (value === "~") {
    return options.homeDir;
  }
  if (value.startsWith("~/")) {
    return path.join(options.homeDir, value.slice(2));
  }
  return path.isAbsolute(value) ? value : path.resolve(options.baseDir, value);
}

export async function walkJsonlFiles(root: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(root, entry.name);
      if (entry.isDirectory()) {
        return await walkJsonlFiles(entryPath);
      }
      return entry.isFile() && entry.name.endsWith(".jsonl") ? [entryPath] : [];
    }),
  );
  return files.flat();
}

function sortRankedSessionFilesFallback(
  entries: readonly RankedSessionFile[],
  limit?: number,
): RankedSessionFile[] {
  const sorted = entries
    .slice()
    .sort((left, right) => right.mtime.getTime() - left.mtime.getTime());
  return limit === undefined ? sorted : sorted.slice(0, limit);
}

function siftDownRankedSessionHeap(
  heapTimes: Float64Array,
  heapIndices: Uint32Array,
  size: number,
  startPos: number,
  time: number,
  index: number,
): void {
  let pos = startPos;
  const half = size >>> 1;
  while (pos < half) {
    let child = (pos << 1) + 1;
    let childTime = heapTimes[child]!;
    let childIndex = heapIndices[child]!;
    const right = child + 1;
    if (right < size) {
      const rightTime = heapTimes[right]!;
      const rightIndex = heapIndices[right]!;
      if (rightTime < childTime || (rightTime === childTime && rightIndex > childIndex)) {
        child = right;
        childTime = rightTime;
        childIndex = rightIndex;
      }
    }
    if (time < childTime || (time === childTime && index > childIndex)) {
      break;
    }
    heapTimes[pos] = childTime;
    heapIndices[pos] = childIndex;
    pos = child;
  }
  heapTimes[pos] = time;
  heapIndices[pos] = index;
}

function selectTopOneRankedSessionFile(entries: readonly RankedSessionFile[]): RankedSessionFile[] {
  let bestIndex = 0;
  let bestTime = entries[0]!.mtime.getTime();
  if (Number.isNaN(bestTime)) {
    return sortRankedSessionFilesFallback(entries, 1);
  }
  for (let i = 1; i < entries.length; i += 1) {
    const time = entries[i]!.mtime.getTime();
    if (time <= bestTime) continue;
    if (Number.isNaN(time)) {
      return sortRankedSessionFilesFallback(entries, 1);
    }
    bestTime = time;
    bestIndex = i;
  }
  return [entries[bestIndex]!];
}

function selectTopKRankedSessionFilesHeap(
  entries: readonly RankedSessionFile[],
  k: number,
): RankedSessionFile[] {
  const heapTimes = new Float64Array(k);
  const heapIndices = new Uint32Array(k);
  for (let i = 0; i < k; i += 1) {
    const time = entries[i]!.mtime.getTime();
    if (Number.isNaN(time)) {
      return sortRankedSessionFilesFallback(entries, k);
    }
    heapTimes[i] = time;
    heapIndices[i] = i;
  }
  for (let i = (k >>> 1) - 1; i >= 0; i -= 1) {
    siftDownRankedSessionHeap(heapTimes, heapIndices, k, i, heapTimes[i]!, heapIndices[i]!);
  }
  let rootTime = heapTimes[0]!;
  for (let i = k; i < entries.length; i += 1) {
    const time = entries[i]!.mtime.getTime();
    if (time <= rootTime) continue;
    if (Number.isNaN(time)) {
      return sortRankedSessionFilesFallback(entries, k);
    }
    siftDownRankedSessionHeap(heapTimes, heapIndices, k, 0, time, i);
    rootTime = heapTimes[0]!;
  }
  const result: RankedSessionFile[] = [];
  for (let pos = k - 1; pos > 0; pos -= 1) {
    result.push(entries[heapIndices[0]!]!);
    siftDownRankedSessionHeap(heapTimes, heapIndices, pos, 0, heapTimes[pos]!, heapIndices[pos]!);
  }
  result.push(entries[heapIndices[0]!]!);
  result.reverse();
  return result;
}

function selectTopKRankedSessionFilesFull(
  entries: readonly RankedSessionFile[],
  k: number,
): RankedSessionFile[] {
  const len = entries.length;
  const times = new Float64Array(len);
  const indices = new Uint32Array(len);
  for (let i = 0; i < len; i += 1) {
    const time = entries[i]!.mtime.getTime();
    if (Number.isNaN(time)) {
      return sortRankedSessionFilesFallback(entries, k);
    }
    times[i] = time;
    indices[i] = i;
  }
  indices.sort((left, right) => times[right]! - times[left]! || left - right);
  const result: RankedSessionFile[] = [];
  for (let i = 0; i < k; i += 1) {
    result.push(entries[indices[i]!]!);
  }
  return result;
}

export function selectTopRankedSessionFiles(
  entries: readonly RankedSessionFile[],
  limit?: number,
): RankedSessionFile[] {
  const len = entries.length;
  if (len === 0) {
    return [];
  }
  let k: number;
  if (limit === undefined) {
    k = len;
  } else {
    const maxResults = Math.floor(limit);
    if (!(maxResults > 0)) {
      return [];
    }
    k = maxResults < len ? maxResults : len;
  }
  if (len === 1) {
    return [entries[0]!];
  }
  if (k === 1) {
    return selectTopOneRankedSessionFile(entries);
  }
  if (k < len && k <= len >>> 1) {
    return selectTopKRankedSessionFilesHeap(entries, k);
  }
  return selectTopKRankedSessionFilesFull(entries, k);
}

export async function rankSessionFilesByMtime(
  files: string[],
  limit?: number,
): Promise<RankedSessionFile[]> {
  if (files.length === 0 || (limit !== undefined && !(Math.floor(limit) > 0))) {
    return [];
  }
  const ranked = await Promise.all(
    files.map(async (file) => {
      const mtime = await readFileMtime(file);
      return mtime ? { file, mtime } : null;
    }),
  );
  const valid: RankedSessionFile[] = [];
  for (const entry of ranked) {
    if (entry !== null) {
      valid.push(entry);
    }
  }
  return selectTopRankedSessionFiles(valid, limit);
}

export async function listPiLikeImportableSessions(
  sessionsDir: string,
  options: ListImportableSessionsOptions,
  readSession: (input: {
    filePath: string;
    matchesCwd: ((cwd: string) => boolean) | null;
  }) => Promise<ImportableProviderSession | null>,
): Promise<ImportableProviderSession[]> {
  const files = await walkJsonlFiles(sessionsDir);
  const matchesCwd = options.cwd ? createRealpathAwarePathMatcher(options.cwd) : null;
  const limit = options.limit ?? 20;
  const candidateLimit =
    options.scanLimit === undefined && matchesCwd
      ? undefined
      : Math.min(
          options.scanLimit ?? Math.max(limit * IMPORT_CANDIDATE_OVERSCAN, IMPORT_CANDIDATE_MIN),
          500,
        );
  const candidates = await rankSessionFilesByMtime(files, candidateLimit);
  const sessions: ImportableProviderSession[] = [];

  for (const entry of candidates) {
    const session = await readSession({ filePath: entry.file, matchesCwd });
    if (!session) continue;
    sessions.push(session);
    if (sessions.length >= limit) {
      break;
    }
  }

  return sessions.sort(
    (left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime(),
  );
}

export function toImportableProviderSession(
  filePath: string,
  descriptor: {
    cwd: string;
    title: string | null;
    firstUserMessage: string | null;
    lastUserMessage: string | null;
    lastActivityAt: Date;
  },
): ImportableProviderSession {
  return {
    providerHandleId: filePath,
    cwd: descriptor.cwd,
    title: descriptor.title,
    firstPromptPreview: normalizePromptPreview(descriptor.firstUserMessage),
    lastPromptPreview: normalizePromptPreview(
      descriptor.lastUserMessage ?? descriptor.firstUserMessage,
    ),
    lastActivityAt: descriptor.lastActivityAt,
  };
}

export async function readTailSliceFromHandle(
  handle: Awaited<ReturnType<typeof open>>,
  fileSize: number,
  tailBuf: Buffer,
): Promise<Buffer> {
  const tailStart = Math.max(0, fileSize - SESSION_TAIL_BYTES);
  const tailLength = fileSize - tailStart;
  const tailRead = await handle.read(tailBuf, 0, tailLength, tailStart).catch(() => null);
  return tailRead && tailRead.bytesRead > 0
    ? tailBuf.subarray(0, tailRead.bytesRead)
    : EMPTY_BUFFER;
}

export async function readFileMtime(filePath: string): Promise<Date | null> {
  try {
    return (await stat(filePath)).mtime;
  } catch {
    return null;
  }
}

export function parseSessionHeader(firstLine: string): SessionHeader | null {
  const entry = parseJsonRecord(firstLine);
  if (!entry || entry.type !== "session") return null;
  const sessionId = typeof entry.id === "string" ? entry.id : null;
  const cwd = typeof entry.cwd === "string" ? entry.cwd : null;
  if (!sessionId || !cwd) return null;
  const createdAt = parseDate(entry.timestamp);
  return { sessionId, cwd, createdAt };
}

function mightMatchHeadLine(
  lineBuf: Buffer,
  needFirstUserMessage: boolean,
  dialect: SessionDescriptorDialect,
): boolean {
  return (
    Boolean(dialect.matchEscapedLine?.(lineBuf)) ||
    dialect.hasTitleNeedle(lineBuf) ||
    lineBuf.includes(NEEDLE_MODEL_CHANGE) ||
    lineBuf.includes(NEEDLE_THINKING_LEVEL_CHANGE) ||
    lineBuf.includes(NEEDLE_PROVIDER) ||
    (needFirstUserMessage &&
      lineBuf.includes(NEEDLE_VAL_USER) &&
      hasJsonStringField(lineBuf, NEEDLE_KEY_ROLE, NEEDLE_VAL_USER))
  );
}

function applyHeadEntry(
  state: SessionHead,
  entry: Record<string, unknown>,
  dialect: SessionDescriptorDialect,
): boolean {
  state.title = dialect.extractTitle(entry) ?? state.title;
  state.model = dialect.extractModel(entry) ?? state.model;
  state.thinkingOptionId = extractThinkingOptionId(entry) ?? state.thinkingOptionId;

  if (
    !state.firstUserMessage &&
    entry.type === "message" &&
    isRecord(entry.message) &&
    entry.message.role === "user"
  ) {
    state.firstUserMessage = extractMessageText(entry.message.content);
  }

  return Boolean(state.title && state.firstUserMessage && state.model && state.thinkingOptionId);
}

export function parseSessionHeadFromBuffer(
  head: Buffer,
  dialect: SessionDescriptorDialect,
): SessionHead {
  const state: SessionHead = {
    title: null,
    firstUserMessage: null,
    model: null,
    thinkingOptionId: null,
  };
  let lineCount = 0;
  let lineStart = 0;
  const len = head.length;

  while (lineStart < len) {
    const nl = head.indexOf(0x0a, lineStart);
    const end = nl === -1 ? len : nl;
    const lineBuf = extractJsonObjectLine(head, lineStart, end);
    lineStart = nl === -1 ? len : nl + 1;
    lineCount += 1;
    if (!lineBuf) continue;

    if (mightMatchHeadLine(lineBuf, !state.firstUserMessage, dialect)) {
      const entry = parseJsonRecord(lineBuf.toString("utf8").trim());
      if (!entry) continue;
      if (applyHeadEntry(state, entry, dialect)) break;
    }

    if (lineCount >= FULL_SCAN_LINE_LIMIT && state.firstUserMessage) {
      break;
    }
  }

  return state;
}

interface TailScanState extends SessionTail {
  fallbackTimestamp: Date | null;
}

function mightMatchTailLine(
  lineBuf: Buffer,
  state: TailScanState,
  dialect: SessionDescriptorDialect,
): boolean {
  if (dialect.matchEscapedLine?.(lineBuf)) return true;
  if (!state.title && dialect.hasTitleNeedle(lineBuf)) return true;
  if (!state.thinkingOptionId && lineBuf.includes(NEEDLE_THINKING_LEVEL_CHANGE)) return true;
  if (
    !state.model &&
    (lineBuf.includes(NEEDLE_MODEL_CHANGE) || lineBuf.includes(NEEDLE_PROVIDER))
  ) {
    return true;
  }
  if (
    !state.lastActivityAt &&
    lineBuf.includes(NEEDLE_TIMESTAMP) &&
    (!state.fallbackTimestamp || lineBuf.includes(NEEDLE_MESSAGE))
  ) {
    return true;
  }
  return (
    !state.lastUserMessage &&
    lineBuf.includes(NEEDLE_VAL_USER) &&
    hasJsonStringField(lineBuf, NEEDLE_KEY_ROLE, NEEDLE_VAL_USER)
  );
}

function applyTailEntry(
  state: TailScanState,
  entry: Record<string, unknown>,
  dialect: SessionDescriptorDialect,
): boolean {
  state.title ??= dialect.extractTitle(entry);
  if (!state.model) {
    state.model = dialect.extractModel(entry);
  }
  if (!state.thinkingOptionId) {
    state.thinkingOptionId = extractThinkingOptionId(entry);
  }

  const entryTimestamp = !state.lastActivityAt ? parseDate(entry.timestamp) : null;
  if (!state.fallbackTimestamp && entryTimestamp) {
    state.fallbackTimestamp = entryTimestamp;
  }

  if (entry.type === "message") {
    if (!state.lastActivityAt && entryTimestamp) {
      state.lastActivityAt = entryTimestamp;
    }
    if (!state.lastUserMessage && isRecord(entry.message) && entry.message.role === "user") {
      state.lastUserMessage = extractMessageText(entry.message.content);
    }
  }

  return Boolean(
    state.title &&
    state.lastActivityAt &&
    state.lastUserMessage &&
    state.model &&
    state.thinkingOptionId,
  );
}

export function parseSessionTailFromBuffer(
  tail: Buffer,
  dialect: SessionDescriptorDialect,
): SessionTail {
  const state: TailScanState = {
    title: null,
    lastActivityAt: null,
    fallbackTimestamp: null,
    lastUserMessage: null,
    model: null,
    thinkingOptionId: null,
  };

  let lineEnd = tail.length;
  while (lineEnd > 0) {
    const nl = tail.lastIndexOf(0x0a, lineEnd - 1);
    const lineBuf = extractJsonObjectLine(tail, nl === -1 ? 0 : nl + 1, lineEnd);
    lineEnd = nl;

    if (lineBuf && mightMatchTailLine(lineBuf, state, dialect)) {
      const entry = parseJsonRecord(lineBuf.toString("utf8").trim());
      if (entry && applyTailEntry(state, entry, dialect)) {
        break;
      }
    }

    if (nl === -1) break;
  }

  return {
    title: state.title,
    lastActivityAt: state.lastActivityAt ?? state.fallbackTimestamp,
    lastUserMessage: state.lastUserMessage,
    model: state.model,
    thinkingOptionId: state.thinkingOptionId,
  };
}

export function extractBaseModel(entry: Record<string, unknown>): string | null {
  if (entry.type === "model_change") {
    return buildModelId(entry.provider, entry.modelId);
  }

  if (entry.type === "message" && isRecord(entry.message)) {
    return buildModelId(entry.message.provider, entry.message.model);
  }

  return null;
}

function extractThinkingOptionId(entry: Record<string, unknown>): string | null {
  return entry.type === "thinking_level_change" ? readNonEmptyString(entry.thinkingLevel) : null;
}

function buildModelId(provider: unknown, modelId: unknown): string | null {
  const providerName = readNonEmptyString(provider);
  const modelName = readNonEmptyString(modelId);
  if (!providerName || !modelName) {
    return null;
  }
  return `${providerName}/${modelName}`;
}

export function parseJsonRecord(line: string): Record<string, unknown> | null {
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizePromptPreview(text: string | null): string | null {
  const normalized = text?.trim().replace(/\s+/g, " ") ?? "";
  if (!normalized) return null;
  return normalized.length > 160 ? normalized.slice(0, 160) : normalized;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function extractMessageText(content: unknown): string | null {
  if (typeof content === "string") {
    return content.trim() || null;
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const text = content
    .flatMap((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("\n\n")
    .trim();
  return text || null;
}

/* oxlint-disable eslint/complexity */
/**
 * Turbopaseo Binary Wire Protocol v3 (TP3), with backwards-compatible v1 (TP1).
 *
 * Frame layout:
 *   byte 0: 0x54 ('T') magic prefix (disjoint from Paseo binary opcodes 0x01..0x43)
 *   byte 1: flags
 *     bits 0..1: compression (0 = none, 1 = raw deflate, 2 = LZ4; compressed payloads begin with varuint rawLen)
 *     bit 2:     batch (payload begins with varuint message count)
 *     bit 3:     TP3 frame marker (1 for TP3, 0 for TP1)
 *     bit 4:     TP3 rolling stream dictionary (64 KiB history pre-seeded with TP3_STATIC_DICT)
 *     bits 5..7: reserved (0)
 *   bytes 2..: raw or compressed message payload
 */

export const TURBOPASEO_WS_PROTOCOL = "turbopaseo";
export const TURBOPASEO_PROTOCOL_VERSION_V1 = 1;
export const TURBOPASEO_PROTOCOL_VERSION = 3;
export const TP_MAGIC = 0x54;
export const TP_COMP_NONE = 0x00;
export const TP_COMP_DEFLATE_RAW = 0x01;
export const TP_COMP_LZ4 = 0x02;
export const TP_COMP_DEFLATE_DICT = 0x03;
export const TP_COMP_MASK = 0x03;
export const TP_FLAG_BATCH = 0x04;
export const TP_FLAG_V3 = 0x08;
export const TP_FLAG_STREAM_DICT = 0x10;
export const TP_FLAG_STATELESS_INTERN = 0x20;
export const TP_FLAG_ZSTD = 0x40;
export const TP_MIN_COMPRESS_BYTES = 128;
export const TP_LZ4_MAX_BYTES = 65536;
export const TP3_MIN_COMPRESS_BYTES = 1536;
export const TP3_STREAM_LZ4_MIN_BYTES = 320;
export const TP3_STREAM_HIST_MIN_BYTES = 48;
export const TP3_WAN_ZSTD_MIN_BYTES = 2048;
export const TP3_DICT_DEFLATE_MIN_BYTES = 16384;
export const TP3_LZ4_MAX_BYTES = 262144;
export const TP3_STREAM_DICT_WINDOW = 65536;
const TP3_STREAM_DECODER_CAP = 2 * TP3_STREAM_DICT_WINDOW;
export const TP_MAX_FRAME_BYTES = 32 * 1024 * 1024;

/**
 * Shared preset dictionary pre-seeded at the start of every TP3 rolling LZ4 history window.
 * Byte-for-byte identical in TypeScript and Rust codecs.
 */
export const TP3_STATIC_DICT_STR =
  "https://github.com/pull/main/feature/origin/worktree/workspace/project/session/" +
  "claude-opus-4-6claude-sonnet-4-6gpt-5.4codex-miniantigravityopencode" +
  "assistant_messageuser_messagereasoningtool_callpermission_requestedpermission_resolved" +
  "runningidlewaitingcompletedfailedpendingarchivedcancelledaborted" +
  "MERGEABLECONFLICTINGUNKNOWNAPPROVEDCHANGES_REQUESTEDSUCCESSFAILURE" +
  "Default permissionsPlan modeFull accesscontextWindowUsedTokenscontextWindowMaxTokens" +
  "src/lib.rssrc/main.rssrc/index.tspackage.jsonCargo.tomlCargo.lockREADME.md" +
  "pub fn impl struct enum trait match Result Option Vec String Arc Box async await" +
  "export function interface const return import from type Record unknown Uint8Array" +
  "diff --git a/ b/index --- a/+++ b/@@ -+,+ @@\r\n\x1b[0m\x1b[32m\x1b[31m\x1b[33m\x1b[1m" +
  "test result: ok. passed; 0 failed; cargo test bun test tsc --noEmit git status";

export const TP3_STATIC_DICT: Uint8Array = (() => {
  const b = new Uint8Array(TP3_STATIC_DICT_STR.length);
  for (let i = 0; i < TP3_STATIC_DICT_STR.length; i++) {
    b[i] = TP3_STATIC_DICT_STR.charCodeAt(i) & 0xff;
  }
  return b;
})();

const TP3_ZSTD_DICT_B64 =
  "N6Qw7AEzUFQbEOCSDv////97NozJ9F9NQvYmRErC0SXD5dcCMzAwMBgoDAYbrzo22zZEgAABAoIMYCwIIAgyCAgICAgICAgICAgICCAICAgIhIYGhEAgEAgNAsTyPImIiDx0F0MQBEFEBEEQBEEQBCGEEEIIIYSIiMgDAQAAAAQAAAAIAAAAb24iOmZhbHNlLCJ1cGRhdGVkQXQiOiIyMDI2LTEyLTI5VDAwOjAwOjAwLjAwMFoifX19fQobWzMybXRlc3QgcmVzdWx0OiBvay4bWzBtIDY1IHBhc3NlZDsgMCBmYWlsZWQ7IGNhcmdvIHRlc3QgLS1wcm9maWxlIGJlbmNoLWZhc3QgLS1sb2NrZWQ7IGJ1biB0ZXN0OyB0c2MgLS1ub0VtaXQ7IGdpdCBzdGF0dXMgIzMxZGlmZiAtLWdpdCBhL25hdGl2ZS90cHVpL3NyYy9kYWVtb25fc29ja2V0LnJzIGIvbmF0aXZlL3RwdWkvc3JjL2RhZW1vbl9zb2NrZXQucnMKLS0tIGEvbmF0aXZlL3RwdWkvc3JjL2RhZW1vbl9zb2NrZXQucnMKKysrIGIvbmF0aXZlL3RwdWkvc3JjL2RhZW1vbl9zb2NrZXQucnMKQEAgLTEwLDYgKzEwLDggQEAKIHVzZSBzdGQ6OnN5bmM6OkFyYzsKK3VzZSB0b2tpbzo6aW86OnVuaXg6OkFzeW5jRmQ7Cgp7InR5cGUiOiJ0b29sX2NhbGwiLCJjYWxsSWR5cGUiOiJhZ2VudC5xdWV1ZS51cGRhdGUiLCJwYXlsb2FkIjp7ImFnZW50SWQiOiJhZ18wMSIsIml0ZW1zIjpbeyJpZCI6InFfMSIsInRleHQiOiJydW4gdmVyaWZpY2F0aW9uIHRlc3RzIn1dfX0KeyJ0eXBlIjoic2Vzc2lvbiIsIm1lc3NhZ2UiOnsidHlwZSI6ImFnZW50X3VwZGF0ZSIsInBheWxvYWQiOnsia2luZCI6InVwc2VydCIsImFnZW50Ijp7ImlkIjoiYWdfMDEiLCJwcm92aWRlciI6ImNsYXVkZSIsIm1vZGVsIjoiY2xhdWRlLW9wdXMtNC02Iiwic3RhdHVzIjoicnVubmluZyIsIndhaXRpbmdPbiI6MCwiY3VycmVudE1vZGVJZCI6ImRlZmF1bHQiLCJyZXF1aXJlc0F0dGVudGlvbiI6ZmFsc2UsInVwZGF0ZWRBdCI6IjIwMjYtMTItMjlUMDA6MDA6MDAuMDAwWiJ9fX19ICMxOGV4cG9ydCBmdW5jdGlvbiBlbmNvZGVPdXRib3VuZChtZXNzYWdlOiB1bmtub3duKTogVWludDhBcnJheSB7IGNvbnN0IHBheWxvYWQgPSBtZXNzYWdlIGFzIFJlY29yZDxzdHJpbmcsIHVua25vd24+OyByZXR1cm4gbmV3IFVpbnQ4QXJyYXkoMCk7IH0KeyJ0eXBoLWZhc3QgLS1sb2NrZWQ7IGJ1biB0ZXN0OyB0c2MgLS1ub0VtaXQ7IGdpdCBzdGF0dXMgIzExeyJ0eXBlIjoicmVhc29uaW5nIiwidGV4dCI6IkNoZWNraW5nIG5hdGl2ZS90cHVpL3NyYy90dXJib3Bhc2VvLnJzIGFuZCBwYWNrYWdlcy9wcm90b2NvbC9zcmMvdHVyYm9wYXNlby50cyBmb3IgZnJhbWUgZmxhZ3MgYW5kIGludGVybiBzbG90cy4ifQp7InR5cGUiOiJzZXNzaW9uIiwibWVzc2FnZSI6eyJ0eXBlIjoiYWdlbnRfc3RyZWFtIiwicGF5bG9hZCI6eyJhZ2VudElkIjoiYWdfMDEiLCJldmVudCI6eyJ0eXBlIjoidGltZWxpbmUiLCJwcm92aWRlciI6ImNsYXVkZSIsIml0ZW0iOnsidHlwZSI6ImFzc2lzdGFudF9tZXNzYWdlIiwidGV4dCI6InB1YiBmbiBkZWNvZGVfdHBfZnJhbWUoJm11dCBzZWxmLCBmcmFtZTogJlt1OF0pIC0+IFJlc3VsdDwoKSwgJnN0cj4ifX19fX0gIzd7InR5cGUiOiJ0b29sX2NhbGwiLCJjYWxsSWQiOiJjYWxsXzAxIiwibmFtZSI6InJlYWRfZmlsZSIsInN0YXR1cyI6ImNvbXBsZXRlZCIsImRldGFpbCI6eyJ0eXAiOiJmcy5maWxlLnVwZGF0ZSIsInBheWxvYWQiOnsic3Vic2NyaXB0aW9uSWQiOiJzdWJfMSIsInZlcnNpb24iOnsic3RhdHVzIjoicmVhZHkiLCJjd2QiOiIvaG9tZS91c2VyL3Byb2plY3QiLCJwYXRoIjoic3JjL21haW4ucnMiLCJzaXplIjo0MDk2LCJtb2RpZmllZEF0IjoiMjAyNi0xMi0yOVQwMDowMDowMC4wMDBaIiwia2luZCI6InRleHQifX19CnsidHlwZSI6InNlc3Npb24iLCJtZXNzYWdlIjp7InR5cGUiOiJ3b3Jrc3BhY2VfdXBkYXRlIiwicGF5bG9hZCI6eyJraW5kIjoidXBzZXJ0Iiwid29ya3NwYWNlIjp7ImlkIjoid3NfMDEiLCJuYW1lIjoibWFpbiIsImJyYW5jaCI6Im1haW4iLCJzdGF0dXMiOiJydW5uaW5nIiwiZ2l0UnVudGltZSI6eyJhaGVhZCI6MSwiYmVoaW5kIjowLCJkaXJ0eSI6dHI=";

/** Formatted 2 KiB RFC 8878 Zstd dictionary (dictID 0x54503301) shared with Rust `tp3_zstd.dict`. */
export const TP3_ZSTD_DICT: Uint8Array = (() => {
  if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
    const b = Buffer.from(TP3_ZSTD_DICT_B64, "base64");
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }
  const bin = atob(TP3_ZSTD_DICT_B64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
})();

/** Rolling 64 KiB LZ4 stream encoder interface (pure JS or native N-API). */
export interface TpNativeLz4StreamEncoder {
  compressAndAdvance(src: Uint8Array, srcStart: number, srcLen: number): Uint8Array;
  recordUncompressed(src: Uint8Array, srcStart: number, srcLen: number): void;
}

/** Rolling 64 KiB LZ4 stream decoder interface (pure JS or native N-API). */
export interface TpNativeLz4StreamDecoder {
  decompressAndAdvance(src: Uint8Array, expectedLen: number): Uint8Array;
  appendHistory(data: Uint8Array): void;
}

/** Optional native (N-API / Porffor AOT) LZ4 accelerator hook for TP3 frames. */
export interface TpNativeLz4Codec {
  compressBlock(src: Uint8Array): Uint8Array;
  decompressBlock(src: Uint8Array, expectedLen: number): Uint8Array;
  createStreamEncoder?(dict: Uint8Array): TpNativeLz4StreamEncoder;
  createStreamDecoder?(dict: Uint8Array): TpNativeLz4StreamDecoder;
  encodeTerminalFrame?(slot: number, payload: Uint8Array): Uint8Array | null;
}

/** Bitmask constants for push-based agent snapshot dirty hints (matches AGENT_UPSERT bit positions). */
export const TP3_AGENT_DIRTY = {
  PROVIDER: 1 << 0,
  CWD: 1 << 1,
  WORKSPACE_ID: 1 << 2,
  MODEL: 1 << 3,
  THINKING: 1 << 4,
  EFFECTIVE_THINKING: 1 << 5,
  CREATED_AT: 1 << 6,
  UPDATED_AT: 1 << 7,
  LAST_USER_MSG_AT: 1 << 8,
  STATUS: 1 << 9,
  BACKGROUND_WORK: 1 << 10,
  WAITING_ON: 1 << 11,
  CURRENT_MODE: 1 << 12,
  AVAILABLE_MODES: 1 << 13,
  PENDING_PERMISSIONS: 1 << 14,
  PERSISTENCE: 1 << 15,
  RUNTIME_INFO: 1 << 16,
  LAST_USAGE: 1 << 17,
  LAST_ERROR: 1 << 18,
  TITLE: 1 << 19,
  LABELS: 1 << 20,
  REQUIRES_ATTENTION: 1 << 21,
  ATTENTION_REASON: 1 << 22,
  ARCHIVED_AT: 1 << 23,
  BACKGROUND: 1 << 24,
  METADATA: 1 << 25,
  SESSION_METRICS: 1 << 26,
} as const;

/** Bitmask constants for push-based workspace snapshot dirty hints (matches WORKSPACE_UPSERT bit positions). */
export const TP3_WS_DIRTY = {
  STATUS: 1 << 14,
  ACTIVITY_AT: 1 << 15,
  UPDATED_AT: 1 << 17,
  DIFF_STAT: 1 << 19,
  GIT_RUNTIME: 1 << 21,
  GITHUB_RUNTIME: 1 << 23,
} as const;

/** Compute an exact `TP3_AGENT_DIRTY` bitmask of fields changed between `prev` and `next`. */
export function computeAgentDirtyMask(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): number {
  let mask = 0;
  if (next.provider !== prev.provider) mask |= TP3_AGENT_DIRTY.PROVIDER;
  if (next.cwd !== prev.cwd) mask |= TP3_AGENT_DIRTY.CWD;
  if (next.workspaceId !== prev.workspaceId) mask |= TP3_AGENT_DIRTY.WORKSPACE_ID;
  if (next.model !== prev.model) mask |= TP3_AGENT_DIRTY.MODEL;
  if (next.thinkingOptionId !== prev.thinkingOptionId) mask |= TP3_AGENT_DIRTY.THINKING;
  if (next.effectiveThinkingOptionId !== prev.effectiveThinkingOptionId) {
    mask |= TP3_AGENT_DIRTY.EFFECTIVE_THINKING;
  }
  if (next.createdAt !== prev.createdAt) mask |= TP3_AGENT_DIRTY.CREATED_AT;
  if (next.updatedAt !== prev.updatedAt) mask |= TP3_AGENT_DIRTY.UPDATED_AT;
  if (next.lastUserMessageAt !== prev.lastUserMessageAt) mask |= TP3_AGENT_DIRTY.LAST_USER_MSG_AT;
  if (next.status !== prev.status) mask |= TP3_AGENT_DIRTY.STATUS;
  if (next.backgroundWork !== prev.backgroundWork) mask |= TP3_AGENT_DIRTY.BACKGROUND_WORK;
  if (next.waitingOn !== prev.waitingOn) mask |= TP3_AGENT_DIRTY.WAITING_ON;
  if (next.currentModeId !== prev.currentModeId) mask |= TP3_AGENT_DIRTY.CURRENT_MODE;
  if (next.availableModes !== prev.availableModes) mask |= TP3_AGENT_DIRTY.AVAILABLE_MODES;
  if (next.pendingPermissions !== prev.pendingPermissions) {
    mask |= TP3_AGENT_DIRTY.PENDING_PERMISSIONS;
  }
  if (next.persistence !== prev.persistence) mask |= TP3_AGENT_DIRTY.PERSISTENCE;
  if (next.runtimeInfo !== prev.runtimeInfo) mask |= TP3_AGENT_DIRTY.RUNTIME_INFO;
  if (next.lastUsage !== prev.lastUsage) mask |= TP3_AGENT_DIRTY.LAST_USAGE;
  if (next.lastError !== prev.lastError) mask |= TP3_AGENT_DIRTY.LAST_ERROR;
  if (next.title !== prev.title) mask |= TP3_AGENT_DIRTY.TITLE;
  if (next.labels !== prev.labels) mask |= TP3_AGENT_DIRTY.LABELS;
  if (next.requiresAttention !== prev.requiresAttention) mask |= TP3_AGENT_DIRTY.REQUIRES_ATTENTION;
  if (next.attentionReason !== prev.attentionReason) mask |= TP3_AGENT_DIRTY.ATTENTION_REASON;
  if (next.archivedAt !== prev.archivedAt) mask |= TP3_AGENT_DIRTY.ARCHIVED_AT;
  if (next.background !== prev.background) mask |= TP3_AGENT_DIRTY.BACKGROUND;
  if (next.metadata !== prev.metadata) mask |= TP3_AGENT_DIRTY.METADATA;
  if (next.sessionMetrics !== prev.sessionMetrics) mask |= TP3_AGENT_DIRTY.SESSION_METRICS;
  return mask;
}

/**
 * Return a shallow clone of `next` carrying a non-enumerable `__tpDirtyMask` when `prev` is known.
 * Non-enumerable storage preserves `JSON.stringify`, `Object.keys`, and deep-equality semantics.
 */
export function stampAgentDirtyMask<T extends object>(prev: T | undefined, next: T): T {
  if (!prev) return next;
  const mask = computeAgentDirtyMask(
    prev as unknown as Record<string, unknown>,
    next as unknown as Record<string, unknown>,
  );
  const stamped = { ...next };
  Object.defineProperty(stamped, "__tpDirtyMask", {
    value: mask,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return stamped;
}

/**
 * Compute a `TP3_WS_DIRTY` bitmask when only hot workspace fields changed.
 * Returns `undefined` if any cold field changed so the encoder runs its full 24-field diff.
 */
export function computeWorkspaceDirtyMask(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): number | undefined {
  if (
    next.projectId !== prev.projectId ||
    next.projectDisplayName !== prev.projectDisplayName ||
    next.projectCustomName !== prev.projectCustomName ||
    next.projectRootPath !== prev.projectRootPath ||
    next.workspaceDirectory !== prev.workspaceDirectory ||
    next.worktreeSlug !== prev.worktreeSlug ||
    next.projectKind !== prev.projectKind ||
    next.workspaceKind !== prev.workspaceKind ||
    next.name !== prev.name ||
    next.title !== prev.title ||
    next.branch !== prev.branch ||
    next.pinnedAt !== prev.pinnedAt ||
    next.background !== prev.background ||
    next.archivingAt !== prev.archivingAt ||
    next.createdAt !== prev.createdAt ||
    next.lastUserMessageAt !== prev.lastUserMessageAt ||
    next.project !== prev.project ||
    next.forge !== prev.forge
  ) {
    return undefined;
  }
  let mask = 0;
  if (next.status !== prev.status) mask |= TP3_WS_DIRTY.STATUS;
  if (next.activityAt !== prev.activityAt) mask |= TP3_WS_DIRTY.ACTIVITY_AT;
  if (next.updatedAt !== prev.updatedAt) mask |= TP3_WS_DIRTY.UPDATED_AT;
  if (next.diffStat !== prev.diffStat) mask |= TP3_WS_DIRTY.DIFF_STAT;
  if (next.gitRuntime !== prev.gitRuntime) mask |= TP3_WS_DIRTY.GIT_RUNTIME;
  if (next.githubRuntime !== prev.githubRuntime) mask |= TP3_WS_DIRTY.GITHUB_RUNTIME;
  return mask;
}

/** Attach non-enumerable `__tpDirtyMask` onto a shallow clone when only hot workspace fields changed. */
export function stampWorkspaceDirtyMask<T extends object>(prev: T | null | undefined, next: T): T {
  if (!prev) return next;
  const mask = computeWorkspaceDirtyMask(
    prev as unknown as Record<string, unknown>,
    next as unknown as Record<string, unknown>,
  );
  if (mask === undefined) return next;
  const stamped = { ...next };
  Object.defineProperty(stamped, "__tpDirtyMask", {
    value: mask,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return stamped;
}

export function negotiateTurbopaseoVersion(
  requested: unknown,
  requestedVersion?: unknown,
): 0 | 1 | 3 {
  if (
    typeof requestedVersion === "number" &&
    Number.isInteger(requestedVersion) &&
    requestedVersion > 0
  ) {
    return requestedVersion >= TURBOPASEO_PROTOCOL_VERSION ? 3 : 1;
  }
  if (typeof requested !== "number" || !Number.isInteger(requested) || requested <= 0) {
    return 0;
  }
  return requested >= TURBOPASEO_PROTOCOL_VERSION ? 3 : 1;
}

export const TP_S2C = {
  PONG: 0x02,
  AGENT_STREAM_TEXT: 0x03,
  AGENT_STREAM_ITEM: 0x04,
  AGENT_UPSERT: 0x05,
  AGENT_REMOVE: 0x06,
  WORKSPACE_UPSERT: 0x07,
  WORKSPACE_REMOVE: 0x08,
  FETCH_AGENTS_RESP: 0x09,
  FETCH_WORKSPACES_RESP: 0x0a,
  FETCH_TIMELINE_RESP: 0x0b,
  FILE_EXPLORER_RESP: 0x0c,
  PROJECTS_LIST: 0x0d,
  SEND_MSG_RESP: 0x0e,
  SUBSCRIPTION_RESP: 0x0f,
  TIMELINE_INVALIDATE: 0x10,
  RPC_ERROR: 0x11,
  BACKGROUND_WORK: 0x12,
  GENERIC_SESSION: 0x1e,
  GENERIC_TOP: 0x1f,
  // TP3 hot-path opcodes
  AGENT_STREAM_RUN: 0x20,
  AGENT_FAST_DELTA: 0x21,
  WORKSPACE_FAST_DELTA: 0x22,
  TERMINAL_OUTPUT: 0x23,
  RAW_BINARY: 0x24,
  TURN_COMPLETED: 0x25,
  JOURNAL_SYNC: 0x26,
  DIFF_CHUNK: 0x27,
  QUEUE_UPDATE: 0x28,
  FS_FILE_UPDATE: 0x29,
} as const;

export const TP_C2S = {
  PING: 0x02,
  HEARTBEAT: 0x03,
  SEND_MESSAGE: 0x04,
  FETCH_TIMELINE: 0x05,
  SUBSCRIBE_TIMELINE: 0x06,
  FETCH_AGENTS: 0x07,
  FETCH_WORKSPACES: 0x08,
  SIMPLE_REQ: 0x09,
  RELEASE_SUB: 0x0a,
  SET_EVENT_SUBS: 0x0b,
  FILE_EXPLORER: 0x0c,
  AGENT_ACTION: 0x0d,
  TERMINAL_INPUT: 0x0e,
  GENERIC: 0x1e,
  // TP3 hot-path opcodes
  PING_HEARTBEAT: 0x20,
  TERMINAL_RESIZE: 0x21,
  SET_AGENT_OPT: 0x22,
  WORKSPACE_ACTION: 0x23,
} as const;

export const COMPACT_STATUS: readonly string[] = [
  "idle",
  "running",
  "waiting",
  "done",
  "error",
  "completed",
  "pending",
  "failed",
  "in_progress",
  "active",
  "initializing",
  "closed",
  "needs_input",
  "attention",
];

const COMPACT_STATUS_MAP = new Map<string, number>();
for (let i = 0; i < COMPACT_STATUS.length; i++) {
  COMPACT_STATUS_MAP.set(COMPACT_STATUS[i]!, i);
}

const MAX_ENTITY_SLOTS = 65535;
const TP3_AGENT_FAST_DELTA_MASK =
  (1 << 7) | (1 << 9) | (1 << 11) | (1 << 17) | (1 << 21) | (1 << 26);
const TP3_WS_FAST_DELTA_MASK = (1 << 14) | (1 << 15) | (1 << 17) | (1 << 19);

export const TP_RELAY_CTRL = {
  SYNC: 0x01,
  CONNECTED: 0x02,
  DISCONNECTED: 0x03,
  PING: 0x04,
  PONG: 0x05,
} as const;

export type RelayControlMessage =
  | { type: "sync"; connectionIds: string[] }
  | { type: "connected"; connectionId: string }
  | { type: "disconnected"; connectionId: string }
  | { type: "ping" }
  | { type: "pong"; ts?: number };

export interface TpDeflateCodec {
  deflate(input: Uint8Array, level: number): Uint8Array;
  inflate(input: Uint8Array, maxOutputBytes: number): Uint8Array;
  deflateDict?(input: Uint8Array, level: number, dict: Uint8Array): Uint8Array;
  inflateDict?(input: Uint8Array, maxOutputBytes: number, dict: Uint8Array): Uint8Array;
  zstdCompress?(input: Uint8Array, level?: number): Uint8Array;
  zstdDecompress?(input: Uint8Array, maxOutputBytes: number): Uint8Array;
  zstdCompressDict?(input: Uint8Array, level: number, dict: Uint8Array): Uint8Array;
  zstdDecompressDict?(input: Uint8Array, maxOutputBytes: number, dict: Uint8Array): Uint8Array;
}

export class TurbopaseoProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurbopaseoProtocolError";
  }
}

export const STATIC_INTERN: readonly string[] = [
  // 0..7 providers
  "claude",
  "codex",
  "opencode",
  "cursor",
  "pi",
  "gemini",
  "copilot",
  "unknown",
  // 8..19 statuses
  "idle",
  "running",
  "waiting",
  "done",
  "error",
  "completed",
  "pending",
  "failed",
  "in_progress",
  "active",
  "initializing",
  "closed",
  // 20..29 kinds & directions
  "worktree",
  "local",
  "git",
  "file",
  "directory",
  "upsert",
  "remove",
  "tail",
  "before",
  "after",
  // 30..45 tool names
  "Bash",
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "Task",
  "TodoWrite",
  "Agent",
  "MultiEdit",
  "NotebookEdit",
  "LS",
  "KillShell",
  "BashOutput",
  // 46..57 detail & timeline kinds
  "shell",
  "read",
  "edit",
  "write",
  "search",
  "work",
  "user_message",
  "assistant_message",
  "reasoning",
  "tool_call",
  "notification",
  "compaction",
  // 58..71 protocol & forge terms
  "provider_switch",
  "plugin",
  "todo",
  "timeline",
  "queue",
  "steer",
  "canonical",
  "open",
  "merged",
  "github",
  "gitlab",
  "gitea",
  "SUCCESS",
  "FAILURE",
  // 72..87 checks, permissions, logs, common keys
  "PENDING",
  "APPROVED",
  "CHANGES_REQUESTED",
  "MERGEABLE",
  "CONFLICTING",
  "permission_requested",
  "permission_resolved",
  "allow",
  "deny",
  "allow_once",
  "allow_always",
  "info",
  "warn",
  "type",
  "id",
  "status",
  // 88..95 common keys
  "name",
  "path",
  "cwd",
  "text",
  "error",
  "message",
  "requestId",
  "subscriptionId",
];

const INTERN_DYNAMIC_START = 128;
const INTERN_TABLE_SIZE = 4096;
const INTERN_MIN_BYTES = 2;
const INTERN_MAX_BYTES = 256;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

// Reusable DataView scratch for f64 LE
const F64_BUF = new ArrayBuffer(8);
const F64_VIEW = new DataView(F64_BUF);
const F64_BYTES = new Uint8Array(F64_BUF);

const SIMPLE_REQ_TYPES = [
  "project.list.request",
  "get_providers_snapshot_request",
  "daemon.get_status.request",
  "get_daemon_config_request",
  "plugin.list.request",
  "plugin.catalog.get.request",
  "schedule/list",
] as const;

const AGENT_ACTION_TYPES = [
  "clear_agent_attention",
  "cancel_agent_request",
  "archive_agent_request",
  "delete_agent_request",
  "refresh_agent_request",
] as const;

const SUB_RESP_TYPES = [
  "agent.timeline.set_subscription.response",
  "session.events.set_subscription.response",
  "browser.host.register.response",
] as const;

const EVENT_SUB_STATIC_MAP = new Map<string, number>();
const STATIC_INTERN_MAP = new Map<string, number>();
for (let i = 0; i < STATIC_INTERN.length; i++) {
  const s = STATIC_INTERN[i]!;
  if (!STATIC_INTERN_MAP.has(s)) STATIC_INTERN_MAP.set(s, i);
}
void EVENT_SUB_STATIC_MAP;

const HAS_NODE_BUFFER =
  typeof Buffer === "function" &&
  typeof Buffer.allocUnsafe === "function" &&
  typeof Buffer.prototype.write === "function";

function allocBuf(size: number): Uint8Array {
  return HAS_NODE_BUFFER ? Buffer.allocUnsafe(size) : new Uint8Array(size);
}

// Pooled slab allocator for small outbound frames (cuts per-frame TypedArray allocation)
const OUT_SLAB_SIZE = 65536;
let OUT_SLAB: Uint8Array = allocBuf(OUT_SLAB_SIZE);
let OUT_SLAB_POS = 0;

function allocFrameBuf(len: number): Uint8Array {
  if (len <= 8192) {
    if (OUT_SLAB_POS + len > OUT_SLAB_SIZE) {
      OUT_SLAB = allocBuf(OUT_SLAB_SIZE);
      OUT_SLAB_POS = 0;
    }
    const view = OUT_SLAB.subarray(OUT_SLAB_POS, OUT_SLAB_POS + len);
    OUT_SLAB_POS += len;
    return view;
  }
  return allocBuf(len);
}

// ---------------------------------------------------------------------------
// Low-level ByteWriter & ByteReader
// ---------------------------------------------------------------------------

class ByteWriter {
  buf: Uint8Array;
  pos = 0;

  constructor(initialCapacity = 4096) {
    this.buf = allocBuf(initialCapacity);
  }

  reset(): void {
    this.pos = 0;
  }

  ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let next = this.buf.byteLength * 2;
    while (next < needed) next *= 2;
    const grown = allocBuf(next);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
  }

  u8(v: number): void {
    if (this.pos >= this.buf.byteLength) this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  varuint(v: number): void {
    if (v < 0 || !Number.isFinite(v)) v = 0;
    if (v < 0x80) {
      if (this.pos >= this.buf.byteLength) this.ensure(1);
      this.buf[this.pos++] = v;
      return;
    }
    this.ensure(10);
    if (v <= 0xffff_ffff) {
      let n = v >>> 0;
      while (n >= 0x80) {
        this.buf[this.pos++] = (n & 0x7f) | 0x80;
        n >>>= 7;
      }
      this.buf[this.pos++] = n;
      return;
    }
    let big = Math.floor(v);
    while (big >= 0x80) {
      this.buf[this.pos++] = (big % 128) | 0x80;
      big = Math.floor(big / 128);
    }
    this.buf[this.pos++] = big;
  }

  varsint(v: number): void {
    const n = Math.trunc(v);
    if (n >= -64 && n <= 63) {
      const zz = n >= 0 ? n * 2 : -n * 2 - 1;
      if (this.pos >= this.buf.byteLength) this.ensure(1);
      this.buf[this.pos++] = zz;
      return;
    }
    const zz = n >= 0 ? n * 2 : -n * 2 - 1;
    this.varuint(zz);
  }

  f64(v: number): void {
    this.ensure(8);
    F64_VIEW.setFloat64(0, v, true);
    this.buf.set(F64_BYTES, this.pos);
    this.pos += 8;
  }

  bytes(data: Uint8Array): void {
    const len = data.byteLength;
    this.ensure(len);
    this.buf.set(data, this.pos);
    this.pos += len;
  }

  rawStr(s: string): void {
    const len = s.length;
    if (len === 0) {
      this.u8(0);
      return;
    }
    if (len < 128) {
      this.ensure(1 + len);
      const start = this.pos;
      const b = this.buf;
      let ascii = true;
      let out = start + 1;
      for (let i = 0; i < len; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0x80) {
          ascii = false;
          break;
        }
        b[out++] = c;
      }
      if (ascii) {
        b[start] = len;
        this.pos = out;
        return;
      }
    } else if (len <= 512) {
      this.ensure(2 + len);
      const start = this.pos;
      const b = this.buf;
      let ascii = true;
      let out = start + 2;
      for (let i = 0; i < len; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0x80) {
          ascii = false;
          break;
        }
        b[out++] = c;
      }
      if (ascii) {
        b[start] = (len & 0x7f) | 0x80;
        b[start + 1] = len >>> 7;
        this.pos = out;
        return;
      }
    }
    if (HAS_NODE_BUFFER) {
      const byteLen = Buffer.byteLength(s, "utf8");
      this.varuint(byteLen);
      this.ensure(byteLen);
      (this.buf as Buffer).write(s, this.pos, byteLen, "utf8");
      this.pos += byteLen;
      return;
    }
    const maxBytes = len * 3;
    this.ensure(5 + maxBytes);
    if (typeof TEXT_ENCODER.encodeInto === "function") {
      const tmpStart = this.pos + 5;
      const { written } = TEXT_ENCODER.encodeInto(s, this.buf.subarray(tmpStart));
      this.varuint(written);
      // A 5-byte length prefix already ends where the text was encoded.
      if (written < 0x1000_0000) {
        this.buf.copyWithin(this.pos, tmpStart, tmpStart + written);
      }
      this.pos += written;
      return;
    }
    const encoded = TEXT_ENCODER.encode(s);
    this.varuint(encoded.byteLength);
    this.bytes(encoded);
  }

  /** Write UTF-8 bytes of `s` and return byte length written. */
  writeUtf8Tagged(s: string, shiftTag: number): number {
    const len = s.length;
    if (len < 64) {
      this.ensure(1 + len);
      const start = this.pos;
      const b = this.buf;
      let ascii = true;
      let out = start + 1;
      for (let i = 0; i < len; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0x80) {
          ascii = false;
          break;
        }
        b[out++] = c;
      }
      if (ascii) {
        b[start] = (len << 1) | shiftTag;
        this.pos = out;
        return len;
      }
    }
    if (HAS_NODE_BUFFER) {
      const byteLen = Buffer.byteLength(s, "utf8");
      this.varuint((byteLen << 1) | shiftTag);
      this.ensure(byteLen);
      (this.buf as Buffer).write(s, this.pos, byteLen, "utf8");
      this.pos += byteLen;
      return byteLen;
    }
    const encoded = TEXT_ENCODER.encode(s);
    this.varuint((encoded.byteLength << 1) | shiftTag);
    this.bytes(encoded);
    return encoded.byteLength;
  }

  sliceCopy(): Uint8Array {
    const out = allocFrameBuf(this.pos);
    if (HAS_NODE_BUFFER && Buffer.isBuffer(this.buf) && Buffer.isBuffer(out)) {
      this.buf.copy(out, 0, 0, this.pos);
    } else {
      out.set(this.buf.subarray(0, this.pos));
    }
    return out;
  }

  view(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

// Generation-stamped LZ4 hash table (zero 16 KiB .fill() per frame!)
const LZ4_HASH_BITS = 12;
const LZ4_HASH_SIZE = 1 << LZ4_HASH_BITS;
const LZ4_HASH_TABLE = new Uint32Array(LZ4_HASH_SIZE);
let LZ4_GEN = 0;
let LZ4_OUT_BUF = allocBuf(262144 + 2048);

/** Copies `src[start, end)` to `out` at `op` and returns the next write position. */
function copyLz4Literals(
  out: Uint8Array,
  op: number,
  src: Uint8Array,
  start: number,
  end: number,
): number {
  const len = end - start;
  if (len <= 32) {
    for (let i = start; i < end; i++) out[op++] = src[i]!;
    return op;
  }
  if (HAS_NODE_BUFFER && Buffer.isBuffer(src) && Buffer.isBuffer(out)) {
    src.copy(out, op, start, end);
  } else {
    out.set(src.subarray(start, end), op);
  }
  return op + len;
}

function lz4CompressBlock(src: Uint8Array): Uint8Array {
  const srcLen = src.byteLength;
  const maxOut = srcLen + (srcLen >>> 8) + 16;
  if (LZ4_OUT_BUF.byteLength < maxOut) {
    LZ4_OUT_BUF = allocBuf(maxOut);
  }
  const out = LZ4_OUT_BUF;
  // Use generation-stamped table for inputs <= 256 KiB (18-bit offset + 14-bit gen)
  const useGen = srcLen <= 0x3ffff;
  let genMask = 0;
  if (useGen) {
    LZ4_GEN = (LZ4_GEN + 1) & 0x3fff;
    if (LZ4_GEN === 0) {
      LZ4_HASH_TABLE.fill(0);
      LZ4_GEN = 1;
    }
    genMask = (LZ4_GEN << 18) >>> 0;
  } else {
    LZ4_HASH_TABLE.fill(0);
  }
  let ip = 0;
  let anchor = 0;
  let op = 0;
  const mflimit = srcLen - 12;
  const matchlimit = srcLen - 5;

  while (ip < mflimit) {
    const v = src[ip]! | (src[ip + 1]! << 8) | (src[ip + 2]! << 16) | (src[ip + 3]! << 24);
    const h = (Math.imul(v, 2654435761) >>> (32 - LZ4_HASH_BITS)) & (LZ4_HASH_SIZE - 1);
    const entry = LZ4_HASH_TABLE[h]!;
    let ref = -1;
    if (useGen) {
      LZ4_HASH_TABLE[h] = (genMask | ip) >>> 0;
      if ((entry & 0xfffc_0000) >>> 0 === genMask) {
        ref = entry & 0x3ffff;
      }
    } else {
      LZ4_HASH_TABLE[h] = (ip + 1) >>> 0;
      if (entry !== 0) ref = entry - 1;
    }
    if (
      ref !== -1 &&
      ip - ref < 65535 &&
      src[ref] === src[ip] &&
      src[ref + 1] === src[ip + 1] &&
      src[ref + 2] === src[ip + 2] &&
      src[ref + 3] === src[ip + 3]
    ) {
      let mLen = 4;
      while (ip + mLen < matchlimit && src[ref + mLen] === src[ip + mLen]) mLen++;
      const litLen = ip - anchor;
      const offset = ip - ref;
      const tokenPos = op++;
      let tok = (litLen >= 15 ? 15 : litLen) << 4;
      if (litLen >= 15) {
        let rem = litLen - 15;
        while (rem >= 255) {
          out[op++] = 255;
          rem -= 255;
        }
        out[op++] = rem;
      }
      if (litLen > 0) op = copyLz4Literals(out, op, src, anchor, ip);
      out[op++] = offset & 0xff;
      out[op++] = (offset >>> 8) & 0xff;
      const ml = mLen - 4;
      tok |= ml >= 15 ? 15 : ml;
      out[tokenPos] = tok;
      if (ml >= 15) {
        let rem = ml - 15;
        while (rem >= 255) {
          out[op++] = 255;
          rem -= 255;
        }
        out[op++] = rem;
      }
      ip += mLen;
      anchor = ip;
    } else {
      ip += 1 + ((ip - anchor) >>> 6);
    }
  }
  const litLen = srcLen - anchor;
  out[op++] = (litLen >= 15 ? 15 : litLen) << 4;
  if (litLen >= 15) {
    let rem = litLen - 15;
    while (rem >= 255) {
      out[op++] = 255;
      rem -= 255;
    }
    out[op++] = rem;
  }
  if (litLen > 0) {
    if (litLen <= 32) {
      for (let i = anchor; i < srcLen; i++) out[op++] = src[i]!;
    } else if (HAS_NODE_BUFFER && Buffer.isBuffer(src) && Buffer.isBuffer(out)) {
      src.copy(out, op, anchor, srcLen);
      op += litLen;
    } else {
      out.set(src.subarray(anchor, srcLen), op);
      op += litLen;
    }
  }
  return out.subarray(0, op);
}

function lz4DecompressBlock(src: Uint8Array, expectedLen: number): Uint8Array {
  const out = new Uint8Array(expectedLen);
  const srcLen = src.byteLength;
  let ip = 0;
  let op = 0;
  while (ip < srcLen) {
    const token = src[ip++]!;
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b: number;
      do {
        if (ip >= srcLen) throw new TurbopaseoProtocolError("Truncated LZ4 literal len");
        b = src[ip++]!;
        litLen += b;
      } while (b === 255);
    }
    if (ip + litLen > srcLen || op + litLen > expectedLen) {
      throw new TurbopaseoProtocolError("Invalid LZ4 literal bounds");
    }
    if (litLen > 0) {
      if (litLen <= 32) {
        for (let i = 0; i < litLen; i++) out[op++] = src[ip++]!;
      } else {
        out.set(src.subarray(ip, ip + litLen), op);
        ip += litLen;
        op += litLen;
      }
    }
    if (ip >= srcLen) break;
    if (ip + 2 > srcLen) throw new TurbopaseoProtocolError("Truncated LZ4 offset");
    const offset = src[ip]! | (src[ip + 1]! << 8);
    ip += 2;
    if (offset === 0 || offset > op) throw new TurbopaseoProtocolError("Invalid LZ4 offset");
    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let b: number;
      do {
        if (ip >= srcLen) throw new TurbopaseoProtocolError("Truncated LZ4 match len");
        b = src[ip++]!;
        matchLen += b;
      } while (b === 255);
    }
    if (op + matchLen > expectedLen) throw new TurbopaseoProtocolError("LZ4 output overflow");
    let matchPos = op - offset;
    if (offset >= matchLen) {
      out.set(out.subarray(matchPos, matchPos + matchLen), op);
      op += matchLen;
    } else {
      for (let i = 0; i < matchLen; i++) {
        out[op++] = out[matchPos++]!;
      }
    }
  }
  if (op !== expectedLen) throw new TurbopaseoProtocolError("LZ4 decompressed length mismatch");
  return out;
}

/**
 * Per-connection rolling 64 KiB LZ4 stream compressor pre-seeded with TP3_STATIC_DICT.
 * Uses a persistent contiguous window (64 KiB history + 256 KiB staging) and persistent
 * hash table so per-frame compression is strictly O(srcLen) with zero history rescanning.
 */
class Lz4StreamEncoder {
  private win = allocBuf(16384);
  private readonly hash = new Uint32Array(LZ4_HASH_SIZE);
  private winPos = 0;

  constructor() {
    this.win.set(TP3_STATIC_DICT, 0);
    this.winPos = TP3_STATIC_DICT.byteLength;
    this.seedRange(0, this.winPos, 1);
  }

  private seedRange(from: number, to: number, stride: number): void {
    const win = this.win;
    const hash = this.hash;
    const limit = to - 4;
    for (let p = from; p <= limit; p += stride) {
      const v = win[p]! | (win[p + 1]! << 8) | (win[p + 2]! << 16) | (win[p + 3]! << 24);
      const h = (Math.imul(v, 2654435761) >>> (32 - LZ4_HASH_BITS)) & (LZ4_HASH_SIZE - 1);
      hash[h] = p + 1;
    }
  }

  private ensureSpace(srcLen: number): void {
    const needed = this.winPos + srcLen;
    if (needed <= this.win.byteLength) return;
    const maxCap = TP3_STREAM_DICT_WINDOW + TP3_LZ4_MAX_BYTES;
    if (needed <= maxCap && this.win.byteLength < maxCap) {
      let next = this.win.byteLength * 2;
      while (next < needed && next < maxCap) next *= 2;
      if (next > maxCap) next = maxCap;
      const grown = allocBuf(next);
      if (HAS_NODE_BUFFER && Buffer.isBuffer(this.win) && Buffer.isBuffer(grown)) {
        this.win.copy(grown, 0, 0, this.winPos);
      } else {
        grown.set(this.win.subarray(0, this.winPos), 0);
      }
      this.win = grown;
      return;
    }
    const keep = Math.min(this.winPos, TP3_STREAM_DICT_WINDOW);
    this.win.copyWithin(0, this.winPos - keep, this.winPos);
    this.winPos = keep;
    this.hash.fill(0);
    // Re-index tail of retained window (stride 2 for recent 8 KiB)
    this.seedRange(Math.max(0, keep - 8192), keep, 2);
  }

  /** Record an uncompressed frame payload into the rolling history so subsequent frames match it. */
  recordUncompressed(src: Uint8Array, srcStart: number, srcLen: number): void {
    if (srcLen === 0 || srcLen > TP3_LZ4_MAX_BYTES) return;
    this.ensureSpace(srcLen);
    const start = this.winPos;
    if (HAS_NODE_BUFFER && Buffer.isBuffer(src) && Buffer.isBuffer(this.win)) {
      src.copy(this.win, start, srcStart, srcStart + srcLen);
    } else {
      this.win.set(src.subarray(srcStart, srcStart + srcLen), start);
    }
    this.winPos = start + srcLen;
    this.seedRange(start, this.winPos, srcLen <= 256 ? 2 : 4);
  }

  /**
   * Compress `src[srcStart..srcStart+srcLen]` against the rolling history window AND advance
   * history unconditionally (caller sets TP_FLAG_STREAM_DICT on both compressed and raw fallback).
   */
  compressAndAdvance(src: Uint8Array, srcStart: number, srcLen: number): Uint8Array {
    this.ensureSpace(srcLen);
    const start = this.winPos;
    const win: Uint8Array = this.win;
    if (HAS_NODE_BUFFER && Buffer.isBuffer(src) && Buffer.isBuffer(win)) {
      src.copy(win, start, srcStart, srcStart + srcLen);
    } else {
      win.set(src.subarray(srcStart, srcStart + srcLen), start);
    }
    const end = start + srcLen;
    this.winPos = end;

    const maxOut = srcLen + (srcLen >>> 8) + 16;
    if (LZ4_OUT_BUF.byteLength < maxOut) {
      LZ4_OUT_BUF = allocBuf(maxOut);
    }
    const out: Uint8Array = LZ4_OUT_BUF;
    const hash: Uint32Array = this.hash;
    let ip = start;
    let anchor = start;
    let op = 0;
    const mflimit = end - 12;
    const matchlimit = end - 5;

    while (ip < mflimit) {
      const v: number =
        win[ip]! | (win[ip + 1]! << 8) | (win[ip + 2]! << 16) | (win[ip + 3]! << 24);
      const h: number = (Math.imul(v, 2654435761) >>> (32 - LZ4_HASH_BITS)) & (LZ4_HASH_SIZE - 1);
      const entry: number = hash[h]!;
      hash[h] = ip + 1;
      const ref = entry - 1;
      if (
        entry !== 0 &&
        ref < ip &&
        ip - ref <= 65535 &&
        win[ref] === win[ip] &&
        win[ref + 1] === win[ip + 1] &&
        win[ref + 2] === win[ip + 2] &&
        win[ref + 3] === win[ip + 3]
      ) {
        let mLen = 4;
        while (ip + mLen < matchlimit && win[ref + mLen] === win[ip + mLen]) mLen++;
        const litLen = ip - anchor;
        const offset = ip - ref;
        const tokenPos = op++;
        let tok = (litLen >= 15 ? 15 : litLen) << 4;
        if (litLen >= 15) {
          let rem = litLen - 15;
          while (rem >= 255) {
            out[op++] = 255;
            rem -= 255;
          }
          out[op++] = rem;
        }
        if (litLen > 0) op = copyLz4Literals(out, op, win, anchor, ip);
        out[op++] = offset & 0xff;
        out[op++] = (offset >>> 8) & 0xff;
        const ml = mLen - 4;
        tok |= ml >= 15 ? 15 : ml;
        out[tokenPos] = tok;
        if (ml >= 15) {
          let rem = ml - 15;
          while (rem >= 255) {
            out[op++] = 255;
            rem -= 255;
          }
          out[op++] = rem;
        }
        ip += mLen;
        anchor = ip;
      } else {
        ip += 1 + ((ip - anchor) >>> 6);
      }
    }
    const litLen = end - anchor;
    out[op++] = (litLen >= 15 ? 15 : litLen) << 4;
    if (litLen >= 15) {
      let rem = litLen - 15;
      while (rem >= 255) {
        out[op++] = 255;
        rem -= 255;
      }
      out[op++] = rem;
    }
    if (litLen > 0) {
      if (litLen <= 32) {
        for (let i = anchor; i < end; i++) out[op++] = win[i]!;
      } else if (HAS_NODE_BUFFER && Buffer.isBuffer(win) && Buffer.isBuffer(out)) {
        win.copy(out, op, anchor, end);
        op += litLen;
      } else {
        out.set(win.subarray(anchor, end), op);
        op += litLen;
      }
    }
    return out.subarray(0, op);
  }
}

/**
 * Per-connection rolling 64 KiB LZ4 stream decompressor pre-seeded with TP3_STATIC_DICT.
 * Uses a 128 KiB double-buffer so compaction runs at most once per 64 KiB instead of per frame.
 */
class Lz4StreamDecoder {
  private readonly hist = allocBuf(TP3_STREAM_DECODER_CAP);
  private histLen = 0;

  constructor() {
    this.hist.set(TP3_STATIC_DICT, 0);
    this.histLen = TP3_STATIC_DICT.byteLength;
  }

  appendHistory(data: Uint8Array): void {
    const len = data.byteLength;
    if (len === 0) return;
    if (len >= TP3_STREAM_DICT_WINDOW) {
      this.hist.set(data.subarray(len - TP3_STREAM_DICT_WINDOW), 0);
      this.histLen = TP3_STREAM_DICT_WINDOW;
      return;
    }
    if (this.histLen + len > TP3_STREAM_DECODER_CAP) {
      const keep = Math.min(this.histLen, TP3_STREAM_DICT_WINDOW, TP3_STREAM_DECODER_CAP - len);
      this.hist.copyWithin(0, this.histLen - keep, this.histLen);
      this.histLen = keep;
    }
    this.hist.set(data, this.histLen);
    this.histLen += len;
  }

  decompressAndAdvance(src: Uint8Array, expectedLen: number): Uint8Array {
    const out = allocBuf(expectedLen);
    const hist = this.hist;
    const histLen = this.histLen;
    const visibleHist = Math.min(histLen, TP3_STREAM_DICT_WINDOW);
    const srcLen = src.byteLength;
    let ip = 0;
    let op = 0;

    while (ip < srcLen) {
      const token = src[ip++]!;
      let litLen = token >>> 4;
      if (litLen === 15) {
        let b: number;
        do {
          if (ip >= srcLen) throw new TurbopaseoProtocolError("Truncated LZ4 literal len");
          b = src[ip++]!;
          litLen += b;
        } while (b === 255);
      }
      if (ip + litLen > srcLen || op + litLen > expectedLen) {
        throw new TurbopaseoProtocolError("Invalid LZ4 literal bounds");
      }
      if (litLen > 0) {
        if (litLen <= 32) {
          for (let i = 0; i < litLen; i++) out[op++] = src[ip++]!;
        } else {
          out.set(src.subarray(ip, ip + litLen), op);
          ip += litLen;
          op += litLen;
        }
      }
      if (ip >= srcLen) break;
      if (ip + 2 > srcLen) throw new TurbopaseoProtocolError("Truncated LZ4 offset");
      const offset = src[ip]! | (src[ip + 1]! << 8);
      ip += 2;
      if (offset === 0 || offset > op + visibleHist) {
        throw new TurbopaseoProtocolError("Invalid LZ4 dict offset");
      }
      let matchLen = (token & 0x0f) + 4;
      if ((token & 0x0f) === 15) {
        let b: number;
        do {
          if (ip >= srcLen) throw new TurbopaseoProtocolError("Truncated LZ4 match len");
          b = src[ip++]!;
          matchLen += b;
        } while (b === 255);
      }
      if (op + matchLen > expectedLen) throw new TurbopaseoProtocolError("LZ4 output overflow");

      if (offset <= op) {
        let matchPos = op - offset;
        if (offset >= matchLen) {
          out.set(out.subarray(matchPos, matchPos + matchLen), op);
          op += matchLen;
        } else {
          for (let i = 0; i < matchLen; i++) out[op++] = out[matchPos++]!;
        }
      } else {
        // Match starts inside the rolling history window
        const fromHist = offset - op;
        const histStart = histLen - fromHist;
        const copyFromHist = Math.min(matchLen, fromHist);
        if (copyFromHist <= 32) {
          for (let i = 0; i < copyFromHist; i++) {
            out[op++] = hist[histStart + i]!;
          }
        } else {
          out.set(hist.subarray(histStart, histStart + copyFromHist), op);
          op += copyFromHist;
        }
        let rem = matchLen - copyFromHist;
        let outPos = 0;
        while (rem > 0) {
          out[op++] = out[outPos++]!;
          rem--;
        }
      }
    }
    if (op !== expectedLen)
      throw new TurbopaseoProtocolError("LZ4 dict decompressed length mismatch");
    this.appendHistory(out);
    return out;
  }
}

class ByteReader {
  buf: Uint8Array;
  pos: number;
  end: number;

  constructor(buf: Uint8Array, start = 0, end = buf.byteLength) {
    this.buf = buf;
    this.pos = start;
    this.end = end;
  }

  reset(buf: Uint8Array, start = 0, end = buf.byteLength): void {
    this.buf = buf;
    this.pos = start;
    this.end = end;
  }

  remaining(): number {
    return this.end - this.pos;
  }

  u8(): number {
    if (this.pos >= this.end) throw new TurbopaseoProtocolError("Truncated u8");
    return this.buf[this.pos++]!;
  }

  varuint(): number {
    if (this.pos >= this.end) throw new TurbopaseoProtocolError("Truncated varuint");
    const b0 = this.buf[this.pos++]!;
    if (b0 < 0x80) return b0;
    let result = b0 & 0x7f;
    let shift = 7;
    while (shift < 56) {
      if (this.pos >= this.end) throw new TurbopaseoProtocolError("Truncated varuint");
      const b = this.buf[this.pos++]!;
      if (shift < 28) {
        result |= (b & 0x7f) << shift;
      } else {
        result += (b & 0x7f) * Math.pow(2, shift);
      }
      if (b < 0x80) return result;
      shift += 7;
    }
    throw new TurbopaseoProtocolError("Varuint overflow");
  }

  varsint(): number {
    const zz = this.varuint();
    return (zz & 1) === 0 ? zz / 2 : -(zz + 1) / 2;
  }

  f64(): number {
    if (this.pos + 8 > this.end) throw new TurbopaseoProtocolError("Truncated f64");
    F64_BYTES.set(this.buf.subarray(this.pos, this.pos + 8));
    this.pos += 8;
    return F64_VIEW.getFloat64(0, true);
  }

  subarray(len: number): Uint8Array {
    if (len < 0 || this.pos + len > this.end) throw new TurbopaseoProtocolError("Truncated bytes");
    const s = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return s;
  }

  utf8(byteLen: number): string {
    if (byteLen === 0) return "";
    if (byteLen < 0 || this.pos + byteLen > this.end) {
      throw new TurbopaseoProtocolError("Truncated string");
    }
    const start = this.pos;
    const end = start + byteLen;
    this.pos = end;
    const b = this.buf;
    if (byteLen <= 32) {
      // Fast zero-alloc ASCII path (avoids Buffer.from wrapper allocation)
      let allAscii = true;
      for (let i = start; i < end; i++) {
        if (b[i]! >= 0x80) {
          allAscii = false;
          break;
        }
      }
      if (allAscii) {
        if (byteLen <= 8) {
          switch (byteLen) {
            case 1:
              return String.fromCharCode(b[start]!);
            case 2:
              return String.fromCharCode(b[start]!, b[start + 1]!);
            case 3:
              return String.fromCharCode(b[start]!, b[start + 1]!, b[start + 2]!);
            case 4:
              return String.fromCharCode(b[start]!, b[start + 1]!, b[start + 2]!, b[start + 3]!);
            case 5:
              return String.fromCharCode(
                b[start]!,
                b[start + 1]!,
                b[start + 2]!,
                b[start + 3]!,
                b[start + 4]!,
              );
            case 6:
              return String.fromCharCode(
                b[start]!,
                b[start + 1]!,
                b[start + 2]!,
                b[start + 3]!,
                b[start + 4]!,
                b[start + 5]!,
              );
            case 7:
              return String.fromCharCode(
                b[start]!,
                b[start + 1]!,
                b[start + 2]!,
                b[start + 3]!,
                b[start + 4]!,
                b[start + 5]!,
                b[start + 6]!,
              );
            case 8:
              return String.fromCharCode(
                b[start]!,
                b[start + 1]!,
                b[start + 2]!,
                b[start + 3]!,
                b[start + 4]!,
                b[start + 5]!,
                b[start + 6]!,
                b[start + 7]!,
              );
          }
        }
        let s = "";
        for (let i = start; i < end; i++) s += String.fromCharCode(b[i]!);
        return s;
      }
    }
    if (HAS_NODE_BUFFER) {
      if (Buffer.isBuffer(b)) {
        return b.toString("utf8", start, end);
      }
      return Buffer.from(b.buffer, b.byteOffset + start, byteLen).toString("utf8");
    }
    try {
      return TEXT_DECODER.decode(b.subarray(start, end));
    } catch {
      throw new TurbopaseoProtocolError("Invalid UTF-8");
    }
  }

  rawStr(): string {
    return this.utf8(this.varuint());
  }
}

// ---------------------------------------------------------------------------
// Connection-Scoped String Interning Table
// ---------------------------------------------------------------------------

class InternEncoder {
  private readonly dynMap = new Map<string, number>();
  private readonly dynSlots: string[] = [];
  private nextSlot = INTERN_DYNAMIC_START;
  stateless = false;

  write(w: ByteWriter, s: string): void {
    if (s.length === 0) {
      w.u8(0);
      return;
    }
    let id = STATIC_INTERN_MAP.get(s);
    if (id === undefined && !this.stateless) id = this.dynMap.get(s);
    if (id !== undefined) {
      w.varuint((id << 1) | 1);
      return;
    }
    const byteLen = w.writeUtf8Tagged(s, 0);
    if (!this.stateless && byteLen >= INTERN_MIN_BYTES && byteLen <= INTERN_MAX_BYTES) {
      const slot = this.nextSlot;
      const dynIdx = slot - INTERN_DYNAMIC_START;
      const evicted = this.dynSlots[dynIdx];
      if (evicted !== undefined) this.dynMap.delete(evicted);
      this.dynSlots[dynIdx] = s;
      this.dynMap.set(s, slot);
      this.nextSlot = slot === INTERN_TABLE_SIZE - 1 ? INTERN_DYNAMIC_START : slot + 1;
    }
  }
}

class InternDecoder {
  private readonly dynSlots: string[] = [];
  private nextSlot = INTERN_DYNAMIC_START;
  stateless = false;

  read(r: ByteReader): string {
    const tag = r.varuint();
    if (tag === 0) return "";
    if ((tag & 1) === 1) {
      const id = tag >>> 1;
      if (id < STATIC_INTERN.length) return STATIC_INTERN[id]!;
      if (!this.stateless && id >= INTERN_DYNAMIC_START && id < INTERN_TABLE_SIZE) {
        const s = this.dynSlots[id - INTERN_DYNAMIC_START];
        if (s !== undefined) return s;
      }
      throw new TurbopaseoProtocolError("Unassigned intern ID");
    }
    const byteLen = tag >>> 1;
    const s = r.utf8(byteLen);
    if (!this.stateless && byteLen >= INTERN_MIN_BYTES && byteLen <= INTERN_MAX_BYTES) {
      this.dynSlots[this.nextSlot - INTERN_DYNAMIC_START] = s;
      this.nextSlot =
        this.nextSlot === INTERN_TABLE_SIZE - 1 ? INTERN_DYNAMIC_START : this.nextSlot + 1;
    }
    return s;
  }
}

class ReqIdState {
  lastPrefix = "";
  lastNum = 0;

  write(w: ByteWriter, s: string): void {
    const len = s.length;
    if (len === 0) {
      w.u8(0x00);
      return;
    }
    // Find trailing ASCII digits (1..15 digits, no leading zero if >1 digit)
    let split = len;
    while (split > 0) {
      const c = s.charCodeAt(split - 1);
      if (c >= 48 && c <= 57) split--;
      else break;
    }
    const digits = len - split;
    if (digits >= 1 && digits <= 15 && (digits === 1 || s.charCodeAt(split) !== 48)) {
      let num = 0;
      for (let i = split; i < len; i++) {
        num = num * 10 + (s.charCodeAt(i) - 48);
      }
      const lp = this.lastPrefix;
      let samePrefix = split === lp.length;
      if (samePrefix) {
        for (let i = 0; i < split; i++) {
          if (s.charCodeAt(i) !== lp.charCodeAt(i)) {
            samePrefix = false;
            break;
          }
        }
      }
      if (samePrefix) {
        if (num === this.lastNum + 1) {
          this.lastNum = num;
          w.u8(0x01);
          return;
        }
        this.lastNum = num;
        w.u8(0x02);
        w.varuint(num);
        return;
      }
      const prefix = split === 0 ? "" : s.slice(0, split);
      this.lastPrefix = prefix;
      this.lastNum = num;
      w.u8(0x03);
      w.rawStr(prefix);
      w.varuint(num);
      return;
    }
    w.u8(0x04);
    w.rawStr(s);
  }

  read(r: ByteReader): string {
    const tag = r.u8();
    switch (tag) {
      case 0x00:
        return "";
      case 0x01:
        this.lastNum += 1;
        return this.lastPrefix + this.lastNum;
      case 0x02:
        this.lastNum = r.varuint();
        return this.lastPrefix + this.lastNum;
      case 0x03:
        this.lastPrefix = r.rawStr();
        this.lastNum = r.varuint();
        return this.lastPrefix + this.lastNum;
      case 0x04:
        return r.rawStr();
      default:
        throw new TurbopaseoProtocolError(`Invalid reqId tag: ${tag}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Fast ISO-8601 UTC Timestamp Delta Codec
// ---------------------------------------------------------------------------

// Fast integer UTC calendar math (Howard Hinnant algorithm, zero Date/Intl allocations)
function daysFromCivil(y: number, m: number, d: number): number {
  const yr = m <= 2 ? y - 1 : y;
  const era = Math.floor(yr / 400);
  const yoe = yr - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function parseIsoMs(s: string): number {
  // Exact 24-char YYYY-MM-DDTHH:MM:SS.sssZ
  if (
    s.length !== 24 ||
    s.charCodeAt(4) !== 45 ||
    s.charCodeAt(7) !== 45 ||
    s.charCodeAt(10) !== 84 ||
    s.charCodeAt(13) !== 58 ||
    s.charCodeAt(16) !== 58 ||
    s.charCodeAt(19) !== 46 ||
    s.charCodeAt(23) !== 90
  ) {
    return Number.NaN;
  }
  const y =
    (s.charCodeAt(0) - 48) * 1000 +
    (s.charCodeAt(1) - 48) * 100 +
    (s.charCodeAt(2) - 48) * 10 +
    (s.charCodeAt(3) - 48);
  const mo = (s.charCodeAt(5) - 48) * 10 + (s.charCodeAt(6) - 48);
  const d = (s.charCodeAt(8) - 48) * 10 + (s.charCodeAt(9) - 48);
  const h = (s.charCodeAt(11) - 48) * 10 + (s.charCodeAt(12) - 48);
  const mi = (s.charCodeAt(14) - 48) * 10 + (s.charCodeAt(15) - 48);
  const se = (s.charCodeAt(17) - 48) * 10 + (s.charCodeAt(18) - 48);
  const ms = (s.charCodeAt(20) - 48) * 100 + (s.charCodeAt(21) - 48) * 10 + (s.charCodeAt(22) - 48);
  if (
    y < 1970 ||
    y > 9999 ||
    mo < 1 ||
    mo > 12 ||
    d < 1 ||
    d > 31 ||
    h > 23 ||
    mi > 59 ||
    se > 59 ||
    ms > 999
  ) {
    return Number.NaN;
  }
  return (daysFromCivil(y, mo, d) * 86400 + h * 3600 + mi * 60 + se) * 1000 + ms;
}

function parseIsoSec(s: string): number {
  // Exact 20-char YYYY-MM-DDTHH:MM:SSZ
  if (
    s.length !== 20 ||
    s.charCodeAt(4) !== 45 ||
    s.charCodeAt(7) !== 45 ||
    s.charCodeAt(10) !== 84 ||
    s.charCodeAt(13) !== 58 ||
    s.charCodeAt(16) !== 58 ||
    s.charCodeAt(19) !== 90
  ) {
    return Number.NaN;
  }
  const y =
    (s.charCodeAt(0) - 48) * 1000 +
    (s.charCodeAt(1) - 48) * 100 +
    (s.charCodeAt(2) - 48) * 10 +
    (s.charCodeAt(3) - 48);
  const mo = (s.charCodeAt(5) - 48) * 10 + (s.charCodeAt(6) - 48);
  const d = (s.charCodeAt(8) - 48) * 10 + (s.charCodeAt(9) - 48);
  const h = (s.charCodeAt(11) - 48) * 10 + (s.charCodeAt(12) - 48);
  const mi = (s.charCodeAt(14) - 48) * 10 + (s.charCodeAt(15) - 48);
  const se = (s.charCodeAt(17) - 48) * 10 + (s.charCodeAt(18) - 48);
  if (
    y < 1970 ||
    y > 9999 ||
    mo < 1 ||
    mo > 12 ||
    d < 1 ||
    d > 31 ||
    h > 23 ||
    mi > 59 ||
    se > 59
  ) {
    return Number.NaN;
  }
  return daysFromCivil(y, mo, d) * 86400 + h * 3600 + mi * 60 + se;
}

const DIGITS2: readonly string[] = Array.from({ length: 100 }, (_, i) =>
  i < 10 ? "0" + i : String(i),
);
const DIGITS3: readonly string[] = Array.from({ length: 1000 }, (_, i) => {
  if (i < 10) return "00" + i;
  if (i < 100) return "0" + i;
  return String(i);
});

function formatIsoMs(ms: number): string {
  const secs = Math.floor(ms / 1000);
  const subMs = ms - secs * 1000;
  const days = Math.floor(secs / 86400);
  const sod = secs - days * 86400;
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  if (m <= 2) y += 1;
  const h = Math.floor(sod / 3600);
  const rem = sod - h * 3600;
  const mi = Math.floor(rem / 60);
  const s = rem - mi * 60;
  return `${y}-${DIGITS2[m]}-${DIGITS2[d]}T${DIGITS2[h]}:${DIGITS2[mi]}:${DIGITS2[s]}.${DIGITS3[subMs]}Z`;
}

function formatIsoSec(secs: number): string {
  const days = Math.floor(secs / 86400);
  const sod = secs - days * 86400;
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  if (m <= 2) y += 1;
  const h = Math.floor(sod / 3600);
  const rem = sod - h * 3600;
  const mi = Math.floor(rem / 60);
  const s = rem - mi * 60;
  return `${y}-${DIGITS2[m]}-${DIGITS2[d]}T${DIGITS2[h]}:${DIGITS2[mi]}:${DIGITS2[s]}Z`;
}

class TimestampState {
  lastMs = 0;
  lastMsStr = "";
  lastSecBaseMs = 0;
  lastDayBaseSec = 0;
  lastSec = 0;
  lastSecStr = "";

  /** Writes a millisecond timestamp on the last written day, or returns false for a malformed time. */
  private writeSameDayMs(w: ByteWriter, s: string, subMs: number): boolean {
    if (s.charCodeAt(10) !== 84 || s.charCodeAt(13) !== 58 || s.charCodeAt(16) !== 58) return false;
    const h = (s.charCodeAt(11) - 48) * 10 + (s.charCodeAt(12) - 48);
    const mi = (s.charCodeAt(14) - 48) * 10 + (s.charCodeAt(15) - 48);
    const se = (s.charCodeAt(17) - 48) * 10 + (s.charCodeAt(18) - 48);
    if (!(h >= 0 && h <= 23 && mi >= 0 && mi <= 59 && se >= 0 && se <= 59)) return false;
    const secBaseMs = (this.lastDayBaseSec + h * 3600 + mi * 60 + se) * 1000;
    const ms = secBaseMs + subMs;
    const delta = ms - this.lastMs;
    this.lastMs = ms;
    this.lastSecBaseMs = secBaseMs;
    this.lastMsStr = s;
    w.u8(0x01);
    w.varsint(delta);
    return true;
  }

  write(w: ByteWriter, intern: InternEncoder, s: string): void {
    const len = s.length;
    if (len === 0) {
      w.u8(0x00);
      return;
    }
    if (len === 24) {
      const prev = this.lastMsStr;
      if (s === prev) {
        w.u8(0x02);
        return;
      }
      // Fast same-day / same-second path: skip calendar math when YYYY-MM-DD matches
      if (
        prev.length === 24 &&
        s.charCodeAt(19) === 46 &&
        s.charCodeAt(23) === 90 &&
        s.charCodeAt(9) === prev.charCodeAt(9) &&
        s.charCodeAt(8) === prev.charCodeAt(8) &&
        s.charCodeAt(6) === prev.charCodeAt(6) &&
        s.charCodeAt(5) === prev.charCodeAt(5) &&
        s.charCodeAt(3) === prev.charCodeAt(3) &&
        s.charCodeAt(2) === prev.charCodeAt(2) &&
        s.charCodeAt(1) === prev.charCodeAt(1) &&
        s.charCodeAt(0) === prev.charCodeAt(0)
      ) {
        const d0 = s.charCodeAt(20) - 48;
        const d1 = s.charCodeAt(21) - 48;
        const d2 = s.charCodeAt(22) - 48;
        if (d0 >= 0 && d0 <= 9 && d1 >= 0 && d1 <= 9 && d2 >= 0 && d2 <= 9) {
          const subMs = d0 * 100 + d1 * 10 + d2;
          if (
            s.charCodeAt(18) === prev.charCodeAt(18) &&
            s.charCodeAt(17) === prev.charCodeAt(17) &&
            s.charCodeAt(15) === prev.charCodeAt(15) &&
            s.charCodeAt(14) === prev.charCodeAt(14) &&
            s.charCodeAt(12) === prev.charCodeAt(12) &&
            s.charCodeAt(11) === prev.charCodeAt(11)
          ) {
            const ms = this.lastSecBaseMs + subMs;
            const delta = ms - this.lastMs;
            this.lastMs = ms;
            this.lastMsStr = s;
            w.u8(0x01);
            w.varsint(delta);
            return;
          }
          if (this.writeSameDayMs(w, s, subMs)) return;
        }
      }
      const ms = parseIsoMs(s);
      if (!Number.isNaN(ms)) {
        const delta = ms - this.lastMs;
        this.lastMs = ms;
        const secBaseMs = ms - (ms % 1000);
        this.lastSecBaseMs = secBaseMs;
        this.lastDayBaseSec = Math.floor(secBaseMs / 86_400_000) * 86_400;
        this.lastMsStr = s;
        w.u8(0x01);
        w.varsint(delta);
        return;
      }
    } else if (len === 20) {
      if (s === this.lastSecStr) {
        w.u8(0x05);
        return;
      }
      const sec = parseIsoSec(s);
      if (!Number.isNaN(sec)) {
        const delta = sec - this.lastSec;
        this.lastSec = sec;
        this.lastSecStr = s;
        w.u8(0x04);
        w.varsint(delta);
        return;
      }
    }
    w.u8(0x03);
    intern.write(w, s);
  }

  read(r: ByteReader, intern: InternDecoder): string {
    const tag = r.u8();
    switch (tag) {
      case 0x00:
        return "";
      case 0x01: {
        const delta = r.varsint();
        this.lastMs += delta;
        this.lastMsStr = formatIsoMs(this.lastMs);
        return this.lastMsStr;
      }
      case 0x02:
        return this.lastMsStr;
      case 0x03:
        return intern.read(r);
      case 0x04: {
        const delta = r.varsint();
        this.lastSec += delta;
        this.lastSecStr = formatIsoSec(this.lastSec);
        return this.lastSecStr;
      }
      case 0x05:
        return this.lastSecStr;
      default:
        throw new TurbopaseoProtocolError(`Invalid timestamp tag: ${tag}`);
    }
  }
}

// ---------------------------------------------------------------------------
// TPV: Turbopaseo Packed Value (generic compact binary JSON replacement)
// ---------------------------------------------------------------------------

const TPV_NULL = 0x00;
const TPV_FALSE = 0x01;
const TPV_TRUE = 0x02;
const TPV_POS_INT = 0x03;
const TPV_NEG_INT = 0x04;
const TPV_F64 = 0x05;
const TPV_RAW_STR = 0x06;
const TPV_INTERN_STR = 0x07;
const TPV_ARRAY = 0x08;
const TPV_OBJECT = 0x09;
const TPV_BYTES = 0x0a;
const TPV_SMALL_INT_BASE = 0x10; // 0x10..0x2f => 0..31
const TPV_SHORT_ARR_BASE = 0x30; // 0x30..0x3f => len 0..15
const TPV_SHORT_OBJ_BASE = 0x40; // 0x40..0x4f => len 0..15

function writeTpv(w: ByteWriter, intern: InternEncoder, value: unknown): void {
  if (value === null || value === undefined) {
    w.u8(TPV_NULL);
    return;
  }
  const t = typeof value;
  if (t === "boolean") {
    w.u8(value ? TPV_TRUE : TPV_FALSE);
    return;
  }
  if (t === "number") {
    const n = value as number;
    if (Number.isInteger(n) && n >= -0x1f_ffff_ffff_ffff && n <= 0x1f_ffff_ffff_ffff) {
      if (n >= 0 && n <= 31) {
        w.u8(TPV_SMALL_INT_BASE + n);
      } else if (n >= 0) {
        w.u8(TPV_POS_INT);
        w.varuint(n);
      } else {
        w.u8(TPV_NEG_INT);
        w.varuint(-1 - n);
      }
    } else {
      w.u8(TPV_F64);
      w.f64(n);
    }
    return;
  }
  if (t === "string") {
    const s = value as string;
    if (s.length <= 128) {
      w.u8(TPV_INTERN_STR);
      intern.write(w, s);
    } else {
      w.u8(TPV_RAW_STR);
      w.rawStr(s);
    }
    return;
  }
  if (Array.isArray(value)) {
    const len = value.length;
    if (len < 16) {
      w.u8(TPV_SHORT_ARR_BASE + len);
    } else {
      w.u8(TPV_ARRAY);
      w.varuint(len);
    }
    for (let i = 0; i < len; i++) writeTpv(w, intern, value[i]);
    return;
  }
  if (value instanceof Uint8Array) {
    w.u8(TPV_BYTES);
    w.varuint(value.byteLength);
    w.bytes(value);
    return;
  }
  if (t === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec);
    // Count defined properties (matching JSON.stringify semantics)
    let count = 0;
    for (let i = 0; i < keys.length; i++) {
      if (rec[keys[i]!] !== undefined) count++;
    }
    if (count < 16) {
      w.u8(TPV_SHORT_OBJ_BASE + count);
    } else {
      w.u8(TPV_OBJECT);
      w.varuint(count);
    }
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const v = rec[k];
      if (v === undefined) continue;
      intern.write(w, k);
      writeTpv(w, intern, v);
    }
    return;
  }
  w.u8(TPV_NULL);
}

function readTpv(r: ByteReader, intern: InternDecoder, depth = 0): unknown {
  if (depth > 64) throw new TurbopaseoProtocolError("TPV nesting too deep");
  const tag = r.u8();
  if (tag >= TPV_SMALL_INT_BASE && tag <= TPV_SMALL_INT_BASE + 31) {
    return tag - TPV_SMALL_INT_BASE;
  }
  if (tag >= TPV_SHORT_ARR_BASE && tag <= TPV_SHORT_ARR_BASE + 15) {
    const len = tag - TPV_SHORT_ARR_BASE;
    const out: unknown[] = [];
    for (let i = 0; i < len; i++) out.push(readTpv(r, intern, depth + 1));
    return out;
  }
  if (tag >= TPV_SHORT_OBJ_BASE && tag <= TPV_SHORT_OBJ_BASE + 15) {
    const len = tag - TPV_SHORT_OBJ_BASE;
    const out: Record<string, unknown> = {};
    for (let i = 0; i < len; i++) {
      const k = intern.read(r);
      out[k] = readTpv(r, intern, depth + 1);
    }
    return out;
  }
  switch (tag) {
    case TPV_NULL:
      return null;
    case TPV_FALSE:
      return false;
    case TPV_TRUE:
      return true;
    case TPV_POS_INT:
      return r.varuint();
    case TPV_NEG_INT:
      return -1 - r.varuint();
    case TPV_F64:
      return r.f64();
    case TPV_RAW_STR:
      return r.rawStr();
    case TPV_INTERN_STR:
      return intern.read(r);
    case TPV_ARRAY: {
      const len = r.varuint();
      const out: unknown[] = [];
      for (let i = 0; i < len; i++) out.push(readTpv(r, intern, depth + 1));
      return out;
    }
    case TPV_OBJECT: {
      const len = r.varuint();
      const out: Record<string, unknown> = {};
      for (let i = 0; i < len; i++) {
        const k = intern.read(r);
        out[k] = readTpv(r, intern, depth + 1);
      }
      return out;
    }
    case TPV_BYTES: {
      const len = r.varuint();
      return r.subarray(len).slice();
    }
    default:
      throw new TurbopaseoProtocolError(`Invalid TPV tag: ${tag}`);
  }
}

// ---------------------------------------------------------------------------
// Fast Structural Equality Helpers (for zero-overhead delta diffing)
// ---------------------------------------------------------------------------

function sameUsage(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return (
    x.inputTokens === y.inputTokens &&
    x.outputTokens === y.outputTokens &&
    (x.cacheReadInputTokens ?? x.cachedInputTokens) ===
      (y.cacheReadInputTokens ?? y.cachedInputTokens) &&
    x.totalCostUsd === y.totalCostUsd &&
    x.contextWindowUsedTokens === y.contextWindowUsedTokens &&
    x.contextWindowMaxTokens === y.contextWindowMaxTokens
  );
}

function sameDiffStat(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return x.additions === y.additions && x.deletions === y.deletions;
}

function sameBackgroundWork(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  return x.count === y.count && x.runningCount === y.runningCount;
}

function sameRuntimeInfo(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return (a as Record<string, unknown>).sessionId === (b as Record<string, unknown>).sessionId;
}

function sameAvailableModes(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as Record<string, unknown> | null;
    const y = b[i] as Record<string, unknown> | null;
    if (x === y) continue;
    if (!x || !y || x.id !== y.id || x.label !== y.label || x.description !== y.description) {
      return false;
    }
  }
  return true;
}

function sameProjectPlacement(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  if (
    x.projectKey !== y.projectKey ||
    x.projectName !== y.projectName ||
    x.workspaceName !== y.workspaceName ||
    x.id !== y.id ||
    x.name !== y.name ||
    x.path !== y.path ||
    x.cwd !== y.cwd
  ) {
    return false;
  }
  const cx = x.checkout as Record<string, unknown> | undefined;
  const cy = y.checkout as Record<string, unknown> | undefined;
  return (cx?.mainRepoRoot ?? undefined) === (cy?.mainRepoRoot ?? undefined);
}

function sameForgeRuntime(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const px = (a as Record<string, unknown>).pullRequest as Record<string, unknown> | undefined;
  const py = (b as Record<string, unknown>).pullRequest as Record<string, unknown> | undefined;
  if (px === py) return true;
  if (!px || !py) return false;
  if (
    px.number !== py.number ||
    px.url !== py.url ||
    px.title !== py.title ||
    px.state !== py.state ||
    px.baseRefName !== py.baseRefName ||
    px.headRefName !== py.headRefName ||
    px.isMerged !== py.isMerged ||
    px.isDraft !== py.isDraft ||
    px.mergeable !== py.mergeable ||
    px.checksStatus !== py.checksStatus ||
    px.reviewDecision !== py.reviewDecision
  ) {
    return false;
  }
  const cx = px.checks;
  const cy = py.checks;
  if (cx === cy) return true;
  if (!Array.isArray(cx) || !Array.isArray(cy) || cx.length !== cy.length) return false;
  for (let i = 0; i < cx.length; i++) {
    const c1 = cx[i] as Record<string, unknown>;
    const c2 = cy[i] as Record<string, unknown>;
    if (
      c1.name !== c2.name ||
      c1.status !== c2.status ||
      c1.url !== c2.url ||
      c1.duration !== c2.duration
    ) {
      return false;
    }
  }
  return true;
}

function sameShallowJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if (typeof a !== typeof b || typeof a !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b)) return false;
    const len = a.length;
    if (len !== b.length) return false;
    for (let i = 0; i < len; i++) {
      if (!sameShallowJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  let nx = 0;
  for (const k in x) {
    nx++;
    if (!(k in y) || !sameShallowJson(x[k], y[k])) return false;
  }
  let ny = 0;
  for (const _k in y) ny++;
  return nx === ny;
}

function writeForgeRuntime(
  w: ByteWriter,
  intern: InternEncoder,
  fr: Record<string, unknown>,
): void {
  const pr =
    fr.pullRequest && typeof fr.pullRequest === "object"
      ? (fr.pullRequest as Record<string, unknown>)
      : null;
  if (!pr) {
    w.u8(0);
    return;
  }
  w.u8(1);
  let f = 0;
  if (typeof pr.number === "number") f |= 1 << 0;
  if (pr.isMerged === true) f |= 1 << 1;
  if (typeof pr.isDraft === "boolean") {
    f |= 1 << 2;
    if (pr.isDraft) f |= 1 << 3;
  }
  if (typeof pr.mergeable === "string") f |= 1 << 4;
  if (Array.isArray(pr.checks)) f |= 1 << 5;
  if (typeof pr.checksStatus === "string") f |= 1 << 6;
  if (typeof pr.reviewDecision === "string") f |= 1 << 7;
  w.u8(f);
  if (f & (1 << 0)) w.varuint(pr.number as number);
  intern.write(w, typeof pr.url === "string" ? pr.url : "");
  w.rawStr(typeof pr.title === "string" ? pr.title : "");
  intern.write(w, typeof pr.state === "string" ? pr.state : "");
  intern.write(w, typeof pr.baseRefName === "string" ? pr.baseRefName : "");
  intern.write(w, typeof pr.headRefName === "string" ? pr.headRefName : "");
  if (f & (1 << 4)) intern.write(w, pr.mergeable as string);
  if (f & (1 << 5)) {
    const checks = pr.checks as Record<string, unknown>[];
    w.varuint(checks.length);
    for (let i = 0; i < checks.length; i++) {
      const c = checks[i]!;
      let cf = 0;
      if (typeof c.url === "string") cf |= 1;
      if (typeof c.duration === "string") cf |= 2;
      w.u8(cf);
      intern.write(w, typeof c.name === "string" ? c.name : "");
      intern.write(w, typeof c.status === "string" ? c.status : "");
      if (cf & 1) intern.write(w, c.url as string);
      if (cf & 2) intern.write(w, c.duration as string);
    }
  }
  if (f & (1 << 6)) intern.write(w, pr.checksStatus as string);
  if (f & (1 << 7)) intern.write(w, pr.reviewDecision as string);
}

function cloneShallowRecord(src: Record<string, unknown>): Record<string, unknown> {
  return { ...src };
}

// ---------------------------------------------------------------------------
// Struct Encoders (AgentSnapshot, WorkspaceDescriptor, Project, TimelineItem)
// ---------------------------------------------------------------------------

function writeProjectDescriptor(
  w: ByteWriter,
  intern: InternEncoder,
  p: Record<string, unknown>,
): void {
  let mask = 0;
  if (typeof p.projectCustomName === "string") mask |= 1 << 0;
  if (typeof p.projectIconRevision === "string") mask |= 1 << 1;
  if (typeof p.projectCustomIconRevision === "string") mask |= 1 << 2;
  if (typeof p.projectKind === "string") mask |= 1 << 3;
  w.u8(mask);
  intern.write(w, typeof p.projectId === "string" ? p.projectId : "");
  intern.write(w, typeof p.projectDisplayName === "string" ? p.projectDisplayName : "");
  intern.write(w, typeof p.projectRootPath === "string" ? p.projectRootPath : "");
  if (mask & (1 << 0)) intern.write(w, p.projectCustomName as string);
  if (mask & (1 << 1)) intern.write(w, p.projectIconRevision as string);
  if (mask & (1 << 2)) intern.write(w, p.projectCustomIconRevision as string);
  if (mask & (1 << 3)) intern.write(w, p.projectKind as string);
}

function writeProjectPlacement(
  w: ByteWriter,
  intern: InternEncoder,
  p: Record<string, unknown>,
): void {
  const checkout =
    p.checkout && typeof p.checkout === "object"
      ? (p.checkout as Record<string, unknown>)
      : undefined;
  let mask = 0;
  if (typeof p.projectKey === "string") mask |= 1 << 0;
  if (typeof p.projectName === "string") mask |= 1 << 1;
  if (typeof p.workspaceName === "string") mask |= 1 << 2;
  if (typeof p.id === "string") mask |= 1 << 3;
  if (typeof p.name === "string") mask |= 1 << 4;
  if (typeof p.path === "string") mask |= 1 << 5;
  if (typeof p.cwd === "string") mask |= 1 << 6;
  if (typeof checkout?.mainRepoRoot === "string") mask |= 1 << 7;
  w.u8(mask);
  if (mask & (1 << 0)) intern.write(w, p.projectKey as string);
  if (mask & (1 << 1)) intern.write(w, p.projectName as string);
  if (mask & (1 << 2)) intern.write(w, p.workspaceName as string);
  if (mask & (1 << 3)) intern.write(w, p.id as string);
  if (mask & (1 << 4)) intern.write(w, p.name as string);
  if (mask & (1 << 5)) intern.write(w, p.path as string);
  if (mask & (1 << 6)) intern.write(w, p.cwd as string);
  if (mask & (1 << 7)) intern.write(w, checkout!.mainRepoRoot as string);
}

function writeUsage(w: ByteWriter, u: Record<string, unknown>): void {
  let cached: number | undefined;
  if (typeof u.cacheReadInputTokens === "number") {
    cached = u.cacheReadInputTokens;
  } else if (typeof u.cachedInputTokens === "number") {
    cached = u.cachedInputTokens;
  }
  let mask = 0;
  if (typeof u.inputTokens === "number") mask |= 1 << 0;
  if (typeof u.outputTokens === "number") mask |= 1 << 1;
  if (cached !== undefined) mask |= 1 << 2;
  if (typeof u.totalCostUsd === "number") mask |= 1 << 3;
  if (typeof u.contextWindowUsedTokens === "number") mask |= 1 << 4;
  if (typeof u.contextWindowMaxTokens === "number") mask |= 1 << 5;
  w.u8(mask);
  if (mask & (1 << 0)) w.varuint(u.inputTokens as number);
  if (mask & (1 << 1)) w.varuint(u.outputTokens as number);
  if (mask & (1 << 2)) w.varuint(cached!);
  if (mask & (1 << 3)) w.f64(u.totalCostUsd as number);
  if (mask & (1 << 4)) w.varuint(u.contextWindowUsedTokens as number);
  if (mask & (1 << 5)) w.varuint(u.contextWindowMaxTokens as number);
}

function writeToolCallDetail(
  w: ByteWriter,
  intern: InternEncoder,
  d: Record<string, unknown>,
): void {
  intern.write(w, typeof d.type === "string" ? d.type : "");
  let mask = 0;
  if (typeof d.command === "string") mask |= 1 << 0;
  if (d.output !== undefined && d.output !== null) mask |= 1 << 1;
  if (typeof d.exitCode === "number") mask |= 1 << 2;
  if (typeof d.filePath === "string") mask |= 1 << 3;
  if (typeof d.path === "string") mask |= 1 << 4;
  if (typeof d.oldString === "string") mask |= 1 << 5;
  if (typeof d.newString === "string") mask |= 1 << 6;
  if (typeof d.unifiedDiff === "string") mask |= 1 << 7;
  if (typeof d.content === "string") mask |= 1 << 8;
  if (typeof d.result === "string") mask |= 1 << 9;
  if (typeof d.query === "string") mask |= 1 << 10;
  if (typeof d.pattern === "string") mask |= 1 << 11;
  if (typeof d.url === "string") mask |= 1 << 12;
  if (typeof d.text === "string") mask |= 1 << 13;
  if (typeof d.summary === "string") mask |= 1 << 14;
  if (typeof d.label === "string") mask |= 1 << 15;
  if (typeof d.description === "string") mask |= 1 << 16;
  if (typeof d.subAgentType === "string") mask |= 1 << 17;
  if (typeof d.childSessionId === "string") mask |= 1 << 18;
  if (typeof d.branchName === "string") mask |= 1 << 19;
  if (typeof d.icon === "string") mask |= 1 << 20;
  if (d.input !== undefined && d.input !== null) mask |= 1 << 21;
  w.varuint(mask);
  if (mask & (1 << 0)) w.rawStr(d.command as string);
  if (mask & (1 << 1)) {
    if (typeof d.output === "string") {
      w.u8(0);
      w.rawStr(d.output);
    } else {
      w.u8(1);
      writeTpv(w, intern, d.output);
    }
  }
  if (mask & (1 << 2)) w.varsint(d.exitCode as number);
  if (mask & (1 << 3)) intern.write(w, d.filePath as string);
  if (mask & (1 << 4)) intern.write(w, d.path as string);
  if (mask & (1 << 5)) w.rawStr(d.oldString as string);
  if (mask & (1 << 6)) w.rawStr(d.newString as string);
  if (mask & (1 << 7)) w.rawStr(d.unifiedDiff as string);
  if (mask & (1 << 8)) w.rawStr(d.content as string);
  if (mask & (1 << 9)) w.rawStr(d.result as string);
  if (mask & (1 << 10)) w.rawStr(d.query as string);
  if (mask & (1 << 11)) w.rawStr(d.pattern as string);
  if (mask & (1 << 12)) intern.write(w, d.url as string);
  if (mask & (1 << 13)) w.rawStr(d.text as string);
  if (mask & (1 << 14)) w.rawStr(d.summary as string);
  if (mask & (1 << 15)) intern.write(w, d.label as string);
  if (mask & (1 << 16)) w.rawStr(d.description as string);
  if (mask & (1 << 17)) intern.write(w, d.subAgentType as string);
  if (mask & (1 << 18)) intern.write(w, d.childSessionId as string);
  if (mask & (1 << 19)) intern.write(w, d.branchName as string);
  if (mask & (1 << 20)) intern.write(w, d.icon as string);
  if (mask & (1 << 21)) writeTpv(w, intern, d.input);
}

function writeTimelineItem(
  w: ByteWriter,
  intern: InternEncoder,
  item: Record<string, unknown>,
): void {
  switch (item.type) {
    case "user_message": {
      w.u8(0);
      let flags = 0;
      if (typeof item.messageId === "string") flags |= 1;
      if (typeof item.clientMessageId === "string") flags |= 2;
      const images =
        Array.isArray(item.images) && item.images.length > 0
          ? (item.images as Record<string, unknown>[])
          : undefined;
      if (images) flags |= 4;
      w.u8(flags);
      w.rawStr(typeof item.text === "string" ? item.text : "");
      if (flags & 1) intern.write(w, item.messageId as string);
      if (flags & 2) intern.write(w, item.clientMessageId as string);
      if (images) {
        w.varuint(images.length);
        for (let i = 0; i < images.length; i++) {
          const img = images[i]!;
          intern.write(w, typeof img.id === "string" ? img.id : "");
          intern.write(w, typeof img.fileName === "string" ? img.fileName : "");
          intern.write(w, typeof img.mimeType === "string" ? img.mimeType : "");
          w.varuint(
            typeof img.size === "number" && Number.isFinite(img.size) && img.size >= 0
              ? Math.trunc(img.size)
              : 0,
          );
          intern.write(w, typeof img.path === "string" ? img.path : "");
        }
      }
      return;
    }
    case "assistant_message": {
      w.u8(1);
      const hasMsgId = typeof item.messageId === "string";
      w.u8(hasMsgId ? 1 : 0);
      w.rawStr(typeof item.text === "string" ? item.text : "");
      if (hasMsgId) intern.write(w, item.messageId as string);
      return;
    }
    case "reasoning": {
      w.u8(2);
      w.rawStr(typeof item.text === "string" ? item.text : "");
      return;
    }
    case "tool_call": {
      w.u8(3);
      let flags = 0;
      const mcp =
        item.mcp && typeof item.mcp === "object"
          ? (item.mcp as Record<string, unknown>)
          : undefined;
      if (mcp) flags |= 1;
      if (item.error !== undefined && item.error !== null) flags |= 2;
      const detail =
        item.detail && typeof item.detail === "object"
          ? (item.detail as Record<string, unknown>)
          : undefined;
      if (detail) flags |= 4;
      if (item.metadata !== undefined && item.metadata !== null) flags |= 8;
      w.u8(flags);
      intern.write(w, typeof item.callId === "string" ? item.callId : "");
      intern.write(w, typeof item.name === "string" ? item.name : "");
      intern.write(w, typeof item.status === "string" ? item.status : "");
      if (mcp) {
        intern.write(w, typeof mcp.server === "string" ? mcp.server : "");
        intern.write(w, typeof mcp.tool === "string" ? mcp.tool : "");
      }
      if (flags & 2) writeTpv(w, intern, item.error);
      if (detail) writeToolCallDetail(w, intern, detail);
      if (flags & 8) writeTpv(w, intern, item.metadata);
      return;
    }
    case "todo": {
      w.u8(4);
      const items = Array.isArray(item.items) ? (item.items as Record<string, unknown>[]) : [];
      w.varuint(items.length);
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        let f = it.completed === true ? 1 : 0;
        if (typeof it.status === "string") f |= 2;
        w.u8(f);
        w.rawStr(typeof it.text === "string" ? it.text : "");
        if (f & 2) intern.write(w, it.status as string);
      }
      return;
    }
    case "error": {
      w.u8(5);
      w.rawStr(typeof item.message === "string" ? item.message : "");
      return;
    }
    case "notification": {
      w.u8(6);
      intern.write(w, typeof item.level === "string" ? item.level : "");
      w.rawStr(typeof item.message === "string" ? item.message : "");
      return;
    }
    case "compaction": {
      w.u8(7);
      intern.write(w, typeof item.status === "string" ? item.status : "");
      return;
    }
    case "provider_switch": {
      w.u8(8);
      intern.write(w, typeof item.fromProvider === "string" ? item.fromProvider : "");
      intern.write(w, typeof item.toProvider === "string" ? item.toProvider : "");
      return;
    }
    case "plugin": {
      w.u8(9);
      intern.write(w, typeof item.id === "string" ? item.id : "");
      intern.write(w, typeof item.pluginId === "string" ? item.pluginId : "");
      intern.write(w, typeof item.kind === "string" ? item.kind : "");
      writeTpv(w, intern, item.data ?? null);
      return;
    }
    default: {
      w.u8(10);
      writeTpv(w, intern, item);
      return;
    }
  }
}

function sameMetrics(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as Record<string, unknown> | null;
    const y = b[i] as Record<string, unknown> | null;
    if (x === y) continue;
    if (!x || !y || x.label !== y.label || x.value !== y.value || x.tone !== y.tone) {
      return false;
    }
  }
  return true;
}

function writeAgentMetrics(
  w: ByteWriter,
  intern: InternEncoder,
  metrics: readonly unknown[],
): void {
  w.varuint(metrics.length);
  for (let i = 0; i < metrics.length; i++) {
    const m = metrics[i] as Record<string, unknown> | null;
    const label = m && typeof m.label === "string" ? m.label : "";
    const value = m && typeof m.value === "string" ? m.value : "";
    const tone = m && typeof m.tone === "string" && m.tone.length > 0 ? m.tone : "";
    w.u8(tone.length > 0 ? 1 : 0);
    intern.write(w, label);
    w.rawStr(value);
    if (tone.length > 0) intern.write(w, tone);
  }
}

function writeCompactStatus(w: ByteWriter, intern: InternEncoder, status: string): void {
  const code = COMPACT_STATUS_MAP.get(status);
  if (code !== undefined) {
    w.u8(code);
  } else {
    w.u8(0xff);
    intern.write(w, status);
  }
}

// ---------------------------------------------------------------------------
// Server-Side Session Codec (Daemon <-> Turbopaseo Client, TP1 & TP3)
// ---------------------------------------------------------------------------

export interface DecodedInboundMessage {
  /** True when the typed binary decoder already validated schema invariants. */
  validated: boolean;
  message: unknown;
}

/** Monomorphic reusable op slot for zero-allocation coalescing in TurbopaseoOutboundCoalescer. */
class TpOpSlot {
  // 0=dead, 1=stream_text, 2=agent_upsert, 3=ws_upsert, 4=terminal_output, 5=raw_binary, 6=message, 7=diff_chunk
  tag: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 = 0;
  strA = ""; // agentId / wsId
  strB = ""; // epoch
  strC = ""; // messageId
  strD = ""; // timestamp
  strE = ""; // text
  numA = 0; // itemKind / slot
  numB = 0; // seqStart / totalBytes / dirtyMask (-1 = full diff)
  numC = 0; // seqEnd
  boolA = false; // hasSeq / isStatus
  objA: unknown = undefined; // agent / workspace / msg
  objB: unknown = undefined; // project / turnMetrics
  frame: Uint8Array | null = null;
  chunks: Uint8Array[] = [];
}

export type TpCoalescedOp =
  | {
      kind: "stream_text";
      agentId: string;
      epoch: string;
      itemKind: 0 | 1 | 2;
      messageId: string;
      clientMessageId: string;
      seqStart: number;
      seqEnd: number;
      hasSeq: boolean;
      timestamp: string;
      text: string;
      turnMetrics?: readonly unknown[];
    }
  | {
      kind: "agent_upsert";
      agentId: string;
      agent: Record<string, unknown>;
      project?: Record<string, unknown>;
      isStatus: boolean;
    }
  | {
      kind: "ws_upsert";
      wsId: string;
      workspace: Record<string, unknown>;
    }
  | {
      kind: "terminal_output";
      slot: number;
      chunks: Uint8Array[];
      totalBytes: number;
    }
  | {
      kind: "raw_binary";
      frame: Uint8Array;
    }
  | {
      kind: "message";
      msg: unknown;
    };

export class TurbopaseoServerSession {
  readonly version: 1 | 3;
  private readonly txIntern = new InternEncoder();
  private readonly rxIntern = new InternDecoder();
  private readonly txTs = new TimestampState();
  private readonly rxTs = new TimestampState();
  private readonly txReqId = new ReqIdState();
  private readonly rxReqId = new ReqIdState();
  private readonly writer = new ByteWriter(2048);
  private readonly reader = new ByteReader(new Uint8Array(0));
  private readonly agentCache = new Map<string, Record<string, unknown>>();
  private readonly workspaceCache = new Map<string, Record<string, unknown>>();
  private readonly agentSlots = new Map<string, number>();
  private readonly wsSlots = new Map<string, number>();
  private nextAgentSlot = 0;
  private nextWsSlot = 0;

  // Stream context for ultra-compact OP_AGENT_STREAM_TEXT / OP_AGENT_STREAM_RUN
  private lastStreamAgentId = "";
  private lastStreamEpoch = "";
  private lastStreamSeq = 0;
  private lastStreamHasSeq = false;
  private lastStreamTs = "";
  private lastStreamMsgId = "";

  private readonly deflate?: TpDeflateCodec;
  private readonly nativeLz4?: TpNativeLz4Codec;
  private txLz4Stream?: TpNativeLz4StreamEncoder;
  private rxLz4Stream?: TpNativeLz4StreamDecoder;
  private readonly streamDictEnabled: boolean;
  private readonly statelessIntern: boolean;
  private wanMode = false;
  private zstdEnabled = false;
  private txScratch: Uint8Array = allocFrameBuf(65536);

  constructor(
    deflate?: TpDeflateCodec,
    version: 1 | 3 = TURBOPASEO_PROTOCOL_VERSION,
    options?: {
      streamDict?: boolean;
      nativeLz4?: TpNativeLz4Codec;
      wanMode?: boolean;
      statelessIntern?: boolean;
      zstd?: boolean;
    },
  ) {
    this.deflate = deflate;
    this.nativeLz4 = options?.nativeLz4;
    this.version = version >= 3 ? 3 : 1;
    this.statelessIntern = this.version >= 3 && (options?.statelessIntern ?? false);
    this.txIntern.stateless = this.statelessIntern;
    this.streamDictEnabled =
      this.version >= 3 && !this.statelessIntern && (options?.streamDict ?? true);
    this.wanMode = options?.wanMode ?? false;
    this.zstdEnabled = this.version >= 3 && (options?.zstd ?? false);
  }

  /** Reset per-frame delta cursors (used by stateless multi-viewer broadcast encoder). */
  resetStatelessCursors(): void {
    this.txTs.lastMs = 0;
    this.txTs.lastMsStr = "";
    this.txTs.lastSecBaseMs = 0;
    this.txTs.lastDayBaseSec = 0;
    this.txTs.lastSec = 0;
    this.txTs.lastSecStr = "";
    this.txReqId.lastPrefix = "";
    this.txReqId.lastNum = 0;
    this.lastStreamAgentId = "";
    this.lastStreamEpoch = "";
    this.lastStreamSeq = 0;
    this.lastStreamHasSeq = false;
    this.lastStreamTs = "";
    this.lastStreamMsgId = "";
    this.agentCache.clear();
    this.workspaceCache.clear();
    this.agentSlots.clear();
    this.wsSlots.clear();
  }

  /** Enable higher-ratio dictionary deflate / Zstd on medium/large frames for WAN/relay links. */
  setWanMode(enabled: boolean): void {
    this.wanMode = enabled;
  }

  /** Enable optional TP3 Zstd compression for peers advertising `tp3_zstd`. */
  setZstdEnabled(enabled: boolean): void {
    this.zstdEnabled = this.version >= 3 && enabled;
  }

  /** Encode a native TP3 S2C DIFF_CHUNK (0x27) frame without JSON/base64 overhead. */
  encodeDiffChunk(path: string, hunks: Uint8Array, done: boolean): Uint8Array {
    const v3Flag = this.version >= 3 ? TP_FLAG_V3 : 0;
    this.writer.reset();
    this.writer.u8(TP_MAGIC);
    this.writer.u8(TP_COMP_NONE | v3Flag);
    this.writeDiffChunk(path, hunks, done);
    return this.finalizeFrame(false, 2);
  }

  /**
   * Wrap an opaque Paseo binary frame (e.g. `DiffOpcode.Bodies` or PTY snapshot) in TP3
   * `RAW_BINARY (0x24)` so it benefits from LZ4 stream-dict / persistent Zstd compression.
   */
  encodeRawBinary(frame: Uint8Array, zeroCopy = false): Uint8Array {
    const v3Flag = this.version >= 3 ? TP_FLAG_V3 : 0;
    this.writer.reset();
    this.writer.u8(TP_MAGIC);
    this.writer.u8(TP_COMP_NONE | v3Flag);
    this.writer.u8(TP_S2C.RAW_BINARY);
    this.writer.varuint(frame.byteLength);
    this.writer.bytes(frame);
    return this.finalizeFrame(false, 2, zeroCopy);
  }

  private writeDiffChunk(path: string, hunks: Uint8Array, done: boolean): void {
    const w = this.writer;
    w.u8(TP_S2C.DIFF_CHUNK);
    w.u8(done ? 1 : 0);
    this.txIntern.write(w, path);
    w.varuint(hunks.byteLength);
    if (hunks.byteLength > 0) {
      w.bytes(hunks);
    }
  }

  /** Encode a single outbound WSOutboundMessage to a TP1/TP3 binary frame. */
  encodeOutbound(message: unknown): Uint8Array {
    if (this.statelessIntern) this.resetStatelessCursors();
    const v3Flag = this.version >= 3 ? TP_FLAG_V3 : 0;
    const statelessFlag = this.statelessIntern ? TP_FLAG_STATELESS_INTERN : 0;
    this.writer.reset();
    // Reserve 2-byte header space for uncompressed fast path
    this.writer.u8(TP_MAGIC);
    this.writer.u8(TP_COMP_NONE | v3Flag | statelessFlag);
    this.writeOutboundMessage(message, false);
    return this.finalizeFrame(false, 2);
  }

  /** Encode a batch of outbound WSOutboundMessages into a single TP1/TP3 binary frame. */
  encodeOutboundBatch(messages: readonly unknown[]): Uint8Array {
    if (messages.length === 1) return this.encodeOutbound(messages[0]);
    if (this.version >= 3) {
      const coalescer = new TurbopaseoOutboundCoalescer();
      for (let i = 0; i < messages.length; i++) {
        coalescer.enqueueMessage(messages[i]);
      }
      const flushed = coalescer.flush(this);
      if (flushed) return flushed.frame;
      // If all updates were unchanged no-ops, fall back to encoding the last message so callers expecting a frame always get one
      return this.encodeOutbound(messages[messages.length - 1]);
    }
    this.writer.reset();
    this.writer.u8(TP_MAGIC);
    this.writer.u8(TP_COMP_NONE | TP_FLAG_BATCH);
    this.writer.varuint(messages.length);
    for (let i = 0; i < messages.length; i++) {
      this.writeOutboundMessage(messages[i], false);
    }
    return this.finalizeFrame(true, 2);
  }

  private allocTxBuf(len: number, reuseScratch: boolean): Uint8Array {
    if (!reuseScratch) return allocFrameBuf(len);
    if (this.txScratch.byteLength < len) {
      let cap = this.txScratch.byteLength * 2;
      while (cap < len) cap *= 2;
      this.txScratch = allocFrameBuf(cap);
    }
    return this.txScratch.subarray(0, len);
  }

  /** Appends each frame's payload without its 2-byte header. The caller reserves the space. */
  private writeTerminalChunks(chunks: readonly Uint8Array[]): void {
    const w = this.writer;
    const dst = w.buf;
    const dstIsBuf = HAS_NODE_BUFFER && Buffer.isBuffer(dst);
    for (let c = 0; c < chunks.length; c++) {
      const frame = chunks[c]!;
      const payloadLen = frame.byteLength - 2;
      if (payloadLen <= 0) continue;
      if (payloadLen <= 48) {
        let p = w.pos;
        for (let k = 2; k < frame.byteLength; k++) dst[p++] = frame[k]!;
        w.pos = p;
      } else if (dstIsBuf && Buffer.isBuffer(frame)) {
        frame.copy(dst, w.pos, 2, frame.byteLength);
        w.pos += payloadLen;
      } else {
        dst.set(frame.subarray(2), w.pos);
        w.pos += payloadLen;
      }
    }
  }

  /** @internal Monomorphic pooled slot encoder used by TurbopaseoOutboundCoalescer. */
  encodeCoalescedSlots(
    slots: readonly TpOpSlot[],
    count: number,
    journalSeq?: number,
    zeroCopy = false,
  ): Uint8Array | null {
    const w = this.writer;
    w.reset();
    w.u8(TP_MAGIC);
    w.u8(TP_COMP_NONE | TP_FLAG_V3);
    w.u8(0);

    let emitted = 0;
    for (let i = 0; i < count; i++) {
      const op = slots[i]!;
      switch (op.tag) {
        case 0:
          break;
        case 1:
          this.writeAgentStreamRun(
            op.strA,
            op.strB,
            op.numA as 0 | 1 | 2,
            op.strC,
            "",
            op.numB,
            op.numC,
            op.boolA,
            op.strD,
            op.strE,
            op.objB as readonly unknown[] | undefined,
          );
          emitted++;
          break;
        case 2:
          if (
            this.writeAgentSnapshot(
              op.objA as Record<string, unknown>,
              op.objB as Record<string, unknown> | undefined,
              op.boolA,
              true,
              true,
              op.numB >= 0 ? op.numB : undefined,
            )
          ) {
            emitted++;
          }
          break;
        case 3:
          if (
            this.writeWorkspaceDescriptor(
              op.objA as Record<string, unknown>,
              true,
              true,
              op.numB >= 0 ? op.numB : undefined,
            )
          ) {
            emitted++;
          }
          break;
        case 4: {
          w.u8(TP_S2C.TERMINAL_OUTPUT);
          w.u8(op.numA & 0xff);
          w.varuint(op.numB);
          w.ensure(op.numB);
          this.writeTerminalChunks(op.chunks);
          emitted++;
          break;
        }
        case 5: {
          const frame = op.frame!;
          w.u8(TP_S2C.RAW_BINARY);
          w.varuint(frame.byteLength);
          w.bytes(frame);
          emitted++;
          break;
        }
        case 6:
          if (this.writeOutboundMessage(op.objA, true)) {
            emitted++;
          }
          break;
        case 7:
          this.writeDiffChunk(op.strA, op.frame ?? new Uint8Array(0), op.boolA);
          emitted++;
          break;
      }
    }

    if (emitted === 0) return null;
    if (this.version >= 3 && journalSeq !== undefined && journalSeq > 0) {
      w.u8(TP_S2C.JOURNAL_SYNC);
      w.varuint(journalSeq);
      emitted++;
    }
    if (emitted === 1) {
      return this.finalizeFrame(false, 3, zeroCopy);
    }
    if (emitted < 128) {
      w.buf[1] = TP_COMP_NONE | TP_FLAG_V3 | TP_FLAG_BATCH;
      w.buf[2] = emitted;
      return this.finalizeFrame(true, 2, zeroCopy);
    }
    const countBytes = emitted < 0x4000 ? 2 : 3;
    const shift = countBytes - 1;
    w.ensure(shift);
    w.buf.copyWithin(2 + countBytes, 3, w.pos);
    w.pos += shift;
    w.buf[1] = TP_COMP_NONE | TP_FLAG_V3 | TP_FLAG_BATCH;
    let p = 2;
    let n = emitted >>> 0;
    while (n >= 0x80) {
      w.buf[p++] = (n & 0x7f) | 0x80;
      n >>>= 7;
    }
    w.buf[p] = n;
    return this.finalizeFrame(true, 2, zeroCopy);
  }

  /**
   * Encode pre-coalesced TP3 operations into a single super-frame.
   * Returns `null` when every queued op turned out to be an unchanged state no-op.
   */
  encodeCoalesced(ops: readonly (TpCoalescedOp | null)[], zeroCopy = false): Uint8Array | null {
    const w = this.writer;
    w.reset();
    // Reserve 3 bytes: [0]=magic, [1]=flags, [2]=single-byte batch count (fast path < 128 ops)
    w.u8(TP_MAGIC);
    w.u8(TP_COMP_NONE | TP_FLAG_V3);
    w.u8(0);

    let emitted = 0;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op === null || op === undefined) continue;
      switch (op.kind) {
        case "stream_text":
          this.writeAgentStreamRun(
            op.agentId,
            op.epoch,
            op.itemKind,
            op.messageId,
            op.clientMessageId,
            op.seqStart,
            op.seqEnd,
            op.hasSeq,
            op.timestamp,
            op.text,
            op.turnMetrics,
          );
          emitted++;
          break;
        case "agent_upsert":
          if (this.writeAgentSnapshot(op.agent, op.project, op.isStatus, true, true)) {
            emitted++;
          }
          break;
        case "ws_upsert":
          if (this.writeWorkspaceDescriptor(op.workspace, true, true)) {
            emitted++;
          }
          break;
        case "terminal_output":
          w.u8(TP_S2C.TERMINAL_OUTPUT);
          w.u8(op.slot & 0xff);
          w.varuint(op.totalBytes);
          w.ensure(op.totalBytes);
          for (let c = 0; c < op.chunks.length; c++) {
            w.bytes(op.chunks[c]!);
          }
          emitted++;
          break;
        case "raw_binary":
          w.u8(TP_S2C.RAW_BINARY);
          w.varuint(op.frame.byteLength);
          w.bytes(op.frame);
          emitted++;
          break;
        case "message":
          if (this.writeOutboundMessage(op.msg, true)) {
            emitted++;
          }
          break;
      }
    }

    if (emitted === 0) return null;

    if (emitted === 1) {
      // Single op: skip byte 2 placeholder, emit unbatched TP3 frame
      return this.finalizeFrame(false, 3, zeroCopy);
    }
    if (emitted < 128) {
      w.buf[1] = TP_COMP_NONE | TP_FLAG_V3 | TP_FLAG_BATCH;
      w.buf[2] = emitted;
      return this.finalizeFrame(true, 2, zeroCopy);
    }
    // >= 128 ops: make room for multi-byte varuint count at offset 2
    const countBytes = emitted < 0x4000 ? 2 : 3;
    const shift = countBytes - 1;
    w.ensure(shift);
    w.buf.copyWithin(2 + countBytes, 3, w.pos);
    w.pos += shift;
    w.buf[1] = TP_COMP_NONE | TP_FLAG_V3 | TP_FLAG_BATCH;
    let p = 2;
    let n = emitted >>> 0;
    while (n >= 0x80) {
      w.buf[p++] = (n & 0x7f) | 0x80;
      n >>>= 7;
    }
    w.buf[p] = n;
    return this.finalizeFrame(true, 2, zeroCopy);
  }

  private finalizeFrame(isBatch: boolean, payloadStart: number, reuseScratch = false): Uint8Array {
    const totalLen = this.writer.pos;
    const rawLen = totalLen - payloadStart;
    const v3Flag = this.version >= 3 ? TP_FLAG_V3 : 0;
    const batchFlag = isBatch ? TP_FLAG_BATCH : 0;
    const statelessFlag = this.statelessIntern ? TP_FLAG_STATELESS_INTERN : 0;
    const maxLz4 = this.version >= 3 ? TP3_LZ4_MAX_BYTES : TP_LZ4_MAX_BYTES;

    // TP3 high-ratio path:
    // - Zstd with preset dictionary (TP3_ZSTD_DICT) for >= 2 KiB WAN frames or > 256 KiB frames
    // - Preset-dictionary raw deflate fallback for >= 16 KiB WAN frames or > 256 KiB frames
    const preferZstd =
      this.version >= 3 &&
      this.zstdEnabled &&
      (this.deflate?.zstdCompressDict !== undefined || this.deflate?.zstdCompress !== undefined) &&
      ((this.wanMode && rawLen >= TP3_WAN_ZSTD_MIN_BYTES) || rawLen > maxLz4);
    if (preferZstd) {
      const rawPayload = this.writer.buf.subarray(payloadStart, totalLen);
      const compressed = this.deflate!.zstdCompressDict
        ? this.deflate!.zstdCompressDict(rawPayload, 3, TP3_ZSTD_DICT)
        : this.deflate!.zstdCompress!(rawPayload, 3);
      let lenPrefixSize = 4;
      if (rawLen < 0x80) lenPrefixSize = 1;
      else if (rawLen < 0x4000) lenPrefixSize = 2;
      else if (rawLen < 0x20_0000) lenPrefixSize = 3;
      if (compressed.byteLength + lenPrefixSize < rawLen) {
        const out = this.allocTxBuf(2 + lenPrefixSize + compressed.byteLength, reuseScratch);
        out[0] = TP_MAGIC;
        out[1] = TP_COMP_DEFLATE_DICT | TP_FLAG_ZSTD | batchFlag | v3Flag | statelessFlag;
        let p = 2;
        let n = rawLen >>> 0;
        while (n >= 0x80) {
          out[p++] = (n & 0x7f) | 0x80;
          n >>>= 7;
        }
        out[p++] = n;
        if (HAS_NODE_BUFFER && Buffer.isBuffer(compressed) && Buffer.isBuffer(out)) {
          compressed.copy(out, p, 0, compressed.byteLength);
        } else {
          out.set(compressed, p);
        }
        return out;
      }
    }
    const preferHighRatio =
      this.version >= 3 &&
      rawLen >= TP3_DICT_DEFLATE_MIN_BYTES &&
      (rawLen > maxLz4 || this.wanMode);
    if (preferHighRatio && this.deflate?.deflateDict !== undefined) {
      const rawPayload = this.writer.buf.subarray(payloadStart, totalLen);
      const compressed = this.deflate.deflateDict(rawPayload, 5, TP3_STATIC_DICT);
      let lenPrefixSize = 4;
      if (rawLen < 0x80) lenPrefixSize = 1;
      else if (rawLen < 0x4000) lenPrefixSize = 2;
      else if (rawLen < 0x20_0000) lenPrefixSize = 3;
      if (compressed.byteLength + lenPrefixSize < rawLen) {
        const out = this.allocTxBuf(2 + lenPrefixSize + compressed.byteLength, reuseScratch);
        out[0] = TP_MAGIC;
        out[1] = TP_COMP_DEFLATE_DICT | batchFlag | v3Flag | statelessFlag;
        let p = 2;
        let n = rawLen >>> 0;
        while (n >= 0x80) {
          out[p++] = (n & 0x7f) | 0x80;
          n >>>= 7;
        }
        out[p++] = n;
        if (HAS_NODE_BUFFER && Buffer.isBuffer(compressed) && Buffer.isBuffer(out)) {
          compressed.copy(out, p, 0, compressed.byteLength);
        } else {
          out.set(compressed, p);
        }
        return out;
      }
    }

    // TP3 rolling 64 KiB stream-dictionary LZ4 path (pre-seeded with TP3_STATIC_DICT)
    if (this.streamDictEnabled && rawLen <= maxLz4) {
      if (rawLen >= TP3_STREAM_LZ4_MIN_BYTES) {
        if (!this.txLz4Stream) {
          this.txLz4Stream = this.nativeLz4?.createStreamEncoder
            ? this.nativeLz4.createStreamEncoder(TP3_STATIC_DICT)
            : new Lz4StreamEncoder();
        }
        const compressed = this.txLz4Stream.compressAndAdvance(
          this.writer.buf,
          payloadStart,
          rawLen,
        );
        let lenPrefixSize = 4;
        if (rawLen < 0x80) lenPrefixSize = 1;
        else if (rawLen < 0x4000) lenPrefixSize = 2;
        else if (rawLen < 0x20_0000) lenPrefixSize = 3;
        if (compressed.byteLength + lenPrefixSize < rawLen) {
          const out = this.allocTxBuf(2 + lenPrefixSize + compressed.byteLength, reuseScratch);
          out[0] = TP_MAGIC;
          out[1] = TP_COMP_LZ4 | batchFlag | TP_FLAG_V3 | TP_FLAG_STREAM_DICT;
          let p = 2;
          let n = rawLen >>> 0;
          while (n >= 0x80) {
            out[p++] = (n & 0x7f) | 0x80;
            n >>>= 7;
          }
          out[p++] = n;
          if (HAS_NODE_BUFFER && Buffer.isBuffer(compressed) && Buffer.isBuffer(out)) {
            compressed.copy(out, p, 0, compressed.byteLength);
          } else {
            out.set(compressed, p);
          }
          return out;
        }
        // Incompressible: emit raw WITH TP_FLAG_STREAM_DICT so decoder stays in lockstep
        const out = this.allocTxBuf(2 + rawLen, reuseScratch);
        out[0] = TP_MAGIC;
        out[1] = TP_COMP_NONE | batchFlag | TP_FLAG_V3 | TP_FLAG_STREAM_DICT;
        if (HAS_NODE_BUFFER && Buffer.isBuffer(this.writer.buf) && Buffer.isBuffer(out)) {
          this.writer.buf.copy(out, 2, payloadStart, totalLen);
        } else {
          out.set(this.writer.buf.subarray(payloadStart, totalLen), 2);
        }
        return out;
      }
      if (rawLen >= TP3_STREAM_HIST_MIN_BYTES) {
        if (!this.txLz4Stream) {
          this.txLz4Stream = this.nativeLz4?.createStreamEncoder
            ? this.nativeLz4.createStreamEncoder(TP3_STATIC_DICT)
            : new Lz4StreamEncoder();
        }
        this.txLz4Stream.recordUncompressed(this.writer.buf, payloadStart, rawLen);
        if (payloadStart === 2) {
          this.writer.buf[1] = TP_COMP_NONE | batchFlag | TP_FLAG_V3 | TP_FLAG_STREAM_DICT;
          return reuseScratch ? this.writer.buf.subarray(0, totalLen) : this.writer.sliceCopy();
        }
        const out = this.allocTxBuf(2 + rawLen, reuseScratch);
        out[0] = TP_MAGIC;
        out[1] = TP_COMP_NONE | batchFlag | TP_FLAG_V3 | TP_FLAG_STREAM_DICT;
        if (HAS_NODE_BUFFER && Buffer.isBuffer(this.writer.buf) && Buffer.isBuffer(out)) {
          this.writer.buf.copy(out, 2, payloadStart, totalLen);
        } else {
          out.set(this.writer.buf.subarray(payloadStart, totalLen), 2);
        }
        return out;
      }
    }

    const minComp = this.version >= 3 ? TP3_MIN_COMPRESS_BYTES : TP_MIN_COMPRESS_BYTES;
    if (rawLen >= minComp) {
      const rawPayload = this.writer.buf.subarray(payloadStart, totalLen);
      const useDeflate = this.deflate !== undefined && rawLen > maxLz4;
      let compressed: Uint8Array;
      if (useDeflate) compressed = this.deflate!.deflate(rawPayload, 4);
      else if (this.nativeLz4) compressed = this.nativeLz4.compressBlock(rawPayload);
      else compressed = lz4CompressBlock(rawPayload);
      const compFlag = useDeflate ? TP_COMP_DEFLATE_RAW : TP_COMP_LZ4;
      let lenPrefixSize = 4;
      if (rawLen < 0x80) lenPrefixSize = 1;
      else if (rawLen < 0x4000) lenPrefixSize = 2;
      else if (rawLen < 0x20_0000) lenPrefixSize = 3;
      if (compressed.byteLength + lenPrefixSize < rawLen) {
        const out = this.allocTxBuf(2 + lenPrefixSize + compressed.byteLength, reuseScratch);
        out[0] = TP_MAGIC;
        out[1] = compFlag | batchFlag | v3Flag | statelessFlag;
        let p = 2;
        let n = rawLen >>> 0;
        while (n >= 0x80) {
          out[p++] = (n & 0x7f) | 0x80;
          n >>>= 7;
        }
        out[p++] = n;
        out.set(compressed, p);
        return out;
      }
    }
    if (payloadStart === 2) {
      return reuseScratch ? this.writer.buf.subarray(0, totalLen) : this.writer.sliceCopy();
    }
    if (reuseScratch && payloadStart === 3) {
      // Shift 2-byte header forward by 1 byte in-place to avoid allocating or copying the whole payload
      this.writer.buf[1] = TP_MAGIC;
      this.writer.buf[2] = TP_COMP_NONE | batchFlag | v3Flag | statelessFlag;
      return this.writer.buf.subarray(1, totalLen);
    }
    const out = this.allocTxBuf(2 + rawLen, reuseScratch);
    out[0] = TP_MAGIC;
    out[1] = TP_COMP_NONE | batchFlag | v3Flag | statelessFlag;
    if (HAS_NODE_BUFFER && Buffer.isBuffer(this.writer.buf) && Buffer.isBuffer(out)) {
      this.writer.buf.copy(out, 2, payloadStart, totalLen);
    } else {
      out.set(this.writer.buf.subarray(payloadStart, totalLen), 2);
    }
    return out;
  }

  private writeAgentRef(w: ByteWriter, agentId: string): void {
    const slot = this.agentSlots.get(agentId);
    if (slot !== undefined) {
      w.varuint((slot << 1) | 1);
    } else {
      w.u8(0);
      this.txIntern.write(w, agentId);
    }
  }

  private writeOutboundMessage(raw: unknown, suppressNoop: boolean): boolean {
    const w = this.writer;
    if (!raw || typeof raw !== "object") {
      w.u8(TP_S2C.GENERIC_TOP);
      writeTpv(w, this.txIntern, raw);
      return true;
    }
    const envelope = raw as Record<string, unknown>;
    if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") {
      w.u8(TP_S2C.GENERIC_TOP);
      writeTpv(w, this.txIntern, envelope);
      return true;
    }
    const msg = envelope.message as Record<string, unknown>;
    const msgType = typeof msg.type === "string" ? msg.type : "";
    const payload =
      msg.payload && typeof msg.payload === "object"
        ? (msg.payload as Record<string, unknown>)
        : undefined;

    if (!payload) {
      w.u8(TP_S2C.GENERIC_SESSION);
      this.txIntern.write(w, msgType);
      writeTpv(w, this.txIntern, msg.payload ?? null);
      return true;
    }

    switch (msgType) {
      case "pong": {
        w.u8(TP_S2C.PONG);
        this.txReqId.write(w, typeof payload.requestId === "string" ? payload.requestId : "");
        const sent = typeof payload.clientSentAt === "number" ? payload.clientSentAt : 0;
        const srv = typeof payload.serverTimestamp === "number" ? payload.serverTimestamp : sent;
        w.varuint(sent);
        w.varsint(srv - sent);
        return true;
      }
      case "agent_stream": {
        const event = payload.event as Record<string, unknown> | undefined;
        if (
          this.version < 3 &&
          event?.type === "timeline" &&
          Array.isArray(event.turnMetrics) &&
          event.turnMetrics.length > 0
        ) {
          break;
        }
        this.writeAgentStream(payload);
        return true;
      }
      case "agent_update": {
        if (payload.kind === "remove" && typeof payload.agentId === "string") {
          this.agentCache.delete(payload.agentId);
          this.agentSlots.delete(payload.agentId);
          w.u8(TP_S2C.AGENT_REMOVE);
          this.txIntern.write(w, payload.agentId);
          return true;
        }
        if (payload.kind === "upsert" && payload.agent && typeof payload.agent === "object") {
          const agent = payload.agent as Record<string, unknown>;
          if (this.version < 3 && this.hasSessionMetrics(agent)) {
            this.agentCache.delete(String(agent.id ?? ""));
            break;
          }
          const project =
            payload.project && typeof payload.project === "object"
              ? (payload.project as Record<string, unknown>)
              : undefined;
          return this.writeAgentSnapshot(agent, project, false, true, suppressNoop);
        }
        break;
      }
      case "agent_status": {
        if (payload.info && typeof payload.info === "object") {
          const agent = payload.info as Record<string, unknown>;
          if (this.version < 3 && this.hasSessionMetrics(agent)) {
            this.agentCache.delete(String(agent.id ?? ""));
            break;
          }
          return this.writeAgentSnapshot(agent, undefined, true, true, suppressNoop);
        }
        break;
      }
      case "workspace_update": {
        if (payload.kind === "remove" && typeof payload.id === "string") {
          this.workspaceCache.delete(payload.id);
          this.wsSlots.delete(payload.id);
          w.u8(TP_S2C.WORKSPACE_REMOVE);
          this.txIntern.write(w, payload.id);
          let flags = 0;
          const ep =
            payload.emptyProject && typeof payload.emptyProject === "object"
              ? (payload.emptyProject as Record<string, unknown>)
              : undefined;
          if (ep) flags |= 1;
          if (typeof payload.removedProjectId === "string") flags |= 2;
          w.u8(flags);
          if (ep) writeProjectDescriptor(w, this.txIntern, ep);
          if (flags & 2) this.txIntern.write(w, payload.removedProjectId as string);
          return true;
        }
        if (
          payload.kind === "upsert" &&
          payload.workspace &&
          typeof payload.workspace === "object"
        ) {
          return this.writeWorkspaceDescriptor(
            payload.workspace as Record<string, unknown>,
            true,
            suppressNoop,
          );
        }
        break;
      }
      case "fetch_agents_response": {
        const entries = Array.isArray(payload.entries)
          ? (payload.entries as Record<string, unknown>[])
          : [];
        if (this.version < 3 && entries.some((entry) => this.hasSessionMetrics(entry.agent))) {
          for (const { agent } of entries) {
            if (
              agent &&
              typeof agent === "object" &&
              "id" in agent &&
              typeof agent.id === "string"
            ) {
              this.agentCache.delete(agent.id);
            }
          }
          break;
        }
        w.u8(TP_S2C.FETCH_AGENTS_RESP);
        let flags = 0;
        if (typeof payload.subscriptionId === "string") flags |= 1;
        if (typeof payload.requestId === "string") flags |= 2;
        if (typeof payload.error === "string") flags |= 4;
        w.u8(flags);
        if (flags & 2) this.txReqId.write(w, payload.requestId as string);
        if (flags & 1) this.txIntern.write(w, payload.subscriptionId as string);
        if (flags & 4) w.rawStr(payload.error as string);
        w.varuint(entries.length);
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i]!;
          const ag =
            e.agent && typeof e.agent === "object" ? (e.agent as Record<string, unknown>) : {};
          const proj =
            e.project && typeof e.project === "object"
              ? (e.project as Record<string, unknown>)
              : undefined;
          this.writeAgentSnapshot(ag, proj, false, false, false);
        }
        return true;
      }
      case "fetch_workspaces_response": {
        w.u8(TP_S2C.FETCH_WORKSPACES_RESP);
        let flags = 0;
        if (typeof payload.subscriptionId === "string") flags |= 1;
        if (typeof payload.requestId === "string") flags |= 2;
        if (typeof payload.error === "string") flags |= 4;
        w.u8(flags);
        if (flags & 2) this.txReqId.write(w, payload.requestId as string);
        if (flags & 1) this.txIntern.write(w, payload.subscriptionId as string);
        if (flags & 4) w.rawStr(payload.error as string);
        const entries = Array.isArray(payload.entries)
          ? (payload.entries as Record<string, unknown>[])
          : [];
        w.varuint(entries.length);
        for (let i = 0; i < entries.length; i++) {
          this.writeWorkspaceDescriptor(entries[i]!, false, false);
        }
        const emptyProjects = Array.isArray(payload.emptyProjects)
          ? (payload.emptyProjects as Record<string, unknown>[])
          : [];
        w.varuint(emptyProjects.length);
        for (let i = 0; i < emptyProjects.length; i++) {
          writeProjectDescriptor(w, this.txIntern, emptyProjects[i]!);
        }
        return true;
      }
      case "fetch_agent_timeline_response": {
        if (
          this.version < 3 &&
          Array.isArray(payload.entries) &&
          payload.entries.some((entry) => entry?.turnMetrics?.length > 0)
        ) {
          break;
        }
        this.writeFetchTimelineResp(payload);
        return true;
      }
      case "file_explorer_response": {
        if (payload.binaryTransfer !== undefined) break;
        w.u8(TP_S2C.FILE_EXPLORER_RESP);
        const isFile = payload.mode === "file";
        let flags = isFile ? 1 : 0;
        if (typeof payload.error === "string") flags |= 2;
        if (typeof payload.requestId === "string") flags |= 4;
        w.u8(flags);
        if (flags & 4) this.txReqId.write(w, payload.requestId as string);
        this.txIntern.write(w, typeof payload.cwd === "string" ? payload.cwd : "");
        this.txIntern.write(w, typeof payload.path === "string" ? payload.path : "");
        if (flags & 2) w.rawStr(payload.error as string);
        if (isFile) {
          const fileObj =
            payload.file && typeof payload.file === "object"
              ? (payload.file as Record<string, unknown>)
              : undefined;
          w.rawStr(typeof fileObj?.content === "string" ? fileObj.content : "");
        } else {
          const dirObj =
            payload.directory && typeof payload.directory === "object"
              ? (payload.directory as Record<string, unknown>)
              : undefined;
          const entries = Array.isArray(dirObj?.entries)
            ? (dirObj.entries as Record<string, unknown>[])
            : [];
          w.varuint(entries.length);
          for (let i = 0; i < entries.length; i++) {
            const e = entries[i]!;
            this.txIntern.write(w, typeof e.name === "string" ? e.name : "");
            this.txIntern.write(w, typeof e.path === "string" ? e.path : "");
            let k = 2;
            if (e.kind === "file") k = 0;
            else if (e.kind === "directory") k = 1;
            const hasSize = typeof e.size === "number";
            w.u8(k | (hasSize ? 4 : 0));
            if (k === 2) this.txIntern.write(w, typeof e.kind === "string" ? e.kind : "");
            if (hasSize) w.varuint(e.size as number);
          }
        }
        return true;
      }
      case "project.list.response": {
        w.u8(TP_S2C.PROJECTS_LIST);
        this.txReqId.write(w, typeof payload.requestId === "string" ? payload.requestId : "");
        const projects = Array.isArray(payload.projects)
          ? (payload.projects as Record<string, unknown>[])
          : [];
        w.varuint(projects.length);
        for (let i = 0; i < projects.length; i++) {
          writeProjectDescriptor(w, this.txIntern, projects[i]!);
        }
        return true;
      }
      case "send_agent_message_response": {
        w.u8(TP_S2C.SEND_MSG_RESP);
        let flags = payload.accepted === true ? 1 : 0;
        if (typeof payload.error === "string") flags |= 2;
        if (typeof payload.deliveryStatus === "string") flags |= 4;
        if (payload.accepted === false) flags |= 8;
        w.u8(flags);
        this.txReqId.write(w, typeof payload.requestId === "string" ? payload.requestId : "");
        if (flags & 4) this.txIntern.write(w, payload.deliveryStatus as string);
        if (flags & 2) w.rawStr(payload.error as string);
        return true;
      }
      case "agent.timeline.set_subscription.response":
      case "session.events.set_subscription.response":
      case "browser.host.register.response": {
        let subKind = 2;
        if (msgType === SUB_RESP_TYPES[0]) subKind = 0;
        else if (msgType === SUB_RESP_TYPES[1]) subKind = 1;
        w.u8(TP_S2C.SUBSCRIPTION_RESP);
        let flags = subKind;
        if (typeof payload.subscriptionId === "string") flags |= 4;
        if (typeof payload.error === "string") flags |= 8;
        if (typeof payload.requestId === "string") flags |= 16;
        w.u8(flags);
        if (flags & 16) this.txReqId.write(w, payload.requestId as string);
        if (flags & 4) this.txIntern.write(w, payload.subscriptionId as string);
        if (flags & 8) w.rawStr(payload.error as string);
        return true;
      }
      case "agent.timeline.replacement":
      case "agent.timeline.rewind": {
        w.u8(TP_S2C.TIMELINE_INVALIDATE);
        w.u8(msgType === "agent.timeline.rewind" ? 1 : 0);
        this.txIntern.write(w, typeof payload.agentId === "string" ? payload.agentId : "");
        return true;
      }
      case "rpc_error": {
        w.u8(TP_S2C.RPC_ERROR);
        let flags = 0;
        if (typeof payload.requestId === "string") flags |= 1;
        if (typeof payload.code === "string") flags |= 2;
        w.u8(flags);
        if (flags & 1) this.txReqId.write(w, payload.requestId as string);
        w.rawStr(typeof payload.error === "string" ? payload.error : "Request failed");
        if (flags & 2) this.txIntern.write(w, payload.code as string);
        return true;
      }
      case "agent.background_work.update": {
        w.u8(TP_S2C.BACKGROUND_WORK);
        this.txIntern.write(w, typeof payload.agentId === "string" ? payload.agentId : "");
        const items = Array.isArray(payload.items)
          ? (payload.items as Record<string, unknown>[])
          : [];
        w.varuint(items.length);
        for (let i = 0; i < items.length; i++) {
          const it = items[i]!;
          this.txIntern.write(w, typeof it.id === "string" ? it.id : "");
          this.txIntern.write(w, typeof it.kind === "string" ? it.kind : "");
          let f = it.canStop === true ? 4 : 0;
          if (typeof it.description === "string") f |= 1;
          if (typeof it.command === "string") f |= 2;
          if (typeof it.stopToken === "string") f |= 8;
          w.u8(f);
          this.txTs.write(w, this.txIntern, typeof it.startedAt === "string" ? it.startedAt : "");
          if (f & 1) w.rawStr(it.description as string);
          if (f & 2) w.rawStr(it.command as string);
          if (f & 8) this.txIntern.write(w, it.stopToken as string);
        }
        return true;
      }
      case "agent.queue.update": {
        if (this.version >= 3) {
          w.u8(TP_S2C.QUEUE_UPDATE);
          writeTpv(w, this.txIntern, payload);
          return true;
        }
        break;
      }
      case "fs.file.update": {
        if (this.version >= 3 && payload.version && typeof payload.version === "object") {
          if (this.writeFsFileUpdate(payload, payload.version as Record<string, unknown>))
            return true;
        }
        break;
      }
    }

    // Generic binary session fallback
    w.u8(TP_S2C.GENERIC_SESSION);
    this.txIntern.write(w, msgType);
    writeTpv(w, this.txIntern, payload);
    return true;
  }

  /** Returns false for a status that only the generic session frame can carry. */
  private writeFsFileUpdate(
    payload: Record<string, unknown>,
    ver: Record<string, unknown>,
  ): boolean {
    let statusTag: 0 | 1 | 2;
    if (ver.status === "ready") statusTag = 0;
    else if (ver.status === "missing") statusTag = 1;
    else if (ver.status === "error") statusTag = 2;
    else return false;

    const w = this.writer;
    w.u8(TP_S2C.FS_FILE_UPDATE);
    this.txIntern.write(
      w,
      typeof payload.subscriptionId === "string" ? payload.subscriptionId : "",
    );
    w.u8(statusTag);
    this.txIntern.write(w, typeof ver.cwd === "string" ? ver.cwd : "");
    this.txIntern.write(w, typeof ver.path === "string" ? ver.path : "");
    if (statusTag === 0) {
      let kindTag = -1;
      if (ver.kind === "text") kindTag = 0;
      else if (ver.kind === "image") kindTag = 1;
      else if (ver.kind === "binary") kindTag = 2;
      let opt = 0;
      if (typeof ver.revision === "string") opt |= 1;
      if (kindTag >= 0) opt |= 2;
      if (typeof ver.mimeType === "string") opt |= 4;
      w.u8(opt);
      w.varuint(typeof ver.size === "number" && ver.size >= 0 ? Math.trunc(ver.size) : 0);
      this.txTs.write(w, this.txIntern, typeof ver.modifiedAt === "string" ? ver.modifiedAt : "");
      if (opt & 1) this.txIntern.write(w, ver.revision as string);
      if (opt & 2) w.u8(kindTag);
      if (opt & 4) this.txIntern.write(w, ver.mimeType as string);
    } else if (statusTag === 2) {
      w.rawStr(typeof ver.error === "string" ? ver.error : "");
    }
    return true;
  }

  // Use generic session frames for metrics so v1 readers keep the existing compact layout.
  private hasSessionMetrics(agent: unknown): boolean {
    if (!agent || typeof agent !== "object") return false;
    const metrics = (agent as Record<string, unknown>).sessionMetrics;
    return Array.isArray(metrics) && metrics.length > 0;
  }

  private writeAgentStreamRun(
    agentId: string,
    epoch: string,
    kind: 0 | 1 | 2,
    msgId: string,
    clientMsgId: string,
    seqStart: number,
    seqEnd: number,
    hasSeq: boolean,
    ts: string,
    text: string,
    turnMetrics?: readonly unknown[],
  ): void {
    const w = this.writer;
    let sf = kind;
    const needAgent = agentId !== this.lastStreamAgentId;
    const needEpoch = epoch !== this.lastStreamEpoch;
    const seqSequential =
      !needAgent &&
      !needEpoch &&
      hasSeq &&
      this.lastStreamHasSeq &&
      seqStart === this.lastStreamSeq + 1;
    const needSeq = !seqSequential;
    const hasSeqSpan = hasSeq && seqEnd > seqStart;
    const needTs = ts !== this.lastStreamTs;
    const needMsgId = kind !== 1 && msgId !== this.lastStreamMsgId;
    const needClientMsgId = kind === 2 && clientMsgId.length > 0;
    const hasMetrics = turnMetrics !== undefined && turnMetrics.length > 0;
    const hasExt = needMsgId || needClientMsgId || hasMetrics;

    if (needAgent) sf |= 1 << 2;
    if (needEpoch) sf |= 1 << 3;
    if (needSeq) sf |= 1 << 4;
    if (hasSeqSpan) sf |= 1 << 5;
    if (needTs) sf |= 1 << 6;
    if (hasExt) sf |= 1 << 7;

    w.u8(TP_S2C.AGENT_STREAM_RUN);
    w.u8(sf);
    if (needAgent) {
      this.writeAgentRef(w, agentId);
      this.lastStreamAgentId = agentId;
    }
    if (needEpoch) {
      this.txIntern.write(w, epoch);
      this.lastStreamEpoch = epoch;
    }
    if (needSeq) {
      w.varuint(hasSeq ? seqStart + 1 : 0);
    }
    if (hasSeqSpan) {
      w.varuint(seqEnd - seqStart);
    }
    this.lastStreamHasSeq = hasSeq;
    this.lastStreamSeq = seqEnd;
    if (needTs) {
      this.txTs.write(w, this.txIntern, ts);
      this.lastStreamTs = ts;
    }
    if (hasExt) {
      let ext = 0;
      if (needMsgId) ext |= 1;
      if (needClientMsgId) ext |= 2;
      if (hasMetrics) ext |= 4;
      w.u8(ext);
      if (needMsgId) {
        this.txIntern.write(w, msgId);
        this.lastStreamMsgId = msgId;
      }
      if (needClientMsgId) {
        this.txIntern.write(w, clientMsgId);
      }
      if (hasMetrics) {
        writeAgentMetrics(w, this.txIntern, turnMetrics!);
      }
    }
    w.rawStr(text);
  }

  private writeAgentStream(payload: Record<string, unknown>): void {
    const w = this.writer;
    const agentId = typeof payload.agentId === "string" ? payload.agentId : "";
    const ts = typeof payload.timestamp === "string" ? payload.timestamp : "";
    const epoch = typeof payload.epoch === "string" ? payload.epoch : "";
    const hasSeq = typeof payload.seq === "number";
    const seq = hasSeq ? (payload.seq as number) : 0;
    const event =
      payload.event && typeof payload.event === "object"
        ? (payload.event as Record<string, unknown>)
        : undefined;
    const evType = typeof event?.type === "string" ? event.type : "";

    // TP3 native turn_completed
    if (this.version >= 3 && evType === "turn_completed") {
      const turnId = typeof event?.turnId === "string" ? event.turnId : "";
      let rawMetrics: unknown[] = [];
      if (Array.isArray(event?.metrics)) rawMetrics = event.metrics;
      else if (Array.isArray(event?.turnMetrics)) rawMetrics = event.turnMetrics;
      let flags = 0;
      const needAgent = agentId !== this.lastStreamAgentId;
      const needTs = ts !== this.lastStreamTs;
      if (needAgent) flags |= 1;
      if (needTs) flags |= 2;
      if (turnId.length > 0) flags |= 4;
      w.u8(TP_S2C.TURN_COMPLETED);
      w.u8(flags);
      if (needAgent) {
        this.writeAgentRef(w, agentId);
        this.lastStreamAgentId = agentId;
      }
      if (needTs) {
        this.txTs.write(w, this.txIntern, ts);
        this.lastStreamTs = ts;
      }
      if (turnId.length > 0) this.txIntern.write(w, turnId);
      writeAgentMetrics(w, this.txIntern, rawMetrics);
      return;
    }

    // Compact fast path for assistant_message, reasoning, and text-only user_message
    if (evType === "timeline" && event?.item && typeof event.item === "object") {
      const item = event.item as Record<string, unknown>;
      const itemType = item.type;
      if (
        itemType === "assistant_message" ||
        itemType === "reasoning" ||
        (itemType === "user_message" && !Array.isArray(item.images))
      ) {
        let kind: 0 | 1 | 2 = 2;
        if (itemType === "assistant_message") kind = 0;
        else if (itemType === "reasoning") kind = 1;
        const msgId = typeof item.messageId === "string" ? item.messageId : "";
        const clientMsgId = typeof item.clientMessageId === "string" ? item.clientMessageId : "";
        const text = typeof item.text === "string" ? item.text : "";

        if (this.version >= 3) {
          const turnMetrics =
            Array.isArray(event.turnMetrics) && event.turnMetrics.length > 0
              ? (event.turnMetrics as readonly unknown[])
              : undefined;
          this.writeAgentStreamRun(
            agentId,
            epoch,
            kind,
            msgId,
            clientMsgId,
            seq,
            seq,
            hasSeq,
            ts,
            text,
            turnMetrics,
          );
          return;
        }

        let sf = kind;
        const needAgent = agentId !== this.lastStreamAgentId;
        const needEpoch = epoch !== this.lastStreamEpoch;
        const seqSequential =
          !needAgent &&
          !needEpoch &&
          hasSeq &&
          this.lastStreamHasSeq &&
          seq === this.lastStreamSeq + 1;
        const needSeq = !seqSequential;
        const needTs = ts !== this.lastStreamTs;
        const needMsgId = kind !== 1 && msgId !== this.lastStreamMsgId;
        const needClientMsgId = kind === 2 && clientMsgId.length > 0;

        if (needAgent) sf |= 1 << 2;
        if (needEpoch) sf |= 1 << 3;
        if (needSeq) sf |= 1 << 4;
        if (needTs) sf |= 1 << 5;
        if (needMsgId) sf |= 1 << 6;
        if (needClientMsgId) sf |= 1 << 7;

        w.u8(TP_S2C.AGENT_STREAM_TEXT);
        w.u8(sf);
        if (needAgent) {
          this.txIntern.write(w, agentId);
          this.lastStreamAgentId = agentId;
        }
        if (needEpoch) {
          this.txIntern.write(w, epoch);
          this.lastStreamEpoch = epoch;
        }
        if (needSeq) {
          w.varuint(hasSeq ? seq + 1 : 0);
        }
        this.lastStreamHasSeq = hasSeq;
        this.lastStreamSeq = seq;
        if (needTs) {
          this.txTs.write(w, this.txIntern, ts);
          this.lastStreamTs = ts;
        }
        if (needMsgId) {
          this.txIntern.write(w, msgId);
          this.lastStreamMsgId = msgId;
        }
        if (needClientMsgId) {
          this.txIntern.write(w, clientMsgId);
        }
        w.rawStr(text);
        return;
      }
    }

    // General agent_stream item (tool_call, permission_requested, etc.)
    let evKind = 3;
    if (evType === "timeline") evKind = 0;
    else if (evType === "permission_requested") evKind = 1;
    else if (evType === "permission_resolved") evKind = 2;
    let flags = evKind << 4;
    const sameAgent = agentId === this.lastStreamAgentId;
    const sameEpoch = epoch === this.lastStreamEpoch;
    const sameTs = ts === this.lastStreamTs;
    const turnMetrics =
      this.version >= 3 &&
      evKind === 0 &&
      Array.isArray(event?.turnMetrics) &&
      event!.turnMetrics.length > 0
        ? (event!.turnMetrics as readonly unknown[])
        : undefined;
    if (!sameAgent) flags |= 1;
    if (!sameEpoch) flags |= 2;
    if (hasSeq) flags |= 4;
    if (!sameTs) flags |= 8;
    if (turnMetrics) flags |= 64;

    w.u8(TP_S2C.AGENT_STREAM_ITEM);
    w.u8(flags);
    if (!sameAgent) {
      this.txIntern.write(w, agentId);
      this.lastStreamAgentId = agentId;
    }
    if (!sameEpoch) {
      this.txIntern.write(w, epoch);
      this.lastStreamEpoch = epoch;
    }
    if (hasSeq) {
      w.varuint(seq);
      this.lastStreamSeq = seq;
      this.lastStreamHasSeq = true;
    }
    if (!sameTs) {
      this.txTs.write(w, this.txIntern, ts);
      this.lastStreamTs = ts;
    }
    if (evKind === 0) {
      writeTimelineItem(
        w,
        this.txIntern,
        (event?.item as Record<string, unknown>) ?? { type: "other" },
      );
      if (turnMetrics) {
        writeAgentMetrics(w, this.txIntern, turnMetrics);
      }
    } else if (evKind === 1) {
      writeTpv(w, this.txIntern, event?.request ?? null);
    } else if (evKind === 2) {
      this.txIntern.write(w, typeof event?.requestId === "string" ? event.requestId : "");
    } else {
      writeTpv(w, this.txIntern, event ?? null);
    }
  }

  private writeFetchTimelineResp(payload: Record<string, unknown>): void {
    const w = this.writer;
    const entries = Array.isArray(payload.entries)
      ? (payload.entries as Record<string, unknown>[])
      : [];
    const defaultProvider =
      entries.length > 0 && typeof entries[0]?.provider === "string"
        ? (entries[0].provider as string)
        : "";
    const startCursor =
      payload.startCursor && typeof payload.startCursor === "object"
        ? (payload.startCursor as Record<string, unknown>)
        : undefined;
    const endCursor =
      payload.endCursor && typeof payload.endCursor === "object"
        ? (payload.endCursor as Record<string, unknown>)
        : undefined;

    let flags = 0;
    if (typeof payload.requestId === "string") flags |= 1 << 0;
    if (payload.direction === "before") flags |= 1 << 1;
    if (payload.reset === true) flags |= 1 << 2;
    if (payload.hasOlder === true) flags |= 1 << 3;
    if (typeof payload.error === "string") flags |= 1 << 4;
    if (startCursor) flags |= 1 << 5;
    if (endCursor) flags |= 1 << 6;
    if (defaultProvider.length > 0) flags |= 1 << 7;

    const win =
      payload.window && typeof payload.window === "object"
        ? (payload.window as Record<string, unknown>)
        : undefined;
    const hasWindowMaxSeq = typeof win?.maxSeq === "number";
    let flags2 = 0;
    if (payload.direction === "before") flags2 = 1;
    else if (payload.direction === "after") flags2 = 2;
    if (payload.hasNewer === true) flags2 |= 4;
    if (hasWindowMaxSeq) flags2 |= 8;

    w.u8(TP_S2C.FETCH_TIMELINE_RESP);
    w.u8(flags);
    w.u8(flags2);
    this.txIntern.write(w, typeof payload.agentId === "string" ? payload.agentId : "");
    if (flags & (1 << 0)) this.txReqId.write(w, payload.requestId as string);
    if (flags & (1 << 4)) w.rawStr(payload.error as string);
    if (startCursor) {
      this.txIntern.write(w, typeof startCursor.epoch === "string" ? startCursor.epoch : "");
      w.varuint(typeof startCursor.seq === "number" ? startCursor.seq : 0);
    }
    if (endCursor) {
      this.txIntern.write(w, typeof endCursor.epoch === "string" ? endCursor.epoch : "");
      w.varuint(typeof endCursor.seq === "number" ? endCursor.seq : 0);
    }
    if (flags & (1 << 7)) this.txIntern.write(w, defaultProvider);
    if (hasWindowMaxSeq) w.varuint(win!.maxSeq as number);

    w.varuint(entries.length);
    let prevSeqEnd = -1;
    let prevTs = "";
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      const prov = typeof e.provider === "string" ? e.provider : "";
      const turnId = typeof e.turnId === "string" ? e.turnId : "";
      const seqStart = typeof e.seqStart === "number" ? e.seqStart : 0;
      const seqEnd = typeof e.seqEnd === "number" ? e.seqEnd : seqStart;
      const ts = typeof e.timestamp === "string" ? e.timestamp : "";
      const hasTurnMetrics =
        this.version >= 3 && Array.isArray(e.turnMetrics) && e.turnMetrics.length > 0;

      let ef = 0;
      const diffProv = prov !== defaultProvider;
      const hasTurn = turnId.length > 0;
      const seqContiguous = prevSeqEnd >= 0 && seqStart === prevSeqEnd + 1;
      const seqSame = seqEnd === seqStart;
      const tsSame = ts === prevTs;

      if (diffProv) ef |= 1 << 0;
      if (hasTurn) ef |= 1 << 1;
      if (seqContiguous) ef |= 1 << 2;
      if (seqSame) ef |= 1 << 3;
      if (tsSame) ef |= 1 << 4;
      if (hasTurnMetrics) ef |= 1 << 5;

      w.u8(ef);
      if (diffProv) this.txIntern.write(w, prov);
      if (hasTurn) this.txIntern.write(w, turnId);
      if (!seqContiguous) w.varuint(seqStart);
      if (!seqSame) w.varuint(seqEnd);
      if (!tsSame) {
        this.txTs.write(w, this.txIntern, ts);
        prevTs = ts;
      }
      prevSeqEnd = seqEnd;
      writeTimelineItem(w, this.txIntern, (e.item as Record<string, unknown>) ?? { type: "other" });
      if (hasTurnMetrics) {
        writeAgentMetrics(w, this.txIntern, e.turnMetrics as readonly unknown[]);
      }
    }
  }

  private writeAgentSnapshot(
    a: Record<string, unknown>,
    project: Record<string, unknown> | undefined,
    isStatus: boolean,
    standalone: boolean,
    suppressNoop: boolean,
    dirtyMaskHint?: number,
  ): boolean {
    const w = this.writer;
    const id = typeof a.id === "string" ? a.id : "";
    const prev = id.length > 0 ? this.agentCache.get(id) : undefined;
    const isDelta = prev !== undefined;

    if (isDelta && !project && suppressNoop) {
      if (a === prev) return false;
      const ver = a.__tpVersion;
      if (typeof ver === "number" && ver === prev.__tpVersion) return false;
    }

    let changed = 0;
    let cleared = 0;
    const explicitDirty =
      dirtyMaskHint ??
      (typeof a.__tpDirtyMask === "number" ? (a.__tpDirtyMask as number) : undefined);

    if (!isDelta) {
      if (typeof a.provider === "string") changed |= 1 << 0;
      if (typeof a.cwd === "string") changed |= 1 << 1;
      if (typeof a.workspaceId === "string") changed |= 1 << 2;
      if (typeof a.model === "string") changed |= 1 << 3;
      if (typeof a.thinkingOptionId === "string") changed |= 1 << 4;
      if (typeof a.effectiveThinkingOptionId === "string") changed |= 1 << 5;
      if (typeof a.createdAt === "string") changed |= 1 << 6;
      if (typeof a.updatedAt === "string") changed |= 1 << 7;
      if (typeof a.lastUserMessageAt === "string") changed |= 1 << 8;
      if (typeof a.status === "string") changed |= 1 << 9;
      if (a.backgroundWork != null) changed |= 1 << 10;
      if (typeof a.waitingOn === "number") changed |= 1 << 11;
      if (typeof a.currentModeId === "string") changed |= 1 << 12;
      if (a.availableModes != null) changed |= 1 << 13;
      if (a.pendingPermissions != null) changed |= 1 << 14;
      if (a.persistence != null) changed |= 1 << 15;
      if (a.runtimeInfo != null) changed |= 1 << 16;
      if (a.lastUsage != null) changed |= 1 << 17;
      if (typeof a.lastError === "string") changed |= 1 << 18;
      if (typeof a.title === "string") changed |= 1 << 19;
      if (a.labels != null) changed |= 1 << 20;
      if (typeof a.requiresAttention === "boolean") changed |= 1 << 21;
      if (typeof a.attentionReason === "string") changed |= 1 << 22;
      if (typeof a.archivedAt === "string") changed |= 1 << 23;
      if (typeof a.background === "boolean") changed |= 1 << 24;
      if (
        a.metadata != null &&
        typeof a.metadata === "object" &&
        Object.keys(a.metadata as Record<string, unknown>).length > 0
      ) {
        changed |= 1 << 25;
      }
      if (this.version >= 3 && Array.isArray(a.sessionMetrics) && a.sessionMetrics.length > 0) {
        changed |= 1 << 26;
      }
    } else if (explicitDirty !== undefined) {
      // Push-based dirty mask fast path: inspect ONLY bits marked dirty by the state store
      const d = explicitDirty;
      const p = prev;
      if (d & (1 << 0)) {
        if (typeof a.provider === "string") changed |= 1 << 0;
        else if (typeof p.provider === "string") cleared |= 1 << 0;
      }
      if (d & (1 << 1)) {
        if (typeof a.cwd === "string") changed |= 1 << 1;
        else if (typeof p.cwd === "string") cleared |= 1 << 1;
      }
      if (d & (1 << 2)) {
        if (typeof a.workspaceId === "string") changed |= 1 << 2;
        else if (typeof p.workspaceId === "string") cleared |= 1 << 2;
      }
      if (d & (1 << 3)) {
        if (typeof a.model === "string") changed |= 1 << 3;
        else if (typeof p.model === "string") cleared |= 1 << 3;
      }
      if (d & (1 << 4)) {
        if (typeof a.thinkingOptionId === "string") changed |= 1 << 4;
        else if (typeof p.thinkingOptionId === "string") cleared |= 1 << 4;
      }
      if (d & (1 << 5)) {
        if (typeof a.effectiveThinkingOptionId === "string") changed |= 1 << 5;
        else if (typeof p.effectiveThinkingOptionId === "string") cleared |= 1 << 5;
      }
      if (d & (1 << 6) && a.createdAt !== p.createdAt) {
        if (typeof a.createdAt === "string") changed |= 1 << 6;
        else if (typeof p.createdAt === "string") cleared |= 1 << 6;
      }
      if (d & (1 << 7) && a.updatedAt !== p.updatedAt) {
        if (typeof a.updatedAt === "string") changed |= 1 << 7;
        else if (typeof p.updatedAt === "string") cleared |= 1 << 7;
      }
      if (d & (1 << 8) && a.lastUserMessageAt !== p.lastUserMessageAt) {
        if (typeof a.lastUserMessageAt === "string") changed |= 1 << 8;
        else if (typeof p.lastUserMessageAt === "string") cleared |= 1 << 8;
      }
      if (d & (1 << 9) && a.status !== p.status) {
        if (typeof a.status === "string") changed |= 1 << 9;
        else if (typeof p.status === "string") cleared |= 1 << 9;
      }
      if (d & (1 << 10)) {
        if (a.backgroundWork != null) changed |= 1 << 10;
        else if (p.backgroundWork != null) cleared |= 1 << 10;
      }
      if (d & (1 << 11) && a.waitingOn !== p.waitingOn) {
        if (typeof a.waitingOn === "number") changed |= 1 << 11;
        else if (typeof p.waitingOn === "number") cleared |= 1 << 11;
      }
      if (d & (1 << 12) && a.currentModeId !== p.currentModeId) {
        if (typeof a.currentModeId === "string") changed |= 1 << 12;
        else if (typeof p.currentModeId === "string") cleared |= 1 << 12;
      }
      if (d & (1 << 13)) {
        if (a.availableModes != null) changed |= 1 << 13;
        else if (p.availableModes != null) cleared |= 1 << 13;
      }
      if (d & (1 << 14)) {
        if (a.pendingPermissions != null) changed |= 1 << 14;
        else if (p.pendingPermissions != null) cleared |= 1 << 14;
      }
      if (d & (1 << 15)) {
        if (a.persistence != null) changed |= 1 << 15;
        else if (p.persistence != null) cleared |= 1 << 15;
      }
      if (d & (1 << 16)) {
        if (a.runtimeInfo != null) changed |= 1 << 16;
        else if (p.runtimeInfo != null) cleared |= 1 << 16;
      }
      if (d & (1 << 17)) {
        if (a.lastUsage != null) changed |= 1 << 17;
        else if (p.lastUsage != null) cleared |= 1 << 17;
      }
      if (d & (1 << 18)) {
        if (typeof a.lastError === "string") changed |= 1 << 18;
        else if (typeof p.lastError === "string") cleared |= 1 << 18;
      }
      if (d & (1 << 19) && a.title !== p.title) {
        if (typeof a.title === "string") changed |= 1 << 19;
        else if (typeof p.title === "string") cleared |= 1 << 19;
      }
      if (d & (1 << 20)) {
        if (a.labels != null) changed |= 1 << 20;
        else if (p.labels != null) cleared |= 1 << 20;
      }
      if (d & (1 << 21) && a.requiresAttention !== p.requiresAttention) {
        if (typeof a.requiresAttention === "boolean") changed |= 1 << 21;
        else if (typeof p.requiresAttention === "boolean") cleared |= 1 << 21;
      }
      if (d & (1 << 22) && a.attentionReason !== p.attentionReason) {
        if (typeof a.attentionReason === "string") changed |= 1 << 22;
        else if (typeof p.attentionReason === "string") cleared |= 1 << 22;
      }
      if (d & (1 << 23) && a.archivedAt !== p.archivedAt) {
        if (typeof a.archivedAt === "string") changed |= 1 << 23;
        else if (typeof p.archivedAt === "string") cleared |= 1 << 23;
      }
      if (d & (1 << 24) && a.background !== p.background) {
        if (typeof a.background === "boolean") changed |= 1 << 24;
        else if (typeof p.background === "boolean") cleared |= 1 << 24;
      }
      if (d & (1 << 25)) {
        const hasMeta =
          a.metadata != null &&
          typeof a.metadata === "object" &&
          Object.keys(a.metadata as Record<string, unknown>).length > 0;
        const hadMeta =
          p.metadata != null &&
          typeof p.metadata === "object" &&
          Object.keys(p.metadata as Record<string, unknown>).length > 0;
        if (hasMeta) changed |= 1 << 25;
        else if (hadMeta) cleared |= 1 << 25;
      }
      if (this.version >= 3 && d & (1 << 26)) {
        if (Array.isArray(a.sessionMetrics) && a.sessionMetrics.length > 0) changed |= 1 << 26;
        else if (Array.isArray(p.sessionMetrics) && p.sessionMetrics.length > 0) cleared |= 1 << 26;
      }
    } else {
      const p = prev;
      if (a.provider !== p.provider) {
        if (typeof a.provider === "string") changed |= 1 << 0;
        else if (typeof p.provider === "string") cleared |= 1 << 0;
      }
      if (a.cwd !== p.cwd) {
        if (typeof a.cwd === "string") changed |= 1 << 1;
        else if (typeof p.cwd === "string") cleared |= 1 << 1;
      }
      if (a.workspaceId !== p.workspaceId) {
        if (typeof a.workspaceId === "string") changed |= 1 << 2;
        else if (typeof p.workspaceId === "string") cleared |= 1 << 2;
      }
      if (a.model !== p.model) {
        if (typeof a.model === "string") changed |= 1 << 3;
        else if (typeof p.model === "string") cleared |= 1 << 3;
      }
      if (a.thinkingOptionId !== p.thinkingOptionId) {
        if (typeof a.thinkingOptionId === "string") changed |= 1 << 4;
        else if (typeof p.thinkingOptionId === "string") cleared |= 1 << 4;
      }
      if (a.effectiveThinkingOptionId !== p.effectiveThinkingOptionId) {
        if (typeof a.effectiveThinkingOptionId === "string") changed |= 1 << 5;
        else if (typeof p.effectiveThinkingOptionId === "string") cleared |= 1 << 5;
      }
      if (a.createdAt !== p.createdAt) {
        if (typeof a.createdAt === "string") changed |= 1 << 6;
        else if (typeof p.createdAt === "string") cleared |= 1 << 6;
      }
      if (a.updatedAt !== p.updatedAt) {
        if (typeof a.updatedAt === "string") changed |= 1 << 7;
        else if (typeof p.updatedAt === "string") cleared |= 1 << 7;
      }
      if (a.lastUserMessageAt !== p.lastUserMessageAt) {
        if (typeof a.lastUserMessageAt === "string") changed |= 1 << 8;
        else if (typeof p.lastUserMessageAt === "string") cleared |= 1 << 8;
      }
      if (a.status !== p.status) {
        if (typeof a.status === "string") changed |= 1 << 9;
        else if (typeof p.status === "string") cleared |= 1 << 9;
      }
      if (
        a.backgroundWork !== p.backgroundWork &&
        !sameBackgroundWork(a.backgroundWork, p.backgroundWork)
      ) {
        if (a.backgroundWork != null) changed |= 1 << 10;
        else cleared |= 1 << 10;
      }
      if (a.waitingOn !== p.waitingOn) {
        if (typeof a.waitingOn === "number") changed |= 1 << 11;
        else if (typeof p.waitingOn === "number") cleared |= 1 << 11;
      }
      if (a.currentModeId !== p.currentModeId) {
        if (typeof a.currentModeId === "string") changed |= 1 << 12;
        else if (typeof p.currentModeId === "string") cleared |= 1 << 12;
      }
      if (
        a.availableModes !== p.availableModes &&
        !sameAvailableModes(a.availableModes, p.availableModes)
      ) {
        if (a.availableModes != null) changed |= 1 << 13;
        else cleared |= 1 << 13;
      }
      if (
        a.pendingPermissions !== p.pendingPermissions &&
        !sameShallowJson(a.pendingPermissions, p.pendingPermissions)
      ) {
        if (a.pendingPermissions != null) changed |= 1 << 14;
        else cleared |= 1 << 14;
      }
      if (a.persistence !== p.persistence && !sameShallowJson(a.persistence, p.persistence)) {
        if (a.persistence != null) changed |= 1 << 15;
        else cleared |= 1 << 15;
      }
      if (a.runtimeInfo !== p.runtimeInfo && !sameRuntimeInfo(a.runtimeInfo, p.runtimeInfo)) {
        if (a.runtimeInfo != null) changed |= 1 << 16;
        else cleared |= 1 << 16;
      }
      if (a.lastUsage !== p.lastUsage && !sameUsage(a.lastUsage, p.lastUsage)) {
        if (a.lastUsage != null) changed |= 1 << 17;
        else cleared |= 1 << 17;
      }
      if (a.lastError !== p.lastError) {
        if (typeof a.lastError === "string") changed |= 1 << 18;
        else if (typeof p.lastError === "string") cleared |= 1 << 18;
      }
      if (a.title !== p.title) {
        if (typeof a.title === "string") changed |= 1 << 19;
        else if (typeof p.title === "string") cleared |= 1 << 19;
      }
      if (a.labels !== p.labels && !sameShallowJson(a.labels, p.labels)) {
        if (a.labels != null) changed |= 1 << 20;
        else cleared |= 1 << 20;
      }
      if (a.requiresAttention !== p.requiresAttention) {
        if (typeof a.requiresAttention === "boolean") changed |= 1 << 21;
        else if (typeof p.requiresAttention === "boolean") cleared |= 1 << 21;
      }
      if (a.attentionReason !== p.attentionReason) {
        if (typeof a.attentionReason === "string") changed |= 1 << 22;
        else if (typeof p.attentionReason === "string") cleared |= 1 << 22;
      }
      if (a.archivedAt !== p.archivedAt) {
        if (typeof a.archivedAt === "string") changed |= 1 << 23;
        else if (typeof p.archivedAt === "string") cleared |= 1 << 23;
      }
      if (a.background !== p.background) {
        if (typeof a.background === "boolean") changed |= 1 << 24;
        else if (typeof p.background === "boolean") cleared |= 1 << 24;
      }
      if (a.metadata !== p.metadata && !sameShallowJson(a.metadata, p.metadata)) {
        if (
          a.metadata != null &&
          typeof a.metadata === "object" &&
          Object.keys(a.metadata as Record<string, unknown>).length > 0
        ) {
          changed |= 1 << 25;
        } else if (p.metadata != null) {
          cleared |= 1 << 25;
        }
      }
      if (
        this.version >= 3 &&
        a.sessionMetrics !== p.sessionMetrics &&
        !sameMetrics(a.sessionMetrics, p.sessionMetrics)
      ) {
        if (Array.isArray(a.sessionMetrics) && a.sessionMetrics.length > 0) {
          changed |= 1 << 26;
        } else if (Array.isArray(p.sessionMetrics) && p.sessionMetrics.length > 0) {
          cleared |= 1 << 26;
        }
      }
    }

    if (isDelta && suppressNoop && changed === 0 && cleared === 0 && !project) {
      return false;
    }

    // TP3 ultra-compact slot-addressed AGENT_FAST_DELTA fast path
    if (
      this.version >= 3 &&
      standalone &&
      isDelta &&
      !project &&
      cleared === 0 &&
      changed !== 0 &&
      (changed & ~TP3_AGENT_FAST_DELTA_MASK) === 0
    ) {
      const slot = this.agentSlots.get(id);
      if (slot !== undefined) {
        let fastMask = isStatus ? 1 << 6 : 0;
        if (changed & (1 << 7)) fastMask |= 1 << 0;
        if (changed & (1 << 9)) fastMask |= 1 << 1;
        if (changed & (1 << 11)) fastMask |= 1 << 2;
        if (changed & (1 << 17)) fastMask |= 1 << 3;
        if (changed & (1 << 21)) {
          fastMask |= 1 << 4;
          if (a.requiresAttention) fastMask |= 1 << 5;
        }
        if (changed & (1 << 26)) fastMask |= 1 << 7;

        w.u8(TP_S2C.AGENT_FAST_DELTA);
        w.varuint(slot);
        w.u8(fastMask);
        if (fastMask & (1 << 0)) this.txTs.write(w, this.txIntern, a.updatedAt as string);
        if (fastMask & (1 << 1)) writeCompactStatus(w, this.txIntern, a.status as string);
        if (fastMask & (1 << 2)) w.varuint(a.waitingOn as number);
        if (fastMask & (1 << 3)) writeUsage(w, a.lastUsage as Record<string, unknown>);
        if (fastMask & (1 << 7))
          writeAgentMetrics(w, this.txIntern, a.sessionMetrics as readonly unknown[]);

        if (changed & (1 << 7)) prev.updatedAt = a.updatedAt;
        if (changed & (1 << 9)) prev.status = a.status;
        if (changed & (1 << 11)) prev.waitingOn = a.waitingOn;
        if (changed & (1 << 17)) prev.lastUsage = a.lastUsage;
        if (changed & (1 << 21)) prev.requiresAttention = a.requiresAttention;
        if (changed & (1 << 26)) prev.sessionMetrics = a.sessionMetrics;
        if (typeof a.__tpVersion === "number") prev.__tpVersion = a.__tpVersion;
        return true;
      }
    }

    if (standalone) {
      w.u8(TP_S2C.AGENT_UPSERT);
    }

    let flags = 0;
    if (isDelta) flags |= 1;
    if (project) flags |= 2;
    if (isStatus) flags |= 4;
    if (cleared !== 0) flags |= 8;

    w.u8(flags);
    this.txIntern.write(w, id);
    w.varuint(changed >>> 0);
    if (cleared !== 0) w.varuint(cleared >>> 0);

    if (changed !== 0) {
      if (changed & (1 << 0)) this.txIntern.write(w, a.provider as string);
      if (changed & (1 << 1)) this.txIntern.write(w, a.cwd as string);
      if (changed & (1 << 2)) this.txIntern.write(w, a.workspaceId as string);
      if (changed & (1 << 3)) this.txIntern.write(w, a.model as string);
      if (changed & (1 << 4)) this.txIntern.write(w, a.thinkingOptionId as string);
      if (changed & (1 << 5)) this.txIntern.write(w, a.effectiveThinkingOptionId as string);
      if (changed & (1 << 6)) this.txTs.write(w, this.txIntern, a.createdAt as string);
      if (changed & (1 << 7)) this.txTs.write(w, this.txIntern, a.updatedAt as string);
      if (changed & (1 << 8)) this.txTs.write(w, this.txIntern, a.lastUserMessageAt as string);
      if (changed & (1 << 9)) this.txIntern.write(w, a.status as string);
      if (changed & (1 << 10)) {
        const bw = a.backgroundWork as Record<string, unknown>;
        w.varuint(typeof bw.count === "number" ? bw.count : 0);
        const hasRun = typeof bw.runningCount === "number";
        w.u8(hasRun ? 1 : 0);
        if (hasRun) w.varuint(bw.runningCount as number);
      }
      if (changed & (1 << 11)) w.varuint(a.waitingOn as number);
      if (changed & (1 << 12)) this.txIntern.write(w, a.currentModeId as string);
      if (changed & (1 << 13)) {
        const modes = Array.isArray(a.availableModes)
          ? (a.availableModes as Record<string, unknown>[])
          : [];
        w.varuint(modes.length);
        for (let i = 0; i < modes.length; i++) {
          const m = modes[i]!;
          let mf = 0;
          if (typeof m.label === "string") mf |= 1;
          if (typeof m.description === "string") mf |= 2;
          w.u8(mf);
          this.txIntern.write(w, typeof m.id === "string" ? m.id : "");
          if (mf & 1) this.txIntern.write(w, m.label as string);
          if (mf & 2) this.txIntern.write(w, m.description as string);
        }
      }
      if (changed & (1 << 14)) writeTpv(w, this.txIntern, a.pendingPermissions);
      if (changed & (1 << 15)) writeTpv(w, this.txIntern, a.persistence);
      if (changed & (1 << 16)) {
        const ri = a.runtimeInfo as Record<string, unknown>;
        const hasSid = typeof ri.sessionId === "string";
        w.u8(hasSid ? 1 : 0);
        if (hasSid) this.txIntern.write(w, ri.sessionId as string);
      }
      if (changed & (1 << 17)) writeUsage(w, a.lastUsage as Record<string, unknown>);
      if (changed & (1 << 18)) w.rawStr(a.lastError as string);
      if (changed & (1 << 19)) this.txIntern.write(w, a.title as string);
      if (changed & (1 << 20)) {
        const labels = a.labels as Record<string, unknown>;
        const keys = Object.keys(labels);
        w.varuint(keys.length);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          this.txIntern.write(w, k);
          this.txIntern.write(w, typeof labels[k] === "string" ? (labels[k] as string) : "");
        }
      }
      if (changed & (1 << 21)) w.u8(a.requiresAttention ? 1 : 0);
      if (changed & (1 << 22)) this.txIntern.write(w, a.attentionReason as string);
      if (changed & (1 << 23)) this.txTs.write(w, this.txIntern, a.archivedAt as string);
      if (changed & (1 << 24)) w.u8(a.background ? 1 : 0);
      if (changed & (1 << 25)) writeTpv(w, this.txIntern, a.metadata);
      if (changed & (1 << 26)) {
        writeAgentMetrics(w, this.txIntern, a.sessionMetrics as readonly unknown[]);
      }
    }

    if (project) writeProjectPlacement(w, this.txIntern, project);

    if (id.length > 0) {
      if (!prev) {
        this.agentCache.set(id, cloneShallowRecord(a));
        if (this.version >= 3 && this.nextAgentSlot < MAX_ENTITY_SLOTS) {
          this.agentSlots.set(id, this.nextAgentSlot++);
        }
      } else if (changed !== 0 || cleared !== 0) {
        // Update cached snapshot in-place (zero object allocation!)
        const all = changed | cleared;
        if (all & (1 << 0)) prev.provider = a.provider;
        if (all & (1 << 1)) prev.cwd = a.cwd;
        if (all & (1 << 2)) prev.workspaceId = a.workspaceId;
        if (all & (1 << 3)) prev.model = a.model;
        if (all & (1 << 4)) prev.thinkingOptionId = a.thinkingOptionId;
        if (all & (1 << 5)) prev.effectiveThinkingOptionId = a.effectiveThinkingOptionId;
        if (all & (1 << 6)) prev.createdAt = a.createdAt;
        if (all & (1 << 7)) prev.updatedAt = a.updatedAt;
        if (all & (1 << 8)) prev.lastUserMessageAt = a.lastUserMessageAt;
        if (all & (1 << 9)) prev.status = a.status;
        if (all & (1 << 10)) prev.backgroundWork = a.backgroundWork;
        if (all & (1 << 11)) prev.waitingOn = a.waitingOn;
        if (all & (1 << 12)) prev.currentModeId = a.currentModeId;
        if (all & (1 << 13)) prev.availableModes = a.availableModes;
        if (all & (1 << 14)) prev.pendingPermissions = a.pendingPermissions;
        if (all & (1 << 15)) prev.persistence = a.persistence;
        if (all & (1 << 16)) prev.runtimeInfo = a.runtimeInfo;
        if (all & (1 << 17)) prev.lastUsage = a.lastUsage;
        if (all & (1 << 18)) prev.lastError = a.lastError;
        if (all & (1 << 19)) prev.title = a.title;
        if (all & (1 << 20)) prev.labels = a.labels;
        if (all & (1 << 21)) prev.requiresAttention = a.requiresAttention;
        if (all & (1 << 22)) prev.attentionReason = a.attentionReason;
        if (all & (1 << 23)) prev.archivedAt = a.archivedAt;
        if (all & (1 << 24)) prev.background = a.background;
        if (all & (1 << 25)) prev.metadata = a.metadata;
        if (all & (1 << 26)) prev.sessionMetrics = a.sessionMetrics;
      }
    }
    return true;
  }

  private writeWorkspaceDescriptor(
    ws: Record<string, unknown>,
    standalone: boolean,
    suppressNoop: boolean,
    dirtyMaskHint?: number,
  ): boolean {
    const w = this.writer;
    const id = typeof ws.id === "string" ? ws.id : "";
    const prev = id.length > 0 ? this.workspaceCache.get(id) : undefined;
    const isDelta = prev !== undefined;

    if (isDelta && suppressNoop) {
      if (ws === prev) return false;
      const ver = ws.__tpVersion;
      if (typeof ver === "number" && ver === prev.__tpVersion) return false;
    }

    let changed = 0;
    let cleared = 0;
    const explicitDirty =
      dirtyMaskHint ??
      (typeof ws.__tpDirtyMask === "number" ? (ws.__tpDirtyMask as number) : undefined);

    if (!isDelta) {
      if (typeof ws.projectId === "string") changed |= 1 << 0;
      if (typeof ws.projectDisplayName === "string") changed |= 1 << 1;
      if (typeof ws.projectCustomName === "string") changed |= 1 << 2;
      if (typeof ws.projectRootPath === "string") changed |= 1 << 3;
      if (typeof ws.workspaceDirectory === "string") changed |= 1 << 4;
      if (typeof ws.worktreeSlug === "string") changed |= 1 << 5;
      if (typeof ws.projectKind === "string") changed |= 1 << 6;
      if (typeof ws.workspaceKind === "string") changed |= 1 << 7;
      if (typeof ws.name === "string") changed |= 1 << 8;
      if (typeof ws.title === "string") changed |= 1 << 9;
      if (typeof ws.branch === "string") changed |= 1 << 10;
      if (typeof ws.pinnedAt === "string") changed |= 1 << 11;
      if (typeof ws.background === "boolean") changed |= 1 << 12;
      if (typeof ws.archivingAt === "string") changed |= 1 << 13;
      if (typeof ws.status === "string") changed |= 1 << 14;
      if (typeof ws.activityAt === "string") changed |= 1 << 15;
      if (typeof ws.createdAt === "string") changed |= 1 << 16;
      if (typeof ws.updatedAt === "string") changed |= 1 << 17;
      if (typeof ws.lastUserMessageAt === "string") changed |= 1 << 18;
      if (ws.diffStat != null) changed |= 1 << 19;
      if (ws.project != null) changed |= 1 << 20;
      if (ws.gitRuntime != null) changed |= 1 << 21;
      if (typeof ws.forge === "string") changed |= 1 << 22;
      if (ws.githubRuntime != null) changed |= 1 << 23;
    } else if (explicitDirty !== undefined) {
      const d = explicitDirty;
      const p = prev;
      if (d & (1 << 14) && ws.status !== p.status) {
        if (typeof ws.status === "string") changed |= 1 << 14;
        else if (typeof p.status === "string") cleared |= 1 << 14;
      }
      if (d & (1 << 15) && ws.activityAt !== p.activityAt) {
        if (typeof ws.activityAt === "string") changed |= 1 << 15;
        else if (typeof p.activityAt === "string") cleared |= 1 << 15;
      }
      if (d & (1 << 17) && ws.updatedAt !== p.updatedAt) {
        if (typeof ws.updatedAt === "string") changed |= 1 << 17;
        else if (typeof p.updatedAt === "string") cleared |= 1 << 17;
      }
      if (d & (1 << 19)) {
        if (ws.diffStat != null) changed |= 1 << 19;
        else if (p.diffStat != null) cleared |= 1 << 19;
      }
      if (d & (1 << 21)) {
        if (ws.gitRuntime != null) changed |= 1 << 21;
        else if (p.gitRuntime != null) cleared |= 1 << 21;
      }
      if (d & (1 << 23)) {
        if (ws.githubRuntime != null) changed |= 1 << 23;
        else if (p.githubRuntime != null) cleared |= 1 << 23;
      }
    } else {
      const p = prev;
      if (ws.projectId !== p.projectId) {
        if (typeof ws.projectId === "string") changed |= 1 << 0;
        else if (typeof p.projectId === "string") cleared |= 1 << 0;
      }
      if (ws.projectDisplayName !== p.projectDisplayName) {
        if (typeof ws.projectDisplayName === "string") changed |= 1 << 1;
        else if (typeof p.projectDisplayName === "string") cleared |= 1 << 1;
      }
      if (ws.projectCustomName !== p.projectCustomName) {
        if (typeof ws.projectCustomName === "string") changed |= 1 << 2;
        else if (typeof p.projectCustomName === "string") cleared |= 1 << 2;
      }
      if (ws.projectRootPath !== p.projectRootPath) {
        if (typeof ws.projectRootPath === "string") changed |= 1 << 3;
        else if (typeof p.projectRootPath === "string") cleared |= 1 << 3;
      }
      if (ws.workspaceDirectory !== p.workspaceDirectory) {
        if (typeof ws.workspaceDirectory === "string") changed |= 1 << 4;
        else if (typeof p.workspaceDirectory === "string") cleared |= 1 << 4;
      }
      if (ws.worktreeSlug !== p.worktreeSlug) {
        if (typeof ws.worktreeSlug === "string") changed |= 1 << 5;
        else if (typeof p.worktreeSlug === "string") cleared |= 1 << 5;
      }
      if (ws.projectKind !== p.projectKind) {
        if (typeof ws.projectKind === "string") changed |= 1 << 6;
        else if (typeof p.projectKind === "string") cleared |= 1 << 6;
      }
      if (ws.workspaceKind !== p.workspaceKind) {
        if (typeof ws.workspaceKind === "string") changed |= 1 << 7;
        else if (typeof p.workspaceKind === "string") cleared |= 1 << 7;
      }
      if (ws.name !== p.name) {
        if (typeof ws.name === "string") changed |= 1 << 8;
        else if (typeof p.name === "string") cleared |= 1 << 8;
      }
      if (ws.title !== p.title) {
        if (typeof ws.title === "string") changed |= 1 << 9;
        else if (typeof p.title === "string") cleared |= 1 << 9;
      }
      if (ws.branch !== p.branch) {
        if (typeof ws.branch === "string") changed |= 1 << 10;
        else if (typeof p.branch === "string") cleared |= 1 << 10;
      }
      if (ws.pinnedAt !== p.pinnedAt) {
        if (typeof ws.pinnedAt === "string") changed |= 1 << 11;
        else if (typeof p.pinnedAt === "string") cleared |= 1 << 11;
      }
      if (ws.background !== p.background) {
        if (typeof ws.background === "boolean") changed |= 1 << 12;
        else if (typeof p.background === "boolean") cleared |= 1 << 12;
      }
      if (ws.archivingAt !== p.archivingAt) {
        if (typeof ws.archivingAt === "string") changed |= 1 << 13;
        else if (typeof p.archivingAt === "string") cleared |= 1 << 13;
      }
      if (ws.status !== p.status) {
        if (typeof ws.status === "string") changed |= 1 << 14;
        else if (typeof p.status === "string") cleared |= 1 << 14;
      }
      if (ws.activityAt !== p.activityAt) {
        if (typeof ws.activityAt === "string") changed |= 1 << 15;
        else if (typeof p.activityAt === "string") cleared |= 1 << 15;
      }
      if (ws.createdAt !== p.createdAt) {
        if (typeof ws.createdAt === "string") changed |= 1 << 16;
        else if (typeof p.createdAt === "string") cleared |= 1 << 16;
      }
      if (ws.updatedAt !== p.updatedAt) {
        if (typeof ws.updatedAt === "string") changed |= 1 << 17;
        else if (typeof p.updatedAt === "string") cleared |= 1 << 17;
      }
      if (ws.lastUserMessageAt !== p.lastUserMessageAt) {
        if (typeof ws.lastUserMessageAt === "string") changed |= 1 << 18;
        else if (typeof p.lastUserMessageAt === "string") cleared |= 1 << 18;
      }
      if (ws.diffStat !== p.diffStat && !sameDiffStat(ws.diffStat, p.diffStat)) {
        if (ws.diffStat != null) changed |= 1 << 19;
        else cleared |= 1 << 19;
      }
      if (ws.project !== p.project && !sameProjectPlacement(ws.project, p.project)) {
        if (ws.project != null) changed |= 1 << 20;
        else cleared |= 1 << 20;
      }
      if (ws.gitRuntime !== p.gitRuntime && !sameShallowJson(ws.gitRuntime, p.gitRuntime)) {
        if (ws.gitRuntime != null) changed |= 1 << 21;
        else cleared |= 1 << 21;
      }
      if (ws.forge !== p.forge) {
        if (typeof ws.forge === "string") changed |= 1 << 22;
        else if (typeof p.forge === "string") cleared |= 1 << 22;
      }
      if (
        ws.githubRuntime !== p.githubRuntime &&
        !sameForgeRuntime(ws.githubRuntime, p.githubRuntime)
      ) {
        if (ws.githubRuntime != null) changed |= 1 << 23;
        else cleared |= 1 << 23;
      }
    }

    if (isDelta && suppressNoop && changed === 0 && cleared === 0) {
      return false;
    }

    // TP3 ultra-compact slot-addressed WORKSPACE_FAST_DELTA fast path
    if (
      this.version >= 3 &&
      standalone &&
      isDelta &&
      cleared === 0 &&
      changed !== 0 &&
      (changed & ~TP3_WS_FAST_DELTA_MASK) === 0
    ) {
      const slot = this.wsSlots.get(id);
      if (slot !== undefined) {
        const hasStatus = (changed & (1 << 14)) !== 0;
        const hasAct = (changed & (1 << 15)) !== 0;
        const hasUpd = (changed & (1 << 17)) !== 0;
        const updEqAct = hasAct && hasUpd && ws.activityAt === ws.updatedAt;
        const hasDiff = (changed & (1 << 19)) !== 0;
        let fastMask = 0;
        if (hasStatus) fastMask |= 1 << 0;
        if (hasAct) fastMask |= 1 << 1;
        if (hasUpd) fastMask |= 1 << 2;
        if (updEqAct) fastMask |= 1 << 3;
        if (hasDiff) fastMask |= 1 << 4;

        w.u8(TP_S2C.WORKSPACE_FAST_DELTA);
        w.varuint(slot);
        w.u8(fastMask);
        if (hasStatus) writeCompactStatus(w, this.txIntern, ws.status as string);
        if (hasAct) this.txTs.write(w, this.txIntern, ws.activityAt as string);
        if (hasUpd && !updEqAct) this.txTs.write(w, this.txIntern, ws.updatedAt as string);
        if (hasDiff) {
          const ds = ws.diffStat as Record<string, unknown>;
          w.varuint(typeof ds.additions === "number" ? ds.additions : 0);
          w.varuint(typeof ds.deletions === "number" ? ds.deletions : 0);
        }

        if (hasStatus) prev.status = ws.status;
        if (hasAct) prev.activityAt = ws.activityAt;
        if (hasUpd) prev.updatedAt = ws.updatedAt;
        if (hasDiff) prev.diffStat = ws.diffStat;
        if (typeof ws.__tpVersion === "number") prev.__tpVersion = ws.__tpVersion;
        return true;
      }
    }

    if (standalone) {
      w.u8(TP_S2C.WORKSPACE_UPSERT);
    }

    let flags = 0;
    if (isDelta) flags |= 1;
    if (cleared !== 0) flags |= 2;

    w.u8(flags);
    this.txIntern.write(w, id);
    w.varuint(changed >>> 0);
    if (cleared !== 0) w.varuint(cleared >>> 0);

    if (changed !== 0) {
      if (changed & (1 << 0)) this.txIntern.write(w, ws.projectId as string);
      if (changed & (1 << 1)) this.txIntern.write(w, ws.projectDisplayName as string);
      if (changed & (1 << 2)) this.txIntern.write(w, ws.projectCustomName as string);
      if (changed & (1 << 3)) this.txIntern.write(w, ws.projectRootPath as string);
      if (changed & (1 << 4)) this.txIntern.write(w, ws.workspaceDirectory as string);
      if (changed & (1 << 5)) this.txIntern.write(w, ws.worktreeSlug as string);
      if (changed & (1 << 6)) this.txIntern.write(w, ws.projectKind as string);
      if (changed & (1 << 7)) this.txIntern.write(w, ws.workspaceKind as string);
      if (changed & (1 << 8)) this.txIntern.write(w, ws.name as string);
      if (changed & (1 << 9)) this.txIntern.write(w, ws.title as string);
      if (changed & (1 << 10)) this.txIntern.write(w, ws.branch as string);
      if (changed & (1 << 11)) this.txTs.write(w, this.txIntern, ws.pinnedAt as string);
      if (changed & (1 << 12)) w.u8(ws.background ? 1 : 0);
      if (changed & (1 << 13)) this.txTs.write(w, this.txIntern, ws.archivingAt as string);
      if (changed & (1 << 14)) this.txIntern.write(w, ws.status as string);
      if (changed & (1 << 15)) this.txTs.write(w, this.txIntern, ws.activityAt as string);
      if (changed & (1 << 16)) this.txTs.write(w, this.txIntern, ws.createdAt as string);
      if (changed & (1 << 17)) this.txTs.write(w, this.txIntern, ws.updatedAt as string);
      if (changed & (1 << 18)) this.txTs.write(w, this.txIntern, ws.lastUserMessageAt as string);
      if (changed & (1 << 19)) {
        const ds = ws.diffStat as Record<string, unknown>;
        w.varuint(typeof ds.additions === "number" ? ds.additions : 0);
        w.varuint(typeof ds.deletions === "number" ? ds.deletions : 0);
      }
      if (changed & (1 << 20)) {
        writeProjectPlacement(w, this.txIntern, ws.project as Record<string, unknown>);
      }
      if (changed & (1 << 21)) writeTpv(w, this.txIntern, ws.gitRuntime);
      if (changed & (1 << 22)) this.txIntern.write(w, ws.forge as string);
      if (changed & (1 << 23)) {
        writeForgeRuntime(w, this.txIntern, ws.githubRuntime as Record<string, unknown>);
      }
    }

    if (id.length > 0) {
      if (!prev) {
        this.workspaceCache.set(id, cloneShallowRecord(ws));
        if (this.version >= 3 && this.nextWsSlot < MAX_ENTITY_SLOTS) {
          this.wsSlots.set(id, this.nextWsSlot++);
        }
      } else if (changed !== 0 || cleared !== 0) {
        const all = changed | cleared;
        if (all & (1 << 0)) prev.projectId = ws.projectId;
        if (all & (1 << 1)) prev.projectDisplayName = ws.projectDisplayName;
        if (all & (1 << 2)) prev.projectCustomName = ws.projectCustomName;
        if (all & (1 << 3)) prev.projectRootPath = ws.projectRootPath;
        if (all & (1 << 4)) prev.workspaceDirectory = ws.workspaceDirectory;
        if (all & (1 << 5)) prev.worktreeSlug = ws.worktreeSlug;
        if (all & (1 << 6)) prev.projectKind = ws.projectKind;
        if (all & (1 << 7)) prev.workspaceKind = ws.workspaceKind;
        if (all & (1 << 8)) prev.name = ws.name;
        if (all & (1 << 9)) prev.title = ws.title;
        if (all & (1 << 10)) prev.branch = ws.branch;
        if (all & (1 << 11)) prev.pinnedAt = ws.pinnedAt;
        if (all & (1 << 12)) prev.background = ws.background;
        if (all & (1 << 13)) prev.archivingAt = ws.archivingAt;
        if (all & (1 << 14)) prev.status = ws.status;
        if (all & (1 << 15)) prev.activityAt = ws.activityAt;
        if (all & (1 << 16)) prev.createdAt = ws.createdAt;
        if (all & (1 << 17)) prev.updatedAt = ws.updatedAt;
        if (all & (1 << 18)) prev.lastUserMessageAt = ws.lastUserMessageAt;
        if (all & (1 << 19)) prev.diffStat = ws.diffStat;
        if (all & (1 << 20)) prev.project = ws.project;
        if (all & (1 << 21)) prev.gitRuntime = ws.gitRuntime;
        if (all & (1 << 22)) prev.forge = ws.forge;
        if (all & (1 << 23)) prev.githubRuntime = ws.githubRuntime;
      }
    }
    return true;
  }

  /** Zero-array-allocation streaming decode for C2S binary frames (TP1 & TP3). */
  decodeInboundEach(frame: Uint8Array, onMessage: (msg: DecodedInboundMessage) => void): void {
    if (frame.byteLength < 3 || frame[0] !== TP_MAGIC) {
      throw new TurbopaseoProtocolError("Invalid TP frame header");
    }
    const flags = frame[1]!;
    const allowedMask = this.version >= 3 ? 0x7f : 0x07;
    if ((flags & ~allowedMask) !== 0) {
      throw new TurbopaseoProtocolError("Unknown TP frame flags");
    }
    const comp = flags & TP_COMP_MASK;
    const isBatch = (flags & TP_FLAG_BATCH) !== 0;
    const useStreamDict = (flags & TP_FLAG_STREAM_DICT) !== 0;
    const isStateless = (flags & TP_FLAG_STATELESS_INTERN) !== 0;
    const isZstd = (flags & TP_FLAG_ZSTD) !== 0;
    if (isZstd && comp !== TP_COMP_DEFLATE_DICT) {
      throw new TurbopaseoProtocolError("Invalid TP zstd frame flags");
    }

    let payload: Uint8Array;
    if (comp === TP_COMP_NONE) {
      payload = frame.subarray(2);
      if (useStreamDict) {
        if (!this.rxLz4Stream) {
          this.rxLz4Stream = this.nativeLz4?.createStreamDecoder
            ? this.nativeLz4.createStreamDecoder(TP3_STATIC_DICT)
            : new Lz4StreamDecoder();
        }
        this.rxLz4Stream.appendHistory(payload);
      }
    } else if (comp === TP_COMP_LZ4) {
      this.reader.reset(frame, 2, frame.byteLength);
      const rawLen = this.reader.varuint();
      if (rawLen > TP_MAX_FRAME_BYTES) {
        throw new TurbopaseoProtocolError("Decompressed TP frame exceeds limit");
      }
      if (useStreamDict) {
        if (!this.rxLz4Stream) {
          this.rxLz4Stream = this.nativeLz4?.createStreamDecoder
            ? this.nativeLz4.createStreamDecoder(TP3_STATIC_DICT)
            : new Lz4StreamDecoder();
        }
        payload = this.rxLz4Stream.decompressAndAdvance(frame.subarray(this.reader.pos), rawLen);
      } else {
        payload = this.nativeLz4
          ? this.nativeLz4.decompressBlock(frame.subarray(this.reader.pos), rawLen)
          : lz4DecompressBlock(frame.subarray(this.reader.pos), rawLen);
      }
    } else if (comp === TP_COMP_DEFLATE_RAW) {
      if (!this.deflate) {
        throw new TurbopaseoProtocolError("Deflate codec unavailable");
      }
      this.reader.reset(frame, 2, frame.byteLength);
      const rawLen = this.reader.varuint();
      if (rawLen > TP_MAX_FRAME_BYTES) {
        throw new TurbopaseoProtocolError("Decompressed TP frame exceeds limit");
      }
      const inflated = this.deflate.inflate(frame.subarray(this.reader.pos), rawLen);
      if (inflated.byteLength !== rawLen) {
        throw new TurbopaseoProtocolError("Decompressed TP length mismatch");
      }
      payload = inflated;
    } else if (comp === TP_COMP_DEFLATE_DICT) {
      this.reader.reset(frame, 2, frame.byteLength);
      const rawLen = this.reader.varuint();
      if (rawLen > TP_MAX_FRAME_BYTES) {
        throw new TurbopaseoProtocolError("Decompressed TP frame exceeds limit");
      }
      let inflated: Uint8Array;
      if (isZstd) {
        if (this.deflate?.zstdDecompressDict) {
          inflated = this.deflate.zstdDecompressDict(
            frame.subarray(this.reader.pos),
            rawLen,
            TP3_ZSTD_DICT,
          );
        } else if (this.deflate?.zstdDecompress) {
          inflated = this.deflate.zstdDecompress(frame.subarray(this.reader.pos), rawLen);
        } else {
          throw new TurbopaseoProtocolError("Zstd codec unavailable");
        }
      } else {
        if (!this.deflate?.inflateDict) {
          throw new TurbopaseoProtocolError("Dictionary deflate codec unavailable");
        }
        inflated = this.deflate.inflateDict(
          frame.subarray(this.reader.pos),
          rawLen,
          TP3_STATIC_DICT,
        );
      }
      if (inflated.byteLength !== rawLen) {
        throw new TurbopaseoProtocolError("Decompressed TP dict length mismatch");
      }
      payload = inflated;
    } else {
      throw new TurbopaseoProtocolError(`Unsupported TP compression: ${comp}`);
    }

    const r = this.reader;
    r.reset(payload, 0, payload.byteLength);
    const prevStateless = this.rxIntern.stateless;
    const prevReqPrefix = this.rxReqId.lastPrefix;
    const prevReqNum = this.rxReqId.lastNum;
    if (isStateless) {
      this.rxIntern.stateless = true;
      this.rxReqId.lastPrefix = "";
      this.rxReqId.lastNum = 0;
    }
    try {
      if (isBatch) {
        const count = r.varuint();
        if (count > 4096) throw new TurbopaseoProtocolError("TP batch too large");
        for (let i = 0; i < count; i++) {
          this.readInboundMessageInto(r, onMessage);
        }
        if (r.remaining() !== 0) throw new TurbopaseoProtocolError("Trailing bytes in TP batch");
        return;
      }
      this.readInboundMessageInto(r, onMessage);
      if (r.remaining() !== 0) throw new TurbopaseoProtocolError("Trailing bytes in TP frame");
    } finally {
      if (isStateless) {
        this.rxIntern.stateless = prevStateless;
        this.rxReqId.lastPrefix = prevReqPrefix;
        this.rxReqId.lastNum = prevReqNum;
      }
    }
  }

  /** Decode a TP1/TP3 C2S binary frame into 1 or more validated/generic WSInboundMessage objects. */
  decodeInbound(frame: Uint8Array): DecodedInboundMessage[] {
    const out: DecodedInboundMessage[] = [];
    this.decodeInboundEach(frame, (m) => {
      out.push(m);
    });
    return out;
  }

  private readInboundMessageInto(
    r: ByteReader,
    onMessage: (msg: DecodedInboundMessage) => void,
  ): void {
    const op = r.u8();
    if (this.version >= 3) {
      switch (op) {
        case TP_C2S.PING_HEARTBEAT: {
          const flags = r.u8();
          const appVisible = (flags & 1) !== 0;
          const hasFocused = (flags & 2) !== 0;
          const hasActivity = (flags & 4) !== 0;
          const requestId = this.rxReqId.read(r);
          const clientSentAt = r.varuint();
          const focusedAgentId = hasFocused ? this.rxIntern.read(r) : null;
          const lastActivityAt = hasActivity
            ? this.rxTs.read(r, this.rxIntern)
            : formatIsoMs(clientSentAt);
          onMessage({
            validated: true,
            message: {
              type: "session",
              message: {
                type: "client_heartbeat",
                deviceType: "web",
                focusedAgentId,
                focusedTerminalId: null,
                lastActivityAt,
                appVisible,
              },
            },
          });
          onMessage({
            validated: true,
            message: {
              type: "session",
              message: { type: "ping", requestId, clientSentAt },
            },
          });
          return;
        }
        case TP_C2S.TERMINAL_RESIZE: {
          const flags = r.u8();
          const terminalId = this.rxIntern.read(r);
          const rows = r.varuint();
          const cols = r.varuint();
          onMessage({
            validated: true,
            message: {
              type: "session",
              message: {
                type: "terminal_input",
                terminalId,
                message: {
                  type: "resize",
                  rows,
                  cols,
                  intent: (flags & 1) !== 0 ? "claim" : "update",
                },
              },
            },
          });
          return;
        }
        case TP_C2S.SET_AGENT_OPT: {
          const rawKind = r.u8();
          const kind = rawKind & 0x7f;
          const hasValue = (rawKind & 0x80) !== 0;
          const requestId = this.rxReqId.read(r);
          const agentId = this.rxIntern.read(r);
          const value = hasValue ? this.rxIntern.read(r) : null;
          if (kind === 0) {
            onMessage({
              validated: true,
              message: {
                type: "session",
                message: { type: "set_agent_model_request", requestId, agentId, modelId: value },
              },
            });
            return;
          }
          if (kind === 1) {
            onMessage({
              validated: true,
              message: {
                type: "session",
                message: {
                  type: "set_agent_mode_request",
                  requestId,
                  agentId,
                  modeId: value ?? "",
                },
              },
            });
            return;
          }
          if (kind === 2) {
            onMessage({
              validated: true,
              message: {
                type: "session",
                message: {
                  type: "set_agent_thinking_request",
                  requestId,
                  agentId,
                  thinkingOptionId: value,
                },
              },
            });
            return;
          }
          throw new TurbopaseoProtocolError(`Invalid agent opt kind: ${kind}`);
        }
        case TP_C2S.WORKSPACE_ACTION: {
          const kind = r.u8();
          const requestId = this.rxReqId.read(r);
          const workspaceId = this.rxIntern.read(r);
          if (kind === 0 || kind === 3) {
            const msg: Record<string, unknown> = {
              type: "archive_workspace_request",
              requestId,
              workspaceId,
            };
            if (kind === 3) msg.force = true;
            onMessage({
              validated: true,
              message: { type: "session", message: msg },
            });
            return;
          }
          if (kind === 1 || kind === 2) {
            onMessage({
              validated: true,
              message: {
                type: "session",
                message: {
                  type: "workspace.pin.set.request",
                  requestId,
                  workspaceId,
                  pinned: kind === 1,
                },
              },
            });
            return;
          }
          throw new TurbopaseoProtocolError(`Invalid workspace action: ${kind}`);
        }
      }
    }
    r.pos -= 1;
    onMessage(this.readInboundMessage(r));
  }

  private readInboundMessage(r: ByteReader): DecodedInboundMessage {
    const op = r.u8();
    switch (op) {
      case TP_C2S.PING: {
        const requestId = this.rxReqId.read(r);
        const clientSentAt = r.varuint();
        return {
          validated: true,
          message: {
            type: "session",
            message: { type: "ping", requestId, clientSentAt },
          },
        };
      }
      case TP_C2S.HEARTBEAT: {
        const flags = r.u8();
        const appVisible = (flags & 1) !== 0;
        const focusedAgentId = (flags & 2) !== 0 ? this.rxIntern.read(r) : null;
        const lastActivityAt = this.rxTs.read(r, this.rxIntern);
        return {
          validated: true,
          message: {
            type: "session",
            message: {
              type: "client_heartbeat",
              deviceType: "web",
              focusedAgentId,
              focusedTerminalId: null,
              lastActivityAt,
              appVisible,
            },
          },
        };
      }
      case TP_C2S.SEND_MESSAGE: {
        const requestId = this.rxReqId.read(r);
        const agentId = this.rxIntern.read(r);
        const messageId = this.rxIntern.read(r);
        const activeTurnBehavior = this.rxIntern.read(r);
        const text = r.rawStr();
        const imgCount = r.varuint();
        if (imgCount > 64) throw new TurbopaseoProtocolError("Too many image attachments");
        const msg: Record<string, unknown> = {
          type: "send_agent_message_request",
          requestId,
          agentId,
          text,
          messageId,
          activeTurnBehavior,
        };
        if (imgCount > 0) {
          const images: Record<string, string>[] = [];
          for (let i = 0; i < imgCount; i++) {
            const mimeType = this.rxIntern.read(r);
            const data = r.rawStr();
            images.push({ data, mimeType });
          }
          msg.images = images;
        }
        return { validated: true, message: { type: "session", message: msg } };
      }
      case TP_C2S.FETCH_TIMELINE: {
        const flags = r.u8();
        const requestId = this.rxReqId.read(r);
        const agentId = this.rxIntern.read(r);
        const limit = r.varuint();
        const dirCode = flags & 3;
        let direction = "tail";
        if (dirCode === 1) direction = "before";
        else if (dirCode === 2) direction = "after";
        const msg: Record<string, unknown> = {
          type: "fetch_agent_timeline_request",
          requestId,
          agentId,
          direction,
          limit,
          projection: (flags & 4) !== 0 ? "canonical" : "projected",
        };
        if ((flags & 8) !== 0) msg.wholeTurns = true;
        if ((flags & 16) !== 0) {
          const epoch = this.rxIntern.read(r);
          const seq = r.varuint();
          msg.cursor = { epoch, seq };
        }
        return { validated: true, message: { type: "session", message: msg } };
      }
      case TP_C2S.SUBSCRIBE_TIMELINE: {
        const requestId = this.rxReqId.read(r);
        const count = r.varuint();
        if (count > 4096) throw new TurbopaseoProtocolError("Too many timeline subscriptions");
        const agentIds: string[] = [];
        for (let i = 0; i < count; i++) agentIds.push(this.rxIntern.read(r));
        return {
          validated: true,
          message: {
            type: "session",
            message: {
              type: "agent.timeline.set_subscription.request",
              requestId,
              agentIds,
            },
          },
        };
      }
      case TP_C2S.FETCH_AGENTS: {
        const requestId = this.rxReqId.read(r);
        const flags = r.u8();
        if ((flags & 1) !== 0) {
          // Archived agents history page
          const page: Record<string, unknown> = { limit: 200 };
          if ((flags & 2) !== 0) page.cursor = this.rxIntern.read(r);
          return {
            validated: true,
            message: {
              type: "session",
              message: {
                type: "fetch_agent_history_request",
                requestId,
                filter: { includeArchived: true, archivedOnly: true },
                sort: [{ key: "updated_at", direction: "desc" }],
                page,
              },
            },
          };
        }
        return {
          validated: true,
          message: {
            type: "session",
            message: {
              type: "fetch_agents_request",
              requestId,
              scope: "active",
              includeBackground: false,
              page: { limit: 200 },
              subscribe: {},
            },
          },
        };
      }
      case TP_C2S.FETCH_WORKSPACES: {
        const requestId = this.rxReqId.read(r);
        return {
          validated: true,
          message: {
            type: "session",
            message: {
              type: "fetch_workspaces_request",
              requestId,
              includeBackground: false,
              page: { limit: 200 },
              subscribe: {},
            },
          },
        };
      }
      case TP_C2S.SIMPLE_REQ: {
        const kind = r.u8();
        const requestId = this.rxReqId.read(r);
        const reqType = SIMPLE_REQ_TYPES[kind];
        if (!reqType) throw new TurbopaseoProtocolError(`Invalid simple req kind: ${kind}`);
        const msg: Record<string, unknown> = { type: reqType, requestId };
        if (kind === 2) msg.includeProviders = true;
        return { validated: true, message: { type: "session", message: msg } };
      }
      case TP_C2S.RELEASE_SUB: {
        const requestId = this.rxReqId.read(r);
        const subscriptionId = this.rxIntern.read(r);
        return {
          validated: true,
          message: {
            type: "session",
            message: {
              type: "subscription.release.request",
              requestId,
              subscriptionId,
            },
          },
        };
      }
      case TP_C2S.SET_EVENT_SUBS: {
        const requestId = this.rxReqId.read(r);
        const notifications = r.u8() !== 0;
        const count = r.varuint();
        if (count > 256) throw new TurbopaseoProtocolError("Too many event subscriptions");
        const events: string[] = [];
        for (let i = 0; i < count; i++) events.push(this.rxIntern.read(r));
        return {
          validated: true,
          message: {
            type: "session",
            message: {
              type: "session.events.set_subscription.request",
              requestId,
              notifications,
              events,
            },
          },
        };
      }
      case TP_C2S.FILE_EXPLORER: {
        const flags = r.u8();
        const requestId = this.rxReqId.read(r);
        const cwd = this.rxIntern.read(r);
        const isFile = (flags & 1) !== 0;
        const msg: Record<string, unknown> = {
          type: "file_explorer_request",
          requestId,
          cwd,
          mode: isFile ? "file" : "list",
        };
        if ((flags & 2) !== 0) msg.path = this.rxIntern.read(r);
        if (isFile) msg.maxBytes = 262144;
        return { validated: true, message: { type: "session", message: msg } };
      }
      case TP_C2S.AGENT_ACTION: {
        const action = r.u8();
        const requestId = this.rxReqId.read(r);
        const agentId = this.rxIntern.read(r);
        const actionType = AGENT_ACTION_TYPES[action];
        if (!actionType) throw new TurbopaseoProtocolError(`Invalid agent action: ${action}`);
        const msg: Record<string, unknown> = { type: actionType, agentId };
        if (requestId.length > 0) msg.requestId = requestId;
        return { validated: true, message: { type: "session", message: msg } };
      }
      case TP_C2S.TERMINAL_INPUT: {
        const terminalId = this.rxIntern.read(r);
        const data = r.rawStr();
        return {
          validated: true,
          message: {
            type: "session",
            message: {
              type: "terminal_input",
              terminalId,
              message: { type: "input", data },
            },
          },
        };
      }
      case TP_C2S.GENERIC: {
        const value = readTpv(r, this.rxIntern);
        return { validated: false, message: value };
      }
      default:
        throw new TurbopaseoProtocolError(`Unknown TP C2S opcode: ${op}`);
    }
  }
}

// ---------------------------------------------------------------------------
// TP3 Adaptive Outbound Coalescer & Super-Frame Builder
// ---------------------------------------------------------------------------

export interface TpCoalescerOptions {
  /** Base coalescing window when idle/normal (default 16 ms = 1 60Hz frame). */
  baseWindowMs?: number;
  /** Adaptive max coalescing window under sustained high-rate bursts (default 72 ms). */
  maxWindowMs?: number;
  /** Deferred coalescing window for non-focused background agents/workspaces (default 300 ms). */
  bgWindowMs?: number;
  /** Flush immediately when estimated queued payload reaches this byte budget (default 32768). */
  maxBytes?: number;
  /** Flush immediately when coalesced logical ops reach this count (default 256). */
  maxOps?: number;
}

export type TpEnqueueAction = "paced" | "paced_bg" | "immediate" | "flush_now";

export interface TpFlushedFrame {
  frame: Uint8Array;
  messages: unknown[];
  binaryCount: number;
  rawEventCount: number;
  coalescedCount: number;
  priority?: boolean;
}

const TP3_IMMEDIATE_MSG_TYPES = new Set<string>([
  "pong",
  "send_agent_message_response",
  "rpc_error",
  "agent.create.response",
  "workspace.create.response",
  "agent_permission_request",
  "agent_permission_resolved",
  "terminal_stream_exit",
  "kill_terminal_response",
  "create_terminal_response",
  "subscribe_terminal_response",
  "agent.provider.switch.response",
  "dictation_stream_partial",
  "dictation_stream_final",
  "dictation_stream_error",
]);

export class TurbopaseoOutboundCoalescer {
  private baseWindowMs: number;
  private maxWindowMs: number;
  private readonly bgWindowMs: number;
  private readonly maxBytes: number;
  private readonly maxOps: number;

  // Bulk/foreground lane
  private readonly opPool: TpOpSlot[] = [];
  private opCount = 0;
  // High-priority interactive RPC lane (bypasses large PTY/diff bursts)
  private readonly hiPool: TpOpSlot[] = [];
  private hiCount = 0;
  private hiRawMessages: unknown[] = [];

  private rawMessages: unknown[] = [];
  private rawBinaryCount = 0;
  private rawEventCount = 0;
  private coalescedCount = 0;
  private estimatedBytes = 0;
  private activeOpCount = 0;
  private smoothedBurst = 0;

  // Focus-aware two-tier coalescing state
  private focusedAgentId: string | null = null;
  private focusedWorkspaceId: string | null = null;
  private readonly lastSeenAgentStatus = new Map<string, string>();
  private readonly lastSeenWsStatus = new Map<string, string>();
  private readonly bgAgentUpserts = new Map<
    string,
    {
      agent: Record<string, unknown>;
      project?: Record<string, unknown>;
      isStatus: boolean;
      dirtyMask: number;
      raw?: unknown;
    }
  >();
  private readonly bgWsUpserts = new Map<
    string,
    { workspace: Record<string, unknown>; dirtyMask: number; raw?: unknown }
  >();

  // In-window coalescing indices (only cleared when non-empty)
  private lastStreamAgent = "";
  private lastStreamIdx = -1;
  private lastTermSlot = -1;
  private lastTermIdx = -1;
  private readonly activeStreamByAgent = new Map<string, number>();
  private readonly pendingAgentUpsert = new Map<string, number>();
  private readonly pendingWsUpsert = new Map<string, number>();
  private readonly activeTermOutBySlot = new Map<number, number>();
  private readonly pendingBgWorkByAgent = new Map<string, number>();
  private readonly pendingQueueByAgent = new Map<string, number>();

  constructor(options?: TpCoalescerOptions) {
    this.baseWindowMs = options?.baseWindowMs ?? 16;
    this.maxWindowMs = options?.maxWindowMs ?? 72;
    this.bgWindowMs = options?.bgWindowMs ?? 300;
    this.maxBytes = options?.maxBytes ?? 32768;
    this.maxOps = options?.maxOps ?? 256;
  }

  /** Update viewport focus so off-screen agents/workspaces coalesce on the slower background tier. */
  setFocus(focusedAgentId: string | null, focusedWorkspaceId?: string | null): void {
    this.focusedAgentId = focusedAgentId && focusedAgentId.length > 0 ? focusedAgentId : null;
    if (focusedWorkspaceId !== undefined) {
      this.focusedWorkspaceId =
        focusedWorkspaceId && focusedWorkspaceId.length > 0 ? focusedWorkspaceId : null;
    }
    // Promote any newly focused background entity immediately to foreground
    if (this.focusedAgentId) {
      const bg = this.bgAgentUpserts.get(this.focusedAgentId);
      if (bg) {
        this.bgAgentUpserts.delete(this.focusedAgentId);
        this.insertForegroundAgentUpsert(
          this.focusedAgentId,
          bg.agent,
          bg.project,
          bg.isStatus,
          bg.dirtyMask,
        );
      }
    }
    if (this.focusedWorkspaceId) {
      const bg = this.bgWsUpserts.get(this.focusedWorkspaceId);
      if (bg) {
        this.bgWsUpserts.delete(this.focusedWorkspaceId);
        this.insertForegroundWsUpsert(this.focusedWorkspaceId, bg.workspace, bg.dirtyMask);
      }
    }
  }

  private allocSlot(): TpOpSlot {
    const idx = this.opCount++;
    let slot = this.opPool[idx];
    if (!slot) {
      slot = new TpOpSlot();
      this.opPool.push(slot);
    }
    return slot;
  }

  private allocHiSlot(): TpOpSlot {
    const idx = this.hiCount++;
    let slot = this.hiPool[idx];
    if (!slot) {
      slot = new TpOpSlot();
      this.hiPool.push(slot);
    }
    return slot;
  }

  hasPending(): boolean {
    return (
      this.rawEventCount > 0 ||
      this.hiCount > 0 ||
      this.bgAgentUpserts.size > 0 ||
      this.bgWsUpserts.size > 0
    );
  }

  hasForegroundPending(): boolean {
    return this.rawEventCount > 0 || this.hiCount > 0;
  }

  hasPriorityPending(): boolean {
    return this.hiCount > 0;
  }

  hasBackgroundPending(): boolean {
    return this.bgAgentUpserts.size > 0 || this.bgWsUpserts.size > 0;
  }

  bgDelayMs(): number {
    return this.bgWindowMs;
  }

  /** Adapt coalescing window to measured link RTT (16ms local/LAN, up to 48ms on high-RTT WAN/relay). */
  setRttMs(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 15) {
      this.baseWindowMs = 16;
      this.maxWindowMs = 72;
      return;
    }
    this.baseWindowMs = Math.min(48, Math.max(16, Math.round(rttMs * 0.5)));
    this.maxWindowMs = Math.min(96, Math.max(72, Math.round(rttMs)));
  }

  /**
   * Adaptive pacing window: starts at `baseWindowMs` (16ms) for snappy TTFT,
   * scales smoothly to `maxWindowMs` (72ms) during sustained multi-agent / PTY bursts.
   */
  recommendedDelayMs(): number {
    if (this.smoothedBurst >= 10) return this.maxWindowMs;
    if (this.smoothedBurst >= 3) {
      return Math.min(this.maxWindowMs, this.baseWindowMs * 2);
    }
    return this.baseWindowMs;
  }

  /** Direct zero-envelope agent upsert with optional push-based dirty bitmask. */
  enqueueAgentUpsert(
    agent: Record<string, unknown>,
    dirtyMask = -1,
    project?: Record<string, unknown>,
    isStatus = false,
  ): TpEnqueueAction {
    const agentId = typeof agent.id === "string" ? agent.id : "";
    if (agentId.length === 0) return "paced";
    if (this.shouldDeferBackgroundAgent(agentId, agent, project)) {
      const existing = this.bgAgentUpserts.get(agentId);
      if (existing) {
        existing.agent = agent;
        if (project) existing.project = project;
        existing.isStatus = existing.isStatus && isStatus;
        existing.dirtyMask =
          existing.dirtyMask < 0 || dirtyMask < 0 ? -1 : existing.dirtyMask | dirtyMask;
        this.coalescedCount++;
      } else {
        this.bgAgentUpserts.set(agentId, { agent, project, isStatus, dirtyMask });
      }
      return "paced_bg";
    }
    this.rawEventCount++;
    this.insertForegroundAgentUpsert(agentId, agent, project, isStatus, dirtyMask);
    return this.checkLimits("paced");
  }

  /** Direct zero-envelope workspace upsert with optional push-based dirty bitmask. */
  enqueueWorkspaceUpsert(workspace: Record<string, unknown>, dirtyMask = -1): TpEnqueueAction {
    const wsId = typeof workspace.id === "string" ? workspace.id : "";
    if (wsId.length === 0) return "paced";
    if (this.shouldDeferBackgroundWs(wsId, workspace)) {
      const existing = this.bgWsUpserts.get(wsId);
      if (existing) {
        existing.workspace = workspace;
        existing.dirtyMask =
          existing.dirtyMask < 0 || dirtyMask < 0 ? -1 : existing.dirtyMask | dirtyMask;
        this.coalescedCount++;
      } else {
        this.bgWsUpserts.set(wsId, { workspace, dirtyMask });
      }
      return "paced_bg";
    }
    this.rawEventCount++;
    this.insertForegroundWsUpsert(wsId, workspace, dirtyMask);
    return this.checkLimits("paced");
  }

  private shouldDeferBackgroundAgent(
    agentId: string,
    agent: Record<string, unknown>,
    project: Record<string, unknown> | undefined,
  ): boolean {
    if (!this.focusedAgentId || agentId === this.focusedAgentId) {
      if (typeof agent.status === "string") this.lastSeenAgentStatus.set(agentId, agent.status);
      return false;
    }
    if (project || agent.requiresAttention === true) {
      if (typeof agent.status === "string") this.lastSeenAgentStatus.set(agentId, agent.status);
      return false;
    }
    const status = typeof agent.status === "string" ? agent.status : "";
    const prevStatus = this.lastSeenAgentStatus.get(agentId);
    if (prevStatus === undefined || prevStatus !== status) {
      if (status.length > 0) this.lastSeenAgentStatus.set(agentId, status);
      return false;
    }
    return true;
  }

  private shouldDeferBackgroundWs(wsId: string, ws: Record<string, unknown>): boolean {
    if (!this.focusedWorkspaceId || wsId === this.focusedWorkspaceId) {
      if (typeof ws.status === "string") this.lastSeenWsStatus.set(wsId, ws.status);
      return false;
    }
    const status = typeof ws.status === "string" ? ws.status : "";
    const prevStatus = this.lastSeenWsStatus.get(wsId);
    if (prevStatus === undefined || prevStatus !== status) {
      if (status.length > 0) this.lastSeenWsStatus.set(wsId, status);
      return false;
    }
    return true;
  }

  private insertForegroundAgentUpsert(
    agentId: string,
    agent: Record<string, unknown>,
    project: Record<string, unknown> | undefined,
    isStatus: boolean,
    dirtyMask: number,
  ): void {
    const prevIdx = this.pendingAgentUpsert.get(agentId);
    if (prevIdx !== undefined) {
      const prev = this.opPool[prevIdx];
      if (prev && prev.tag === 2) {
        prev.objA = agent;
        if (project) prev.objB = project;
        if (!isStatus) prev.boolA = false;
        prev.numB = prev.numB < 0 || dirtyMask < 0 ? -1 : prev.numB | dirtyMask;
        this.coalescedCount++;
        return;
      }
    }
    const idx = this.opCount;
    const s = this.allocSlot();
    s.tag = 2;
    s.strA = agentId;
    s.objA = agent;
    s.objB = project;
    s.boolA = isStatus;
    s.numB = dirtyMask;
    this.activeOpCount++;
    this.pendingAgentUpsert.set(agentId, idx);
    this.estimatedBytes += isStatus ? 24 : 32;
  }

  private insertForegroundWsUpsert(
    wsId: string,
    workspace: Record<string, unknown>,
    dirtyMask: number,
  ): void {
    const prevIdx = this.pendingWsUpsert.get(wsId);
    if (prevIdx !== undefined) {
      const prev = this.opPool[prevIdx];
      if (prev && prev.tag === 3) {
        prev.objA = workspace;
        prev.numB = prev.numB < 0 || dirtyMask < 0 ? -1 : prev.numB | dirtyMask;
        this.coalescedCount++;
        return;
      }
    }
    const idx = this.opCount;
    const s = this.allocSlot();
    s.tag = 3;
    s.strA = wsId;
    s.objA = workspace;
    s.numB = dirtyMask;
    this.activeOpCount++;
    this.pendingWsUpsert.set(wsId, idx);
    this.estimatedBytes += 24;
  }

  enqueueBinary(frame: Uint8Array): TpEnqueueAction {
    this.rawEventCount++;
    this.rawBinaryCount++;
    this.estimatedBytes += frame.byteLength;

    // Coalesce consecutive terminal output chunks (opcode 0x01) for the same slot
    if (frame.byteLength >= 2 && frame[0] === 0x01) {
      const slotNum = frame[1]!;
      const payloadLen = frame.byteLength - 2;
      const prevIdx =
        slotNum === this.lastTermSlot ? this.lastTermIdx : this.activeTermOutBySlot.get(slotNum);
      if (prevIdx !== undefined && prevIdx >= 0) {
        const entry = this.opPool[prevIdx];
        if (entry && entry.tag === 4) {
          entry.chunks.push(frame);
          entry.numB += payloadLen;
          this.coalescedCount++;
          return this.checkLimits("paced");
        }
      }
      const idx = this.opCount;
      const s = this.allocSlot();
      s.tag = 4;
      s.numA = slotNum;
      s.numB = payloadLen;
      s.chunks.length = 0;
      s.chunks.push(frame);
      this.activeOpCount++;
      this.lastTermSlot = slotNum;
      this.lastTermIdx = idx;
      this.activeTermOutBySlot.set(slotNum, idx);
      return this.checkLimits("paced");
    }

    // Non-output terminal control frames (0x05..0x08) break terminal output coalescing for that slot
    if (frame.byteLength >= 2 && frame[0]! >= 0x05 && frame[0]! <= 0x08) {
      const slotNum = frame[1]!;
      if (this.lastTermSlot === slotNum) {
        this.lastTermSlot = -1;
        this.lastTermIdx = -1;
      }
      this.activeTermOutBySlot.delete(slotNum);
    }
    const s = this.allocSlot();
    s.tag = 5;
    s.frame = frame;
    this.activeOpCount++;
    return this.checkLimits("paced");
  }

  /** Enqueue a native TP3 S2C DIFF_CHUNK (0x27) directly into the super-frame. */
  enqueueDiffChunk(path: string, hunks: Uint8Array, done: boolean): TpEnqueueAction {
    this.rawEventCount++;
    this.rawBinaryCount++;
    this.estimatedBytes += hunks.byteLength + path.length + 8;
    const s = this.allocSlot();
    s.tag = 7;
    s.strA = path;
    s.frame = hunks;
    s.boolA = done;
    this.activeOpCount++;
    return this.checkLimits("paced");
  }

  private deferAgentUpdate(
    agentId: string,
    agent: Record<string, unknown>,
    project: Record<string, unknown> | undefined,
    raw: unknown,
  ): void {
    const existing = this.bgAgentUpserts.get(agentId);
    if (existing) {
      existing.agent = agent;
      if (project) existing.project = project;
      existing.isStatus = false;
      existing.dirtyMask = -1;
      existing.raw = raw;
      this.coalescedCount++;
    } else {
      this.bgAgentUpserts.set(agentId, {
        agent,
        project,
        isStatus: false,
        dirtyMask: -1,
        raw,
      });
    }
  }

  private deferAgentStatus(agentId: string, agent: Record<string, unknown>, raw: unknown): void {
    const existing = this.bgAgentUpserts.get(agentId);
    if (existing) {
      existing.agent = agent;
      existing.raw = raw;
      this.coalescedCount++;
    } else {
      this.bgAgentUpserts.set(agentId, { agent, isStatus: true, dirtyMask: -1, raw });
    }
  }

  private deferWorkspaceUpdate(
    wsId: string,
    workspace: Record<string, unknown>,
    raw: unknown,
  ): void {
    const existing = this.bgWsUpserts.get(wsId);
    if (existing) {
      existing.workspace = workspace;
      existing.dirtyMask = -1;
      existing.raw = raw;
      this.coalescedCount++;
    } else {
      this.bgWsUpserts.set(wsId, { workspace, dirtyMask: -1, raw });
    }
  }

  /** Extends the agent's open text run when this delta continues it, or starts a new run. */
  private addStreamText(
    agentId: string,
    itemType: "assistant_message" | "reasoning",
    payload: Record<string, unknown>,
    item: Record<string, unknown>,
    turnMetrics: readonly unknown[] | undefined,
  ): TpEnqueueAction {
    const itemKind: 0 | 1 = itemType === "assistant_message" ? 0 : 1;
    const epoch = typeof payload.epoch === "string" ? payload.epoch : "";
    const hasSeq = typeof payload.seq === "number";
    const seq = hasSeq ? (payload.seq as number) : 0;
    const ts = typeof payload.timestamp === "string" ? payload.timestamp : "";
    const msgId = typeof item.messageId === "string" ? item.messageId : "";
    const text = typeof item.text === "string" ? item.text : "";
    this.estimatedBytes += text.length + 8;

    const prevIdx =
      agentId === this.lastStreamAgent ? this.lastStreamIdx : this.activeStreamByAgent.get(agentId);
    if (prevIdx !== undefined && prevIdx >= 0) {
      const prev = this.opPool[prevIdx];
      if (
        prev &&
        prev.tag === 1 &&
        prev.numA === itemKind &&
        prev.strB === epoch &&
        (itemKind === 1 || prev.strC === msgId) &&
        prev.objB === undefined &&
        ((!prev.boolA && !hasSeq) || (prev.boolA && hasSeq && seq === prev.numC + 1))
      ) {
        prev.strE += text;
        prev.numC = seq;
        prev.strD = ts;
        if (turnMetrics) prev.objB = turnMetrics;
        this.coalescedCount++;
        return this.checkLimits("paced");
      }
    }

    const idx = this.opCount;
    const s = this.allocSlot();
    s.tag = 1;
    s.strA = agentId;
    s.strB = epoch;
    s.numA = itemKind;
    s.strC = msgId;
    s.numB = seq;
    s.numC = seq;
    s.boolA = hasSeq;
    s.strD = ts;
    s.strE = text;
    s.objB = turnMetrics;
    this.activeOpCount++;
    this.lastStreamAgent = agentId;
    this.lastStreamIdx = idx;
    this.activeStreamByAgent.set(agentId, idx);
    return this.checkLimits("paced");
  }

  enqueueMessage(raw: unknown): TpEnqueueAction {
    if (!raw || typeof raw !== "object") {
      this.rawEventCount++;
      this.rawMessages.push(raw);
      const s = this.allocSlot();
      s.tag = 6;
      s.objA = raw;
      this.activeOpCount++;
      this.estimatedBytes += 32;
      return this.checkLimits("paced");
    }
    const envelope = raw as Record<string, unknown>;
    if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") {
      const s = this.allocHiSlot();
      s.tag = 6;
      s.objA = raw;
      this.hiRawMessages.push(raw);
      return "immediate";
    }
    const msg = envelope.message as Record<string, unknown>;
    const msgType = typeof msg.type === "string" ? msg.type : "";
    const payload =
      msg.payload && typeof msg.payload === "object"
        ? (msg.payload as Record<string, unknown>)
        : undefined;

    if (!payload) {
      if (TP3_IMMEDIATE_MSG_TYPES.has(msgType)) {
        const s = this.allocHiSlot();
        s.tag = 6;
        s.objA = raw;
        this.hiRawMessages.push(raw);
        return "immediate";
      }
      this.rawEventCount++;
      this.rawMessages.push(raw);
      const s = this.allocSlot();
      s.tag = 6;
      s.objA = raw;
      this.activeOpCount++;
      this.estimatedBytes += 32;
      return this.checkLimits("paced");
    }

    switch (msgType) {
      case "agent_stream": {
        this.rawEventCount++;
        this.rawMessages.push(raw);
        const agentId = typeof payload.agentId === "string" ? payload.agentId : "";
        const event =
          payload.event && typeof payload.event === "object"
            ? (payload.event as Record<string, unknown>)
            : undefined;
        const evType = typeof event?.type === "string" ? event.type : "";

        if (evType === "permission_requested" || evType === "permission_resolved") {
          if (this.lastStreamAgent === agentId) {
            this.lastStreamAgent = "";
            this.lastStreamIdx = -1;
          }
          this.activeStreamByAgent.delete(agentId);
          const s = this.allocSlot();
          s.tag = 6;
          s.objA = raw;
          this.activeOpCount++;
          this.estimatedBytes += 128;
          return this.checkLimits("immediate");
        }

        if (evType === "timeline" && event?.item && typeof event.item === "object") {
          const item = event.item as Record<string, unknown>;
          const itemType = item.type;
          const turnMetrics =
            Array.isArray(event.turnMetrics) && event.turnMetrics.length > 0
              ? (event.turnMetrics as readonly unknown[])
              : undefined;
          if (itemType === "assistant_message" || itemType === "reasoning") {
            return this.addStreamText(agentId, itemType, payload, item, turnMetrics);
          }
        }

        // Non-mergeable timeline item (tool_call, user_message, turn_completed) breaks stream fusion for this agent
        if (this.lastStreamAgent === agentId) {
          this.lastStreamAgent = "";
          this.lastStreamIdx = -1;
        }
        this.activeStreamByAgent.delete(agentId);
        const s = this.allocSlot();
        s.tag = 6;
        s.objA = raw;
        this.activeOpCount++;
        this.estimatedBytes += 128;
        return this.checkLimits("paced");
      }

      case "agent_update": {
        if (payload.kind === "upsert" && payload.agent && typeof payload.agent === "object") {
          const agent = payload.agent as Record<string, unknown>;
          const agentId = typeof agent.id === "string" ? agent.id : "";
          const project =
            payload.project && typeof payload.project === "object"
              ? (payload.project as Record<string, unknown>)
              : undefined;
          if (agentId.length > 0) {
            if (this.shouldDeferBackgroundAgent(agentId, agent, project)) {
              this.deferAgentUpdate(agentId, agent, project, raw);
              return "paced_bg";
            }
            this.rawEventCount++;
            this.rawMessages.push(raw);
            this.insertForegroundAgentUpsert(agentId, agent, project, false, -1);
            return this.checkLimits("paced");
          }
        }
        if (payload.kind === "remove" && typeof payload.agentId === "string") {
          this.bgAgentUpserts.delete(payload.agentId);
          this.lastSeenAgentStatus.delete(payload.agentId);
          this.rawEventCount++;
          this.rawMessages.push(raw);
          const prevIdx = this.pendingAgentUpsert.get(payload.agentId);
          if (prevIdx !== undefined) {
            const prev = this.opPool[prevIdx];
            if (prev) prev.tag = 0;
            this.pendingAgentUpsert.delete(payload.agentId);
            this.activeOpCount--;
            this.coalescedCount++;
          }
          if (this.lastStreamAgent === payload.agentId) {
            this.lastStreamAgent = "";
            this.lastStreamIdx = -1;
          }
          this.activeStreamByAgent.delete(payload.agentId);
          const s = this.allocSlot();
          s.tag = 6;
          s.objA = raw;
          this.activeOpCount++;
          this.estimatedBytes += 16;
          return this.checkLimits("paced");
        }
        break;
      }

      case "agent_status": {
        if (payload.info && typeof payload.info === "object") {
          const agent = payload.info as Record<string, unknown>;
          const agentId = typeof agent.id === "string" ? agent.id : "";
          if (agentId.length > 0) {
            if (this.shouldDeferBackgroundAgent(agentId, agent, undefined)) {
              this.deferAgentStatus(agentId, agent, raw);
              return "paced_bg";
            }
            this.rawEventCount++;
            this.rawMessages.push(raw);
            this.insertForegroundAgentUpsert(agentId, agent, undefined, true, -1);
            return this.checkLimits("paced");
          }
        }
        break;
      }

      case "workspace_update": {
        if (
          payload.kind === "upsert" &&
          payload.workspace &&
          typeof payload.workspace === "object"
        ) {
          const workspace = payload.workspace as Record<string, unknown>;
          const wsId = typeof workspace.id === "string" ? workspace.id : "";
          if (wsId.length > 0) {
            if (this.shouldDeferBackgroundWs(wsId, workspace)) {
              this.deferWorkspaceUpdate(wsId, workspace, raw);
              return "paced_bg";
            }
            this.rawEventCount++;
            this.rawMessages.push(raw);
            this.insertForegroundWsUpsert(wsId, workspace, -1);
            return this.checkLimits("paced");
          }
        }
        if (payload.kind === "remove" && typeof payload.id === "string") {
          this.bgWsUpserts.delete(payload.id);
          this.lastSeenWsStatus.delete(payload.id);
          this.rawEventCount++;
          this.rawMessages.push(raw);
          const prevIdx = this.pendingWsUpsert.get(payload.id);
          if (prevIdx !== undefined) {
            const prev = this.opPool[prevIdx];
            if (prev) prev.tag = 0;
            this.pendingWsUpsert.delete(payload.id);
            this.activeOpCount--;
            this.coalescedCount++;
          }
          const s = this.allocSlot();
          s.tag = 6;
          s.objA = raw;
          this.activeOpCount++;
          this.estimatedBytes += 24;
          return this.checkLimits("paced");
        }
        break;
      }

      case "agent.background_work.update": {
        this.rawEventCount++;
        this.rawMessages.push(raw);
        const agentId = typeof payload.agentId === "string" ? payload.agentId : "";
        if (agentId.length > 0) {
          const prevIdx = this.pendingBgWorkByAgent.get(agentId);
          if (prevIdx !== undefined) {
            const prev = this.opPool[prevIdx];
            if (prev) {
              prev.tag = 6;
              prev.objA = raw;
            }
            this.coalescedCount++;
            return this.checkLimits("paced");
          }
          const idx = this.opCount;
          const s = this.allocSlot();
          s.tag = 6;
          s.objA = raw;
          this.activeOpCount++;
          this.pendingBgWorkByAgent.set(agentId, idx);
          this.estimatedBytes += 64;
          return this.checkLimits("paced");
        }
        break;
      }

      case "agent.queue.update": {
        this.rawEventCount++;
        this.rawMessages.push(raw);
        const agentId = typeof payload.agentId === "string" ? payload.agentId : "";
        if (agentId.length > 0) {
          const prevIdx = this.pendingQueueByAgent.get(agentId);
          if (prevIdx !== undefined) {
            const prev = this.opPool[prevIdx];
            if (prev) {
              prev.tag = 6;
              prev.objA = raw;
            }
            this.coalescedCount++;
            return this.checkLimits("paced");
          }
          const idx = this.opCount;
          const s = this.allocSlot();
          s.tag = 6;
          s.objA = raw;
          this.activeOpCount++;
          this.pendingQueueByAgent.set(agentId, idx);
          this.estimatedBytes += 64;
          return this.checkLimits("paced");
        }
        break;
      }

      case "agent.timeline.replacement":
      case "agent.timeline.rewind":
      case "fetch_agent_timeline_response": {
        if (typeof payload.agentId === "string") {
          if (this.lastStreamAgent === payload.agentId) {
            this.lastStreamAgent = "";
            this.lastStreamIdx = -1;
          }
          this.activeStreamByAgent.delete(payload.agentId);
        }
        break;
      }
    }

    if (TP3_IMMEDIATE_MSG_TYPES.has(msgType)) {
      const s = this.allocHiSlot();
      s.tag = 6;
      s.objA = raw;
      this.hiRawMessages.push(raw);
      return "immediate";
    }
    this.rawEventCount++;
    this.rawMessages.push(raw);
    const s = this.allocSlot();
    s.tag = 6;
    s.objA = raw;
    this.activeOpCount++;
    this.estimatedBytes += 128;
    return this.checkLimits("paced");
  }

  private checkLimits(base: "paced" | "immediate"): TpEnqueueAction {
    if (this.estimatedBytes >= this.maxBytes || this.activeOpCount >= this.maxOps) {
      return "flush_now";
    }
    return base;
  }

  private drainBackgroundIntoForeground(): void {
    if (this.bgAgentUpserts.size > 0) {
      for (const [agentId, entry] of this.bgAgentUpserts) {
        this.rawEventCount++;
        if (entry.raw !== undefined) this.rawMessages.push(entry.raw);
        this.insertForegroundAgentUpsert(
          agentId,
          entry.agent,
          entry.project,
          entry.isStatus,
          entry.dirtyMask,
        );
      }
      this.bgAgentUpserts.clear();
    }
    if (this.bgWsUpserts.size > 0) {
      for (const [wsId, entry] of this.bgWsUpserts) {
        this.rawEventCount++;
        if (entry.raw !== undefined) this.rawMessages.push(entry.raw);
        this.insertForegroundWsUpsert(wsId, entry.workspace, entry.dirtyMask);
      }
      this.bgWsUpserts.clear();
    }
  }

  /**
   * Priority-lane fast flush: when a large bulk PTY/stream burst (>= 4 KiB) is queued,
   * flush ONLY high-priority interactive RPCs immediately so they bypass bulk traffic.
   */
  flushPriority(
    session: TurbopaseoServerSession,
    journalSeq?: number,
    zeroCopy = false,
  ): TpFlushedFrame | null {
    if (this.hiCount === 0) return null;
    const count = this.hiCount;
    const messages = this.hiRawMessages;
    const frame = session.encodeCoalescedSlots(this.hiPool, count, journalSeq, zeroCopy);
    for (let i = 0; i < count; i++) {
      const s = this.hiPool[i]!;
      s.tag = 0;
      s.objA = undefined;
      s.objB = undefined;
    }
    this.hiCount = 0;
    this.hiRawMessages = [];
    if (!frame) return null;
    return {
      frame,
      messages,
      binaryCount: 0,
      rawEventCount: count,
      coalescedCount: 0,
      priority: true,
    };
  }

  flush(
    session: TurbopaseoServerSession,
    isImmediateFlush = false,
    journalSeq?: number,
    includeBackground = true,
    zeroCopy = false,
  ): TpFlushedFrame | null {
    // Priority bypass: if interactive RPCs arrive behind a large bulk burst, send them first
    if (isImmediateFlush && this.hiCount > 0 && this.estimatedBytes >= 4096) {
      return this.flushPriority(session, journalSeq, zeroCopy);
    }

    if (includeBackground) {
      this.drainBackgroundIntoForeground();
    }

    // Merge high-priority ops ahead of bulk ops when flushing together
    if (this.hiCount > 0) {
      if (this.opCount === 0) {
        return this.flushPriority(session, journalSeq, zeroCopy);
      }
      for (let i = 0; i < this.hiCount; i++) {
        const hi = this.hiPool[i]!;
        const s = this.allocSlot();
        s.tag = hi.tag;
        s.objA = hi.objA;
        s.objB = hi.objB;
        hi.tag = 0;
        hi.objA = undefined;
        hi.objB = undefined;
      }
      for (let i = 0; i < this.hiRawMessages.length; i++) {
        this.rawMessages.push(this.hiRawMessages[i]);
      }
      this.rawEventCount += this.hiCount;
      this.hiCount = 0;
      this.hiRawMessages = [];
    }

    if (this.rawEventCount === 0) return null;
    const messages = this.rawMessages;
    const binaryCount = this.rawBinaryCount;
    const rawEventCount = this.rawEventCount;
    const coalescedCount = this.coalescedCount;

    // Preserve smoothed burst estimate across mid-window interactive flushes
    if (!isImmediateFlush || rawEventCount > this.smoothedBurst) {
      this.smoothedBurst =
        this.smoothedBurst === 0 ? rawEventCount : this.smoothedBurst * 0.5 + rawEventCount * 0.5;
    }

    const frame = session.encodeCoalescedSlots(this.opPool, this.opCount, journalSeq, zeroCopy);
    this.clearForeground();
    if (!frame) return null;
    return { frame, messages, binaryCount, rawEventCount, coalescedCount };
  }

  private clearForeground(): void {
    for (let i = 0; i < this.opCount; i++) {
      const s = this.opPool[i]!;
      s.tag = 0;
      s.objA = undefined;
      s.objB = undefined;
      s.frame = null;
      if (s.chunks.length > 0) s.chunks.length = 0;
    }
    this.opCount = 0;
    this.rawMessages = [];
    this.rawBinaryCount = 0;
    this.rawEventCount = 0;
    this.coalescedCount = 0;
    this.estimatedBytes = 0;
    this.activeOpCount = 0;
    this.lastStreamAgent = "";
    this.lastStreamIdx = -1;
    this.lastTermSlot = -1;
    this.lastTermIdx = -1;
    if (this.activeStreamByAgent.size > 0) this.activeStreamByAgent.clear();
    if (this.pendingAgentUpsert.size > 0) this.pendingAgentUpsert.clear();
    if (this.pendingWsUpsert.size > 0) this.pendingWsUpsert.clear();
    if (this.activeTermOutBySlot.size > 0) this.activeTermOutBySlot.clear();
    if (this.pendingBgWorkByAgent.size > 0) this.pendingBgWorkByAgent.clear();
    if (this.pendingQueueByAgent.size > 0) this.pendingQueueByAgent.clear();
  }

  clear(): void {
    this.clearForeground();
    for (let i = 0; i < this.hiCount; i++) {
      const s = this.hiPool[i]!;
      s.tag = 0;
      s.objA = undefined;
      s.objB = undefined;
    }
    this.hiCount = 0;
    this.hiRawMessages = [];
    this.bgAgentUpserts.clear();
    this.bgWsUpserts.clear();
  }
}

// ---------------------------------------------------------------------------
// TP3 Reconnect Delta Resume Journal & Multi-Client Broadcast Cache
// ---------------------------------------------------------------------------

export interface TpJournalEntry {
  seq: number;
  kind: "msg" | "bin";
  msg?: unknown;
  bin?: Uint8Array;
  approxBytes: number;
}

export type TpResumeReplayResult =
  | { resumed: true; epoch: string; latestSeq: number; entries: TpJournalEntry[] }
  | { resumed: false; epoch: string; latestSeq: number };

/**
 * Bounded per-daemon delta journal enabling transient reconnects to replay only missed
 * events in one TP3 super-frame instead of re-bootstrapping full agent/workspace snapshots.
 */
export class TurbopaseoResumeJournal {
  readonly epoch: string;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly ring: Array<TpJournalEntry | undefined>;
  private head = 0;
  private count = 0;
  private totalBytes = 0;
  private currentSeq = 0;
  private readonly pendingWal: TpJournalEntry[] = [];
  private walSink?: (epoch: string, batch: readonly TpJournalEntry[]) => void;

  constructor(options?: {
    epoch?: string;
    maxEntries?: number;
    maxBytes?: number;
    walSink?: (epoch: string, batch: readonly TpJournalEntry[]) => void;
  }) {
    this.epoch =
      options?.epoch ?? `tp3-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.maxEntries = Math.max(1, options?.maxEntries ?? 512);
    this.maxBytes = options?.maxBytes ?? 2 * 1024 * 1024;
    this.ring = Array.from<TpJournalEntry | undefined>({ length: this.maxEntries });
    this.walSink = options?.walSink;
  }

  /** Hydrate entries from persistent WAL storage without re-queuing them for disk writes. */
  hydrate(entries: readonly TpJournalEntry[], latestSeq?: number): number {
    const savedSink = this.walSink;
    this.walSink = undefined;
    let loaded = 0;
    try {
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        this.push(e);
        if (e.seq > this.currentSeq) this.currentSeq = e.seq;
        loaded++;
      }
      if (typeof latestSeq === "number" && latestSeq > this.currentSeq) {
        this.currentSeq = latestSeq;
      }
    } finally {
      this.walSink = savedSink;
    }
    return loaded;
  }

  /** Attach or replace a batched persistence sink (flushed once per coalesced window). */
  setWalSink(sink: ((epoch: string, batch: readonly TpJournalEntry[]) => void) | undefined): void {
    this.walSink = sink;
  }

  /** Commit all buffered journal entries to the WAL sink in a single batch transaction. */
  flushWal(): number {
    const n = this.pendingWal.length;
    if (n === 0) return 0;
    const sink = this.walSink;
    if (sink) {
      sink(this.epoch, this.pendingWal);
    }
    this.pendingWal.length = 0;
    return n;
  }

  get seq(): number {
    return this.currentSeq;
  }

  get oldestSeq(): number {
    if (this.count === 0) return this.currentSeq;
    return this.ring[this.head]!.seq;
  }

  recordMessage(msg: unknown, approxBytes = 256): number {
    const seq = ++this.currentSeq;
    this.push({ seq, kind: "msg", msg, approxBytes });
    return seq;
  }

  recordBinary(bin: Uint8Array): number {
    const seq = ++this.currentSeq;
    this.push({ seq, kind: "bin", bin, approxBytes: bin.byteLength });
    return seq;
  }

  private push(entry: TpJournalEntry): void {
    if (this.count === this.maxEntries) {
      const evicted = this.ring[this.head]!;
      this.ring[this.head] = undefined;
      this.head = (this.head + 1) % this.maxEntries;
      this.count--;
      this.totalBytes -= evicted.approxBytes;
    }
    const tail = (this.head + this.count) % this.maxEntries;
    this.ring[tail] = entry;
    this.count++;
    this.totalBytes += entry.approxBytes;
    while (this.count > 1 && this.totalBytes > this.maxBytes) {
      const evicted = this.ring[this.head]!;
      this.ring[this.head] = undefined;
      this.head = (this.head + 1) % this.maxEntries;
      this.count--;
      this.totalBytes -= evicted.approxBytes;
    }
    if (this.walSink) {
      this.pendingWal.push(entry);
    }
  }

  replaySince(clientEpoch: unknown, clientSeq: unknown): TpResumeReplayResult {
    if (
      typeof clientEpoch !== "string" ||
      clientEpoch !== this.epoch ||
      typeof clientSeq !== "number" ||
      !Number.isInteger(clientSeq) ||
      clientSeq < 0 ||
      clientSeq > this.currentSeq
    ) {
      return { resumed: false, epoch: this.epoch, latestSeq: this.currentSeq };
    }
    if (clientSeq === this.currentSeq) {
      return { resumed: true, epoch: this.epoch, latestSeq: this.currentSeq, entries: [] };
    }
    if (this.count === 0 || clientSeq < this.ring[this.head]!.seq - 1) {
      return { resumed: false, epoch: this.epoch, latestSeq: this.currentSeq };
    }
    const missed: TpJournalEntry[] = [];
    for (let i = 0; i < this.count; i++) {
      const e = this.ring[(this.head + i) % this.maxEntries]!;
      if (e.seq > clientSeq) missed.push(e);
    }
    return { resumed: true, epoch: this.epoch, latestSeq: this.currentSeq, entries: missed };
  }
}

/**
 * Lightweight bounded cache for stateless multi-client broadcast frames (e.g. shared
 * file explorer reads or broadcast events fanned out to multiple connected UIs).
 */
export class TurbopaseoBroadcastCache {
  private readonly maxEntries: number;
  private readonly cache = new Map<string, Uint8Array>();

  constructor(maxEntries = 32) {
    this.maxEntries = maxEntries;
  }

  get(key: string): Uint8Array | undefined {
    return this.cache.get(key);
  }

  set(key: string, frame: Uint8Array): void {
    if (this.cache.size >= this.maxEntries) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) this.cache.delete(firstKey);
    }
    this.cache.set(key, frame);
  }

  getOrEncode(key: string, encode: () => Uint8Array): Uint8Array {
    const existing = this.cache.get(key);
    if (existing) return existing;
    const encoded = encode();
    this.set(key, encoded);
    return encoded;
  }

  /**
   * Pre-encode a stateless binary frame (TERMINAL_OUTPUT or RAW_BINARY) once so multi-client
   * fan-out can write the exact same bytes to N TP3 sockets without touching per-connection
   * intern or rolling LZ4 dictionary state.
   */
  encodeStatelessBinary(frame: Uint8Array, nativeLz4?: TpNativeLz4Codec): Uint8Array {
    if (frame.byteLength >= 2 && frame[0] === 0x01 && nativeLz4?.encodeTerminalFrame) {
      const nativeOut = nativeLz4.encodeTerminalFrame(frame[1]! & 0xff, frame.subarray(2));
      if (nativeOut) return nativeOut;
    }
    const w = new ByteWriter(frame.byteLength + 16);
    w.u8(TP_MAGIC);
    w.u8(TP_COMP_NONE | TP_FLAG_V3);
    if (frame.byteLength >= 2 && frame[0] === 0x01) {
      w.u8(TP_S2C.TERMINAL_OUTPUT);
      w.u8(frame[1]! & 0xff);
      const payloadLen = frame.byteLength - 2;
      w.varuint(payloadLen);
      if (payloadLen > 0) w.bytes(frame.subarray(2));
    } else {
      w.u8(TP_S2C.RAW_BINARY);
      w.varuint(frame.byteLength);
      w.bytes(frame);
    }
    const rawLen = w.pos - 2;
    if (rawLen >= TP3_MIN_COMPRESS_BYTES && rawLen <= TP3_LZ4_MAX_BYTES) {
      const rawPayload = w.buf.subarray(2, w.pos);
      const compressed = nativeLz4
        ? nativeLz4.compressBlock(rawPayload)
        : lz4CompressBlock(rawPayload);
      let lenPrefixSize = 4;
      if (rawLen < 0x80) lenPrefixSize = 1;
      else if (rawLen < 0x4000) lenPrefixSize = 2;
      else if (rawLen < 0x20_0000) lenPrefixSize = 3;
      if (compressed.byteLength + lenPrefixSize < rawLen) {
        const out = allocFrameBuf(2 + lenPrefixSize + compressed.byteLength);
        out[0] = TP_MAGIC;
        out[1] = TP_COMP_LZ4 | TP_FLAG_V3;
        let p = 2;
        let n = rawLen >>> 0;
        while (n >= 0x80) {
          out[p++] = (n & 0x7f) | 0x80;
          n >>>= 7;
        }
        out[p++] = n;
        out.set(compressed, p);
        return out;
      }
    }
    return w.sliceCopy();
  }

  private statelessSession?: TurbopaseoServerSession;

  /**
   * Encode any outbound message once with `TP_FLAG_STATELESS_INTERN` so multi-viewer
   * broadcasts can send the exact same compressed bytes to N TP3 clients without mutating
   * any connection's dynamic intern table, delta cursors, or rolling LZ4 dictionary.
   */
  encodeStatelessMessage(
    message: unknown,
    nativeLz4?: TpNativeLz4Codec,
    deflate?: TpDeflateCodec,
  ): Uint8Array {
    if (!this.statelessSession) {
      this.statelessSession = new TurbopaseoServerSession(deflate, 3, {
        streamDict: false,
        statelessIntern: true,
        nativeLz4,
      });
    }
    return this.statelessSession.encodeOutbound(message);
  }

  clear(): void {
    this.cache.clear();
  }
}

// ---------------------------------------------------------------------------
// Relay Control Channel Binary Codec (Relay DO <-> Daemon Control Socket)
// ---------------------------------------------------------------------------

export function encodeRelayControlFrame(msg: RelayControlMessage): Uint8Array {
  const w = new ByteWriter(64);
  w.u8(TP_MAGIC);
  switch (msg.type) {
    case "sync": {
      w.u8(TP_RELAY_CTRL.SYNC);
      w.varuint(msg.connectionIds.length);
      for (let i = 0; i < msg.connectionIds.length; i++) {
        w.rawStr(msg.connectionIds[i]!);
      }
      break;
    }
    case "connected":
      w.u8(TP_RELAY_CTRL.CONNECTED);
      w.rawStr(msg.connectionId);
      break;
    case "disconnected":
      w.u8(TP_RELAY_CTRL.DISCONNECTED);
      w.rawStr(msg.connectionId);
      break;
    case "ping":
      w.u8(TP_RELAY_CTRL.PING);
      break;
    case "pong":
      w.u8(TP_RELAY_CTRL.PONG);
      w.varuint(msg.ts ?? Date.now());
      break;
  }
  return w.sliceCopy();
}

export function decodeRelayControlFrame(bytes: Uint8Array): RelayControlMessage | null {
  if (bytes.byteLength < 2 || bytes[0] !== TP_MAGIC) return null;
  try {
    const r = new ByteReader(bytes, 1);
    const op = r.u8();
    switch (op) {
      case TP_RELAY_CTRL.SYNC: {
        const count = r.varuint();
        if (count > 65536) return null;
        const connectionIds: string[] = [];
        for (let i = 0; i < count; i++) {
          const id = r.rawStr().trim();
          if (id.length > 0) connectionIds.push(id);
        }
        return r.remaining() === 0 ? { type: "sync", connectionIds } : null;
      }
      case TP_RELAY_CTRL.CONNECTED: {
        const connectionId = r.rawStr().trim();
        return connectionId.length > 0 && r.remaining() === 0
          ? { type: "connected", connectionId }
          : null;
      }
      case TP_RELAY_CTRL.DISCONNECTED: {
        const connectionId = r.rawStr().trim();
        return connectionId.length > 0 && r.remaining() === 0
          ? { type: "disconnected", connectionId }
          : null;
      }
      case TP_RELAY_CTRL.PING:
        return r.remaining() === 0 ? { type: "ping" } : null;
      case TP_RELAY_CTRL.PONG: {
        const ts = r.remaining() > 0 ? r.varuint() : undefined;
        return r.remaining() === 0 ? { type: "pong", ts } : null;
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function isTurbopaseoFrame(data: Uint8Array): boolean {
  return data.byteLength >= 2 && data[0] === TP_MAGIC;
}

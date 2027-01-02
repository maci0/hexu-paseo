import { EVENT_PAYLOAD_MAX_BYTES, type EventRedaction } from "@getpaseo/protocol/events";

const MAX_WALK_DEPTH = 16;
const MAX_OBJECT_KEYS = 128;
const MAX_ARRAY_ITEMS = 128;
const MAX_STRING_LENGTH = 4096;

/** Keys whose values are always stripped/redacted before entering the event bus. */
const FORBIDDEN_SECRET_KEYS = new Set([
  "token",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "idtoken",
  "id_token",
  "apikey",
  "api_key",
  "secret",
  "clientsecret",
  "client_secret",
  "password",
  "passwd",
  "authorization",
  "proxy-authorization",
  "bearer",
  "cookie",
  "set-cookie",
  "x-api-key",
  "privatekey",
  "private_key",
  "credential",
  "credentials",
  "mcpenv",
  "mcp_env",
  "env",
]);

/** Keys carrying raw prompt bodies or file contents that must never enter the event bus. */
const FORBIDDEN_CONTENT_KEYS = new Set([
  "prompt",
  "promptbody",
  "prompt_body",
  "systemprompt",
  "system_prompt",
  "rawcontent",
  "raw_content",
  "rawfile",
  "raw_file",
  "filecontent",
  "file_content",
  "filecontents",
  "file_contents",
  "filebody",
  "file_body",
  "requestbody",
  "request_body",
  "responsebody",
  "response_body",
]);

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\bBasic\s+[A-Za-z0-9+/]{8,}={0,2}/gi,
  /\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
];

export class EventPayloadTooLargeError extends Error {
  readonly code = "payload_too_large" as const;

  constructor(bytes: number, maxBytes: number = EVENT_PAYLOAD_MAX_BYTES) {
    super(`Event payload serialized size ${bytes} exceeds maximum ${maxBytes} bytes`);
    this.name = "EventPayloadTooLargeError";
  }
}

export class InvalidEventPayloadError extends Error {
  readonly code = "invalid_payload" as const;

  constructor(message: string) {
    super(message);
    this.name = "InvalidEventPayloadError";
  }
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

function isSecretKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (FORBIDDEN_SECRET_KEYS.has(normalized)) return true;
  if (
    normalized.endsWith("_token") ||
    normalized.endsWith("token") ||
    normalized.endsWith("_secret") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("_apikey") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("_api_key") ||
    normalized.endsWith("_password") ||
    normalized.endsWith("password") ||
    normalized.endsWith("privatekey") ||
    normalized.endsWith("private_key") ||
    normalized.endsWith("credential") ||
    normalized.endsWith("credentials")
  ) {
    // Allow purely numeric or boolean metadata counters like tokenCount / secretCount.
    return false;
  }
  return false;
}

function isTokenCounterKey(normalized: string): boolean {
  return (
    normalized.includes("token_count") ||
    normalized.includes("tokencount") ||
    normalized.includes("tokens_used") ||
    normalized.includes("tokensused") ||
    normalized.includes("input_tokens") ||
    normalized.includes("output_tokens") ||
    normalized.includes("inputtokens") ||
    normalized.includes("outputtokens") ||
    normalized.includes("cached_tokens") ||
    normalized.includes("cachedtokens")
  );
}

function isSensitiveSecretKeyName(key: string): boolean {
  const normalized = normalizeKey(key);
  if (FORBIDDEN_SECRET_KEYS.has(normalized)) return true;
  if (isTokenCounterKey(normalized)) return false;
  return (
    normalized.endsWith("token") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("api_key") ||
    normalized.endsWith("password") ||
    normalized.endsWith("passwd") ||
    normalized.endsWith("privatekey") ||
    normalized.endsWith("private_key") ||
    normalized.endsWith("authorization") ||
    normalized.endsWith("credential") ||
    normalized.endsWith("credentials")
  );
}

function isForbiddenContentKey(key: string): boolean {
  return FORBIDDEN_CONTENT_KEYS.has(normalizeKey(key));
}

function redactString(value: string, strict: boolean): { value: string; redacted: boolean } {
  let out = value;
  let redacted = false;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(out)) {
      pattern.lastIndex = 0;
      out = out.replace(pattern, "[REDACTED]");
      redacted = true;
    }
  }
  if (!strict && out.length > MAX_STRING_LENGTH) {
    out = `${out.slice(0, MAX_STRING_LENGTH)}...[truncated]`;
    redacted = true;
  }
  return { value: out, redacted };
}

function sanitizeNumber(value: number, strict: boolean): number | null {
  if (Number.isFinite(value)) return value;
  if (strict) throw new InvalidEventPayloadError("Event payload cannot contain non-finite numbers");
  return null;
}

function sanitizeArray(
  value: unknown[],
  depth: number,
  state: { stripped: boolean },
  strict: boolean,
): unknown {
  const limit = Math.min(value.length, MAX_ARRAY_ITEMS);
  if (value.length > MAX_ARRAY_ITEMS) state.stripped = true;
  const result: unknown[] = [];
  for (let i = 0; i < limit; i++) {
    result.push(sanitizeValue(value[i], depth + 1, state, strict));
  }
  return Object.freeze(result);
}

function sanitizeObject(
  value: Record<string, unknown>,
  depth: number,
  state: { stripped: boolean },
  strict: boolean,
): unknown {
  const entries = Object.entries(value);
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, entryValue] of entries) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      state.stripped = true;
      continue;
    }
    if (isSensitiveSecretKeyName(key) || isSecretKey(key) || isForbiddenContentKey(key)) {
      state.stripped = true;
      out[key] = "[REDACTED]";
      continue;
    }
    if (count >= MAX_OBJECT_KEYS) {
      state.stripped = true;
      break;
    }
    if (entryValue === undefined) continue;
    out[key] = sanitizeValue(entryValue, depth + 1, state, strict);
    count++;
  }
  return Object.freeze(out);
}

function sanitizeValue(
  value: unknown,
  depth: number,
  state: { stripped: boolean },
  strict: boolean,
): unknown {
  if (value === null || value === undefined) return null;
  const kind = typeof value;
  if (kind === "boolean") return value;
  if (kind === "number") {
    return sanitizeNumber(value as number, strict);
  }
  if (kind === "string") {
    const cleaned = redactString(value as string, strict);
    if (cleaned.redacted) state.stripped = true;
    return cleaned.value;
  }
  if (kind === "bigint" || kind === "symbol" || kind === "function") {
    if (strict) throw new InvalidEventPayloadError(`Event payload cannot contain ${kind} values`);
    state.stripped = true;
    return null;
  }
  if (depth >= MAX_WALK_DEPTH) {
    state.stripped = true;
    return "[TRUNCATED_DEPTH]";
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    state.stripped = true;
    return `[REDACTED_BINARY:${value.byteLength}B]`;
  }
  if (Array.isArray(value)) {
    return sanitizeArray(value, depth, state, strict);
  }
  return sanitizeObject(value as Record<string, unknown>, depth, state, strict);
}

export interface SanitizedPayloadResult {
  readonly payload: unknown;
  readonly redaction: EventRedaction;
  readonly payloadBytes: number;
}

/**
 * Redacts secrets, MCP env, prompt bodies, and raw file contents from an event payload and
 * enforces the hard 16 KiB serialized byte cap before an event enters `DaemonEventBus`.
 */
export function sanitizeEventPayload(
  rawPayload: unknown,
  options?: {
    strictSizeCap?: boolean;
    redaction?: EventRedaction;
    maxBytes?: number;
  },
): SanitizedPayloadResult {
  const strict = options?.strictSizeCap === true;
  const maxBytes = options?.maxBytes ?? EVENT_PAYLOAD_MAX_BYTES;
  const state = { stripped: false };

  const sanitized =
    rawPayload === undefined ? Object.freeze({}) : sanitizeValue(rawPayload, 0, state, strict);

  let serialized: string;
  try {
    serialized = JSON.stringify(sanitized);
  } catch (error) {
    if (strict) {
      throw new InvalidEventPayloadError(
        error instanceof Error ? error.message : "Event payload is not JSON-serializable",
      );
    }
    const fallback = Object.freeze({ truncated: true, reason: "non_serializable" });
    return {
      payload: fallback,
      redaction: "metadata_only",
      payloadBytes: Buffer.byteLength(JSON.stringify(fallback)),
    };
  }

  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > maxBytes) {
    if (strict) {
      throw new EventPayloadTooLargeError(bytes, maxBytes);
    }
    const fallback = Object.freeze({
      truncated: true,
      originalBytes: bytes,
      maxBytes,
    });
    return {
      payload: fallback,
      redaction: "metadata_only",
      payloadBytes: Buffer.byteLength(JSON.stringify(fallback)),
    };
  }

  return {
    payload: sanitized,
    redaction: options?.redaction ?? "redacted",
    payloadBytes: bytes,
  };
}

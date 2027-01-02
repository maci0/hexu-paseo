export interface SerializedCrashError {
  type: string;
  name?: string;
  message: string;
  stack?: string;
  code?: string | number;
  errno?: string | number;
  syscall?: string;
  path?: string;
  address?: string;
  port?: number;
  statusCode?: number;
  cause?: SerializedCrashError | string;
  stringValue?: string;
  ownKeys?: string[];
  details?: Record<string, string | number | boolean>;
}

const MAX_STRING_LEN = 2048;
const MAX_DETAIL_KEYS = 16;
const MAX_DETAIL_VALUE_LEN = 256;
const MAX_CAUSE_DEPTH = 3;

const REDACTED_KEY_PATTERN =
  /(?:password|secret|token|authorization|cookie|apikey|api_key|privatekey|private_key)/i;
const HANDLED_KEYS = new Set([
  "name",
  "message",
  "stack",
  "code",
  "errno",
  "syscall",
  "path",
  "address",
  "port",
  "statusCode",
  "status",
  "cause",
]);

function truncate(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen - 3)}...`;
}

function safeReadProp(obj: Record<string, unknown>, key: string): unknown {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeStringValue(value: unknown): string | undefined {
  try {
    const text = String(value);
    return text.length > 0 ? truncate(text, MAX_STRING_LEN) : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnKeys(obj: object): string[] {
  const keys = new Set<string>();
  try {
    for (const key of Object.getOwnPropertyNames(obj)) {
      keys.add(key);
    }
  } catch {
    // Ignore runtimes or proxies that fail on getOwnPropertyNames.
  }
  try {
    for (const key of Object.keys(obj)) {
      keys.add(key);
    }
  } catch {
    // Ignore proxies that fail on Object.keys.
  }
  return Array.from(keys);
}

function resolveTypeName(value: object, nameProp: unknown): string {
  if (typeof nameProp === "string" && nameProp.trim().length > 0) {
    return truncate(nameProp.trim(), 128);
  }
  try {
    const ctor = (value as { constructor?: { name?: unknown } }).constructor;
    if (typeof ctor?.name === "string" && ctor.name.trim().length > 0) {
      return truncate(ctor.name.trim(), 128);
    }
  } catch {
    // Ignore inaccessible constructor.
  }
  return value instanceof Error ? "Error" : "Object";
}

function serializePrimitive(err: unknown): SerializedCrashError {
  if (err === null) {
    return { type: "Null", message: "null", stringValue: "null" };
  }
  if (err === undefined) {
    return { type: "Undefined", message: "undefined", stringValue: "undefined" };
  }
  const text = safeStringValue(err) ?? typeof err;
  return {
    type: typeof err,
    message: text,
    stringValue: text,
  };
}

function serializeCause(
  causeProp: unknown,
  depth: number,
  seen: Set<object>,
): SerializedCrashError | string | undefined {
  if (causeProp === undefined || causeProp === null) return undefined;
  if (depth < MAX_CAUSE_DEPTH) return serializeCrashError(causeProp, depth + 1, seen);
  return safeStringValue(causeProp) ?? "[Cause depth limit]";
}

function resolveMessage(messageProp: unknown): string {
  if (typeof messageProp === "string") return truncate(messageProp, MAX_STRING_LEN);
  if (messageProp === undefined || messageProp === null) return "";
  return safeStringValue(messageProp) ?? "";
}

function assignSystemFields(out: SerializedCrashError, record: Record<string, unknown>): void {
  const codeProp = safeReadProp(record, "code");
  if (typeof codeProp === "string" || typeof codeProp === "number") {
    out.code = typeof codeProp === "string" ? truncate(codeProp, 128) : codeProp;
  }
  const errnoProp = safeReadProp(record, "errno");
  if (typeof errnoProp === "string" || typeof errnoProp === "number") {
    out.errno = typeof errnoProp === "string" ? truncate(errnoProp, 128) : errnoProp;
  }
  const syscallProp = safeReadProp(record, "syscall");
  if (typeof syscallProp === "string" && syscallProp.length > 0) {
    out.syscall = truncate(syscallProp, 128);
  }
  const pathProp = safeReadProp(record, "path");
  if (typeof pathProp === "string" && pathProp.length > 0) {
    out.path = truncate(pathProp, 512);
  }
  const addressProp = safeReadProp(record, "address");
  if (typeof addressProp === "string" && addressProp.length > 0) {
    out.address = truncate(addressProp, 256);
  }
  const portProp = safeReadProp(record, "port");
  if (typeof portProp === "number" && Number.isFinite(portProp)) {
    out.port = portProp;
  }
  const statusProp = safeReadProp(record, "statusCode") ?? safeReadProp(record, "status");
  if (typeof statusProp === "number" && Number.isFinite(statusProp)) {
    out.statusCode = statusProp;
  }
}

function collectDetails(
  record: Record<string, unknown>,
  ownKeys: string[],
): Record<string, string | number | boolean> | undefined {
  const details: Record<string, string | number | boolean> = {};
  let detailCount = 0;
  for (const key of ownKeys) {
    if (HANDLED_KEYS.has(key) || REDACTED_KEY_PATTERN.test(key)) continue;
    if (detailCount >= MAX_DETAIL_KEYS) break;
    const val = safeReadProp(record, key);
    if (typeof val === "string") {
      details[key] = truncate(val, MAX_DETAIL_VALUE_LEN);
      detailCount += 1;
    } else if (typeof val === "number" && Number.isFinite(val)) {
      details[key] = val;
      detailCount += 1;
    } else if (typeof val === "boolean") {
      details[key] = val;
      detailCount += 1;
    }
  }
  return detailCount > 0 ? details : undefined;
}

/**
 * Serializes any thrown error or rejection reason into a plain JSON-safe object.
 * Preserves structured diagnostic fields even under runtimes (such as Porffor)
 * where Error properties may be non-enumerable or `err.message` / `err.stack` are empty.
 */
export function serializeCrashError(
  err: unknown,
  depth = 0,
  seen = new Set<object>(),
): SerializedCrashError {
  if (typeof err !== "object" || err === null) {
    return serializePrimitive(err);
  }
  if (seen.has(err)) {
    return { type: "CircularError", message: "[Circular]" };
  }
  seen.add(err);

  const record = err as Record<string, unknown>;
  const nameProp = safeReadProp(record, "name");
  const messageProp = safeReadProp(record, "message");
  const stackProp = safeReadProp(record, "stack");

  const type = resolveTypeName(err, nameProp);
  const message = resolveMessage(messageProp);
  const stack =
    typeof stackProp === "string" && stackProp.length > 0
      ? truncate(stackProp, MAX_STRING_LEN * 2)
      : undefined;

  const out: SerializedCrashError = {
    type,
    message,
  };
  if (typeof nameProp === "string" && nameProp.length > 0 && nameProp !== type) {
    out.name = truncate(nameProp, 128);
  }
  if (stack !== undefined) {
    out.stack = stack;
  }

  assignSystemFields(out, record);

  const cause = serializeCause(safeReadProp(record, "cause"), depth, seen);
  if (cause !== undefined) {
    out.cause = cause;
  }

  const stringValue = safeStringValue(err);
  if (
    stringValue !== undefined &&
    (message.length === 0 || (stringValue !== `${type}: ${message}` && stringValue !== message))
  ) {
    out.stringValue = stringValue;
  }

  const ownKeys = safeOwnKeys(err);
  if (ownKeys.length > 0) {
    const details = collectDetails(record, ownKeys);
    if (details) {
      out.details = details;
    }
    if (message.length === 0) {
      out.ownKeys = ownKeys.slice(0, 32);
    }
  }

  return out;
}

export function safeMemoryUsage(): Record<string, number> | undefined {
  try {
    if (typeof process.memoryUsage !== "function") return undefined;
    const mem = process.memoryUsage();
    const out: Record<string, number> = {};
    for (const [key, val] of Object.entries(mem)) {
      if (typeof val === "number" && Number.isFinite(val)) {
        out[key] = val;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

import type { Socket } from "node:net";
import { deserialize, serialize } from "node:v8";
import { deserializeV8, serializeV8 } from "./terminal-worker-v8-codec.js";

const native = process.versions.v8 === "0.0.0";
const serializePayload = native ? serializeV8 : serialize;
const deserializePayload = native ? deserializeV8 : deserialize;

// Frames on the terminal worker socket always begin with a 4-byte big-endian payload length.
//
// Protocol v10+ uses a runtime-neutral tagged binary payload so live terminals survive Node <->
// Bun daemon switches without depending on V8/JSC structured-clone wire formats:
//   - Tag 0x01: UTF-8 JSON for plain JSON messages.
//   - Tag 0x02: [headerLen: u32 BE][UTF-8 JSON header][raw binary bytes] for binary-carrying
//     `terminalReplay` `data` frames, avoiding base64 expansion.
//
// COMPAT(terminal-worker-v8-frames): workers at protocol <= 9 spoke raw `node:v8` serialized
// payloads (whose first byte in Node is 0xFF, so 0x01/0x02 never collide). Kept so v10 daemons
// can drain v8/v9 workers and gracefully shut down obsolete <= v9 workers.
const FRAME_HEADER_BYTES = 4;
const MAX_FRAME_BYTES = 256 * 1024 * 1024;
const FRAME_TAG_JSON = 0x01;
const FRAME_TAG_BINARY = 0x02;
const BINARY_HEADER_LENGTH_BYTES = 4;
const MAX_JSON_VALIDATION_DEPTH = 64;
const FATAL_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export const NEUTRAL_FRAME_PROTOCOL_VERSION = 10;

function allocateFrameBuffer(payloadLength: number): Buffer {
  if (payloadLength > MAX_FRAME_BYTES) {
    throw new TerminalWorkerFrameError(
      `Terminal worker frame of ${payloadLength} bytes is too large`,
    );
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payloadLength);
  frame.writeUInt32BE(payloadLength, 0);
  return frame;
}

export class TerminalWorkerFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TerminalWorkerFrameError";
  }
}

export interface TerminalWorkerFrameCodec {
  readonly kind: "neutral" | "v8";
  encodeFrame(value: unknown): Buffer;
  decodePayload(payload: Buffer): unknown;
}

interface TerminalReplayDataFrame {
  type: "terminalReplay";
  requestId: string;
  event: {
    type: "data";
    data: Uint8Array;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isTerminalReplayDataFrame(value: unknown): value is TerminalReplayDataFrame {
  if (!isPlainObject(value)) return false;
  if (value.type !== "terminalReplay" || typeof value.requestId !== "string") return false;
  const event = value.event;
  if (!isPlainObject(event)) return false;
  if (event.type !== "data" || !(event.data instanceof Uint8Array)) return false;
  // Require the exact shape so an unexpected field is never silently dropped by the binary header.
  return Object.keys(value).length === 3 && Object.keys(event).length === 2;
}

function assertJsonSafe(value: unknown, depth: number): void {
  if (depth > MAX_JSON_VALIDATION_DEPTH) {
    throw new TerminalWorkerFrameError("Terminal worker frame exceeds maximum nesting depth");
  }
  if (value === null || value === undefined) return;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return;
  if (kind === "number") {
    if (!Number.isFinite(value)) {
      throw new TerminalWorkerFrameError(
        `Terminal worker frame contains non-finite number: ${String(value)}`,
      );
    }
    return;
  }
  if (kind !== "object") {
    throw new TerminalWorkerFrameError(`Terminal worker frame contains unsupported ${kind} value`);
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const element = value[index];
      if (element === undefined) {
        throw new TerminalWorkerFrameError(
          "Terminal worker frame array contains unsupported undefined element",
        );
      }
      assertJsonSafe(element, depth + 1);
    }
    return;
  }
  if (!isPlainObject(value)) {
    const name = (value as { constructor?: { name?: string } }).constructor?.name ?? "object";
    throw new TerminalWorkerFrameError(
      `Terminal worker frame contains unsupported non-plain object: ${name}`,
    );
  }
  for (const key in value) {
    if (Object.hasOwn(value, key)) {
      assertJsonSafe(value[key], depth + 1);
    }
  }
}

function encodeNeutralFrame(value: unknown): Buffer {
  if (isTerminalReplayDataFrame(value)) {
    const headerJson = JSON.stringify({
      type: "terminalReplay",
      requestId: value.requestId,
      event: { type: "data" },
    });
    const headerBytes = Buffer.byteLength(headerJson, "utf8");
    const data = value.event.data;
    const payloadLength = 1 + BINARY_HEADER_LENGTH_BYTES + headerBytes + data.byteLength;
    const frame = allocateFrameBuffer(payloadLength);
    frame[FRAME_HEADER_BYTES] = FRAME_TAG_BINARY;
    frame.writeUInt32BE(headerBytes, FRAME_HEADER_BYTES + 1);
    const headerOffset = FRAME_HEADER_BYTES + 1 + BINARY_HEADER_LENGTH_BYTES;
    frame.write(headerJson, headerOffset, headerBytes, "utf8");
    frame.set(data, headerOffset + headerBytes);
    return frame;
  }

  if (value === undefined) {
    throw new TerminalWorkerFrameError("Terminal worker frame cannot encode undefined");
  }
  assertJsonSafe(value, 0);

  let json: string;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new TerminalWorkerFrameError(
      `Cannot serialize terminal worker frame: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const jsonBytes = Buffer.byteLength(json, "utf8");
  const frame = allocateFrameBuffer(1 + jsonBytes);
  frame[FRAME_HEADER_BYTES] = FRAME_TAG_JSON;
  frame.write(json, FRAME_HEADER_BYTES + 1, jsonBytes, "utf8");
  return frame;
}

function decodeNeutralPayload(payload: Buffer): unknown {
  if (payload.length === 0) {
    throw new TerminalWorkerFrameError("Terminal worker frame payload is empty");
  }
  const tag = payload[0]!;
  if (tag === FRAME_TAG_JSON) {
    try {
      return JSON.parse(FATAL_UTF8_DECODER.decode(payload.subarray(1)));
    } catch (error) {
      throw new TerminalWorkerFrameError(
        `Malformed JSON terminal worker frame: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (tag === FRAME_TAG_BINARY) {
    const headerStart = 1 + BINARY_HEADER_LENGTH_BYTES;
    if (payload.length < headerStart) {
      throw new TerminalWorkerFrameError("Truncated binary terminal worker frame header");
    }
    const headerLength = payload.readUInt32BE(1);
    const headerEnd = headerStart + headerLength;
    if (headerEnd > payload.length) {
      throw new TerminalWorkerFrameError(
        `Binary terminal worker frame header length ${headerLength} exceeds payload of ${payload.length} bytes`,
      );
    }
    let header: unknown;
    try {
      header = JSON.parse(FATAL_UTF8_DECODER.decode(payload.subarray(headerStart, headerEnd)));
    } catch (error) {
      throw new TerminalWorkerFrameError(
        `Malformed binary terminal worker frame header: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      !isPlainObject(header) ||
      header.type !== "terminalReplay" ||
      typeof header.requestId !== "string" ||
      !isPlainObject(header.event) ||
      header.event.type !== "data"
    ) {
      throw new TerminalWorkerFrameError("Invalid binary terminal worker frame header");
    }
    // Copy out of the receive buffer so callers get an independent Uint8Array and do not
    // retain larger socket chunk buffers.
    const data = new Uint8Array(payload.length - headerEnd);
    data.set(payload.subarray(headerEnd));
    return {
      type: "terminalReplay",
      requestId: header.requestId,
      event: { type: "data", data },
    };
  }
  throw new TerminalWorkerFrameError(
    `Unsupported terminal worker frame tag: 0x${tag.toString(16).padStart(2, "0")}`,
  );
}

export const NEUTRAL_FRAME_CODEC: TerminalWorkerFrameCodec = {
  kind: "neutral",
  encodeFrame: encodeNeutralFrame,
  decodePayload: decodeNeutralPayload,
};

export const LEGACY_V8_FRAME_CODEC: TerminalWorkerFrameCodec = {
  kind: "v8",
  encodeFrame(value: unknown): Buffer {
    const payload = serializePayload(value);
    const frame = allocateFrameBuffer(payload.length);
    frame.set(payload, FRAME_HEADER_BYTES);
    return frame;
  },
  decodePayload(payload: Buffer): unknown {
    try {
      return deserializePayload(payload);
    } catch (error) {
      throw new TerminalWorkerFrameError(
        `Malformed legacy v8 terminal worker frame: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  },
};

export function frameCodecForProtocolVersion(protocolVersion: unknown): TerminalWorkerFrameCodec {
  if (
    typeof protocolVersion === "number" &&
    Number.isSafeInteger(protocolVersion) &&
    protocolVersion < NEUTRAL_FRAME_PROTOCOL_VERSION
  ) {
    return LEGACY_V8_FRAME_CODEC;
  }
  return NEUTRAL_FRAME_CODEC;
}

export function encodeFrame(
  value: unknown,
  codec: TerminalWorkerFrameCodec = NEUTRAL_FRAME_CODEC,
): Buffer {
  return codec.encodeFrame(value);
}

function readFrameLength(buffer: Buffer, offset: number): number {
  const length = buffer.readUInt32BE(offset);
  if (length > MAX_FRAME_BYTES) {
    throw new TerminalWorkerFrameError(`Terminal worker frame of ${length} bytes is too large`);
  }
  return length;
}

export class FrameDecoder {
  private readonly header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  private headerUsed = 0;
  private length: number | null = null;
  private payload: Buffer | null = null;
  private payloadUsed = 0;
  private readonly codec: TerminalWorkerFrameCodec;

  constructor(codec: TerminalWorkerFrameCodec = NEUTRAL_FRAME_CODEC) {
    this.codec = codec;
  }

  push(chunk: Buffer): unknown[] {
    const messages: unknown[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (this.length === null) {
        if (this.headerUsed === 0 && chunk.length - offset >= FRAME_HEADER_BYTES) {
          this.length = readFrameLength(chunk, offset);
          offset += FRAME_HEADER_BYTES;
        } else {
          const copied = chunk.copy(this.header, this.headerUsed, offset);
          offset += copied;
          this.headerUsed += copied;
          if (this.headerUsed < FRAME_HEADER_BYTES) break;
          this.length = readFrameLength(this.header, 0);
          this.headerUsed = 0;
        }
      }
      const remaining = this.length - this.payloadUsed;
      if (!this.payload && chunk.length - offset >= remaining) {
        messages.push(this.codec.decodePayload(chunk.subarray(offset, offset + remaining)));
        offset += remaining;
        this.length = null;
        continue;
      }
      const copied = Math.min(remaining, chunk.length - offset);
      if (copied === 0) break;
      this.appendPayload(chunk, offset, copied, this.length);
      offset += copied;
      if (this.payloadUsed === this.length) {
        messages.push(this.codec.decodePayload(this.payload!.subarray(0, this.length)));
        this.length = null;
        this.payload = null;
        this.payloadUsed = 0;
      }
    }
    return messages;
  }

  private appendPayload(chunk: Buffer, offset: number, copied: number, length: number): void {
    const needed = this.payloadUsed + copied;
    const capacity = this.payload?.length ?? 0;
    if (needed > capacity) {
      // The length is announced by the peer. Grow only as bytes actually arrive.
      const next = Buffer.allocUnsafe(Math.min(length, Math.max(needed, capacity * 2)));
      this.payload?.copy(next, 0, 0, this.payloadUsed);
      this.payload = next;
    }
    chunk.copy(this.payload!, this.payloadUsed, offset, offset + copied);
    this.payloadUsed = needed;
  }
}

export interface FramedSocket {
  readonly socket: Socket;
  send(message: unknown, callback?: (error: Error | null) => void): boolean;
  sendAndWait(message: unknown): Promise<void>;
  close(): void;
}

/**
 * Wraps a connected socket in length-prefixed frames. A malformed frame destroys the socket:
 * the peer is either not a terminal worker endpoint or is corrupt, and both end the session.
 */
export function attachFramedSocket(
  socket: Socket,
  onMessage: (message: unknown) => void,
  codec: TerminalWorkerFrameCodec = NEUTRAL_FRAME_CODEC,
): FramedSocket {
  const decoder = new FrameDecoder(codec);
  socket.on("data", (chunk: Buffer) => {
    let messages: unknown[];
    try {
      messages = decoder.push(chunk);
    } catch (error) {
      socket.destroy(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    for (const message of messages) {
      if (socket.destroyed) return;
      onMessage(message);
    }
  });
  return {
    socket,
    send(message, callback) {
      if (socket.destroyed || !socket.writable) {
        callback?.(new Error("Terminal worker socket is closed"));
        return false;
      }
      let frame: Buffer;
      try {
        frame = codec.encodeFrame(message);
      } catch (error) {
        callback?.(error instanceof Error ? error : new Error(String(error)));
        return false;
      }
      return socket.write(frame, (error) => callback?.(error ?? null));
    },
    sendAndWait(message) {
      return new Promise<void>((resolve, reject) => {
        this.send(message, (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
    close() {
      socket.end(() => socket.destroy());
    },
  };
}

import { EventEmitter } from "node:events";
import { existsSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { connect as netConnect, createServer, type Server, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type {
  TpDeflateCodec,
  TpNativeLz4Codec,
  TpNativeLz4StreamDecoder,
  TpNativeLz4StreamEncoder,
} from "./turbopaseo.js";

const TP3_UNIX_MAX_FRAME_BYTES = 32 * 1024 * 1024;
const TP3_NATIVE_SCRATCH_BYTES = 320 * 1024;

function asUint8Array(buf: Buffer): Uint8Array {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Node.js and Porffor raw-deflate + preset-dictionary deflate adapter with hard output cap. */
export function createNodeTpDeflateCodec(): TpDeflateCodec {
  return {
    deflate(input: Uint8Array, level: number): Uint8Array {
      return asUint8Array(deflateRawSync(input, { level }));
    },
    inflate(input: Uint8Array, maxOutputBytes: number): Uint8Array {
      return asUint8Array(inflateRawSync(input, { maxOutputLength: maxOutputBytes }));
    },
    deflateDict(input: Uint8Array, level: number, dict: Uint8Array): Uint8Array {
      return asUint8Array(deflateRawSync(input, { level, dictionary: dict }));
    },
    inflateDict(input: Uint8Array, maxOutputBytes: number, dict: Uint8Array): Uint8Array {
      return asUint8Array(
        inflateRawSync(input, { dictionary: dict, maxOutputLength: maxOutputBytes }),
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Native C N-API Accelerator Loader (optional, transparent pure-JS fallback)
// ---------------------------------------------------------------------------

export interface Tp3NativeAddon {
  lz4CompressBlock(src: Uint8Array): Buffer;
  lz4CompressBlockInto?(src: Uint8Array, dst: Uint8Array): number;
  lz4DecompressBlock(src: Uint8Array, expectedLen: number): Buffer;
  createLz4StreamEncoder(dict: Uint8Array): unknown;
  streamCompress(handle: unknown, src: Uint8Array, srcStart?: number, srcLen?: number): Buffer;
  streamCompressInto?(
    handle: unknown,
    src: Uint8Array,
    srcStart: number,
    srcLen: number,
    dst: Uint8Array,
  ): number;
  streamRecordUncompressed(handle: unknown, src: Uint8Array, srcStart?: number, srcLen?: number): void;
  createLz4StreamDecoder(dict: Uint8Array): unknown;
  streamDecompress(handle: unknown, src: Uint8Array, expectedLen: number): Buffer;
  streamAppendHistory(handle: unknown, src: Uint8Array): void;
  mmapShared?(path: string, size: number, create?: boolean): ArrayBuffer;
}

let cachedNativeAddon: Tp3NativeAddon | null | undefined;
let nativeCompressScratch: Buffer | null = null;

function getNativeScratch(minBytes: number): Buffer {
  if (!nativeCompressScratch || nativeCompressScratch.byteLength < minBytes) {
    let cap = TP3_NATIVE_SCRATCH_BYTES;
    while (cap < minBytes) cap *= 2;
    nativeCompressScratch = Buffer.allocUnsafe(cap);
  }
  return nativeCompressScratch;
}

/**
 * Load the optional compiled C N-API TP3 accelerator (`tp3_native.node`).
 * Returns `null` if unavailable (pure-JS codec stays active automatically).
 */
export function loadNativeTp3Addon(explicitPath?: string): Tp3NativeAddon | null {
  if (!explicitPath && cachedNativeAddon !== undefined) {
    return cachedNativeAddon;
  }
  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.PASEO_TP3_NATIVE_PATH) {
    candidates.push(process.env.PASEO_TP3_NATIVE_PATH);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  candidates.push(
    resolve(here, "../../../../native/tp3-napi/tp3_native.node"),
    resolve(here, "../../../native/tp3-napi/tp3_native.node"),
    resolve(here, "../../native/tp3-napi/tp3_native.node"),
    resolve(process.cwd(), "native/tp3-napi/tp3_native.node"),
    resolve(process.cwd(), "../native/tp3-napi/tp3_native.node"),
  );
  const req = createRequire(import.meta.url);
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    try {
      const mod = req(candidate) as Partial<Tp3NativeAddon>;
      if (
        typeof mod.lz4CompressBlock === "function" &&
        typeof mod.lz4DecompressBlock === "function" &&
        typeof mod.createLz4StreamEncoder === "function" &&
        typeof mod.streamCompress === "function" &&
        typeof mod.createLz4StreamDecoder === "function" &&
        typeof mod.streamDecompress === "function"
      ) {
        const addon = mod as Tp3NativeAddon;
        if (!explicitPath) cachedNativeAddon = addon;
        return addon;
      }
    } catch {
      // Ignore incompatible ABI / missing binary and fall back to next candidate or pure JS
    }
  }
  if (!explicitPath) cachedNativeAddon = null;
  return null;
}

/**
 * Create a `TpNativeLz4Codec` backed by the compiled C N-API addon if present,
 * using zero-allocation shared scratch buffers when `*Into` exports are available.
 */
export function loadNativeTp3Codec(explicitPath?: string): TpNativeLz4Codec | undefined {
  if (process.env.PASEO_TP3_DISABLE_NATIVE === "1") return undefined;
  const addon = loadNativeTp3Addon(explicitPath);
  if (!addon) return undefined;
  const blockInto = addon.lz4CompressBlockInto;
  const streamInto = addon.streamCompressInto;

  return {
    compressBlock(src: Uint8Array): Uint8Array {
      if (blockInto) {
        const dst = getNativeScratch(src.byteLength + (src.byteLength >>> 8) + 16);
        const written = blockInto(src, dst);
        if (written >= 0) return dst.subarray(0, written);
      }
      return addon.lz4CompressBlock(src);
    },
    decompressBlock(src: Uint8Array, expectedLen: number): Uint8Array {
      return addon.lz4DecompressBlock(src, expectedLen);
    },
    createStreamEncoder(dict: Uint8Array): TpNativeLz4StreamEncoder {
      const handle = addon.createLz4StreamEncoder(dict);
      return {
        compressAndAdvance(src: Uint8Array, srcStart: number, srcLen: number): Uint8Array {
          if (streamInto) {
            const dst = getNativeScratch(srcLen + (srcLen >>> 8) + 16);
            const written = streamInto(handle, src, srcStart, srcLen, dst);
            if (written >= 0) return dst.subarray(0, written);
          }
          return addon.streamCompress(handle, src, srcStart, srcLen);
        },
        recordUncompressed(src: Uint8Array, srcStart: number, srcLen: number): void {
          addon.streamRecordUncompressed(handle, src, srcStart, srcLen);
        },
      };
    },
    createStreamDecoder(dict: Uint8Array): TpNativeLz4StreamDecoder {
      const handle = addon.createLz4StreamDecoder(dict);
      return {
        decompressAndAdvance(src: Uint8Array, expectedLen: number): Uint8Array {
          return addon.streamDecompress(handle, src, expectedLen);
        },
        appendHistory(data: Uint8Array): void {
          addon.streamAppendHistory(handle, data);
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Unmasked Length-Prefixed Raw Unix Domain Socket Transport for Local TP3
// Wire format: [u8 kind][u32 LE payloadLen][payload]
//   kind 0x01 = UTF-8 text (hello / server_info handshake)
//   kind 0x02 = Raw unmasked TP3 binary frame
//   kind 0x03 = Raw Paseo binary frame (terminal/diff)
//   kind 0x04 = Close frame (optional UTF-8 reason)
// ---------------------------------------------------------------------------

export const TP3_UNIX_FRAME_TEXT = 0x01;
export const TP3_UNIX_FRAME_BINARY = 0x02;
export const TP3_UNIX_FRAME_RAW_BIN = 0x03;
export const TP3_UNIX_FRAME_CLOSE = 0x04;

export interface Tp3UnixSocketLike extends EventEmitter {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array | Buffer, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

/**
 * Adapts a Node `net.Socket` (Unix domain socket) to a `WebSocket`-compatible interface
 * using 5-byte length-prefixed framing, microtask-coalesced `cork()`/`uncork()`, and a
 * growable cursor buffer (zero `Buffer.concat` per incoming chunk).
 */
export class Tp3UnixSocketAdapter extends EventEmitter implements Tp3UnixSocketLike {
  private readonly socket: Socket;
  private rxBuf: Buffer = Buffer.allocUnsafe(16384);
  private rxRead = 0;
  private rxWrite = 0;
  private state = 1; // WebSocket.OPEN
  private uncorkScheduled = false;

  constructor(socket: Socket) {
    super();
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => {
      if (this.state !== 3) {
        this.state = 3;
        this.emit("close", 1000, Buffer.alloc(0));
      }
    });
    socket.on("error", (err: Error) => {
      this.emit("error", err);
    });
  }

  get readyState(): number {
    return this.state;
  }

  get bufferedAmount(): number {
    return this.socket.writableLength;
  }

  private scheduleUncork(): void {
    if (this.uncorkScheduled) return;
    this.uncorkScheduled = true;
    this.socket.cork();
    queueMicrotask(() => {
      this.uncorkScheduled = false;
      if (!this.socket.destroyed) {
        this.socket.uncork();
      }
    });
  }

  send(data: string | Uint8Array | Buffer, cb?: (err?: Error) => void): void {
    if (this.state !== 1) {
      cb?.(new Error("Socket is not open"));
      return;
    }
    this.scheduleUncork();
    if (typeof data === "string") {
      const byteLen = Buffer.byteLength(data, "utf8");
      const frame = Buffer.allocUnsafe(5 + byteLen);
      frame[0] = TP3_UNIX_FRAME_TEXT;
      frame.writeUInt32LE(byteLen >>> 0, 1);
      frame.write(data, 5, byteLen, "utf8");
      const done = cb ? (err?: Error | null) => cb(err ?? undefined) : undefined;
      this.socket.write(frame, done);
      return;
    }
    const len = data.byteLength;
    const done = cb ? (err?: Error | null) => cb(err ?? undefined) : undefined;
    if (len <= 8192) {
      const frame = Buffer.allocUnsafe(5 + len);
      frame[0] = TP3_UNIX_FRAME_BINARY;
      frame.writeUInt32LE(len >>> 0, 1);
      if (Buffer.isBuffer(data)) {
        data.copy(frame, 5, 0, len);
      } else {
        frame.set(data, 5);
      }
      this.socket.write(frame, done);
      return;
    }
    const hdr = Buffer.allocUnsafe(5);
    hdr[0] = TP3_UNIX_FRAME_BINARY;
    hdr.writeUInt32LE(len >>> 0, 1);
    this.socket.write(hdr);
    this.socket.write(
      Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength),
      done,
    );
  }

  close(code = 1000, reason = ""): void {
    if (this.state >= 2) return;
    this.state = 2;
    const reasonBytes = Buffer.from(reason, "utf8");
    const frame = Buffer.allocUnsafe(5 + reasonBytes.byteLength);
    frame[0] = TP3_UNIX_FRAME_CLOSE;
    frame.writeUInt32LE(reasonBytes.byteLength >>> 0, 1);
    reasonBytes.copy(frame, 5);
    this.socket.end(frame, () => {
      if (this.state !== 3) {
        this.state = 3;
        this.emit("close", code, reasonBytes);
      }
    });
  }

  terminate(): void {
    this.state = 3;
    this.socket.destroy();
  }

  private ensureRxCapacity(incomingLen: number): void {
    const unread = this.rxWrite - this.rxRead;
    if (this.rxBuf.byteLength - this.rxWrite >= incomingLen) return;
    if (this.rxRead > 0 && this.rxBuf.byteLength - unread >= incomingLen) {
      if (unread > 0) {
        this.rxBuf.copy(this.rxBuf, 0, this.rxRead, this.rxWrite);
      }
      this.rxRead = 0;
      this.rxWrite = unread;
      return;
    }
    let nextCap = this.rxBuf.byteLength * 2;
    while (nextCap < unread + incomingLen) nextCap *= 2;
    const grown = Buffer.allocUnsafe(nextCap);
    if (unread > 0) {
      this.rxBuf.copy(grown, 0, this.rxRead, this.rxWrite);
    }
    this.rxBuf = grown;
    this.rxRead = 0;
    this.rxWrite = unread;
  }

  private onData(chunk: Buffer): void {
    // Fast zero-copy path when rx buffer is empty and chunk contains complete frames
    if (this.rxRead === this.rxWrite) {
      let off = 0;
      while (chunk.byteLength - off >= 5) {
        const kind = chunk[off]!;
        const len = chunk.readUInt32LE(off + 1);
        if (len > TP3_UNIX_MAX_FRAME_BYTES) {
          this.close(1009, "Frame exceeds limit");
          return;
        }
        if (chunk.byteLength - off < 5 + len) break;
        const payload = chunk.subarray(off + 5, off + 5 + len);
        off += 5 + len;
        if (!this.dispatchFrame(kind, payload)) return;
      }
      if (off === chunk.byteLength) return;
      const rem = chunk.byteLength - off;
      this.ensureRxCapacity(rem);
      chunk.copy(this.rxBuf, 0, off, chunk.byteLength);
      this.rxRead = 0;
      this.rxWrite = rem;
      return;
    }

    this.ensureRxCapacity(chunk.byteLength);
    chunk.copy(this.rxBuf, this.rxWrite);
    this.rxWrite += chunk.byteLength;

    while (this.rxWrite - this.rxRead >= 5) {
      const kind = this.rxBuf[this.rxRead]!;
      const len = this.rxBuf.readUInt32LE(this.rxRead + 1);
      if (len > TP3_UNIX_MAX_FRAME_BYTES) {
        this.close(1009, "Frame exceeds limit");
        return;
      }
      if (this.rxWrite - this.rxRead < 5 + len) break;
      const payload = this.rxBuf.subarray(this.rxRead + 5, this.rxRead + 5 + len);
      this.rxRead += 5 + len;
      if (!this.dispatchFrame(kind, payload)) return;
    }
    if (this.rxRead === this.rxWrite) {
      this.rxRead = 0;
      this.rxWrite = 0;
    }
  }

  private dispatchFrame(kind: number, payload: Buffer): boolean {
    if (kind === TP3_UNIX_FRAME_TEXT) {
      this.emit("message", payload.toString("utf8"), false);
      return true;
    }
    if (kind === TP3_UNIX_FRAME_BINARY || kind === TP3_UNIX_FRAME_RAW_BIN) {
      this.emit("message", payload, true);
      return true;
    }
    if (kind === TP3_UNIX_FRAME_CLOSE) {
      this.close(1000, payload.toString("utf8"));
      return false;
    }
    this.close(1002, "Unknown Unix TP3 frame kind");
    return false;
  }
}

/** Create a local Unix domain socket server accepting unmasked TP3 connections. */
export function createTp3UnixServer(
  socketPath: string,
  onConnection: (ws: Tp3UnixSocketAdapter) => void,
): Server {
  const server = createServer((raw) => {
    onConnection(new Tp3UnixSocketAdapter(raw));
  });
  server.listen(socketPath);
  return server;
}

// ---------------------------------------------------------------------------
// QUIC / WebTransport Bidirectional Stream Adapter (WAN / Mobile TP3)
// Uses identical 5-byte length-prefixed framing over any WebTransport stream.
// ---------------------------------------------------------------------------

export interface WebTransportBidiStreamLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

/**
 * Adapts a QUIC / WebTransport bidirectional stream to `WebSocketLike` for
 * `attachExternalSocket()`, enabling head-of-line-free WAN/mobile TP3 streams.
 */
export class Tp3WebTransportAdapter extends EventEmitter implements Tp3UnixSocketLike {
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private rxBuf: Buffer = Buffer.allocUnsafe(16384);
  private rxRead = 0;
  private rxWrite = 0;
  private state = 1;
  private pendingBytes = 0;

  constructor(stream: WebTransportBidiStreamLike) {
    super();
    this.writer = stream.writable.getWriter();
    this.reader = stream.readable.getReader();
    void this.readLoop();
  }

  get readyState(): number {
    return this.state;
  }

  get bufferedAmount(): number {
    return this.pendingBytes;
  }

  send(data: string | Uint8Array | Buffer, cb?: (err?: Error) => void): void {
    if (this.state !== 1) {
      cb?.(new Error("WebTransport stream is not open"));
      return;
    }
    let frame: Buffer;
    if (typeof data === "string") {
      const byteLen = Buffer.byteLength(data, "utf8");
      frame = Buffer.allocUnsafe(5 + byteLen);
      frame[0] = TP3_UNIX_FRAME_TEXT;
      frame.writeUInt32LE(byteLen >>> 0, 1);
      frame.write(data, 5, byteLen, "utf8");
    } else {
      const len = data.byteLength;
      frame = Buffer.allocUnsafe(5 + len);
      frame[0] = TP3_UNIX_FRAME_BINARY;
      frame.writeUInt32LE(len >>> 0, 1);
      if (Buffer.isBuffer(data)) data.copy(frame, 5, 0, len);
      else frame.set(data, 5);
    }
    this.pendingBytes += frame.byteLength;
    this.writer.write(frame).then(
      () => {
        this.pendingBytes = Math.max(0, this.pendingBytes - frame.byteLength);
        cb?.();
      },
      (err) => {
        this.pendingBytes = Math.max(0, this.pendingBytes - frame.byteLength);
        cb?.(err instanceof Error ? err : new Error(String(err)));
      },
    );
  }

  close(code = 1000, reason = ""): void {
    if (this.state >= 2) return;
    this.state = 2;
    const reasonBuf = Buffer.from(reason, "utf8");
    const frame = Buffer.allocUnsafe(5 + reasonBuf.byteLength);
    frame[0] = TP3_UNIX_FRAME_CLOSE;
    frame.writeUInt32LE(reasonBuf.byteLength >>> 0, 1);
    reasonBuf.copy(frame, 5);
    void this.writer
      .write(frame)
      .then(() => this.writer.close())
      .catch(() => {})
      .finally(() => {
        if (this.state !== 3) {
          this.state = 3;
          this.emit("close", code, reasonBuf);
        }
      });
  }

  terminate(): void {
    this.state = 3;
    void this.reader.cancel().catch(() => {});
    void this.writer.abort().catch(() => {});
    this.emit("close", 1006, Buffer.alloc(0));
  }

  private async readLoop(): Promise<void> {
    try {
      while (this.state === 1) {
        const { done, value } = await this.reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        this.ingest(Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch (err) {
      if (this.state === 1) {
        this.emit("error", err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      if (this.state !== 3) {
        this.state = 3;
        this.emit("close", 1000, Buffer.alloc(0));
      }
    }
  }

  private ingest(chunk: Buffer): void {
    const unread = this.rxWrite - this.rxRead;
    if (this.rxBuf.byteLength - this.rxWrite < chunk.byteLength) {
      if (this.rxRead > 0 && this.rxBuf.byteLength - unread >= chunk.byteLength) {
        if (unread > 0) this.rxBuf.copy(this.rxBuf, 0, this.rxRead, this.rxWrite);
      } else {
        let cap = this.rxBuf.byteLength * 2;
        while (cap < unread + chunk.byteLength) cap *= 2;
        const grown = Buffer.allocUnsafe(cap);
        if (unread > 0) this.rxBuf.copy(grown, 0, this.rxRead, this.rxWrite);
        this.rxBuf = grown;
      }
      this.rxRead = 0;
      this.rxWrite = unread;
    }
    chunk.copy(this.rxBuf, this.rxWrite);
    this.rxWrite += chunk.byteLength;
    while (this.rxWrite - this.rxRead >= 5) {
      const kind = this.rxBuf[this.rxRead]!;
      const len = this.rxBuf.readUInt32LE(this.rxRead + 1);
      if (len > TP3_UNIX_MAX_FRAME_BYTES) {
        this.close(1009, "Frame exceeds limit");
        return;
      }
      if (this.rxWrite - this.rxRead < 5 + len) break;
      const payload = this.rxBuf.subarray(this.rxRead + 5, this.rxRead + 5 + len);
      this.rxRead += 5 + len;
      if (kind === TP3_UNIX_FRAME_TEXT) {
        this.emit("message", payload.toString("utf8"), false);
      } else if (kind === TP3_UNIX_FRAME_BINARY || kind === TP3_UNIX_FRAME_RAW_BIN) {
        this.emit("message", payload, true);
      } else if (kind === TP3_UNIX_FRAME_CLOSE) {
        this.close(1000, payload.toString("utf8"));
        return;
      } else {
        this.close(1002, "Unknown WebTransport TP3 frame kind");
        return;
      }
    }
    if (this.rxRead === this.rxWrite) {
      this.rxRead = 0;
      this.rxWrite = 0;
    }
  }
}

// ---------------------------------------------------------------------------
// Lock-Free SPSC Shared-Memory Ring Transport (`tp3+shm://`)
// Exact binary layout shared with Rust `native/tpui/src/daemon_socket.rs`:
//   Header (128 bytes, two 64-byte cache lines):
//     [0]  u32 magic = 0x54503353 ("TP3S")
//     [4]  u32 version = 1
//     [8]  u32 ringSize = 1048576 (1 MiB power-of-2 per direction)
//     [12] atomic u32 s2c_head
//     [16] atomic u32 s2c_tail
//     [20] atomic u32 s2c_doorbell_armed
//     [64] atomic u32 c2s_head
//     [68] atomic u32 c2s_tail
//     [72] atomic u32 c2s_doorbell_armed
//     [76] atomic u32 closed
//   Ring data:
//     [128 .. 128 + 1048576):           s2c_data
//     [128 + 1048576 .. 128 + 2097152): c2s_data
//   Ring frame format: [u8 kind][u32 LE len][payload]
// ---------------------------------------------------------------------------

export const TP3_SHM_MAGIC = 0x54503353;
export const TP3_SHM_VERSION = 1;
export const TP3_SHM_HEADER_BYTES = 128;
export const TP3_SHM_RING_BYTES = 1024 * 1024;
export const TP3_SHM_TOTAL_BYTES = TP3_SHM_HEADER_BYTES + 2 * TP3_SHM_RING_BYTES;

const SHM_IDX_MAGIC = 0;
const SHM_IDX_VERSION = 1;
const SHM_IDX_RING_SIZE = 2;
const SHM_IDX_S2C_HEAD = 3;
const SHM_IDX_S2C_TAIL = 4;
const SHM_IDX_S2C_ARMED = 5;
const SHM_IDX_C2S_HEAD = 16;
const SHM_IDX_C2S_TAIL = 17;
const SHM_IDX_C2S_ARMED = 18;
const SHM_IDX_CLOSED = 19;

const DOORBELL_BYTE = Buffer.from([1]);
const TP3_SHM_DEFAULT_FALLBACK_POLL_MS = 2;
const TP3_SHM_MAX_FALLBACK_POLL_MS = 250;

/**
 * Lock-free SPSC shared-memory ring transport compatible with `WebSocketLike`.
 * Requires the native N-API addon (`mmapShared`) to map POSIX `MAP_SHARED` memory.
 */
export class Tp3ShmRing extends EventEmitter implements Tp3UnixSocketLike {
  readonly path: string;
  readonly role: "server" | "client";
  private readonly ab: ArrayBuffer;
  private readonly hdr: Int32Array;
  private readonly bytes: Buffer;
  private readonly ringSize: number;
  private readonly ringMask: number;
  private readonly txHeadIdx: number;
  private readonly txTailIdx: number;
  private readonly txArmedIdx: number;
  private readonly txOffset: number;
  private readonly rxHeadIdx: number;
  private readonly rxTailIdx: number;
  private readonly rxArmedIdx: number;
  private readonly rxOffset: number;
  private state = 1;
  private readonly doorbellEnabled: boolean;
  private readonly fallbackPollBaseMs: number;
  private currentFallbackPollMs: number;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private bellServer: Server | null = null;
  private bellSocket: Socket | null = null;
  private readonly bellPath: string;
  private readonly hdrScratch = Buffer.allocUnsafe(5);
  private rxScratch: Buffer = Buffer.allocUnsafe(65536);
  private readonly rxViewResult: { kind: number; payload: Buffer } = {
    kind: 0,
    payload: Buffer.allocUnsafe(0),
  };

  constructor(options: {
    path: string;
    role: "server" | "client";
    create?: boolean;
    pollIntervalMs?: number;
    enableDoorbell?: boolean;
    nativeAddonPath?: string;
  }) {
    super();
    const addon = loadNativeTp3Addon(options.nativeAddonPath);
    if (!addon || typeof addon.mmapShared !== "function") {
      throw new Error("Tp3ShmRing requires native tp3_native.node addon with mmapShared()");
    }
    this.path = options.path;
    this.role = options.role;
    this.bellPath = `${options.path}.bell`;
    const create = options.create ?? options.role === "server";
    this.ab = addon.mmapShared(options.path, TP3_SHM_TOTAL_BYTES, create);
    this.hdr = new Int32Array(this.ab, 0, TP3_SHM_HEADER_BYTES / 4);
    this.bytes = Buffer.from(this.ab);

    if (create) {
      this.bytes.fill(0, 0, TP3_SHM_HEADER_BYTES);
      Atomics.store(this.hdr, SHM_IDX_MAGIC, TP3_SHM_MAGIC);
      Atomics.store(this.hdr, SHM_IDX_VERSION, TP3_SHM_VERSION);
      Atomics.store(this.hdr, SHM_IDX_RING_SIZE, TP3_SHM_RING_BYTES);
      this.ringSize = TP3_SHM_RING_BYTES;
    } else {
      const magic = Atomics.load(this.hdr, SHM_IDX_MAGIC) >>> 0;
      const version = Atomics.load(this.hdr, SHM_IDX_VERSION) >>> 0;
      const ringSize = Atomics.load(this.hdr, SHM_IDX_RING_SIZE) >>> 0;
      if (magic !== TP3_SHM_MAGIC || version !== TP3_SHM_VERSION || ringSize !== TP3_SHM_RING_BYTES) {
        throw new Error(
          `Invalid TP3 SHM header (magic=0x${magic.toString(16)}, version=${version}, ringSize=${ringSize})`,
        );
      }
      this.ringSize = ringSize;
    }
    this.ringMask = this.ringSize - 1;

    if (this.role === "server") {
      this.txHeadIdx = SHM_IDX_S2C_HEAD;
      this.txTailIdx = SHM_IDX_S2C_TAIL;
      this.txArmedIdx = SHM_IDX_S2C_ARMED;
      this.txOffset = TP3_SHM_HEADER_BYTES;
      this.rxHeadIdx = SHM_IDX_C2S_HEAD;
      this.rxTailIdx = SHM_IDX_C2S_TAIL;
      this.rxArmedIdx = SHM_IDX_C2S_ARMED;
      this.rxOffset = TP3_SHM_HEADER_BYTES + this.ringSize;
    } else {
      this.txHeadIdx = SHM_IDX_C2S_HEAD;
      this.txTailIdx = SHM_IDX_C2S_TAIL;
      this.txArmedIdx = SHM_IDX_C2S_ARMED;
      this.txOffset = TP3_SHM_HEADER_BYTES + this.ringSize;
      this.rxHeadIdx = SHM_IDX_S2C_HEAD;
      this.rxTailIdx = SHM_IDX_S2C_TAIL;
      this.rxArmedIdx = SHM_IDX_S2C_ARMED;
      this.rxOffset = TP3_SHM_HEADER_BYTES;
    }

    this.doorbellEnabled = options.enableDoorbell !== false;
    this.fallbackPollBaseMs =
      options.pollIntervalMs !== undefined
        ? Math.max(0, options.pollIntervalMs)
        : TP3_SHM_DEFAULT_FALLBACK_POLL_MS;
    this.currentFallbackPollMs = this.fallbackPollBaseMs;

    if (this.doorbellEnabled) {
      // Arm rx doorbell before the peer connects so the very first inbound frame rings the bell.
      // No periodic poll timer runs while the Unix doorbell is active; adaptive fallback polling
      // is only armed if doorbell setup fails or the doorbell socket disconnects unexpectedly.
      Atomics.store(this.hdr, this.rxArmedIdx, 1);
      this.initDoorbell();
    } else if (this.fallbackPollBaseMs > 0) {
      this.scheduleFallbackPoll();
    }
  }

  private stopFallbackPoll(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.currentFallbackPollMs = this.fallbackPollBaseMs;
  }

  private scheduleFallbackPoll(): void {
    if (this.state !== 1 || this.fallbackPollBaseMs <= 0 || this.pollTimer) return;
    const delayMs = this.currentFallbackPollMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.state !== 1) return;
      if (this.bellSocket && !this.bellSocket.destroyed) {
        this.currentFallbackPollMs = this.fallbackPollBaseMs;
        return;
      }
      const drained = this.drainInbound();
      if (this.state !== 1) return;
      if (drained > 0) {
        this.currentFallbackPollMs = this.fallbackPollBaseMs;
      } else {
        const maxMs = Math.max(this.fallbackPollBaseMs, TP3_SHM_MAX_FALLBACK_POLL_MS);
        this.currentFallbackPollMs = Math.min(maxMs, Math.max(1, this.currentFallbackPollMs * 2));
      }
      this.scheduleFallbackPoll();
    }, delayMs);
    (this.pollTimer as unknown as { unref?: () => void }).unref?.();
  }

  private initDoorbell(): void {
    if (this.role === "server") {
      try {
        if (existsSync(this.bellPath)) unlinkSync(this.bellPath);
      } catch {
        // Ignore stale doorbell cleanup errors
      }
      const srv = createServer((sock) => {
        this.bellSocket?.destroy();
        this.bellSocket = sock;
        this.stopFallbackPoll();
        sock.on("data", () => this.drainInbound());
        sock.on("error", () => {});
        sock.on("close", () => {
          if (this.bellSocket === sock) {
            this.bellSocket = null;
            if (this.state === 1) {
              this.drainInbound();
              if (this.state === 1) {
                this.scheduleFallbackPoll();
              }
            }
          }
        });
        this.drainInbound();
        if (this.state === 1 && this.bufferedAmount > 0) {
          this.ringPeerDoorbell();
        }
      });
      srv.on("error", () => {
        if (this.bellServer === srv) {
          this.bellServer = null;
        }
        if (this.state === 1) {
          this.scheduleFallbackPoll();
        }
      });
      try {
        srv.listen(this.bellPath);
        this.bellServer = srv;
      } catch {
        if (this.state === 1) {
          this.scheduleFallbackPoll();
        }
      }
    } else if (existsSync(this.bellPath)) {
      const sock = netConnect(this.bellPath);
      this.bellSocket = sock;
      sock.on("connect", () => {
        this.stopFallbackPoll();
        this.drainInbound();
        if (this.state === 1 && this.bufferedAmount > 0) {
          this.ringPeerDoorbell();
        }
      });
      sock.on("data", () => this.drainInbound());
      sock.on("error", () => {
        if (this.bellSocket === sock) {
          this.bellSocket = null;
        }
        if (this.state === 1) {
          this.scheduleFallbackPoll();
        }
      });
      sock.on("close", () => {
        if (this.bellSocket === sock) {
          this.bellSocket = null;
          if (this.state === 1) {
            this.drainInbound();
            if (this.state === 1) {
              this.scheduleFallbackPoll();
            }
          }
        }
      });
    } else {
      this.scheduleFallbackPoll();
    }
  }

  private ringPeerDoorbell(): void {
    const sock = this.bellSocket;
    if (
      sock &&
      !sock.destroyed &&
      Atomics.load(this.hdr, this.txArmedIdx) !== 0 &&
      Atomics.exchange(this.hdr, this.txArmedIdx, 0) !== 0
    ) {
      sock.write(DOORBELL_BYTE);
    }
  }

  get readyState(): number {
    if (this.state === 1 && Atomics.load(this.hdr, SHM_IDX_CLOSED) !== 0) {
      return 3;
    }
    return this.state;
  }

  get bufferedAmount(): number {
    const head = Atomics.load(this.hdr, this.txHeadIdx) >>> 0;
    const tail = Atomics.load(this.hdr, this.txTailIdx) >>> 0;
    return (head - tail) >>> 0;
  }

  /** Lock-free single-producer write into the outgoing shared ring. Returns false if full. */
  trySendFrame(kind: number, payload: Uint8Array): boolean {
    if (this.readyState !== 1) return false;
    const total = 5 + payload.byteLength;
    if (total > this.ringSize - 1) return false;
    const head = Atomics.load(this.hdr, this.txHeadIdx) >>> 0;
    const tail = Atomics.load(this.hdr, this.txTailIdx) >>> 0;
    const used = (head - tail) >>> 0;
    if (this.ringSize - used <= total) return false;

    const start = head & this.ringMask;
    if (start + total <= this.ringSize) {
      // Fast contiguous write (zero wrap)
      const base = this.txOffset + start;
      this.bytes[base] = kind & 0xff;
      this.bytes.writeUInt32LE(payload.byteLength >>> 0, base + 1);
      if (payload.byteLength > 0) {
        if (Buffer.isBuffer(payload)) {
          payload.copy(this.bytes, base + 5, 0, payload.byteLength);
        } else {
          this.bytes.set(payload, base + 5);
        }
      }
    } else {
      this.hdrScratch[0] = kind & 0xff;
      this.hdrScratch.writeUInt32LE(payload.byteLength >>> 0, 1);
      this.writeRingBytes(head, this.hdrScratch, 5);
      if (payload.byteLength > 0) {
        this.writeRingBytes((head + 5) >>> 0, payload, payload.byteLength);
      }
    }
    Atomics.store(this.hdr, this.txHeadIdx, ((head + total) >>> 0) | 0);
    this.ringPeerDoorbell();
    return true;
  }

  /** Zero-alloc lock-free single-consumer read into a reusable scratch buffer. */
  tryReadFrameInto(): { kind: number; payload: Buffer } | null {
    const head = Atomics.load(this.hdr, this.rxHeadIdx) >>> 0;
    const tail = Atomics.load(this.hdr, this.rxTailIdx) >>> 0;
    const avail = (head - tail) >>> 0;
    if (avail < 5) return null;

    const start = tail & this.ringMask;
    let kind: number;
    let len: number;
    if (start + 5 <= this.ringSize) {
      const base = this.rxOffset + start;
      kind = this.bytes[base]!;
      len = this.bytes.readUInt32LE(base + 1);
    } else {
      this.readRingBytes(tail, this.hdrScratch, 5);
      kind = this.hdrScratch[0]!;
      len = this.hdrScratch.readUInt32LE(1);
    }
    const total = 5 + len;
    if (avail < total) return null;

    if (len > this.rxScratch.byteLength) {
      let cap = this.rxScratch.byteLength * 2;
      while (cap < len) cap *= 2;
      this.rxScratch = Buffer.allocUnsafe(cap);
    }
    if (len > 0) {
      this.readRingBytes((tail + 5) >>> 0, this.rxScratch, len);
    }
    Atomics.store(this.hdr, this.rxTailIdx, ((tail + total) >>> 0) | 0);
    this.rxViewResult.kind = kind;
    this.rxViewResult.payload = this.rxScratch.subarray(0, len);
    return this.rxViewResult;
  }

  /** Lock-free single-consumer read returning an owned `Buffer`. Returns null if empty. */
  tryReadFrame(): { kind: number; payload: Buffer } | null {
    const view = this.tryReadFrameInto();
    if (!view) return null;
    return { kind: view.kind, payload: Buffer.from(view.payload) };
  }

  /** Drain all currently queued inbound frames and emit `message` / `close` events. */
  drainInbound(): number {
    let count = 0;
    const dispatch = (frame: { kind: number; payload: Buffer }): boolean => {
      count++;
      if (frame.kind === TP3_UNIX_FRAME_TEXT) {
        this.emit("message", frame.payload.toString("utf8"), false);
        return true;
      }
      if (frame.kind === TP3_UNIX_FRAME_BINARY || frame.kind === TP3_UNIX_FRAME_RAW_BIN) {
        this.emit("message", frame.payload, true);
        return true;
      }
      if (frame.kind === TP3_UNIX_FRAME_CLOSE) {
        this.finishClose(1000, Buffer.from(frame.payload));
        return false;
      }
      this.close(1002, "Unknown SHM TP3 frame kind");
      return false;
    };

    while (this.state === 1) {
      while (this.state === 1) {
        const frame = this.tryReadFrameInto();
        if (!frame) break;
        if (!dispatch(frame)) return count;
      }
      if (this.state !== 1) return count;
      if (Atomics.load(this.hdr, SHM_IDX_CLOSED) !== 0) {
        this.finishClose(1000, Buffer.alloc(0));
        return count;
      }
      // Arm doorbell before a final SeqCst ring check (Dekker store-load ordering) so a frame
      // written concurrently with arming cannot miss a wakeup.
      Atomics.store(this.hdr, this.rxArmedIdx, 1);
      const lateFrame = this.tryReadFrameInto();
      if (lateFrame) {
        Atomics.store(this.hdr, this.rxArmedIdx, 0);
        if (!dispatch(lateFrame)) return count;
        continue;
      }
      if (Atomics.load(this.hdr, SHM_IDX_CLOSED) !== 0) {
        Atomics.store(this.hdr, this.rxArmedIdx, 0);
        this.finishClose(1000, Buffer.alloc(0));
      }
      break;
    }
    return count;
  }

  send(data: string | Uint8Array | Buffer, cb?: (err?: Error) => void): void {
    if (this.readyState !== 1) {
      cb?.(new Error("SHM ring is not open"));
      return;
    }
    if (typeof data === "string") {
      const byteLen = Buffer.byteLength(data, "utf8");
      const total = 5 + byteLen;
      const head = Atomics.load(this.hdr, this.txHeadIdx) >>> 0;
      const tail = Atomics.load(this.hdr, this.txTailIdx) >>> 0;
      const used = (head - tail) >>> 0;
      const start = head & this.ringMask;
      if (total <= this.ringSize - 1 && this.ringSize - used > total && start + total <= this.ringSize) {
        const base = this.txOffset + start;
        this.bytes[base] = TP3_UNIX_FRAME_TEXT;
        this.bytes.writeUInt32LE(byteLen >>> 0, base + 1);
        this.bytes.write(data, base + 5, byteLen, "utf8");
        Atomics.store(this.hdr, this.txHeadIdx, ((head + total) >>> 0) | 0);
        this.ringPeerDoorbell();
        cb?.();
        return;
      }
      if (!this.trySendFrame(TP3_UNIX_FRAME_TEXT, Buffer.from(data, "utf8"))) {
        cb?.(new Error("SHM ring buffer full"));
        return;
      }
      cb?.();
      return;
    }
    if (!this.trySendFrame(TP3_UNIX_FRAME_BINARY, data)) {
      cb?.(new Error("SHM ring buffer full"));
      return;
    }
    cb?.();
  }

  close(code = 1000, reason = ""): void {
    if (this.state >= 2) return;
    const reasonBuf = Buffer.from(reason, "utf8");
    this.trySendFrame(TP3_UNIX_FRAME_CLOSE, reasonBuf);
    Atomics.store(this.hdr, SHM_IDX_CLOSED, 1);
    this.ringPeerDoorbell();
    this.finishClose(code, reasonBuf);
  }

  terminate(): void {
    Atomics.store(this.hdr, SHM_IDX_CLOSED, 1);
    this.ringPeerDoorbell();
    this.finishClose(1006, Buffer.alloc(0));
  }

  private finishClose(code: number, reason: Buffer): void {
    if (this.state === 3) return;
    this.state = 3;
    this.stopFallbackPoll();
    this.bellSocket?.destroy();
    this.bellSocket = null;
    if (this.bellServer) {
      this.bellServer.close();
      this.bellServer = null;
      try {
        if (existsSync(this.bellPath)) unlinkSync(this.bellPath);
      } catch {
        // Ignore cleanup errors
      }
    }
    this.emit("close", code, reason);
  }

  private writeRingBytes(ringCursor: number, src: Uint8Array, len: number): void {
    const start = ringCursor & this.ringMask;
    const first = Math.min(len, this.ringSize - start);
    if (Buffer.isBuffer(src)) {
      src.copy(this.bytes, this.txOffset + start, 0, first);
      if (first < len) {
        src.copy(this.bytes, this.txOffset, first, len);
      }
    } else {
      this.bytes.set(src.subarray(0, first), this.txOffset + start);
      if (first < len) {
        this.bytes.set(src.subarray(first, len), this.txOffset);
      }
    }
  }

  private readRingBytes(ringCursor: number, dst: Buffer, len: number): void {
    const start = ringCursor & this.ringMask;
    const first = Math.min(len, this.ringSize - start);
    this.bytes.copy(dst, 0, this.rxOffset + start, this.rxOffset + start + first);
    if (first < len) {
      this.bytes.copy(dst, first, this.rxOffset, this.rxOffset + (len - first));
    }
  }
}

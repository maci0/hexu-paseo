import { EventEmitter } from "node:events";
import { existsSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { connect as netConnect, createServer, type Server, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";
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

/** Node.js and Porffor raw-deflate, preset-dictionary deflate, and optional Zstd adapter. */
export function createNodeTpDeflateCodec(): TpDeflateCodec {
  const zlibExt = zlib as unknown as {
    zstdCompressSync?: (buf: Uint8Array, options?: Record<string, unknown>) => Buffer;
    zstdDecompressSync?: (buf: Uint8Array, options?: Record<string, unknown>) => Buffer;
  };
  const zstdCompressFn = zlibExt.zstdCompressSync;
  const zstdDecompressFn = zlibExt.zstdDecompressSync;
  const zstdLevelKey = (zlib.constants as Record<string, number>).ZSTD_c_compressionLevel;
  const addon = loadNativeTp3Addon();
  const hasNativeZstd =
    typeof addon?.zstdInitDict === "function" &&
    typeof addon?.zstdCompressDictInto === "function" &&
    typeof addon?.zstdDecompressDict === "function";
  let nativeZstdDictRef: Uint8Array | null = null;
  let nativeZstdReady = false;
  let nativeZstdLevel = 3;

  const ensureNativeZstd = (dict: Uint8Array, level: number): boolean => {
    if (!hasNativeZstd) return false;
    if (nativeZstdDictRef === dict && nativeZstdLevel === level && nativeZstdReady) return true;
    nativeZstdReady = addon!.zstdInitDict!(dict, level) === true;
    if (nativeZstdReady) {
      nativeZstdDictRef = dict;
      nativeZstdLevel = level;
    }
    return nativeZstdReady;
  };

  return {
    deflate(input: Uint8Array, level: number): Uint8Array {
      return asUint8Array(zlib.deflateRawSync(input, { level }));
    },
    inflate(input: Uint8Array, maxOutputBytes: number): Uint8Array {
      return asUint8Array(zlib.inflateRawSync(input, { maxOutputLength: maxOutputBytes }));
    },
    deflateDict(input: Uint8Array, level: number, dict: Uint8Array): Uint8Array {
      return asUint8Array(zlib.deflateRawSync(input, { level, dictionary: dict }));
    },
    inflateDict(input: Uint8Array, maxOutputBytes: number, dict: Uint8Array): Uint8Array {
      return asUint8Array(
        zlib.inflateRawSync(input, { dictionary: dict, maxOutputLength: maxOutputBytes }),
      );
    },
    ...(typeof zstdCompressFn === "function" && typeof zstdDecompressFn === "function"
      ? {
          zstdCompress(input: Uint8Array, level = 3): Uint8Array {
            const opts =
              typeof zstdLevelKey === "number" ? { params: { [zstdLevelKey]: level } } : undefined;
            return asUint8Array(zstdCompressFn(input, opts));
          },
          zstdDecompress(input: Uint8Array, maxOutputBytes: number): Uint8Array {
            return asUint8Array(zstdDecompressFn(input, { maxOutputLength: maxOutputBytes }));
          },
          zstdCompressDict(input: Uint8Array, level: number, dict: Uint8Array): Uint8Array {
            if (ensureNativeZstd(dict, level)) {
              const dst = getNativeScratch(input.byteLength + 1024);
              const n = addon!.zstdCompressDictInto!(input, dst);
              if (n > 0) return dst.subarray(0, n);
            }
            const opts: Record<string, unknown> = { dictionary: dict };
            if (typeof zstdLevelKey === "number") {
              opts.params = { [zstdLevelKey]: level };
            }
            return asUint8Array(zstdCompressFn(input, opts));
          },
          zstdDecompressDict(
            input: Uint8Array,
            maxOutputBytes: number,
            dict: Uint8Array,
          ): Uint8Array {
            if (ensureNativeZstd(dict, nativeZstdLevel)) {
              try {
                return asUint8Array(addon!.zstdDecompressDict!(input, maxOutputBytes));
              } catch {
                // Fall back to node:zlib on mismatch or edge-case frame
              }
            }
            return asUint8Array(
              zstdDecompressFn(input, { dictionary: dict, maxOutputLength: maxOutputBytes }),
            );
          },
        }
      : {}),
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
  streamRecordUncompressed(
    handle: unknown,
    src: Uint8Array,
    srcStart?: number,
    srcLen?: number,
  ): void;
  createLz4StreamDecoder(dict: Uint8Array): unknown;
  streamDecompress(handle: unknown, src: Uint8Array, expectedLen: number): Buffer;
  streamAppendHistory(handle: unknown, src: Uint8Array): void;
  mmapShared?(path: string, size: number, create?: boolean): ArrayBuffer;
  mmapFd?(fd: number, size: number): ArrayBuffer;
  createMemfdShm?(size: number): { fd: number; buffer: ArrayBuffer };
  sendFdsOverUnix?(sockFd: number, fds: number[], tagByte?: number): boolean;
  recvFdsOverUnix?(sockFd: number): { fds: number[]; tag: number } | null;
  closeFd?(fd: number): void;
  createEventFd?(): number;
  signalEventFd?(fd: number): void;
  ioUringAvailable?(): boolean;
  createShmWatcher?(fd: number, onSignal: () => void, isEventFd?: boolean): unknown;
  stopShmWatcher?(handle: unknown): void;
  shmWriteFrame?(
    shmAb: ArrayBuffer,
    isServer: boolean,
    kind: number,
    payload: Uint8Array,
    start?: number,
    len?: number,
    bellFd?: number,
  ): boolean;
  shmReadFrameInto?(
    shmAb: ArrayBuffer,
    isServer: boolean,
    dst: Uint8Array,
    metaInt32: Int32Array,
  ): number;
  encodeTerminalFrameInto?(
    slot: number,
    payload: Uint8Array,
    dst: Uint8Array,
    useLz4?: boolean,
  ): number;
  zstdInitDict?(dict: Uint8Array, level?: number): boolean;
  zstdCompressDictInto?(src: Uint8Array, dst: Uint8Array): number;
  zstdDecompressDict?(src: Uint8Array, expectedLen: number): Buffer;
}

/** Check whether Linux `io_uring` zero-poll eventfd watching is supported on this host. */
export function isIoUringAvailable(explicitPath?: string): boolean {
  return loadNativeTp3Addon(explicitPath)?.ioUringAvailable?.() === true;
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
  const encodeTermInto = addon.encodeTerminalFrameInto;

  return {
    compressBlock(src: Uint8Array): Uint8Array {
      if (blockInto) {
        const dst = getNativeScratch(src.byteLength + (src.byteLength >>> 8) + 16);
        const written = blockInto(src, dst);
        if (written >= 0) return dst.subarray(0, written);
      }
      return addon.lz4CompressBlock(src);
    },
    encodeTerminalFrame(slot: number, payload: Uint8Array): Uint8Array | null {
      if (!encodeTermInto) return null;
      const dst = getNativeScratch(payload.byteLength + (payload.byteLength >>> 8) + 32);
      const written = encodeTermInto(slot, payload, dst, true);
      return written > 0 ? Buffer.from(dst.subarray(0, written)) : null;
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
  private pendingWrites = 0;
  private flushWaiters: Array<(err?: Error) => void> = [];

  constructor(socket: Socket) {
    super();
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => {
      if (this.state !== 3) {
        this.state = 3;
        this.drainFlushWaiters(new Error("Socket closed"));
        this.emit("close", 1000, Buffer.alloc(0));
      }
    });
    socket.on("error", (err: Error) => {
      this.drainFlushWaiters(err);
      this.emit("error", err);
    });
  }

  private drainFlushWaiters(err?: Error): void {
    if (this.flushWaiters.length === 0) return;
    const waiters = this.flushWaiters;
    this.flushWaiters = [];
    for (let i = 0; i < waiters.length; i++) {
      waiters[i]!(err);
    }
  }

  get readyState(): number {
    return this.state;
  }

  get bufferedAmount(): number {
    return this.socket.writableLength;
  }

  /** Underlying POSIX file descriptor for Unix `SCM_RIGHTS` FD passing (null if closed/unsupported). */
  getFd(): number | null {
    const h = (this.socket as unknown as { _handle?: { fd?: number } })._handle;
    return typeof h?.fd === "number" && h.fd >= 0 ? h.fd : null;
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
    this.pendingWrites += 1;
    const done = (err?: Error | null) => {
      this.pendingWrites = Math.max(0, this.pendingWrites - 1);
      cb?.(err ?? undefined);
      if (this.pendingWrites === 0) {
        this.drainFlushWaiters(err ?? undefined);
      }
    };
    if (typeof data === "string") {
      const byteLen = Buffer.byteLength(data, "utf8");
      if (byteLen <= 8192) {
        const frame = Buffer.allocUnsafe(5 + byteLen);
        frame[0] = TP3_UNIX_FRAME_TEXT;
        frame.writeUInt32LE(byteLen >>> 0, 1);
        frame.write(data, 5, byteLen, "utf8");
        this.socket.write(frame, done);
        return;
      }
      // Stream large UTF-8 text frames in surrogate-pair-safe chunks on the corked
      // socket so multi-megabyte JSON payloads never require a single giant Buffer.
      const hdr = Buffer.allocUnsafe(5);
      hdr[0] = TP3_UNIX_FRAME_TEXT;
      hdr.writeUInt32LE(byteLen >>> 0, 1);
      this.socket.write(hdr);
      const CHUNK_UNITS = 16384;
      let offset = 0;
      const totalUnits = data.length;
      while (offset < totalUnits) {
        let end = Math.min(offset + CHUNK_UNITS, totalUnits);
        // Never split a UTF-16 surrogate pair across chunks.
        if (end < totalUnits) {
          const code = data.charCodeAt(end - 1);
          if (code >= 0xd800 && code <= 0xdbff) {
            end -= 1;
          }
        }
        const slice = data.slice(offset, end);
        offset = end;
        if (offset >= totalUnits) {
          this.socket.write(slice, "utf8", done);
        } else {
          this.socket.write(slice, "utf8");
        }
      }
      return;
    }
    const len = data.byteLength;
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

  /**
   * Uncork and wait until all previously queued frames have been flushed to the kernel
   * socket before passing POSIX file descriptors over `SCM_RIGHTS`.
   */
  flushThenSendFds(fds: number[], tagByte = 0x53, onDone?: (ok: boolean) => void): void {
    if (this.state !== 1 || this.socket.destroyed) {
      onDone?.(false);
      return;
    }
    if (this.uncorkScheduled) {
      this.uncorkScheduled = false;
      this.socket.uncork();
    }
    const sendNow = (err?: Error) => {
      if (err || this.state !== 1 || this.socket.destroyed) {
        onDone?.(false);
        return;
      }
      onDone?.(sendShmFdsOverUnix(this, fds, tagByte));
    };
    if (this.pendingWrites === 0) {
      sendNow();
    } else {
      this.flushWaiters.push(sendNow);
    }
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
    try {
      this.processData(chunk);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.drainFlushWaiters(error);
      this.emit("error", error);
      this.terminate();
    }
  }

  private processData(chunk: Buffer): void {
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
      if (this.rxBuf.byteLength > 65536) {
        this.rxBuf = Buffer.allocUnsafe(16384);
      }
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

/** Send POSIX file descriptors (e.g. anonymous memfd + eventfds) over a Unix TP3 socket via SCM_RIGHTS. */
export function sendShmFdsOverUnix(
  adapter: Tp3UnixSocketAdapter,
  fds: number[],
  tagByte = 0x53,
): boolean {
  const addon = loadNativeTp3Addon();
  const sockFd = adapter.getFd();
  if (!addon?.sendFdsOverUnix || sockFd === null) return false;
  return addon.sendFdsOverUnix(sockFd, fds, tagByte);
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
    const onWritten = () => {
      this.pendingBytes = Math.max(0, this.pendingBytes - frame.byteLength);
      cb?.();
    };
    const onWriteFailed = (err: unknown) => {
      this.pendingBytes = Math.max(0, this.pendingBytes - frame.byteLength);
      cb?.(err instanceof Error ? err : new Error(String(err)));
    };
    this.writer.write(frame).then(onWritten, onWriteFailed);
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
        this.ingest(
          Buffer.isBuffer(value)
            ? value
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength),
        );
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
// Exact binary layout shared with Rust `native/hexu-ui/src/daemon_socket.rs`:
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

interface Tp3ShmRingOptions {
  path?: string;
  role: "server" | "client";
  create?: boolean;
  memfd?: boolean;
  fd?: number;
  rxEventFd?: number;
  txEventFd?: number;
  pollIntervalMs?: number;
  enableDoorbell?: boolean;
  nativeAddonPath?: string;
}

interface ShmMapping {
  buffer: ArrayBuffer;
  memfd: number;
  rxEventFd: number;
  txEventFd: number;
}

function mapShmMemory(
  addon: Tp3NativeAddon,
  options: Tp3ShmRingOptions,
  create: boolean,
): ShmMapping {
  if (options.memfd && create) return createMemfdMapping(addon, options);
  if (typeof options.fd === "number" && options.fd >= 0) {
    if (typeof addon.mmapFd !== "function") {
      throw new Error("mmapFd unavailable in native addon");
    }
    return {
      buffer: addon.mmapFd(options.fd, TP3_SHM_TOTAL_BYTES),
      memfd: options.fd,
      rxEventFd: options.rxEventFd ?? -1,
      txEventFd: options.txEventFd ?? -1,
    };
  }
  if (!options.path || typeof addon.mmapShared !== "function") {
    throw new Error("Tp3ShmRing requires path or memfd/fd");
  }
  return {
    buffer: addon.mmapShared(options.path, TP3_SHM_TOTAL_BYTES, create),
    memfd: -1,
    rxEventFd: -1,
    txEventFd: -1,
  };
}

function createMemfdMapping(addon: Tp3NativeAddon, options: Tp3ShmRingOptions): ShmMapping {
  if (typeof addon.createMemfdShm !== "function") {
    throw new Error("createMemfdShm unavailable in native addon");
  }
  const created = addon.createMemfdShm(TP3_SHM_TOTAL_BYTES);
  const mapping = { buffer: created.buffer, memfd: created.fd, rxEventFd: -1, txEventFd: -1 };
  if (options.enableDoorbell !== false && typeof addon.createEventFd === "function") {
    const s2cEfd = addon.createEventFd();
    const c2sEfd = addon.createEventFd();
    if (s2cEfd >= 0 && c2sEfd >= 0) {
      mapping.txEventFd = options.role === "server" ? s2cEfd : c2sEfd;
      mapping.rxEventFd = options.role === "server" ? c2sEfd : s2cEfd;
    }
  }
  return mapping;
}

function initShmHeader(hdr: Int32Array, bytes: Buffer): number {
  bytes.fill(0, 0, TP3_SHM_HEADER_BYTES);
  Atomics.store(hdr, SHM_IDX_MAGIC, TP3_SHM_MAGIC);
  Atomics.store(hdr, SHM_IDX_VERSION, TP3_SHM_VERSION);
  Atomics.store(hdr, SHM_IDX_RING_SIZE, TP3_SHM_RING_BYTES);
  return TP3_SHM_RING_BYTES;
}

/** Checks the header the creating peer wrote and returns its ring size. */
function readShmRingSize(hdr: Int32Array): number {
  const magic = Atomics.load(hdr, SHM_IDX_MAGIC) >>> 0;
  const version = Atomics.load(hdr, SHM_IDX_VERSION) >>> 0;
  const ringSize = Atomics.load(hdr, SHM_IDX_RING_SIZE) >>> 0;
  if (magic !== TP3_SHM_MAGIC || version !== TP3_SHM_VERSION || ringSize !== TP3_SHM_RING_BYTES) {
    throw new Error(
      `Invalid TP3 SHM header (magic=0x${magic.toString(16)}, version=${version}, ringSize=${ringSize})`,
    );
  }
  return ringSize;
}

/**
 * Lock-free SPSC shared-memory ring transport compatible with `WebSocketLike`.
 * Requires the native N-API addon (`mmapShared`) to map POSIX `MAP_SHARED` memory.
 */
export class Tp3ShmRing extends EventEmitter implements Tp3UnixSocketLike {
  readonly path: string;
  readonly role: "server" | "client";
  private readonly addon: Tp3NativeAddon;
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
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private bellServer: Server | null = null;
  private bellSocket: Socket | null = null;
  private readonly bellPath: string;
  private readonly hdrScratch = Buffer.allocUnsafe(5);
  private rxScratch: Buffer = Buffer.allocUnsafe(65536);
  private readonly nativeMeta = new Int32Array(2);
  private readonly rxViewResult: { kind: number; payload: Buffer } = {
    kind: 0,
    payload: Buffer.allocUnsafe(0),
  };
  private memfd = -1;
  private rxEventFd = -1;
  private txEventFd = -1;
  private nativeWatcher: unknown = null;

  constructor(options: Tp3ShmRingOptions) {
    super();
    const addon = loadNativeTp3Addon(options.nativeAddonPath);
    if (
      !addon ||
      (typeof addon.mmapShared !== "function" && typeof addon.createMemfdShm !== "function")
    ) {
      throw new Error("Tp3ShmRing requires native tp3_native.node addon");
    }
    this.addon = addon;
    this.path = options.path ?? "";
    this.role = options.role;
    this.bellPath = this.path ? `${this.path}.bell` : "";
    const create = options.create ?? options.role === "server";

    const mapping = mapShmMemory(addon, options, create);
    this.ab = mapping.buffer;
    this.memfd = mapping.memfd;
    this.rxEventFd = mapping.rxEventFd;
    this.txEventFd = mapping.txEventFd;
    this.hdr = new Int32Array(this.ab, 0, TP3_SHM_HEADER_BYTES / 4);
    this.bytes = Buffer.from(this.ab);

    this.ringSize = create ? initShmHeader(this.hdr, this.bytes) : readShmRingSize(this.hdr);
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

    if (this.rxEventFd >= 0 && typeof addon.createShmWatcher === "function") {
      // Zero-poll Linux io_uring / eventfd wakeup thread (0% idle CPU)
      Atomics.store(this.hdr, this.rxArmedIdx, 1);
      this.nativeWatcher = addon.createShmWatcher(this.rxEventFd, () => this.drainInbound(), true);
    } else {
      if (options.enableDoorbell !== false && this.bellPath) {
        this.initDoorbell();
      }
      const pollMs = options.pollIntervalMs ?? 2;
      if (pollMs > 0) {
        this.pollTimer = setInterval(() => this.drainInbound(), pollMs);
        (this.pollTimer as unknown as { unref?: () => void }).unref?.();
      }
    }
  }

  /** File descriptors to transfer to the local peer via `SCM_RIGHTS`: `[memfd, s2cBellFd, c2sBellFd]`. */
  getHandoffFds(): number[] {
    if (this.memfd < 0) return [];
    if (this.txEventFd >= 0 && this.rxEventFd >= 0) {
      return this.role === "server"
        ? [this.memfd, this.txEventFd, this.rxEventFd]
        : [this.memfd, this.rxEventFd, this.txEventFd];
    }
    return [this.memfd];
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
        sock.on("data", () => this.drainInbound());
        sock.on("error", () => {});
        sock.on("close", () => {
          if (this.bellSocket === sock) this.bellSocket = null;
        });
      });
      srv.on("error", () => {});
      srv.listen(this.bellPath);
      this.bellServer = srv;
    } else if (existsSync(this.bellPath)) {
      const sock = netConnect(this.bellPath);
      sock.on("data", () => this.drainInbound());
      sock.on("error", () => {});
      this.bellSocket = sock;
    }
  }

  private ringPeerDoorbell(): void {
    if (Atomics.load(this.hdr, this.txArmedIdx) !== 0) {
      if (this.txEventFd >= 0 && this.addon.signalEventFd) {
        Atomics.store(this.hdr, this.txArmedIdx, 0);
        this.addon.signalEventFd(this.txEventFd);
      } else if (this.bellSocket && !this.bellSocket.destroyed) {
        Atomics.store(this.hdr, this.txArmedIdx, 0);
        this.bellSocket.write(DOORBELL_BYTE);
      }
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
    if (this.state !== 1) return false;
    if (this.addon.shmWriteFrame) {
      const ok = this.addon.shmWriteFrame(
        this.ab,
        this.role === "server",
        kind,
        payload,
        0,
        payload.byteLength,
        this.txEventFd,
      );
      if (ok && this.txEventFd < 0) this.ringPeerDoorbell();
      return ok;
    }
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
    if (this.addon.shmReadFrameInto) {
      let rc = this.addon.shmReadFrameInto(
        this.ab,
        this.role === "server",
        this.rxScratch,
        this.nativeMeta,
      );
      if (rc === 0) return null;
      if (rc === -1) {
        const need = this.nativeMeta[1]!;
        let cap = this.rxScratch.byteLength * 2;
        while (cap < need) cap *= 2;
        this.rxScratch = Buffer.allocUnsafe(cap);
        rc = this.addon.shmReadFrameInto(
          this.ab,
          this.role === "server",
          this.rxScratch,
          this.nativeMeta,
        );
        if (rc !== 1) return null;
      }
      this.rxViewResult.kind = this.nativeMeta[0]!;
      this.rxViewResult.payload = this.rxScratch.subarray(0, this.nativeMeta[1]!);
      return this.rxViewResult;
    }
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
    while (this.state === 1) {
      const frame = this.tryReadFrameInto();
      if (!frame) break;
      count++;
      if (frame.kind === TP3_UNIX_FRAME_TEXT) {
        this.emit("message", frame.payload.toString("utf8"), false);
      } else if (frame.kind === TP3_UNIX_FRAME_BINARY || frame.kind === TP3_UNIX_FRAME_RAW_BIN) {
        this.emit("message", frame.payload, true);
      } else if (frame.kind === TP3_UNIX_FRAME_CLOSE) {
        this.finishClose(1000, Buffer.from(frame.payload));
        return count;
      } else {
        this.close(1002, "Unknown SHM TP3 frame kind");
        return count;
      }
    }
    if (this.state === 1) {
      if (Atomics.load(this.hdr, SHM_IDX_CLOSED) !== 0) {
        this.finishClose(1000, Buffer.alloc(0));
      } else {
        Atomics.store(this.hdr, this.rxArmedIdx, 1);
      }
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
      if (
        total <= this.ringSize - 1 &&
        this.ringSize - used > total &&
        start + total <= this.ringSize
      ) {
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
    if (this.nativeWatcher && this.addon.stopShmWatcher) {
      this.addon.stopShmWatcher(this.nativeWatcher);
      this.nativeWatcher = null;
    }
    if (this.addon.closeFd) {
      if (this.memfd >= 0) {
        this.addon.closeFd(this.memfd);
        this.memfd = -1;
      }
      if (this.rxEventFd >= 0) {
        this.addon.closeFd(this.rxEventFd);
        this.rxEventFd = -1;
      }
      if (this.txEventFd >= 0) {
        this.addon.closeFd(this.txEventFd);
        this.txEventFd = -1;
      }
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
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

/**
 * Batched SQLite WAL journal sink for `TurbopaseoResumeJournal.setWalSink(...)`.
 * Commits an entire coalesced window in one `BEGIN IMMEDIATE ... COMMIT` transaction.
 */
export function createSqliteJournalWalSink(dbPath: string): {
  sink: (
    epoch: string,
    batch: readonly { seq: number; kind: "msg" | "bin"; msg?: unknown; bin?: Uint8Array }[],
  ) => void;
  close: () => void;
} | null {
  try {
    const req = createRequire(import.meta.url);
    const sqliteMod = req("node:sqlite") as {
      DatabaseSync?: new (path: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...params: unknown[]): void };
        close(): void;
      };
    };
    if (typeof sqliteMod?.DatabaseSync !== "function") return null;
    const db = new sqliteMod.DatabaseSync(dbPath);
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; " +
        "CREATE TABLE IF NOT EXISTS tp3_journal (" +
        "epoch TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, payload BLOB NOT NULL, " +
        "PRIMARY KEY (epoch, seq));",
    );
    const insertStmt = db.prepare(
      "INSERT OR REPLACE INTO tp3_journal (epoch, seq, kind, payload) VALUES (?, ?, ?, ?)",
    );
    const pruneStmt = db.prepare("DELETE FROM tp3_journal WHERE epoch = ? AND seq < ?");
    return {
      sink(epoch, batch) {
        if (batch.length === 0) return;
        db.exec("BEGIN IMMEDIATE");
        try {
          let maxSeq = 0;
          for (let i = 0; i < batch.length; i++) {
            const entry = batch[i]!;
            if (entry.seq > maxSeq) maxSeq = entry.seq;
            const payload =
              entry.kind === "bin" && entry.bin
                ? entry.bin
                : Buffer.from(JSON.stringify(entry.msg ?? null), "utf8");
            insertStmt.run(epoch, entry.seq, entry.kind, payload);
          }
          if (maxSeq > 512) {
            pruneStmt.run(epoch, maxSeq - 512);
          }
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore rollback errors
          }
          throw err;
        }
      },
      close() {
        db.close();
      },
    };
  } catch {
    return null;
  }
}

/**
 * Hydrate the most recent `(epoch, seq, entries)` from a persisted SQLite WAL journal
 * on cold daemon restart so TP3 clients can delta-resume without a full cold bootstrap.
 */
export function hydrateResumeJournalFromSqlite(dbPath: string): {
  epoch: string;
  seq: number;
  entries: Array<{
    seq: number;
    kind: "msg" | "bin";
    msg?: unknown;
    bin?: Uint8Array;
    approxBytes: number;
  }>;
} | null {
  try {
    if (!existsSync(dbPath)) return null;
    const req = createRequire(import.meta.url);
    const sqliteMod = req("node:sqlite") as {
      DatabaseSync?: new (path: string) => {
        prepare(sql: string): {
          get(...params: unknown[]): Record<string, unknown> | undefined;
          all(...params: unknown[]): Array<Record<string, unknown>>;
        };
        close(): void;
      };
    };
    if (typeof sqliteMod?.DatabaseSync !== "function") return null;
    const db = new sqliteMod.DatabaseSync(dbPath);
    try {
      const latest = db
        .prepare(
          "SELECT epoch, MAX(seq) AS max_seq FROM tp3_journal GROUP BY epoch ORDER BY max_seq DESC LIMIT 1",
        )
        .get();
      if (!latest || typeof latest.epoch !== "string") return null;
      const epoch = latest.epoch;
      const rows = db
        .prepare("SELECT seq, kind, payload FROM tp3_journal WHERE epoch = ? ORDER BY seq ASC")
        .all(epoch);
      const entries: Array<{
        seq: number;
        kind: "msg" | "bin";
        msg?: unknown;
        bin?: Uint8Array;
        approxBytes: number;
      }> = [];
      let maxSeq = typeof latest.max_seq === "number" ? latest.max_seq : 0;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        const seq = Number(row.seq);
        const kind = row.kind === "bin" ? "bin" : "msg";
        const raw = row.payload as Uint8Array;
        if (!Number.isInteger(seq) || !raw) continue;
        if (seq > maxSeq) maxSeq = seq;
        if (kind === "bin") {
          const bin = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
          entries.push({
            seq,
            kind: "bin",
            bin: Uint8Array.from(bin),
            approxBytes: bin.byteLength,
          });
        } else {
          const text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
          entries.push({ seq, kind: "msg", msg: JSON.parse(text), approxBytes: raw.byteLength });
        }
      }
      return { epoch, seq: maxSeq, entries };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

import { randomBytes } from "node:crypto";

export const DEFAULT_TERMINAL_OUTPUT_RING_BYTES = 1024 * 1024;

export interface TerminalStreamCursor {
  epoch: string;
  offset: number;
  baseOffset: number;
}

export interface TerminalStreamSpan {
  epoch: string;
  startOffset: number;
  endOffset: number;
  bytes: number;
}

export interface TerminalStreamDelta {
  epoch: string;
  startOffset: number;
  endOffset: number;
  chunks: Uint8Array[];
}

interface RingChunk {
  startOffset: number;
  endOffset: number;
  revision: number | undefined;
  data: Uint8Array;
}

function createStreamEpoch(): string {
  return randomBytes(8).toString("hex");
}

/**
 * Bounded per-terminal byte ring buffer for zero-drop stream resume.
 * Tracks cumulative UTF-8 output byte offsets under an epoch identifier that
 * rotates whenever the stream history resets (e.g. worker reconnect or daemon restart).
 */
export class TerminalOutputRing {
  private readonly maxBytes: number;
  private epoch: string;
  private chunks: RingChunk[] = [];
  private headIndex = 0;
  private retainedBytes = 0;
  private baseOffset = 0;
  private endOffset = 0;

  constructor(maxBytes: number = DEFAULT_TERMINAL_OUTPUT_RING_BYTES, epoch?: string) {
    this.maxBytes = Math.max(1, Math.floor(maxBytes));
    this.epoch = epoch ?? createStreamEpoch();
  }

  getEpoch(): string {
    return this.epoch;
  }

  getCursor(): TerminalStreamCursor {
    return {
      epoch: this.epoch,
      offset: this.endOffset,
      baseOffset: this.baseOffset,
    };
  }

  reset(nextEpoch?: string): void {
    this.epoch = nextEpoch ?? createStreamEpoch();
    this.chunks = [];
    this.headIndex = 0;
    this.retainedBytes = 0;
    this.baseOffset = 0;
    this.endOffset = 0;
  }

  append(data: string | Uint8Array, revision?: number): TerminalStreamSpan {
    const raw = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    if (raw.byteLength === 0) {
      return {
        epoch: this.epoch,
        startOffset: this.endOffset,
        endOffset: this.endOffset,
        bytes: 0,
      };
    }

    const startOffset = this.endOffset;
    const endOffset = startOffset + raw.byteLength;
    this.endOffset = endOffset;

    if (raw.byteLength >= this.maxBytes) {
      const kept = raw.subarray(raw.byteLength - this.maxBytes);
      const keptStart = endOffset - kept.byteLength;
      this.chunks = [
        {
          startOffset: keptStart,
          endOffset,
          revision,
          data: kept,
        },
      ];
      this.headIndex = 0;
      this.retainedBytes = kept.byteLength;
      this.baseOffset = keptStart;
      return {
        epoch: this.epoch,
        startOffset,
        endOffset,
        bytes: raw.byteLength,
      };
    }

    this.chunks.push({
      startOffset,
      endOffset,
      revision,
      data: raw,
    });
    this.retainedBytes += raw.byteLength;

    while (this.retainedBytes > this.maxBytes && this.headIndex < this.chunks.length) {
      const oldest = this.chunks[this.headIndex]!;
      this.retainedBytes -= oldest.data.byteLength;
      this.headIndex += 1;
    }

    if (this.headIndex > 512 && this.headIndex * 2 >= this.chunks.length) {
      this.chunks.splice(0, this.headIndex);
      this.headIndex = 0;
    }

    this.baseOffset =
      this.headIndex < this.chunks.length
        ? this.chunks[this.headIndex]!.startOffset
        : this.endOffset;

    return {
      epoch: this.epoch,
      startOffset,
      endOffset,
      bytes: raw.byteLength,
    };
  }

  /**
   * Returns the exact cumulative byte offset corresponding to a snapshot taken at `revision`.
   * Chunks with `chunk.revision <= revision` are included in the snapshot; chunks with
   * `chunk.revision > revision` follow as live output after ReplayEnd.
   */
  offsetAtRevision(revision: number): number {
    for (let i = this.chunks.length - 1; i >= this.headIndex; i -= 1) {
      const chunk = this.chunks[i]!;
      if (chunk.revision !== undefined && chunk.revision <= revision) {
        return chunk.endOffset;
      }
    }
    return this.baseOffset;
  }

  /**
   * Returns all output bytes in `[offset, endOffset)` if `epoch` matches and `offset`
   * is still within the retained ring window. Returns `null` when a full snapshot is required.
   */
  readSince(epoch: string, offset: number): TerminalStreamDelta | null {
    if (epoch !== this.epoch) {
      return null;
    }
    if (!Number.isSafeInteger(offset) || offset < this.baseOffset || offset > this.endOffset) {
      return null;
    }
    if (offset === this.endOffset) {
      return {
        epoch: this.epoch,
        startOffset: offset,
        endOffset: this.endOffset,
        chunks: [],
      };
    }

    const out: Uint8Array[] = [];
    for (let i = this.headIndex; i < this.chunks.length; i += 1) {
      const chunk = this.chunks[i]!;
      if (chunk.endOffset <= offset) {
        continue;
      }
      if (chunk.startOffset < offset) {
        out.push(chunk.data.subarray(offset - chunk.startOffset));
      } else {
        out.push(chunk.data);
      }
    }

    return {
      epoch: this.epoch,
      startOffset: offset,
      endOffset: this.endOffset,
      chunks: out,
    };
  }
}

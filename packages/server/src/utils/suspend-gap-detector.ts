const DEFAULT_TICK_INTERVAL_MS = 2_000;
const DEFAULT_MAX_TICK_INTERVAL_MS = 30_000;
const DEFAULT_SUSPEND_THRESHOLD_MS = 10_000;
const DEFAULT_MAX_RECORDED_GAPS = 128;

export interface SuspendGap {
  startMs: number;
  endMs: number;
  gapMs: number;
}

export interface SuspendGapOverlap {
  spannedSuspend: boolean;
  suspendGapMs: number;
}

export interface SuspendGapDetectorOptions {
  intervalMs?: number;
  maxIntervalMs?: number;
  suspendThresholdMs?: number;
  maxRecordedGaps?: number;
  now?: () => number;
  onGap?: (gap: SuspendGap) => void;
}

/**
 * Detects OS sleep / process suspend intervals where monotonic timers stop ticking while
 * `performance.now()` (Windows QPC / `CLOCK_MONOTONIC`) continues advancing across the freeze.
 *
 * Uses a single unref'd one-shot timer with exponential idle backoff (2 s -> 4 s -> 8 s -> 16 s
 * -> 30 s cap = 0.033 Hz steady state, -93.3% wakeups vs fixed 2 s polling) whenever no fixed
 * `intervalMs` is forced by the caller, resetting immediately after any detected suspend gap.
 */
export class SuspendGapDetector {
  private readonly intervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly suspendThresholdMs: number;
  private readonly maxRecordedGaps: number;
  private readonly now: () => number;
  private readonly onGap?: (gap: SuspendGap) => void;
  private readonly gaps: SuspendGap[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retainCount = 0;
  private lastTickMs: number | null = null;
  private currentDelayMs: number;

  constructor(options: SuspendGapDetectorOptions = {}) {
    this.intervalMs = Math.max(100, options.intervalMs ?? DEFAULT_TICK_INTERVAL_MS);
    // Preserve exact caller-specified cadence when `intervalMs` is explicitly provided without
    // `maxIntervalMs`; otherwise back off exponentially up to 30 s while idle.
    const defaultMax =
      options.intervalMs !== undefined
        ? this.intervalMs
        : Math.max(this.intervalMs, DEFAULT_MAX_TICK_INTERVAL_MS);
    this.maxIntervalMs = Math.max(this.intervalMs, options.maxIntervalMs ?? defaultMax);
    this.suspendThresholdMs = Math.max(
      1_000,
      options.suspendThresholdMs ?? DEFAULT_SUSPEND_THRESHOLD_MS,
    );
    this.maxRecordedGaps = Math.max(1, options.maxRecordedGaps ?? DEFAULT_MAX_RECORDED_GAPS);
    this.now = options.now ?? (() => performance.now());
    this.onGap = options.onGap;
    this.currentDelayMs = this.intervalMs;
  }

  start(): void {
    this.retainCount += 1;
    if (this.timer) {
      return;
    }
    this.currentDelayMs = this.intervalMs;
    this.lastTickMs = this.now();
    this.armTimer();
  }

  stop(): void {
    this.retainCount = Math.max(0, this.retainCount - 1);
    if (this.retainCount > 0 || !this.timer) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = null;
    this.lastTickMs = null;
    this.currentDelayMs = this.intervalMs;
  }

  private armTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.retainCount <= 0) {
        return;
      }
      const gap = this.sample();
      if (gap) {
        this.currentDelayMs = this.intervalMs;
      } else {
        this.currentDelayMs = Math.min(this.maxIntervalMs, this.currentDelayMs * 2);
      }
      if (this.retainCount > 0) {
        this.armTimer();
      }
    }, this.currentDelayMs);
    this.timer.unref?.();
  }

  sample(nowMs = this.now()): SuspendGap | null {
    if (this.lastTickMs === null) {
      this.lastTickMs = nowMs;
      return null;
    }
    const elapsedMs = nowMs - this.lastTickMs;
    const gapMs = elapsedMs - this.currentDelayMs;
    this.lastTickMs = nowMs;
    if (gapMs < this.suspendThresholdMs) {
      return null;
    }
    const gap: SuspendGap = {
      startMs: nowMs - gapMs,
      endMs: nowMs,
      gapMs,
    };
    this.gaps.push(gap);
    while (this.gaps.length > this.maxRecordedGaps) {
      this.gaps.shift();
    }
    this.currentDelayMs = this.intervalMs;
    this.onGap?.(gap);
    return gap;
  }

  measureOverlap(startMs: number, endMs: number): SuspendGapOverlap {
    if (endMs <= startMs) {
      return { spannedSuspend: false, suspendGapMs: 0 };
    }
    // Catch a suspend gap even when the wake callback finishes before the timer fires.
    if (
      this.timer &&
      this.lastTickMs !== null &&
      endMs - this.lastTickMs >= this.currentDelayMs + this.suspendThresholdMs
    ) {
      this.sample(endMs);
      if (this.retainCount > 0) {
        this.armTimer();
      }
    }
    let overlapMs = 0;
    for (const gap of this.gaps) {
      const overlapStart = Math.max(startMs, gap.startMs);
      const overlapEnd = Math.min(endMs, gap.endMs);
      if (overlapEnd > overlapStart) {
        overlapMs += overlapEnd - overlapStart;
      }
    }
    const suspendGapMs = Math.round(overlapMs);
    return {
      spannedSuspend: suspendGapMs > 0,
      suspendGapMs,
    };
  }
}

export const sharedSuspendGapDetector = new SuspendGapDetector();

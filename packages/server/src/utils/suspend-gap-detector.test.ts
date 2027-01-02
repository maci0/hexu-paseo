import { describe, expect, test, vi } from "vitest";
import { SuspendGapDetector } from "./suspend-gap-detector.js";

describe("SuspendGapDetector", () => {
  test("ignores normal timer jitter below suspendThresholdMs", () => {
    vi.useFakeTimers();
    let now = 1_000;
    const detector = new SuspendGapDetector({
      intervalMs: 2_000,
      suspendThresholdMs: 10_000,
      now: () => now,
    });

    try {
      detector.start();
      now += 2_400;
      vi.advanceTimersByTime(2_000);
      now += 2_100;
      vi.advanceTimersByTime(2_000);

      expect(detector.measureOverlap(1_000, now)).toEqual({
        spannedSuspend: false,
        suspendGapMs: 0,
      });
    } finally {
      detector.stop();
      vi.useRealTimers();
    }
  });

  test("records suspend gaps across timer jumps and measures span overlap accurately", () => {
    vi.useFakeTimers();
    let now = 10_000;
    const gaps: Array<{ startMs: number; endMs: number; gapMs: number }> = [];
    const detector = new SuspendGapDetector({
      intervalMs: 2_000,
      suspendThresholdMs: 10_000,
      now: () => now,
      onGap: (gap) => gaps.push(gap),
    });

    try {
      detector.start();
      now = 12_000;
      vi.advanceTimersByTime(2_000);

      // Simulate a 60s OS suspend between t=12_000 and t=74_000.
      now = 74_000;
      vi.advanceTimersByTime(2_000);

      expect(gaps).toEqual([{ startMs: 14_000, endMs: 74_000, gapMs: 60_000 }]);

      // Request spanning the suspend window includes the full 60s gap.
      expect(detector.measureOverlap(13_000, 74_500)).toEqual({
        spannedSuspend: true,
        suspendGapMs: 60_000,
      });

      // Request starting and ending after wake has zero suspend overlap.
      expect(detector.measureOverlap(74_100, 75_000)).toEqual({
        spannedSuspend: false,
        suspendGapMs: 0,
      });
    } finally {
      detector.stop();
      vi.useRealTimers();
    }
  });

  test("detects an un-ticked suspend gap on wake before the next interval callback fires", () => {
    vi.useFakeTimers();
    let now = 10_000;
    const detector = new SuspendGapDetector({
      intervalMs: 2_000,
      suspendThresholdMs: 10_000,
      now: () => now,
    });

    try {
      detector.start();
      const requestStart = 11_000;

      // OS resumes at t=71_500 and resolves the request before the interval callback fires.
      now = 71_500;
      expect(detector.measureOverlap(requestStart, now)).toEqual({
        spannedSuspend: true,
        suspendGapMs: 59_500,
      });

      // Subsequent interval tick must not double-count the same suspend gap.
      now = 71_505;
      vi.advanceTimersByTime(2_000);
      expect(detector.measureOverlap(requestStart, now)).toEqual({
        spannedSuspend: true,
        suspendGapMs: 59_500,
      });
    } finally {
      detector.stop();
      vi.useRealTimers();
    }
  });

  test("backs off idle wakeups to 30 s cap (-91%+ over 5 min) and resets after a suspend gap", () => {
    vi.useFakeTimers();
    let now = 0;
    let clockReads = 0;
    const gaps: Array<{ startMs: number; endMs: number; gapMs: number }> = [];
    const detector = new SuspendGapDetector({
      now: () => {
        clockReads += 1;
        return now;
      },
      onGap: (gap) => gaps.push(gap),
    });

    try {
      detector.start();
      clockReads = 0; // ignore initial start() baseline read

      // Advance 300 s (5 min) in 1 s steps while completely idle:
      // Fixed 2 s setInterval would fire 150 times (0.500 Hz).
      // Backoff (2->4->8->16->30 s) fires only 13 times (-91.3%; 0.033 Hz steady state).
      for (let s = 0; s < 300; s += 1) {
        now += 1_000;
        vi.advanceTimersByTime(1_000);
      }
      expect(gaps).toEqual([]);
      expect(clockReads).toBeLessThanOrEqual(15);

      // Even from deepest 30 s backoff, a 90 s OS suspend is still caught and resets backoff to 2 s.
      now += 90_000;
      vi.advanceTimersByTime(30_000);
      expect(gaps).toHaveLength(1);
      expect(gaps[0]!.gapMs).toBeGreaterThanOrEqual(55_000);

      // After reset, the next timer fires at 2 s again (fast post-wake detection).
      const readsAfterWake = clockReads;
      now += 2_000;
      vi.advanceTimersByTime(2_000);
      expect(clockReads).toBe(readsAfterWake + 1);

      // stop() clears all timers -> 0 wakeups thereafter.
      detector.stop();
      const readsAtStop = clockReads;
      now += 120_000;
      vi.advanceTimersByTime(120_000);
      expect(clockReads).toBe(readsAtStop);
    } finally {
      detector.stop();
      vi.useRealTimers();
    }
  });
});

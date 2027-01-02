import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import { createOrphanRecordWatcher } from "./terminal-worker-orphan-watch.js";

describe("createOrphanRecordWatcher", () => {
  test("detects record deletion via fs.watch with zero idle timers and pauses when stopped", async () => {
    const dir = await createTempDir("paseo-orphan-watch-");
    const recordPath = join(dir, "worker-123.json");
    let orphanedCount = 0;
    let resolveOrphaned!: () => void;
    const orphaned = new Promise<void>((resolve) => {
      resolveOrphaned = resolve;
    });

    try {
      await writeFile(recordPath, "{}");
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      const initialIntervalCalls = setIntervalSpy.mock.calls.length;
      const initialTimeoutCalls = setTimeoutSpy.mock.calls.length;

      const watcher = createOrphanRecordWatcher({
        recordPath,
        onOrphaned: () => {
          orphanedCount += 1;
          resolveOrphaned();
        },
      });

      watcher.start();
      // Event-driven fs.watch must arm zero polling timers.
      expect(setIntervalSpy.mock.calls.length).toBe(initialIntervalCalls);
      expect(setTimeoutSpy.mock.calls.length).toBe(initialTimeoutCalls);

      // Stopping while controlled suppresses orphan checks until restarted.
      watcher.stop();
      await unlink(recordPath);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(orphanedCount).toBe(0);

      // Recreate, start again, then delete -> immediate event-driven notification.
      await writeFile(recordPath, "{}");
      watcher.start();
      await unlink(recordPath);

      await Promise.race([
        orphaned,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("Timed out waiting for orphan notification")), 2_000);
        }),
      ]);
      expect(orphanedCount).toBe(1);
      watcher.stop();
    } finally {
      vi.restoreAllMocks();
      await removeTempDir(dir);
    }
  });

  test("falls back to unref'd exponential backoff when fs.watch is unavailable", () => {
    vi.useFakeTimers();
    let existsChecks = 0;
    let recordPresent = true;
    let orphanedCount = 0;

    try {
      const watcher = createOrphanRecordWatcher({
        recordPath: "/tmp/nonexistent-dir/worker-456.json",
        exists: () => {
          existsChecks += 1;
          return recordPresent;
        },
        watchDirectory: () => {
          throw new Error("fs.watch unavailable");
        },
        fallbackInitialMs: 10_000,
        fallbackMaxMs: 60_000,
        onOrphaned: () => {
          orphanedCount += 1;
        },
      });

      watcher.start();
      existsChecks = 0; // exclude initial synchronous check on start()

      // Over 300 s idle: 10->20->40->60->60->60 = 6 checks instead of 30 fixed 10 s ticks (-80%).
      vi.advanceTimersByTime(300_000);
      expect(existsChecks).toBeLessThanOrEqual(7);
      expect(orphanedCount).toBe(0);

      // Deleting the record triggers onOrphaned on next fallback check and stops further timers.
      recordPresent = false;
      vi.advanceTimersByTime(60_000);
      expect(orphanedCount).toBe(1);

      const checksAtOrphan = existsChecks;
      vi.advanceTimersByTime(300_000);
      expect(existsChecks).toBe(checksAtOrphan);
    } finally {
      vi.useRealTimers();
    }
  });
});

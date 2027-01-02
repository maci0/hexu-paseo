import { watch, type FSWatcher } from "node:fs";
import { access } from "node:fs/promises";
import { basename, dirname } from "node:path";

const DEFAULT_FALLBACK_INITIAL_MS = 10_000;
const DEFAULT_FALLBACK_MAX_MS = 60_000;

export interface OrphanRecordWatcherOptions {
  recordPath: string;
  onOrphaned: () => void;
  exists?: (path: string) => boolean | Promise<boolean>;
  watchDirectory?: typeof watch;
  fallbackInitialMs?: number;
  fallbackMaxMs?: number;
}

export interface OrphanRecordWatcher {
  /** Begin watching for record deletion while no controller is attached. */
  start(): void;
  /** Pause watching while a controller is attached (0 Hz idle, 0 watchers). */
  stop(): void;
}

function defaultExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/**
 * Watches a detached terminal worker's record file only while no controller is attached.
 *
 * Uses a non-persistent `fs.watch` on the parent directory (0.000 Hz idle wakeups and instant
 * detection when `$PASEO_HOME` or the record file is removed), falling back to an unref'd
 * one-shot exponential backoff timer only if `fs.watch` fails to attach or errors.
 */
export function createOrphanRecordWatcher(
  options: OrphanRecordWatcherOptions,
): OrphanRecordWatcher {
  const exists = options.exists ?? defaultExists;
  const watchDir = options.watchDirectory ?? watch;
  const recordDir = dirname(options.recordPath);
  const recordName = basename(options.recordPath);
  const fallbackInitialMs = Math.max(50, options.fallbackInitialMs ?? DEFAULT_FALLBACK_INITIAL_MS);
  const fallbackMaxMs = Math.max(
    fallbackInitialMs,
    options.fallbackMaxMs ?? DEFAULT_FALLBACK_MAX_MS,
  );

  let active = false;
  let orphaned = false;
  let watcher: FSWatcher | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackDelayMs = fallbackInitialMs;

  const clearWatcher = (): void => {
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore close errors
      }
      watcher = null;
    }
  };

  const clearFallbackTimer = (): void => {
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const triggerOrphaned = (): void => {
    if (!active || orphaned) {
      return;
    }
    orphaned = true;
    stop();
    options.onOrphaned();
  };

  const checkOrphaned = (onStillPresent?: () => void): boolean => {
    if (!active || orphaned) {
      return orphaned;
    }
    const result = exists(options.recordPath);
    if (typeof result === "boolean") {
      if (!result) {
        triggerOrphaned();
        return true;
      }
      onStillPresent?.();
      return false;
    }
    void (async () => {
      const present = await result;
      if (!active || orphaned) {
        return;
      }
      if (!present) {
        triggerOrphaned();
      } else {
        onStillPresent?.();
      }
    })();
    return false;
  };

  const scheduleFallback = (): void => {
    if (!active || orphaned || fallbackTimer) {
      return;
    }
    const delay = fallbackDelayMs;
    fallbackDelayMs = Math.min(fallbackMaxMs, fallbackDelayMs * 2);
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (!active || orphaned) {
        return;
      }
      checkOrphaned(() => {
        scheduleFallback();
      });
    }, delay);
    fallbackTimer.unref?.();
  };

  const switchToFallback = (): void => {
    clearWatcher();
    if (!active || orphaned) {
      return;
    }
    checkOrphaned(() => {
      scheduleFallback();
    });
  };

  const start = (): void => {
    if (active || orphaned) {
      return;
    }
    active = true;
    fallbackDelayMs = fallbackInitialMs;
    if (checkOrphaned()) {
      return;
    }
    try {
      watcher = watchDir(recordDir, { persistent: false }, (_eventType, filename) => {
        if (!active || orphaned) {
          return;
        }
        const name = filename === null ? null : String(filename);
        if (name === null || name === recordName) {
          checkOrphaned();
        }
      });
      watcher.on("error", switchToFallback);
    } catch {
      scheduleFallback();
    }
  };

  const stop = (): void => {
    active = false;
    clearWatcher();
    clearFallbackTimer();
  };

  return { start, stop };
}

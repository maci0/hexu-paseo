import { type FSWatcher, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { Worker } from "node:worker_threads";
import type { Logger } from "pino";

const BUSY_TIMEOUT_MS = 5000;
const CHECKPOINT_INTERVAL_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
const DEGRADED_FAILURE_THRESHOLD = 5;
const STOP_TIMEOUT_MS = 2000;
const CHECKPOINTER_PRAGMAS = "PRAGMA synchronous = NORMAL; PRAGMA checkpoint_fullfsync = ON";

// Shared Int32Array layout (16 bytes):
// [0] SIGNAL_IDX: -1 = STOPPING, >= 0 = monotonic dirty write generation
// [1] STOPPED_IDX: 0 = running, 1 = worker closed connection and exiting
// [2] WATCH_ACTIVE_IDX: 1 = fs.watch active (park indefinitely when clean), 0 = fallback stat poll
// [3] CHECKPOINT_COUNT_IDX: monotonic count of executed checkpoint attempts
const SIGNAL_IDX = 0;
const STOPPED_IDX = 1;
const WATCH_ACTIVE_IDX = 2;
const CHECKPOINT_COUNT_IDX = 3;

const STOPPING = -1;
const STOPPED = 1;

type WorkerMessage =
  | {
      kind: "failed";
      error: string;
      consecutiveFailures: number;
      nextRetryMs: number;
      degraded: boolean;
      enteredDegraded: boolean;
    }
  | {
      kind: "recovered";
      previousFailures: number;
      wasDegraded: boolean;
    }
  | {
      kind: "fatal";
      error: string;
    };

/**
 * Runs in the worker. When the WAL is clean and OS file watching is active, it parks indefinitely
 * on `Atomics.wait` (0 Hz wakeups, 0 fullfsyncs) until write activity bumps `state[SIGNAL_IDX]` or
 * `stop` stores `STOPPING`. If OS watching is unavailable, it backs off up to `maxBackoffMs` and
 * skips `PRAGMA wal_checkpoint(PASSIVE)` whenever the `-wal` file stat signature is unchanged.
 * Transient checkpoint errors and partial checkpoints (blocked by a reader) retry with capped
 * backoff instead of exiting permanently, resetting backoff on recovery.
 */
const WORKER_SOURCE = `
const fs = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const state = new Int32Array(workerData.state);
const SIGNAL_IDX = ${SIGNAL_IDX};
const STOPPED_IDX = ${STOPPED_IDX};
const WATCH_ACTIVE_IDX = ${WATCH_ACTIVE_IDX};
const CHECKPOINT_COUNT_IDX = ${CHECKPOINT_COUNT_IDX};
const STOPPING = ${STOPPING};

function readWalSignature(walPath) {
  try {
    const st = fs.statSync(walPath);
    return st.ino + ":" + st.size + ":" + st.mtimeMs + ":" + st.ctimeMs;
  } catch {
    return "";
  }
}

function sleepInterruptible(ms) {
  const deadline = Date.now() + ms;
  while (true) {
    const cur = Atomics.load(state, SIGNAL_IDX);
    if (cur === STOPPING) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return true;
    const res = Atomics.wait(state, SIGNAL_IDX, cur, remaining);
    if (res === "timed-out") {
      return Atomics.load(state, SIGNAL_IDX) !== STOPPING;
    }
  }
}

let connection;
try {
  if (Atomics.load(state, SIGNAL_IDX) !== STOPPING) {
    connection = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(workerData.path, {
      timeout: workerData.busyTimeoutMs,
    });
    let pragmasApplied = false;
    let consecutiveFailures = 0;
    let degraded = false;
    let partialPending = false;
    let waitMs = workerData.intervalMs;
    let lastProcessedGen = 0;
    let lastCleanWalSig = null;

    while (true) {
      const currentGen = Atomics.load(state, SIGNAL_IDX);
      if (currentGen === STOPPING) break;

      const hasDirtyWork = currentGen !== lastProcessedGen;
      const needsWork = hasDirtyWork || consecutiveFailures > 0 || partialPending;

      if (!needsWork) {
        if (Atomics.load(state, WATCH_ACTIVE_IDX) === 1) {
          Atomics.wait(state, SIGNAL_IDX, lastProcessedGen);
          continue;
        }
        if (!sleepInterruptible(waitMs)) break;
        if (Atomics.load(state, SIGNAL_IDX) !== lastProcessedGen) {
          waitMs = workerData.intervalMs;
          continue;
        }
        const walSig = readWalSignature(workerData.walPath);
        if (lastCleanWalSig !== null && walSig === lastCleanWalSig) {
          waitMs = Math.min(workerData.maxBackoffMs, Math.max(workerData.intervalMs, waitMs * 2));
          continue;
        }
        waitMs = workerData.intervalMs;
      }

      const genBefore = Atomics.load(state, SIGNAL_IDX);
      if (genBefore === STOPPING) break;

      try {
        if (!pragmasApplied) {
          connection.exec(workerData.pragmas);
          pragmasApplied = true;
        }
        const result = connection.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
        Atomics.add(state, CHECKPOINT_COUNT_IDX, 1);
        lastProcessedGen = genBefore;

        const hasUncheckpointed =
          result != null &&
          (Number(result.busy) !== 0 ||
            (Number(result.log) > 0 && Number(result.checkpointed) < Number(result.log)));

        if (consecutiveFailures > 0) {
          const previousFailures = consecutiveFailures;
          const wasDegraded = degraded;
          consecutiveFailures = 0;
          degraded = false;
          waitMs = workerData.intervalMs;
          parentPort.postMessage({
            kind: "recovered",
            previousFailures,
            wasDegraded,
          });
        }

        if (hasUncheckpointed) {
          partialPending = true;
          const retryMs = waitMs;
          waitMs = Math.min(workerData.maxBackoffMs, Math.max(workerData.intervalMs, waitMs * 2));
          if (!sleepInterruptible(retryMs)) break;
        } else {
          partialPending = false;
          waitMs = workerData.intervalMs;
          lastCleanWalSig = readWalSignature(workerData.walPath);
        }
      } catch (error) {
        consecutiveFailures += 1;
        waitMs = Math.min(
          workerData.maxBackoffMs,
          workerData.intervalMs * 2 ** Math.min(consecutiveFailures, 20),
        );
        const enteredDegraded = !degraded && consecutiveFailures >= workerData.degradedThreshold;
        if (enteredDegraded) {
          degraded = true;
        }
        parentPort.postMessage({
          kind: "failed",
          error: String(error && error.message ? error.message : error),
          consecutiveFailures,
          nextRetryMs: waitMs,
          degraded,
          enteredDegraded,
        });
        if (!sleepInterruptible(waitMs)) break;
      }
    }
  }
} catch (error) {
  parentPort.postMessage({
    kind: "fatal",
    error: String(error && error.message ? error.message : error),
  });
} finally {
  try { connection && connection.close(); } catch {}
  Atomics.store(state, STOPPED_IDX, ${STOPPED});
  Atomics.notify(state, STOPPED_IDX);
}
`;

export interface WalCheckpointerInput {
  path: string;
  logger: Logger;
  onExit: () => void;
  intervalMs?: number;
  maxBackoffMs?: number;
  degradedThreshold?: number;
  busyTimeoutMs?: number;
}

/**
 * Copies committed WAL pages into the database file from a worker thread. A checkpoint syncs the
 * file to disk, which takes up to a hundred milliseconds; on the daemon thread it would stall the
 * event loop on whichever write crossed SQLite's auto-checkpoint threshold. A passive checkpoint
 * takes no lock a writer needs, so it runs alongside the daemon's writes. While idle with zero
 * writes, the worker parks indefinitely on `Atomics.wait` and wakes only when OS file notifications
 * on `<db>-wal` (or explicit `notifyWrite()` calls) arm a coalesced checkpoint window. While
 * degraded and retrying with backoff, `DaemonDatabase`'s `OFF_THREAD_AUTOCHECKPOINT_BACKSTOP_PAGES`
 * (10,000) bounds WAL growth without handing checkpoints permanently back to the daemon thread.
 */
export class WalCheckpointer {
  private readonly state = new Int32Array(new SharedArrayBuffer(16));
  private readonly worker: Worker;
  private readonly intervalMs: number;
  private watcher: FSWatcher | null = null;
  private dirtyTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  /** `onExit` runs when the worker ends before `stop`, so checkpoints have stopped. */
  constructor(input: WalCheckpointerInput) {
    const { logger } = input;
    const intervalMs = input.intervalMs ?? CHECKPOINT_INTERVAL_MS;
    const maxBackoffMs = Math.max(intervalMs, input.maxBackoffMs ?? MAX_BACKOFF_MS);
    const degradedThreshold = Math.max(1, input.degradedThreshold ?? DEGRADED_FAILURE_THRESHOLD);
    const walPath = `${input.path}-wal`;
    this.intervalMs = intervalMs;

    this.initWalWatcher(input.path);

    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        path: input.path,
        walPath,
        state: this.state.buffer,
        intervalMs,
        maxBackoffMs,
        degradedThreshold,
        busyTimeoutMs: input.busyTimeoutMs ?? BUSY_TIMEOUT_MS,
        pragmas: CHECKPOINTER_PRAGMAS,
      },
      // Node 22 prints an experimental warning when the worker loads node:sqlite; the daemon
      // already printed it once.
      stderr: true,
    });
    this.worker.stderr.resume();
    this.worker.on("message", (message: WorkerMessage) => {
      if (message.kind === "recovered") {
        logger.info(
          {
            previousFailures: message.previousFailures,
            wasDegraded: message.wasDegraded,
            degraded: false,
          },
          "Database WAL checkpointer recovered",
        );
        return;
      }
      if (message.kind === "fatal") {
        logger.warn({ error: message.error }, "Database WAL checkpoint failed");
        return;
      }
      const logFields = {
        error: message.error,
        consecutiveFailures: message.consecutiveFailures,
        nextRetryMs: message.nextRetryMs,
        degraded: message.degraded,
      };
      if (message.enteredDegraded) {
        logger.warn(logFields, "Database WAL checkpointer degraded; continuing with backoff");
      }
      if (!message.degraded || message.enteredDegraded) {
        logger.warn(logFields, "Database WAL checkpoint failed");
      } else {
        logger.info(logFields, "Database WAL checkpoint failed");
      }
    });
    this.worker.on("error", (error) => {
      logger.warn({ err: error }, "Database WAL checkpointer failed");
    });
    this.worker.on("exit", () => {
      this.cleanupTimersAndWatcher();
      if (!this.stopped) input.onExit();
    });
    this.worker.unref();

    // Schedule one initial coalesced checkpoint pass for writes that triggered checkpointer startup.
    this.armDirtyTimer();
  }

  /** Number of `PRAGMA wal_checkpoint(PASSIVE)` calls executed by the worker so far. */
  get checkpointCount(): number {
    return Atomics.load(this.state, CHECKPOINT_COUNT_IDX) >>> 0;
  }

  /** Signals that a database write occurred, arming a coalesced checkpoint pass if not armed. */
  notifyWrite(): void {
    this.armDirtyTimer();
  }

  private initWalWatcher(dbPath: string): void {
    if (!dbPath || dbPath === ":memory:") {
      Atomics.store(this.state, WATCH_ACTIVE_IDX, 0);
      return;
    }
    const dir = dirname(dbPath);
    const walFilename = `${basename(dbPath)}-wal`;
    try {
      const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
        if (this.stopped) return;
        if (filename === null || filename === walFilename) {
          this.armDirtyTimer();
        }
      });
      watcher.on("error", () => {
        if (this.watcher === watcher) {
          this.watcher = null;
        }
        try {
          watcher.close();
        } catch {
          // Ignore close errors after watcher failure.
        }
        Atomics.store(this.state, WATCH_ACTIVE_IDX, 0);
        this.wakeWorker();
      });
      this.watcher = watcher;
      Atomics.store(this.state, WATCH_ACTIVE_IDX, 1);
    } catch {
      Atomics.store(this.state, WATCH_ACTIVE_IDX, 0);
    }
  }

  private armDirtyTimer(): void {
    if (this.stopped || this.dirtyTimer) return;
    const timer = setTimeout(() => {
      this.dirtyTimer = null;
      this.wakeWorker();
    }, this.intervalMs);
    timer.unref();
    this.dirtyTimer = timer;
  }

  private wakeWorker(): void {
    if (this.stopped) return;
    let current = Atomics.load(this.state, SIGNAL_IDX);
    while (current !== STOPPING) {
      const next = (current + 1) & 0x3fffffff;
      if (Atomics.compareExchange(this.state, SIGNAL_IDX, current, next) === current) {
        Atomics.notify(this.state, SIGNAL_IDX);
        return;
      }
      current = Atomics.load(this.state, SIGNAL_IDX);
    }
  }

  private cleanupTimersAndWatcher(): void {
    if (this.dirtyTimer) {
      clearTimeout(this.dirtyTimer);
      this.dirtyTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore watcher close errors.
      }
      this.watcher = null;
    }
  }

  /**
   * Stops the worker, blocking until it has closed its connection, for at most two seconds. False
   * when it had not closed by then; it is terminated either way.
   */
  stop(): boolean {
    if (this.stopped) return true;
    this.stopped = true;
    this.cleanupTimersAndWatcher();
    Atomics.store(this.state, SIGNAL_IDX, STOPPING);
    Atomics.notify(this.state, SIGNAL_IDX);
    const closed = Atomics.wait(this.state, STOPPED_IDX, 0, STOP_TIMEOUT_MS) !== "timed-out";
    void this.worker.terminate();
    return closed;
  }
}

import { EventEmitter } from "node:events";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type {
  SupervisorLivenessGuardHandle,
  SupervisorLivenessProcess,
  SupervisorLossDetails,
} from "./daemon-worker.js";

type DaemonWorkerModule = typeof import("./daemon-worker.js");

class FakeWorkerProcess extends EventEmitter implements SupervisorLivenessProcess {
  ppid: number;
  connected: boolean;
  send: ((message: unknown) => boolean) | undefined;

  constructor(options: { ppid?: number; connected?: boolean; hasIpc?: boolean } = {}) {
    super();
    this.ppid = options.ppid ?? 9001;
    this.connected = options.connected ?? true;
    this.send = options.hasIpc === false ? undefined : () => true;
  }
}

describe("daemon-worker supervisor liveness guard (PWR-011)", () => {
  const previousNoAutostart = process.env.PASEO_DAEMON_WORKER_NO_AUTOSTART;
  let mod: DaemonWorkerModule;
  const activeHandles: SupervisorLivenessGuardHandle[] = [];

  beforeAll(async () => {
    process.env.PASEO_DAEMON_WORKER_NO_AUTOSTART = "1";
    mod = await import("./daemon-worker.js");
  });

  afterEach(() => {
    while (activeHandles.length > 0) {
      activeHandles.pop()?.dispose();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    if (previousNoAutostart === undefined) {
      delete process.env.PASEO_DAEMON_WORKER_NO_AUTOSTART;
    } else {
      process.env.PASEO_DAEMON_WORKER_NO_AUTOSTART = previousNoAutostart;
    }
  });

  test("computes aligned timeout budgets across idle, legacy, and test cadences", () => {
    expect(mod.DEFAULT_SUPERVISOR_HEARTBEAT_INTERVAL_MS).toBe(15_000);
    expect(mod.DEFAULT_SUPERVISOR_HEARTBEAT_TIMEOUT_MS).toBe(18_500);
    expect(mod.computeSupervisorHeartbeatTimeoutMs(15_000)).toBe(18_500);
    expect(mod.computeSupervisorHeartbeatTimeoutMs(1_000)).toBe(3_500);
    expect(mod.computeSupervisorHeartbeatTimeoutMs(100)).toBe(350);
  });

  test("performs 0 independent worker timer wakeups while receiving aligned 15 s supervisor heartbeats", () => {
    vi.useFakeTimers();
    const proc = new FakeWorkerProcess();
    const isPidAlive = vi.fn(() => true);
    const onSupervisorLoss = vi.fn();
    const onGracefulShutdown = vi.fn();

    const handle = mod.installSupervisorLivenessGuard({
      proc,
      isPidAlive,
      onGracefulShutdown,
      onSupervisorLoss,
    });
    activeHandles.push(handle);

    // Simulate 5 full minutes of healthy supervisor heartbeats every 15 s (20 heartbeats).
    // Before PWR-011, the worker's independent 1 Hz setInterval woke 300 times in 5 minutes.
    for (let beat = 0; beat < 20; beat += 1) {
      vi.advanceTimersByTime(15_000);
      proc.emit("message", { type: "paseo:supervisor-heartbeat", intervalMs: 15_000 });
    }

    // The one-shot watchdog was pushed forward on every heartbeat and never fired once.
    expect(isPidAlive).not.toHaveBeenCalled();
    expect(onSupervisorLoss).not.toHaveBeenCalled();
    expect(handle.getEffectiveTimeoutMs()).toBe(18_500);
  });

  test("exits immediately (<1 ms) on kernel IPC disconnect event with zero timer polling", () => {
    vi.useFakeTimers();
    const proc = new FakeWorkerProcess({ ppid: 5555 });
    const losses: SupervisorLossDetails[] = [];
    const isPidAlive = vi.fn(() => true);

    const handle = mod.installSupervisorLivenessGuard({
      proc,
      isPidAlive,
      onGracefulShutdown: vi.fn(),
      onSupervisorLoss: (details) => losses.push(details),
    });
    activeHandles.push(handle);

    vi.advanceTimersByTime(250);
    proc.connected = false;
    proc.emit("disconnect");

    expect(losses).toEqual([
      {
        reason: "ipc_disconnect_event",
        supervisorPid: 5555,
        currentParentPid: 5555,
        ipcConnected: false,
        heartbeatAgeMs: 250,
      },
    ]);

    // Subsequent timer advancement does not re-trigger loss or poll PID.
    vi.advanceTimersByTime(60_000);
    expect(losses).toHaveLength(1);
    expect(isPidAlive).not.toHaveBeenCalled();
  });

  test("preserves leaked-IPC-fd fallback detection for dead supervisor PID, parent change, and disconnected flag", () => {
    vi.useFakeTimers();

    // 1. Dead supervisor PID (e.g., leaked IPC fd on Windows/POSIX).
    const procDead = new FakeWorkerProcess({ ppid: 7001 });
    const deadLosses: SupervisorLossDetails[] = [];
    let alive = true;
    const isPidAlive = vi.fn(() => alive);

    activeHandles.push(
      mod.installSupervisorLivenessGuard({
        proc: procDead,
        isPidAlive,
        onGracefulShutdown: vi.fn(),
        onSupervisorLoss: (details) => deadLosses.push(details),
      }),
    );

    alive = false;
    vi.advanceTimersByTime(18_499);
    expect(deadLosses).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(deadLosses).toHaveLength(1);
    expect(deadLosses[0]?.reason).toBe("supervisor_pid_dead");

    // 2. Parent PID reparented without disconnect event.
    const procReparented = new FakeWorkerProcess({ ppid: 7002 });
    const reparentLosses: SupervisorLossDetails[] = [];
    activeHandles.push(
      mod.installSupervisorLivenessGuard({
        proc: procReparented,
        isPidAlive: () => true,
        onGracefulShutdown: vi.fn(),
        onSupervisorLoss: (details) => reparentLosses.push(details),
      }),
    );

    procReparented.ppid = 1;
    vi.advanceTimersByTime(18_500);
    expect(reparentLosses).toHaveLength(1);
    expect(reparentLosses[0]?.reason).toBe("supervisor_parent_pid_changed");

    // 3. process.connected flipped to false without disconnect event.
    const procDisconnected = new FakeWorkerProcess({ ppid: 7003 });
    const disconnectedLosses: SupervisorLossDetails[] = [];
    activeHandles.push(
      mod.installSupervisorLivenessGuard({
        proc: procDisconnected,
        isPidAlive: () => true,
        onGracefulShutdown: vi.fn(),
        onSupervisorLoss: (details) => disconnectedLosses.push(details),
      }),
    );

    procDisconnected.connected = false;
    vi.advanceTimersByTime(18_500);
    expect(disconnectedLosses).toHaveLength(1);
    expect(disconnectedLosses[0]?.reason).toBe("ipc_disconnected");
  });

  test("does not falsely exit while supervisor PID is still alive and avoids 1 Hz fallback polling", () => {
    vi.useFakeTimers();
    const proc = new FakeWorkerProcess({ ppid: 8001 });
    let alive = true;
    const isPidAlive = vi.fn(() => alive);
    const losses: SupervisorLossDetails[] = [];

    activeHandles.push(
      mod.installSupervisorLivenessGuard({
        proc,
        isPidAlive,
        onGracefulShutdown: vi.fn(),
        onSupervisorLoss: (details) => losses.push(details),
      }),
    );

    // 60 s with zero heartbeats while supervisor is paused/busy (PID alive):
    // must NOT exit, and checks only at 18.5 s intervals (3 checks vs 60 checks before).
    vi.advanceTimersByTime(60_000);
    expect(losses).toHaveLength(0);
    expect(isPidAlive).toHaveBeenCalledTimes(3);

    // Once the supervisor actually dies, the next fallback check catches it cleanly.
    alive = false;
    vi.advanceTimersByTime(18_500);
    expect(losses).toHaveLength(1);
    expect(losses[0]?.reason).toBe("supervisor_pid_dead");
  });

  test("preserves exact 3,500 ms timeout for legacy supervisors that omit intervalMs", () => {
    vi.useFakeTimers();
    const proc = new FakeWorkerProcess({ ppid: 8100 });
    let alive = true;
    const isPidAlive = vi.fn(() => alive);
    const losses: SupervisorLossDetails[] = [];

    const handle = mod.installSupervisorLivenessGuard({
      proc,
      isPidAlive,
      onGracefulShutdown: vi.fn(),
      onSupervisorLoss: (details) => losses.push(details),
    });
    activeHandles.push(handle);

    // Legacy supervisor sends 1 Hz heartbeats without intervalMs: 0 watchdog firings.
    for (let i = 0; i < 5; i += 1) {
      vi.advanceTimersByTime(1_000);
      proc.emit("message", { type: "paseo:supervisor-heartbeat" });
    }
    expect(handle.getEffectiveTimeoutMs()).toBe(3_500);
    expect(isPidAlive).not.toHaveBeenCalled();

    // Legacy supervisor dies without disconnect: detected at exactly 3,500 ms.
    alive = false;
    vi.advanceTimersByTime(3_499);
    expect(losses).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(losses).toHaveLength(1);
    expect(losses[0]?.reason).toBe("supervisor_pid_dead");
  });

  test("resets watchdog on non-heartbeat supervisor IPC messages and forwards graceful shutdown", () => {
    vi.useFakeTimers();
    const proc = new FakeWorkerProcess({ ppid: 8200 });
    const shutdowns: Array<{ reason: string; keepTerminals: boolean }> = [];
    const isPidAlive = vi.fn(() => false);
    const losses: SupervisorLossDetails[] = [];

    activeHandles.push(
      mod.installSupervisorLivenessGuard({
        proc,
        isPidAlive,
        onGracefulShutdown: (opts) => shutdowns.push(opts),
        onSupervisorLoss: (details) => losses.push(details),
      }),
    );

    vi.advanceTimersByTime(17_000);
    proc.emit("message", {
      type: "paseo:graceful-shutdown",
      reason: "daemon_restart",
      keepTerminals: true,
    });

    expect(shutdowns).toEqual([{ reason: "daemon_restart", keepTerminals: true }]);

    // Receiving graceful-shutdown reset the 18.5 s watchdog deadline (no spurious check at t=18.5 s).
    vi.advanceTimersByTime(10_000);
    expect(isPidAlive).not.toHaveBeenCalled();
    expect(losses).toHaveLength(0);
  });

  test("is a no-op with zero timers when running without a supervisor IPC channel", () => {
    vi.useFakeTimers();
    const proc = new FakeWorkerProcess({ hasIpc: false });
    const onSupervisorLoss = vi.fn();

    const handle = mod.installSupervisorLivenessGuard({
      proc,
      onGracefulShutdown: vi.fn(),
      onSupervisorLoss,
    });
    activeHandles.push(handle);

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(onSupervisorLoss).not.toHaveBeenCalled();
  });
});

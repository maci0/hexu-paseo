import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { isPlatform } from "../src/test-utils/platform.js";
import { runSupervisor, WORKER_HEARTBEAT_INTERVAL_MS } from "./supervisor.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const supervisorUrl = pathToFileURL(
  fileURLToPath(new URL("./supervisor.ts", import.meta.url)),
).href;
const daemonWorkerUrl = pathToFileURL(
  fileURLToPath(new URL("../src/server/daemon-worker.ts", import.meta.url)),
).href;

interface FakeChild extends EventEmitter {
  pid: number;
  connected: boolean;
  stdout: EventEmitter;
  stderr: EventEmitter;
  sent: unknown[];
  send: (message: unknown, callback?: (error: Error | null) => void) => boolean;
}

function createFakeChild(pid = 4242): FakeChild {
  const emitter = new EventEmitter() as FakeChild;
  emitter.pid = pid;
  emitter.connected = true;
  emitter.stdout = new EventEmitter();
  emitter.stderr = new EventEmitter();
  emitter.sent = [];
  emitter.send = (message, callback) => {
    emitter.sent.push(message);
    callback?.(null);
    return true;
  };
  return emitter;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

describe("supervisor coalesced heartbeats (PWR-011)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("reduces idle supervisor heartbeat cadence from 1 Hz to 15 s and advertises intervalMs", async () => {
    vi.useFakeTimers();
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "on").mockImplementation(() => process);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const fakeChild = createFakeChild();
    const controller = runSupervisor({
      name: "HeartbeatTest",
      startupMessage: "starting",
      resolveWorkerEntry: () => "/fake/worker.js",
      fork: (() => fakeChild) as unknown as typeof import("node:child_process").fork,
    });

    expect(WORKER_HEARTBEAT_INTERVAL_MS).toBe(15_000);

    // Zero heartbeats during a 14.9 s idle window (vs 14 heartbeats before PWR-011).
    vi.advanceTimersByTime(14_999);
    expect(fakeChild.sent).toHaveLength(0);

    // Exactly 1 heartbeat at 15 s carrying intervalMs so the worker aligns its watchdog.
    vi.advanceTimersByTime(1);
    expect(fakeChild.sent).toEqual([
      { type: "paseo:supervisor-heartbeat", intervalMs: WORKER_HEARTBEAT_INTERVAL_MS },
    ]);

    // Over a full 60 s idle window: 4 heartbeats (0.067 Hz) instead of 60 (1.0 Hz).
    vi.advanceTimersByTime(45_000);
    expect(fakeChild.sent).toHaveLength(4);

    // Clean up fake child and settle supervisor exit microtasks while exitSpy is active.
    controller.requestShutdown("test_done");
    fakeChild.emit("exit", 0, null);
    await flushMicrotasks();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  test("resets heartbeat timer on outbound IPC shutdown traffic and stops immediately on disconnect", async () => {
    vi.useFakeTimers();
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "on").mockImplementation(() => process);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const fakeChild = createFakeChild();
    const controller = runSupervisor({
      name: "ResetTest",
      startupMessage: "starting",
      resolveWorkerEntry: () => "/fake/worker.js",
      fork: (() => fakeChild) as unknown as typeof import("node:child_process").fork,
    });

    // Advance 14 s (1 s before the next heartbeat), then send graceful shutdown over IPC.
    vi.advanceTimersByTime(14_000);
    expect(fakeChild.sent).toHaveLength(0);

    controller.requestShutdown("user_stop");
    expect(fakeChild.sent).toEqual([
      { type: "paseo:graceful-shutdown", reason: "user_stop", keepTerminals: false },
    ]);

    // Outbound graceful-shutdown IPC reset the 15 s timer: 0 heartbeats fire over the next 9.9 s.
    vi.advanceTimersByTime(9_900);
    expect(fakeChild.sent).toHaveLength(1);

    // Once IPC disconnects, the heartbeat timer stops completely (0 future sends).
    fakeChild.connected = false;
    fakeChild.emit("disconnect");
    vi.advanceTimersByTime(60_000);
    expect(fakeChild.sent).toHaveLength(1);

    fakeChild.emit("exit", 0, null);
    await flushMicrotasks();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  test("stops heartbeats on worker exit and starts a fresh aligned timer on respawn", async () => {
    vi.useFakeTimers();
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "on").mockImplementation(() => process);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    const children = [createFakeChild(1001), createFakeChild(1002)];
    let spawnIndex = 0;

    runSupervisor({
      name: "RespawnTest",
      startupMessage: "starting",
      restartOnCrash: true,
      workerHeartbeatIntervalMs: 5_000,
      resolveWorkerEntry: () => "/fake/worker.js",
      fork: (() => children[spawnIndex++]!) as unknown as typeof import("node:child_process").fork,
    });

    const first = children[0]!;
    first.emit("message", { type: "paseo:ready", listen: "127.0.0.1:1234", serverId: "srv_1" });
    vi.advanceTimersByTime(4_000);
    expect(first.sent).toHaveLength(0);

    // Worker crashes; supervisor respawns second child after publication microtasks settle.
    first.emit("exit", 1, null);
    await flushMicrotasks();

    const second = children[1]!;
    expect(spawnIndex).toBe(2);

    vi.advanceTimersByTime(4_999);
    expect(first.sent).toHaveLength(0);
    expect(second.sent).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(first.sent).toHaveLength(0);
    expect(second.sent).toEqual([{ type: "paseo:supervisor-heartbeat", intervalMs: 5_000 }]);

    second.emit("message", { type: "paseo:ready", listen: "127.0.0.1:1235", serverId: "srv_2" });
    second.emit("disconnect");
    second.emit("exit", 0, null);
    await flushMicrotasks();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  test.skipIf(isPlatform("win32"))(
    "real worker detects supervisor SIGKILL immediately via IPC EOF despite 15 s idle heartbeat cadence",
    async () => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-pwr011-kill-"));
      const workerPath = path.join(home, "worker.mjs");
      const runnerPath = path.join(home, "runner.mjs");
      const workerLogPath = path.join(home, "worker-loss.json");

      await writeFile(
        workerPath,
        `
          import { writeFileSync } from "node:fs";
          process.env.PASEO_DAEMON_WORKER_NO_AUTOSTART = "1";
          const { installSupervisorLivenessGuard } = await import(${JSON.stringify(daemonWorkerUrl)});
          let heartbeatsSeen = 0;
          process.on("message", (msg) => {
            if (msg?.type === "paseo:supervisor-heartbeat") heartbeatsSeen += 1;
          });
          installSupervisorLivenessGuard({
            onGracefulShutdown: () => process.exit(0),
            onSupervisorLoss: (details) => {
              writeFileSync(
                ${JSON.stringify(workerLogPath)},
                JSON.stringify({ ...details, exitedAt: Date.now(), heartbeatsSeen }),
              );
              process.exit(0);
            },
          });
          process.send?.({ type: "paseo:ready", listen: "127.0.0.1:0", serverId: "srv_kill" });
          process.stdout.write("WORKER_READY\\n");
          const keepAlive = setInterval(() => {}, 60_000);
          keepAlive.ref();
        `,
      );
      await writeFile(
        runnerPath,
        `
          import { runSupervisor } from ${JSON.stringify(supervisorUrl)};
          runSupervisor({
            name: "KillProbe",
            startupMessage: "starting",
            resolveWorkerEntry: () => ${JSON.stringify(workerPath)},
            workerArgs: [],
            workerExecArgv: ["--import", "tsx"],
          });
        `,
      );

      const supervisorProc = spawn(process.execPath, ["--import", "tsx", runnerPath], {
        cwd: repoRoot,
        env: { ...process.env, HOME: home, PASEO_HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            supervisorProc.kill("SIGKILL");
            reject(new Error(`Timed out waiting for worker ready: ${stdout}`));
          }, 10_000);
          supervisorProc.stdout.on("data", (chunk) => {
            stdout += String(chunk);
            if (stdout.includes("WORKER_READY")) {
              clearTimeout(timer);
              resolve();
            }
          });
          supervisorProc.once("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`Supervisor exited early (${code}): ${stdout}`));
          });
        });

        // Stay idle for 1.5 s — under the 15 s cadence, 0 heartbeats should fire (vs 1-2 before).
        await new Promise((resolve) => setTimeout(resolve, 1_500));

        const killedAt = Date.now();
        supervisorProc.kill("SIGKILL");

        // Worker must detect supervisor SIGKILL via kernel IPC EOF well under 2 s (typically <50 ms).
        let lossRecord: { reason: string; exitedAt: number; heartbeatsSeen: number } | null = null;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const raw = await readFile(workerLogPath, "utf8").catch(() => null);
          if (raw) {
            lossRecord = JSON.parse(raw) as {
              reason: string;
              exitedAt: number;
              heartbeatsSeen: number;
            };
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }

        expect(lossRecord).not.toBeNull();
        expect(lossRecord?.reason).toBe("ipc_disconnect_event");
        expect(lossRecord?.heartbeatsSeen).toBe(0);
        expect((lossRecord?.exitedAt ?? Infinity) - killedAt).toBeLessThan(2_000);
      } finally {
        if (supervisorProc.exitCode === null && supervisorProc.signalCode === null) {
          supervisorProc.kill("SIGKILL");
        }
        await rm(home, { recursive: true, force: true });
      }
    },
    15_000,
  );
});

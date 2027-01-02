import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, test } from "vitest";
import { createStopCommandRunner, type StopCommandDeps } from "./stop.js";

// The daemon the gate is checked against: a connection whose server_info may or may not
// advertise terminalsSurviveRestart, and that records any shutdown it is asked for.
function createFakeDaemon(
  features: { terminalsSurviveRestart?: boolean; agentsSurviveRestart?: boolean } = {},
  workerPid = 0,
) {
  const shutdownRequests: Array<{ keepTerminals?: boolean; keepAgents?: boolean }> = [];
  const deps: StopCommandDeps = {
    connectToDaemon: async () => ({
      hostFeatures: () => features,
      getLastServerInfoMessage: () => ({
        status: "server_info",
        serverId: "fake-daemon",
        version: "0.11.0",
        features,
      }),
      getDaemonStatus: async () => ({
        requestId: "fake-request",
        serverId: "fake-daemon",
        pid: workerPid,
        nodePath: process.execPath,
        listen: null,
        providers: [],
      }),
      shutdownServer: async (options) => {
        shutdownRequests.push({
          keepTerminals: options?.keepTerminals,
          ...(options?.keepAgents !== undefined ? { keepAgents: options.keepAgents } : {}),
        });
        return { status: "shutdown_requested", clientId: "fake-client", requestId: "fake-request" };
      },
      close: async () => undefined,
    }),
  };
  return { deps, shutdownRequests };
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function stop(options: Record<string, unknown>, deps: StopCommandDeps) {
  return createStopCommandRunner(deps)(options as never, new Command("stop"));
}

// A home whose lock names a live stand-in supervisor, so the local stop path runs for real.
function homeWithRunningSupervisor(): { home: string; supervisor: ChildProcess } {
  const home = mkdtempSync(path.join(tmpdir(), "paseo-stop-keep-"));
  const supervisor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], {
    stdio: "ignore",
  });
  writeFileSync(
    path.join(home, "paseo.pid"),
    JSON.stringify({
      pid: supervisor.pid,
      startedAt: new Date().toISOString(),
      hostname: hostname(),
      uid: process.getuid?.() ?? 0,
      listen: "127.0.0.1:1",
    }),
  );
  cleanups.push(() => {
    supervisor.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  });
  return { home, supervisor };
}

describe("daemon stop --keep-terminals", () => {
  test("refuses an endpoint daemon that does not advertise terminalsSurviveRestart", async () => {
    const daemon = createFakeDaemon();
    await expect(
      stop(
        { daemonTarget: { kind: "endpoint", host: "127.0.0.1:7777" }, keepTerminals: true },
        daemon.deps,
      ),
    ).rejects.toMatchObject({ code: "TERMINALS_KEEP_UNSUPPORTED" });
    expect(daemon.shutdownRequests).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "refuses a local daemon without the capability and never signals its supervisor",
    async () => {
      const daemon = createFakeDaemon();
      const { home, supervisor } = homeWithRunningSupervisor();
      await expect(
        stop({ daemonTarget: { kind: "instance", home }, keepTerminals: true }, daemon.deps),
      ).rejects.toMatchObject({ code: "TERMINALS_KEEP_UNSUPPORTED" });
      expect(daemon.shutdownRequests).toEqual([]);
      expect(supervisor.exitCode).toBeNull();
      expect(supervisor.signalCode).toBeNull();
    },
  );

  test("asks a capable daemon to keep its terminals", async () => {
    const daemon = createFakeDaemon({ terminalsSurviveRestart: true });
    await stop(
      { daemonTarget: { kind: "endpoint", host: "127.0.0.1:7777" }, keepTerminals: true },
      daemon.deps,
    );
    expect(daemon.shutdownRequests).toEqual([{ keepTerminals: true, keepAgents: false }]);
  });

  test("rejects --force with --keep-terminals before contacting the daemon", async () => {
    const daemon = createFakeDaemon({ terminalsSurviveRestart: true });
    const { home } = homeWithRunningSupervisor();
    await expect(
      stop(
        { daemonTarget: { kind: "instance", home }, keepTerminals: true, force: true },
        daemon.deps,
      ),
    ).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    expect(daemon.shutdownRequests).toEqual([]);
  });
});

describe("daemon stop --keep-agents", () => {
  test("refuses a daemon that does not advertise agentsSurviveRestart", async () => {
    const daemon = createFakeDaemon({ terminalsSurviveRestart: true });
    await expect(
      stop(
        {
          daemonTarget: { kind: "endpoint", host: "127.0.0.1:7777" },
          keepTerminals: true,
          keepAgents: true,
        },
        daemon.deps,
      ),
    ).rejects.toMatchObject({ code: "AGENTS_KEEP_UNSUPPORTED" });
    expect(daemon.shutdownRequests).toEqual([]);
  });

  test("asks a capable daemon to keep both terminals and agents", async () => {
    const daemon = createFakeDaemon({
      terminalsSurviveRestart: true,
      agentsSurviveRestart: true,
    });
    await stop(
      {
        daemonTarget: { kind: "endpoint", host: "127.0.0.1:7777" },
        keepTerminals: true,
        keepAgents: true,
      },
      daemon.deps,
    );
    expect(daemon.shutdownRequests).toEqual([{ keepTerminals: true, keepAgents: true }]);
  });

  test.skipIf(process.platform === "win32")(
    "ends only a worker that does not stop, before an older supervisor kills its process tree",
    async () => {
      const { home, supervisor } = homeWithRunningSupervisor();
      const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], {
        stdio: "ignore",
      });
      cleanups.push(() => worker.kill("SIGKILL"));
      const workerEnd = new Promise((resolve) => {
        worker.once("exit", (_code, signal) => {
          supervisor.kill("SIGKILL");
          resolve(signal);
        });
      });
      const daemon = createFakeDaemon(
        { terminalsSurviveRestart: true, agentsSurviveRestart: true },
        worker.pid,
      );
      const result = await stop(
        {
          daemonTarget: { kind: "instance", home },
          keepTerminals: true,
          keepAgents: true,
          timeout: "9.5",
        },
        daemon.deps,
      );
      expect(result.data).toMatchObject({ action: "stopped", pid: supervisor.pid });
      expect(await workerEnd).toBe("SIGKILL");
    },
    15_000,
  );

  test("rejects --force with --keep-agents before contacting the daemon", async () => {
    const daemon = createFakeDaemon({ agentsSurviveRestart: true });
    const { home } = homeWithRunningSupervisor();
    await expect(
      stop(
        { daemonTarget: { kind: "instance", home }, keepAgents: true, force: true },
        daemon.deps,
      ),
    ).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    expect(daemon.shutdownRequests).toEqual([]);
  });
});

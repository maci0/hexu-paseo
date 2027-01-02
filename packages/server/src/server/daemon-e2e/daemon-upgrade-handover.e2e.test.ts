import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test, vi } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import {
  readDaemonInstance,
  stopDaemonInstance,
} from "../daemon-instance.js";
import { terminateAgentProcesses } from "../agent/agent-process/leftover-processes.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { resolveNativeWorkerBinary } from "../../../scripts/native-worker-resolution.js";

const SERVER_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SUPERVISOR_SCRIPT = fileURLToPath(
  new URL("../../../scripts/supervisor.ts", import.meta.url),
);
const WORKER_ENTRY = fileURLToPath(new URL("../daemon-worker.ts", import.meta.url));
const SCRIPTED_CLI_DIR = fileURLToPath(new URL("../test-utils/scripted-cli", import.meta.url));

const eventually = (check: () => Promise<void>) =>
  vi.waitFor(check, { timeout: 60_000, interval: 50 });

async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * End-to-end zero-interruption daemon upgrade handover verification using a real supervisor +
 * daemon-worker pair on an isolated PASEO_HOME and random loopback port.
 *
 * Proves both:
 * 1. Worker hot-reload across an `opt/hexu/current` release flip (`restartServer`), where
 *    the supervisor stays alive, spawns the NEW release's worker, and active mid-turn agents
 *    (ACP + Plugin) keep their exact PIDs and finish with zero dropped events.
 * 2. Full supervisor + worker handover (`stopDaemonInstance({ keepTerminals: true, keepAgents: true })`
 *    followed by starting a new supervisor), where BOTH supervisor and worker PIDs update while
 *    active mid-turn agents still survive untouched and finish cleanly.
 */
describe.runIf(process.platform !== "win32")("zero-interruption daemon upgrade handover", () => {
  let root: string | null = null;
  let supervisor: ChildProcess | null = null;
  let client: DaemonClient | null = null;

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    if (supervisor && supervisor.exitCode === null && supervisor.signalCode === null) {
      supervisor.kill("SIGTERM");
      await Promise.race([
        once(supervisor, "exit"),
        new Promise((r) => setTimeout(r, 5_000)),
      ]);
      if (supervisor.exitCode === null && supervisor.signalCode === null) {
        supervisor.kill("SIGKILL");
      }
    }
    if (root) {
      await terminateAgentProcesses(path.join(root, ".paseo")).catch(() => undefined);
      await removeTempDir(root).catch(() => undefined);
    }
  }, 60_000);

  test(
    "hands over active mid-turn agents across worker hot-reload and supervisor replacement",
    { timeout: 180_000 },
    async () => {
      root = await createTempDir("paseo-upgrade-handover-", { cleanup: "manual" });
      const paseoHome = path.join(root, ".paseo");
      const workDir = path.join(root, "work");
      const acpCwd = path.join(workDir, "acp-agent");
      const pluginCwd = path.join(workDir, "plugin-agent");
      await Promise.all([
        mkdir(paseoHome, { recursive: true }),
        mkdir(acpCwd, { recursive: true }),
        mkdir(pluginCwd, { recursive: true }),
      ]);

      const port = await findFreePort();
      const acpCli = path.join(SCRIPTED_CLI_DIR, "acp.mjs");
      const pluginDir = path.join(SCRIPTED_CLI_DIR, "plugin");

      // Isolated config.json on random port with scripted ACP + scripted Plugin providers.
      await writeFile(
        path.join(paseoHome, "config.json"),
        JSON.stringify(
          {
            daemon: {
              listen: `127.0.0.1:${port}`,
              relay: { enabled: false },
              mcp: { enabled: true, injectIntoAgents: false },
            },
            pluginsEnabled: true,
            plugins: {
              "scripted-plugin": {
                source: "directory",
                path: pluginDir,
                enabled: true,
              },
            },
            agents: {
              providers: {
                "scripted-acp": {
                  extends: "acp",
                  label: "Scripted ACP",
                  command: [process.execPath, acpCli],
                },
                "scripted-plugin": {
                  command: [process.execPath, acpCli],
                },
              },
            },
          },
          null,
          2,
        ),
      );

      // Build an opt/hexu release layout with v1 and v2 workers + `current` symlink.
      const optDir = path.join(root, "opt", "hexu");
      const rel1 = path.join(optDir, "paseo-0.23.0-v1");
      const rel2 = path.join(optDir, "paseo-0.23.0-v2");
      mkdirSync(rel1, { recursive: true });
      mkdirSync(rel2, { recursive: true });

      const buildTagFile = path.join(root, "active-worker-tag.txt");
      const makeWorkerWrapper = (dir: string, tag: string) => {
        const scriptPath = path.join(dir, "paseo-worker");
        writeFileSync(
          scriptPath,
          `#!/bin/sh
printf '%s\\n' ${JSON.stringify(tag)} > ${JSON.stringify(buildTagFile)}
exec ${JSON.stringify(process.execPath)} --conditions=source --import tsx ${JSON.stringify(WORKER_ENTRY)} "$@"
`,
        );
        chmodSync(scriptPath, 0o755);
      };
      makeWorkerWrapper(rel1, "0.23.0-handover-v1");
      makeWorkerWrapper(rel2, "0.23.0-handover-v2");
      writeFileSync(path.join(rel1, "paseo-daemon"), "");
      writeFileSync(path.join(rel2, "paseo-daemon"), "");

      const currentLink = path.join(optDir, "current");
      symlinkSync("paseo-0.23.0-v1", currentLink);

      // Harness supervisor script that uses the real `runSupervisor` + `resolveNativeWorkerBinary`.
      const supervisorRunner = path.join(root, "run-supervisor.mjs");
      const pidLockModule = fileURLToPath(new URL("../pid-lock.ts", import.meta.url));
      const leftoverModule = fileURLToPath(
        new URL("../agent/agent-process/leftover-processes.ts", import.meta.url),
      );
      const nativeResModule = fileURLToPath(
        new URL("../../../scripts/native-worker-resolution.ts", import.meta.url),
      );

      writeFileSync(
        supervisorRunner,
        `
import { acquirePidLock, releasePidLock, startPidLockHeartbeat, updatePidLock } from ${JSON.stringify(pidLockModule)};
import { terminateAgentProcesses } from ${JSON.stringify(leftoverModule)};
import { resolveNativeWorkerBinary } from ${JSON.stringify(nativeResModule)};
import { runSupervisor } from ${JSON.stringify(SUPERVISOR_SCRIPT)};

const paseoHome = process.env.PASEO_HOME;
const fakeDaemonExe = process.env.FAKE_DAEMON_EXE;
await acquirePidLock(paseoHome, null, { ownerPid: process.pid });
const stopHeartbeat = startPidLockHeartbeat(paseoHome, { ownerPid: process.pid });
const release = async () => {
  stopHeartbeat();
  await releasePidLock(paseoHome, { ownerPid: process.pid });
};

runSupervisor({
  name: "HandoverE2ESupervisor",
  startupMessage: "starting",
  restartOnCrash: true,
  resolveWorkerEntry: () => resolveNativeWorkerBinary({ execPath: fakeDaemonExe, env: {} }),
  resolveWorkerSpawnSpec: (workerEntry) => ({ command: workerEntry, args: [], env: process.env }),
  onWorkerReady: async ({ listen, serverId, ownerEndpoint }) => {
    await updatePidLock(
      paseoHome,
      { listen, serverId, ...(ownerEndpoint ? { ownerEndpoint } : {}) },
      { ownerPid: process.pid },
    );
  },
  onWorkerExit: () =>
    updatePidLock(paseoHome, { listen: null, serverId: null, ownerEndpoint: undefined }, { ownerPid: process.pid }),
  onSupervisorExit: release,
  cleanupAgents: async () => {
    await terminateAgentProcesses(paseoHome);
  },
});
`,
      );

      const cleanEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("PASEO_")),
      );

      const startSupervisor = async (fakeDaemonExe: string) => {
        let output = "";
        const proc = spawn(
          process.execPath,
          ["--conditions=source", "--import", "tsx", supervisorRunner],
          {
            cwd: SERVER_ROOT,
            env: {
              ...cleanEnv,
              HOME: root!,
              PASEO_HOME: paseoHome,
              FAKE_DAEMON_EXE: fakeDaemonExe,
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        proc.stdout?.on("data", (chunk) => {
          output += String(chunk);
        });
        proc.stderr?.on("data", (chunk) => {
          output += String(chunk);
        });
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          if (proc.exitCode !== null || proc.signalCode !== null) {
            throw new Error(
              `Supervisor exited early (${proc.signalCode ?? proc.exitCode}):\n${output}`,
            );
          }
          const inst = await readDaemonInstance(paseoHome);
          if (inst && inst.pid === proc.pid && inst.listen) {
            return { proc, ready: inst };
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`Supervisor PID ${proc.pid} did not become ready within 60s:\n${output}`);
      };

      const connectClient = async () => {
        const c = new DaemonClient({
          url: `ws://127.0.0.1:${port}/ws`,
          appVersion: "0.23.0",
        });
        await c.connect();
        await c.fetchAgents({ subscribe: {} });
        return c;
      };

      const timelineOf = async (c: DaemonClient, agentId: string): Promise<string[]> => {
        const { entries } = await c.fetchAgentTimeline(agentId, { limit: 100 });
        return entries.flatMap(({ item }) => {
          if (item.type === "assistant_message") return item.text.trim().split("\n");
          if (item.type === "tool_call") return [`tool ${item.status}`];
          return item.type === "user_message" ? ["prompt"] : [];
        });
      };

      const pidsOf = async (cwd: string): Promise<number[]> => {
        const text = (await readFile(path.join(cwd, "prompts.jsonl"), "utf8")).trim();
        return text.split("\n").map((line) => (JSON.parse(line) as { pid: number }).pid);
      };

      // --- Boot supervisor v1 + worker v1 ---
      const launched1 = await startSupervisor(path.join(rel1, "paseo-daemon"));
      supervisor = launched1.proc;
      const supervisorPid1 = launched1.ready.pid;
      client = await connectClient();

      // Verify capability advertisement and initial build tag v1.
      expect(client.hostFeatures()?.agentsSurviveRestart).toBe(true);
      expect(client.hostFeatures()?.terminalsSurviveRestart).toBe(true);
      expect(readFileSync(buildTagFile, "utf8").trim()).toBe("0.23.0-handover-v1");
      const workerPid1 = (await client.getDaemonStatus()).pid;

      // Create two active mid-turn agents: one scripted-acp and one scripted-plugin.
      const acpAgent = await client.createAgent({ provider: "scripted-acp", cwd: acpCwd });
      const pluginAgent = await client.createAgent({
        provider: "scripted-plugin",
        cwd: pluginCwd,
      });

      const turn1Script = JSON.stringify([
        ["say", "before handover"],
        ["tool", "build", "release-mid"],
        ["say", "during handover"],
        ["wait", "release-after"],
        ["say", "after handover"],
      ]);
      await Promise.all([
        client.sendMessage(acpAgent.id, turn1Script),
        client.sendMessage(pluginAgent.id, turn1Script),
      ]);

      await eventually(async () => {
        expect(await timelineOf(client!, acpAgent.id)).toContain("tool running");
        expect(await timelineOf(client!, pluginAgent.id)).toContain("tool running");
      });

      const [acpPidBefore] = await pidsOf(acpCwd);
      const [pluginPidBefore] = await pidsOf(pluginCwd);
      expect(isPidAlive(acpPidBefore!)).toBe(true);
      expect(isPidAlive(pluginPidBefore!)).toBe(true);

      // --- Phase 1: Atomic binary swap (`current -> paseo-0.23.0-v2`) + worker hot-reload ---
      unlinkSync(currentLink);
      symlinkSync("paseo-0.23.0-v2", currentLink);
      expect(
        resolveNativeWorkerBinary({ execPath: path.join(rel1, "paseo-daemon"), env: {} }),
      ).toContain("paseo-0.23.0-v2");

      // Request graceful worker restart (same RPC as `paseo daemon restart` and `tp reload`).
      await client.restartServer("upgrade_handover").catch(() => undefined);
      await client.close();
      client = null;

      // Release tool work while the worker is restarting to prove agents keep running autonomously.
      await Promise.all([
        writeFile(path.join(acpCwd, "release-mid"), ""),
        writeFile(path.join(pluginCwd, "release-mid"), ""),
      ]);

      // Wait for worker v2 to come up under the SAME supervisor.
      let workerPid2 = workerPid1;
      await eventually(async () => {
        const c = await connectClient();
        try {
          const st = await c.getDaemonStatus();
          expect(st.pid).not.toBe(workerPid1);
          workerPid2 = st.pid;
        } finally {
          await c.close();
        }
      });

      const instanceAfterReload = await readDaemonInstance(paseoHome);
      expect(instanceAfterReload?.pid).toBe(supervisorPid1);
      expect(workerPid2).not.toBe(workerPid1);
      expect(readFileSync(buildTagFile, "utf8").trim()).toBe("0.23.0-handover-v2");

      // Reconnect client and verify BOTH agents survived with untouched PIDs and zero dropped events.
      client = await connectClient();
      expect(isPidAlive(acpPidBefore!)).toBe(true);
      expect(isPidAlive(pluginPidBefore!)).toBe(true);

      const expectedMid = [
        "prompt",
        "before handover",
        "tool completed",
        "during handover",
      ];
      await eventually(async () => {
        expect(await timelineOf(client!, acpAgent.id)).toEqual(expectedMid);
        expect(await timelineOf(client!, pluginAgent.id)).toEqual(expectedMid);
      });
      expect((await client.fetchAgent(acpAgent.id))?.agent.status).toBe("running");
      expect((await client.fetchAgent(pluginAgent.id))?.agent.status).toBe("running");

      // Release after-handover gate and verify both turns finish cleanly on the SAME agent PIDs.
      await Promise.all([
        writeFile(path.join(acpCwd, "release-after"), ""),
        writeFile(path.join(pluginCwd, "release-after"), ""),
      ]);
      await eventually(async () => {
        expect((await client!.fetchAgent(acpAgent.id))?.agent.status).toBe("idle");
        expect((await client!.fetchAgent(pluginAgent.id))?.agent.status).toBe("idle");
      });
      expect(await timelineOf(client, acpAgent.id)).toEqual([...expectedMid, "after handover"]);
      expect(await timelineOf(client, pluginAgent.id)).toEqual([...expectedMid, "after handover"]);

      // --- Phase 2: Full supervisor + worker handover (`stop --keep-terminals --keep-agents`) ---
      const turn2Script = JSON.stringify([
        ["say", "before supervisor swap"],
        ["wait", "release-sup-swap"],
        ["say", "after supervisor swap"],
      ]);
      await client.sendMessage(acpAgent.id, turn2Script);
      await eventually(async () => {
        expect(await timelineOf(client!, acpAgent.id)).toContain("before supervisor swap");
      });

      const stopClient = client;
      client = null;
      const stopRes = await stopDaemonInstance(paseoHome, {
        keepTerminals: true,
        keepAgents: true,
        timeoutMs: 30_000,
        requestShutdown: async () => {
          await stopClient.shutdownServer({ keepTerminals: true, keepAgents: true });
          await stopClient.close();
        },
      });
      expect(stopRes.action).toBe("stopped");
      expect(stopRes.pid).toBe(supervisorPid1);

      // Old supervisor is gone, yet the active mid-turn agent process is STILL alive!
      expect(isPidAlive(supervisorPid1)).toBe(false);
      expect(isPidAlive(acpPidBefore!)).toBe(true);

      // Start the replacement v2 supervisor.
      const launched2 = await startSupervisor(path.join(rel2, "paseo-daemon"));
      supervisor = launched2.proc;
      expect(launched2.ready.pid).not.toBe(supervisorPid1);

      client = await connectClient();
      const workerPid3 = (await client.getDaemonStatus()).pid;
      expect(workerPid3).not.toBe(workerPid2);
      expect(isPidAlive(acpPidBefore!)).toBe(true);

      await writeFile(path.join(acpCwd, "release-sup-swap"), "");
      await eventually(async () => {
        expect((await client!.fetchAgent(acpAgent.id))?.agent.status).toBe("idle");
      });
      expect(await timelineOf(client, acpAgent.id)).toContain("after supervisor swap");

      // Both turns across BOTH handovers ran in the EXACT SAME single agent process PID!
      const allAcpPids = await pidsOf(acpCwd);
      expect(allAcpPids).toHaveLength(2);
      expect(new Set(allAcpPids).size).toBe(1);
      expect(allAcpPids[0]).toBe(acpPidBefore);
    },
  );
});

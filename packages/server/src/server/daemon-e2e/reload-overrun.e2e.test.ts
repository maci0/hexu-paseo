import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { createIsolatedTestDaemonEnv } from "../../test-utils/isolated-daemon-env.mjs";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { terminateAgentProcesses } from "../agent/agent-process/leftover-processes.js";
import { DaemonClient } from "../test-utils/daemon-client.js";

const SERVER_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CLI_ENTRY = fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url));
const ACP_CLI = fileURLToPath(new URL("../test-utils/scripted-cli/acp.mjs", import.meta.url));
const SOURCE_ARGS = ["--conditions=source", "--import", "tsx"];
/** Preloaded into the daemon, it keeps the last step of a worker's stop from ever ending. */
const HTTP_NEVER_CLOSES = `data:text/javascript,${encodeURIComponent(
  'import { Server } from "node:http"; Server.prototype.close = function () { return this; };',
)}`;

const SUPERVISORS = {
  current: fileURLToPath(new URL("../../../scripts/supervisor-entrypoint.ts", import.meta.url)),
  /** Kills the worker's whole process tree 10 s after asking it to stop. */
  "v1.0.13": fileURLToPath(new URL("../test-utils/tree-killing-supervisor.ts", import.meta.url)),
};

interface Scenario {
  supervisor: keyof typeof SUPERVISORS;
  /** `overruns`: its stop never ends. `hangs`: the whole process stops responding. */
  worker: "overruns" | "hangs";
  via: "rpc" | "cli";
}

const SCENARIOS: Scenario[] = [
  { supervisor: "current", worker: "hangs", via: "rpc" },
  { supervisor: "v1.0.13", worker: "overruns", via: "rpc" },
  { supervisor: "v1.0.13", worker: "hangs", via: "cli" },
];

const eventually = (check: () => Promise<void>) =>
  vi.waitFor(check, { timeout: 60_000, interval: 50 });

test.skipIf(process.platform === "win32").for(SCENARIOS)(
  "an agent goes on with its turn when the worker $worker ($supervisor supervisor, $via)",
  { timeout: 300_000 },
  async ({ supervisor, worker, via }) => {
    const root = await createTempDir("paseo-reload-overrun-", { cleanup: "manual" });
    const home = path.join(root, ".paseo");
    const cwd = path.join(root, "work");
    await Promise.all([mkdir(home), mkdir(cwd)]);
    const port = await freePort();
    await writeFile(
      path.join(home, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: { relay: { enabled: false }, mcp: { enabled: true, injectIntoAgents: false } },
        agents: {
          providers: {
            scripted: { extends: "acp", label: "Scripted", command: [process.execPath, ACP_CLI] },
          },
        },
      }),
    );
    const env = {
      ...createIsolatedTestDaemonEnv(
        Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
        ),
        root,
      ),
      PASEO_HOME: home,
      PASEO_LISTEN: `127.0.0.1:${port}`,
      PASEO_NODE_INSPECT: "0",
      PASEO_DICTATION_ENABLED: "0",
      PASEO_VOICE_MODE_ENABLED: "0",
      ...(worker === "overruns" ? { NODE_OPTIONS: `--import=${HTTP_NEVER_CLOSES}` } : {}),
    };
    let hungPid: number | null = null;
    const daemon = spawn(process.execPath, [...SOURCE_ARGS, SUPERVISORS[supervisor], "--dev"], {
      cwd: SERVER_ROOT,
      env,
      stdio: "ignore",
    });
    onTestFinished(async () => {
      if (hungPid !== null) signal(hungPid, "SIGCONT");
      await end(daemon);
      await terminateAgentProcesses(home);
      await removeTempDir(root);
    });

    let client = await connect(port);
    const agent = await client.createAgent({ provider: "scripted", cwd });
    await client.sendMessage(
      agent.id,
      JSON.stringify([
        ["wait", "reloaded"],
        ["say", "done"],
      ]),
    );
    const prompted = async () =>
      (await readFile(path.join(cwd, "prompts.jsonl"), "utf8")).trim().split("\n");
    await eventually(async () => expect(await prompted()).toHaveLength(1));
    const workerPid = (await client.getDaemonStatus()).pid;

    const restart =
      via === "rpc"
        ? client.restartServer("test").catch(() => undefined)
        : once(
            spawn(
              process.execPath,
              [...SOURCE_ARGS, CLI_ENTRY, "daemon", "restart", "--home", home, "--timeout", "90"],
              { cwd: SERVER_ROOT, env, stdio: "ignore" },
            ),
            "exit",
          ).then(([code]) => expect(code).toBe(0));
    if (worker === "hangs") {
      await eventually(async () =>
        expect(await readFile(path.join(home, "daemon.log"), "utf8")).toContain(
          '"msg":"Lifecycle intent dispatched"',
        ),
      );
      hungPid = workerPid;
      signal(hungPid, "SIGSTOP");
    }
    await restart;
    await client.close();
    await eventually(async () => expect(isRunning(workerPid)).toBe(false));

    // The walk over the tree can lose the race against a worker that exits, and then spares the agent.
    expect(await readdir(home)).not.toContain("tree-killed");
    client = await connect(port);
    expect((await client.getDaemonStatus()).pid).not.toBe(workerPid);
    await writeFile(path.join(cwd, "reloaded"), "");
    await eventually(async () =>
      expect((await client.fetchAgent(agent.id))?.agent.status).toBe("idle"),
    );
    const { entries } = await client.fetchAgentTimeline(agent.id, { limit: 100 });
    expect(JSON.stringify(entries)).toContain("done");
    expect(await prompted(), "the turn was not started again").toHaveLength(1);
    await client.close();
  },
);

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  if (!address || typeof address === "string") throw new Error("No port was assigned");
  return address.port;
}

async function connect(port: number): Promise<DaemonClient> {
  return vi.waitFor(
    async () => {
      const client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws`, appVersion: "0.23.3" });
      try {
        await client.connect();
        await client.fetchAgents({ subscribe: {} });
        return client;
      } catch (error) {
        await client.close();
        throw error;
      }
    },
    { timeout: 120_000, interval: 250 },
  );
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function end(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  await exited.finally(() => clearTimeout(timer));
}

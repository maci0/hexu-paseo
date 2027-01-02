import { fork, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaseoHome } from "../paseo-home.js";
import {
  acquirePidLock,
  releasePidLock,
  startPidLockHeartbeat,
  updatePidLock,
} from "../pid-lock.js";
import { signalProcessTree } from "../../utils/tree-kill.js";

/**
 * How supervisors through v1.0.13 restart a worker: whatever it was told to keep, its whole process
 * tree gets SIGKILL 10 s after the request. Users keep running one while newer workers start under it.
 */
const GRACE_MS = 10_000;
const WORKER = fileURLToPath(new URL("../daemon-worker.ts", import.meta.url));

const home = resolvePaseoHome(process.env);
const owner = { ownerPid: process.pid };
await acquirePidLock(home, null, owner);
startPidLockHeartbeat(home, owner);
let worker = start();
let stopping = false;

function start(): ChildProcess {
  const child = fork(WORKER, [], {
    detached: true,
    execArgv: ["--conditions=source", "--import", "tsx"],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const heartbeat = setInterval(() => {
    if (child.connected) child.send({ type: "paseo:supervisor-heartbeat" });
  }, 1_000);
  child.on("message", (message: { type: string; listen: string; serverId: string }) => {
    if (message.type === "paseo:ready") {
      const { listen, serverId } = message;
      void updatePidLock(home, { listen, serverId }, owner);
    }
    if (message.type === "paseo:restart") stop(true);
  });
  child.on("exit", () => {
    clearInterval(heartbeat);
    if (!stopping) worker = start();
    else void releasePidLock(home, owner).then(() => process.exit(0));
  });
  return child;
}

function stop(keep: boolean): void {
  const child = worker;
  child.send({
    type: "paseo:graceful-shutdown",
    reason: "test",
    keepTerminals: keep,
    keepAgents: keep,
  });
  setTimeout(() => {
    if (worker !== child) return;
    writeFileSync(path.join(home, "tree-killed"), "");
    void signalProcessTree(child, "SIGKILL");
  }, GRACE_MS).unref();
}

process.on("SIGTERM", () => {
  stopping = true;
  stop(false);
});

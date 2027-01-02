import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const supervisor = resolve("packages/server/dist/scripts/supervisor-entrypoint.js");
const cli = resolve("packages/cli/bin/paseo");
const loopback = /^127\.0\.0\.1:(\d+)$/;

export async function waitFor(label, read, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

export async function startDaemon(t, webDist, { password, binary } = {}) {
  const home = await mkdtemp(join(tmpdir(), "hexu-interop-"));
  const accountHome = join(home, "account");
  const paseoHome = join(home, "paseo");
  const native = binary ? resolve(binary) : null;
  const serverId = `srv_interop_${randomUUID()}`;
  const env = {
    PATH: process.env.PATH,
    HOME: accountHome,
    USERPROFILE: accountHome,
    XDG_CONFIG_HOME: join(accountHome, ".config"),
    XDG_DATA_HOME: join(accountHome, ".local", "share"),
    XDG_CACHE_HOME: join(accountHome, ".cache"),
    TMPDIR: home,
    SHELL: "/bin/sh",
    GIT_CONFIG_NOSYSTEM: "1",
    PASEO_HOME: paseoHome,
    HEXU_HOME: join(home, "hexu"),
    PASEO_LISTEN: "127.0.0.1:0",
    PASEO_SERVER_ID: serverId,
    PASEO_RELAY_ENABLED: "0",
    PASEO_LAN_DISCOVERY: "0",
    PASEO_NODE_ENV: "development",
    NODE_ENV: "development",
    PASEO_DICTATION_ENABLED: "0",
    PASEO_VOICE_MODE_ENABLED: "0",
    PASEO_DICTATION_STT_PROVIDER: "openai",
    PASEO_VOICE_TURN_DETECTION_PROVIDER: "openai",
    PASEO_VOICE_STT_PROVIDER: "openai",
    PASEO_VOICE_TTS_PROVIDER: "openai",
    PASEO_WEB_UI_ENABLED: webDist ? "1" : "0",
    ...(webDist ? { PASEO_WEB_UI_DIST_DIR: webDist } : {}),
    ...(password ? { PASEO_PASSWORD: password } : {}),
  };
  let child;
  let exited;
  let output = "";
  let stopping;
  async function stop() {
    if (stopping) return stopping;
    stopping = (async () => {
      try {
        if (child && child.exitCode === null && child.signalCode === null) {
          // The daemon CLI also reaps terminal workers detached by the daemon.
          const stopper = spawn(
            process.execPath,
            [cli, "daemon", "stop", "--home", paseoHome, "--force"],
            {
              env,
              stdio: "ignore",
              timeout: 10_000,
              killSignal: "SIGKILL",
            },
          );
          await once(stopper, "exit");
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
          const fallback = setTimeout(() => child.kill("SIGKILL"), 5_000);
          try {
            await exited;
          } finally {
            clearTimeout(fallback);
          }
        }
      } finally {
        if (t.signal.aborted || !intentionalStop) {
          const log = await readFile(join(paseoHome, "daemon.log"), "utf8").catch(() => "");
          t.diagnostic([output, log].join("\n").split("\n").slice(-18).join("\n"));
        }
        await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    })();
    return stopping;
  }
  let intentionalStop = false;
  t.after(async () => {
    intentionalStop = !t.signal.aborted;
    await stop();
  });
  const interrupt = () => void stop().finally(() => (process.exitCode = 1));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  t.after(() => {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  });

  await mkdir(accountHome);
  await mkdir(paseoHome);
  child = spawn(
    native ?? process.execPath,
    native ? ["daemon", "run", "--home", paseoHome] : [supervisor],
    {
      cwd: home,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  exited = new Promise((resolveExit) => {
    child.once("error", (error) => {
      output += error.message;
      resolveExit();
    });
    child.once("exit", resolveExit);
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      output = (output + chunk).slice(-20_000);
    });
  }
  const endpoint = await waitFor(
    "the isolated supervisor to report its bound address",
    async () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Daemon exited before readiness:\n${output}`);
      }
      const raw = await readFile(join(paseoHome, "paseo.pid"), "utf8").catch(() => "");
      if (!raw) return;
      const lock = JSON.parse(raw);
      if (!lock.listen) return;
      assert.equal(lock.serverId, serverId);
      const port = Number(loopback.exec(lock.listen)?.[1]);
      assert.ok(port > 1024 && port !== 6767, `Unsafe test endpoint: ${lock.listen}`);
      return lock.listen;
    },
    30_000,
  ).catch(async (error) => {
    await stop();
    throw error;
  });
  return { home, env, endpoint, serverId, http: `http://${endpoint}`, ws: `ws://${endpoint}/ws` };
}

export async function createRepo(daemon, name) {
  const cwd = join(daemon.home, name);
  await mkdir(cwd);
  const git = (...args) => execFileSync("git", args, { cwd, env: daemon.env, stdio: "pipe" });
  git("init", "-b", "main");
  await writeFile(join(cwd, "README.md"), "Original interop fixture\n");
  git("-c", "user.name=Interop", "-c", "user.email=interop@example.invalid", "add", "README.md");
  git(
    "-c",
    "user.name=Interop",
    "-c",
    "user.email=interop@example.invalid",
    "commit",
    "-m",
    "Fixture",
  );
  git("config", "user.name", "Interop");
  git("config", "user.email", "interop@example.invalid");
  return cwd;
}

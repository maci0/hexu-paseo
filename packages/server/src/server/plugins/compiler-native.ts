import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const OUTPUT_LIMIT = 4_000;
/** Built executables kept in the cache, newest first. */
const CACHE_LIMIT = 24;
const LOCK_POLL_MS = 100;
const STALE_LOCK_MS = 10 * 60_000;
/** Directory under plugin-runtime holding precompiled built-in server plugins. */
export const NATIVE_PLUGIN_PREBUILT_DIR = "prebuilt";

/**
 * Deterministic filename for a compiled native plugin executable keyed by the
 * plugin-runtime revision and the esbuild ESM server bundle.
 */
export function nativePluginExecutableName(
  revision: string,
  bundle: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const exe = platform === "win32" ? ".exe" : "";
  const key = createHash("sha256").update(revision).update("\0").update(bundle).digest("hex");
  return `${key.slice(0, 32)}.plugin${exe}`;
}

/** Locates a shipped or cached executable without acquiring the build lock. */
export async function resolveNativePluginExecutable(
  bundle: string,
  runtime: string,
  cache: string,
) {
  const revision = await readFile(path.join(runtime, "revision"), "utf8");
  const fileName = nativePluginExecutableName(revision, bundle);
  const prebuilt = path.join(runtime, NATIVE_PLUGIN_PREBUILT_DIR, fileName);
  if (await exists(prebuilt)) return { path: prebuilt, ready: true };

  const executable = path.join(cache, fileName);
  return { path: executable, ready: await exists(executable) };
}

/** Runs in the native compilation sidecar, which owns the build lock for the lifetime of Porffor. */
export async function compileNativePlugin(
  bundle: string,
  runtime: string,
  cache: string,
): Promise<string> {
  const { path: executable, ready } = await resolveNativePluginExecutable(bundle, runtime, cache);
  if (ready) return executable;

  const isWin = process.platform === "win32";
  const exe = isWin ? ".exe" : "";
  // One fixed entry path: Porffor keys its object cache by it, so plugins share the SDK's objects.
  // Serialize access across workers/processes so concurrent builds never clobber shared files.
  return await withBuildLock(cache, async () => {
    if (await exists(executable)) return executable;
    const work = path.join(cache, "build");
    await mkdir(work, { recursive: true });
    const dependencies = path.join(work, ".cache", "porffor", "deps");
    if (!(await exists(dependencies))) {
      await cp(path.join(runtime, "porffor-deps"), dependencies, { recursive: true });
    }
    await rm(path.join(work, "node_modules"), { force: true });
    await symlink(
      path.join(runtime, "sdk", "node_modules"),
      path.join(work, "node_modules"),
      isWin ? "junction" : "dir",
    );
    await writeFile(path.join(work, "plugin.mjs"), bundle);
    const runner = path.join(runtime, "sdk/packages/server/src/server/plugins/native-plugin.ts");
    await writeFile(
      path.join(work, "entry.mjs"),
      `import contribute from "./plugin.mjs";\nimport { runNativePlugin } from ${JSON.stringify(runner)};\nrunNativePlugin(contribute);\n`,
    );
    const output = path.join(work, `plugin${exe}`);
    await runPorffor(path.join(runtime, `porf${exe}`), work, output);
    await rename(output, executable);
    await pruneCache(cache, path.basename(executable), `.plugin${exe}`);
    return executable;
  });
}

async function withBuildLock<T>(cache: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(cache, { recursive: true });
  const lockDir = path.join(cache, "build.lock");
  const pidFile = path.join(lockDir, "pid");
  for (;;) {
    try {
      await mkdir(lockDir);
      await writeFile(pidFile, `${process.pid}\n`);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      if (await isStaleLock(lockDir, pidFile)) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      await delay(LOCK_POLL_MS);
    }
  }
  try {
    return await operation();
  } finally {
    await rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function isStaleLock(lockDir: string, pidFile: string): Promise<boolean> {
  const pidText = await readFile(pidFile, "utf8").catch(() => "");
  const pid = Number.parseInt(pidText.trim(), 10);
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return true;
      return false;
    }
  }
  const info = await stat(lockDir).catch(() => null);
  return info !== null && Date.now() - info.mtimeMs > STALE_LOCK_MS;
}

function runPorffor(porffor: string, work: string, output: string): Promise<void> {
  const jobs = Math.max(1, Math.floor(availableParallelism() / 2));
  const args = ["native", "-Oz", "-s", `-j=${jobs}`, "entry.mjs", "-o", output];
  return new Promise((resolve, reject) => {
    const child = spawn(porffor, args, {
      cwd: work,
      // Porffor caches objects and dependencies under HOME.
      env: { ...process.env, HOME: work, USERPROFILE: work, TMPDIR: work },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let log = "";
    const append = (chunk: Buffer) => {
      log = `${log}${chunk.toString()}`.slice(-OUTPUT_LIMIT);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `Plugin could not be compiled (exit ${code}). It needs clang.\n${compilerErrors(log)}`,
          ),
        );
    });
  });
}

/** The error lines of a compiler log, which are otherwise buried in warnings. */
function compilerErrors(log: string): string {
  const errors = log.split("\n").filter((line) => /\berror\b/i.test(line));
  return errors.length > 0 ? errors.join("\n") : log;
}

async function pruneCache(cache: string, current: string, suffix: string): Promise<void> {
  const names = (await readdir(cache)).filter((name) => name.endsWith(suffix) && name !== current);
  const entries = await Promise.all(
    names.map(async (name) => ({ name, time: (await stat(path.join(cache, name))).mtimeMs })),
  );
  entries.sort((left, right) => right.time - left.time);
  await Promise.all(
    entries.slice(CACHE_LIMIT - 1).map(({ name }) => rm(path.join(cache, name), { force: true })),
  );
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

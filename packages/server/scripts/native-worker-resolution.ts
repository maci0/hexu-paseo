import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

function nativeWorkerIn(directory: string, platform: NodeJS.Platform): string {
  const ext = platform === "win32" ? ".exe" : "";
  const preferred = path.join(directory, `hexu-paseo-worker${ext}`);
  const legacy = path.join(directory, `paseo-worker${ext}`);
  return !existsSync(preferred) && existsSync(legacy) ? legacy : preferred;
}

function realpathOrSelf(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

function isReleaseName(name: string): boolean {
  return name.length > 0 && name !== "." && name !== ".." && !/[\\/]/.test(name);
}

/** `current` is a link or directory, or a file naming the active release directory. */
function nativeWorkerInCurrentRelease(optDir: string, platform: NodeJS.Platform): string | null {
  const current = path.join(optDir, "current");
  if (!existsSync(current)) return null;
  try {
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || stat.isDirectory()) return nativeWorkerIn(current, platform);
    if (!stat.isFile()) return null;
    const releaseName = readFileSync(current, "utf8").trim();
    return isReleaseName(releaseName)
      ? nativeWorkerIn(path.join(optDir, releaseName), platform)
      : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the native `hexu-paseo-worker` binary (`paseo-worker` in older releases) at spawn time so
 * a worker hot-reload picks up a newly activated release under `opt/hexu/current` instead of
 * respawning the old release directory.
 */
export function resolveNativeWorkerBinary(
  options: {
    execPath?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  const envWorker = env.PASEO_WORKER_BIN?.trim();
  if (envWorker && existsSync(envWorker)) return realpathOrSelf(envWorker);

  const execPath = (options.execPath ?? process.execPath).replace(/ \(deleted\)$/, "");
  const releaseDir = path.dirname(execPath);
  const optDir = path.dirname(releaseDir);

  if (path.basename(optDir) === "hexu") {
    const candidate = nativeWorkerInCurrentRelease(optDir, platform);
    if (candidate && existsSync(candidate)) return realpathOrSelf(candidate);
  }

  return nativeWorkerIn(releaseDir, platform);
}

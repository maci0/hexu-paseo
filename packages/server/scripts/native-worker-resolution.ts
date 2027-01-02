import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

function nativeWorkerIn(directory: string, platform: NodeJS.Platform): string {
  const ext = platform === "win32" ? ".exe" : "";
  const preferred = path.join(directory, `hexu-paseo-worker${ext}`);
  const legacy = path.join(directory, `paseo-worker${ext}`);
  return !existsSync(preferred) && existsSync(legacy) ? legacy : preferred;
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
  if (envWorker && existsSync(envWorker)) {
    try {
      return realpathSync(envWorker);
    } catch {
      return envWorker;
    }
  }

  const execPath = (options.execPath ?? process.execPath).replace(/ \(deleted\)$/, "");
  const releaseDir = path.dirname(execPath);
  const optDir = path.dirname(releaseDir);

  if (path.basename(optDir) === "hexu") {
    const current = path.join(optDir, "current");
    if (existsSync(current)) {
      let candidate: string | null = null;
      try {
        const stat = lstatSync(current);
        if (stat.isSymbolicLink() || stat.isDirectory()) {
          candidate = nativeWorkerIn(current, platform);
        } else if (stat.isFile()) {
          const releaseName = readFileSync(current, "utf8").trim();
          if (
            releaseName.length > 0 &&
            releaseName !== "." &&
            releaseName !== ".." &&
            !/[\\/]/.test(releaseName)
          ) {
            candidate = nativeWorkerIn(path.join(optDir, releaseName), platform);
          }
        }
      } catch {
        candidate = null;
      }
      if (candidate && existsSync(candidate)) {
        try {
          return realpathSync(candidate);
        } catch {
          return candidate;
        }
      }
    }
  }

  return nativeWorkerIn(releaseDir, platform);
}

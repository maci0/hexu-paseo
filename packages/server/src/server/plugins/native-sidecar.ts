import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
// oxlint-disable-next-line paseo/no-sync-io -- a stat or two before each helper process starts
import { existsSync } from "node:fs";
import path from "node:path";
import { resolvePaseoHome } from "../paseo-home.js";
import { attachNativeSidecarCodec } from "./native-sidecar-codec.js";

export const isNativeBuild = (): boolean => process.versions.v8 === "0.0.0";

export function resolveNativePluginRuntime(): string {
  return path.join(path.dirname(process.execPath), "plugin-runtime");
}

export function resolveNativePluginCache(): string {
  return process.env.PASEO_NATIVE_PLUGIN_CACHE || path.join(resolvePaseoHome(), "native-plugins");
}

export function resolveNativeCompilerBinary(
  root: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const exe = platform === "win32" ? ".exe" : "";
  const preferred = path.join(root, `hexu-paseo-plugin-compiler${exe}`);
  if (existsSync(preferred)) {
    return preferred;
  }
  const legacy = path.join(root, `paseo-plugin-compiler${exe}`);
  if (existsSync(legacy)) {
    return legacy;
  }
  return preferred;
}

/**
 * Prepends release and plugin-runtime directories to PATH on Windows so prebuilt and cached
 * native sidecar executables locate sibling DLLs (`libc++.dll`, `libunwind.dll`, `libz-1.dll`,
 * `libsqlite3-0.dll`).
 */
export function withNativeRuntimePath(
  env: NodeJS.ProcessEnv,
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return env;
  const releaseDir = path.win32.dirname(execPath);
  const runtimeDir = path.win32.join(releaseDir, "plugin-runtime");
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const existing = env[pathKey] ?? "";
  const entries = existing.split(";").filter(Boolean);
  const lower = new Set(entries.map((entry) => entry.toLowerCase()));
  const extra = [releaseDir, runtimeDir].filter((dir) => !lower.has(dir.toLowerCase()));
  if (extra.length === 0) return env;
  return {
    ...env,
    [pathKey]: [...extra, ...entries].join(";"),
  };
}

/**
 * Native binaries cannot evaluate plugin code. They ship a plugin compiler that turns a server
 * bundle into an executable (compiler-native.ts), and run that executable as the plugin process.
 */
export function spawnNativeCompiler(stdio: StdioOptions): ChildProcess {
  const root = resolveNativePluginRuntime();
  const exe = process.platform === "win32" ? ".exe" : "";
  return spawnNativeSidecar(resolveNativeCompilerBinary(root), stdio, {
    ...process.env,
    ESBUILD_BINARY_PATH: path.join(root, `esbuild${exe}`),
  });
}

export function spawnNativeSidecar(
  executable: string,
  stdio: StdioOptions,
  env: NodeJS.ProcessEnv = process.env,
): ChildProcess {
  const child = spawn(executable, [], {
    stdio,
    env: withNativeRuntimePath(env),
    windowsHide: true,
  });
  if (child.pid === undefined) {
    child.once("error", () => {});
    throw new Error(`Could not start ${executable}`);
  }
  attachNativeSidecarCodec(child);
  return child;
}

import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { resolveNativeCompilerBinary, withNativeRuntimePath } from "./native-sidecar.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = createTempDirSync("paseo-native-sidecar-");
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    removeTempDirSync(tempDirs.pop()!);
  }
});

describe("resolveNativeCompilerBinary", () => {
  it("prefers hexu-paseo-plugin-compiler when present", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "paseo-plugin-compiler"), "legacy");
    writeFileSync(path.join(dir, "hexu-paseo-plugin-compiler"), "hexu");
    expect(resolveNativeCompilerBinary(dir, "linux")).toBe(
      path.join(dir, "hexu-paseo-plugin-compiler"),
    );
  });

  it("falls back to legacy paseo-plugin-compiler when preferred is absent", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "paseo-plugin-compiler.exe"), "legacy");
    expect(resolveNativeCompilerBinary(dir, "win32")).toBe(
      path.join(dir, "paseo-plugin-compiler.exe"),
    );
  });

  it("defaults to hexu-paseo-plugin-compiler when neither exists", () => {
    const dir = makeTempDir();
    expect(resolveNativeCompilerBinary(dir, "linux")).toBe(
      path.join(dir, "hexu-paseo-plugin-compiler"),
    );
  });
});

describe("withNativeRuntimePath", () => {
  it("prepends release and plugin-runtime directories to PATH on Windows only", () => {
    const env = { Path: "C:\\Windows\\System32" };
    expect(withNativeRuntimePath(env, "/opt/hexu/hexu-paseo-worker", "linux")).toBe(env);

    const winEnv = withNativeRuntimePath(
      env,
      "C:\\Users\\demo\\.local\\opt\\hexu\\rel\\hexu-paseo-worker.exe",
      "win32",
    );
    expect(winEnv.Path).toBe(
      "C:\\Users\\demo\\.local\\opt\\hexu\\rel;C:\\Users\\demo\\.local\\opt\\hexu\\rel\\plugin-runtime;C:\\Windows\\System32",
    );
  });
});

import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import {
  compileNativePlugin,
  NATIVE_PLUGIN_PREBUILT_DIR,
  nativePluginExecutableName,
} from "./compiler-native.js";

describe.skipIf(process.platform === "win32")("compileNativePlugin", () => {
  let root: string;
  let runtime: string;
  let cache: string;

  // Stands in for Porffor: records each run and writes the bundle it was given as the executable.
  const setPorffor = async (script: string) => {
    await writeFile(path.join(runtime, "porf"), `#!/bin/sh\n${script}\n`);
    await chmod(path.join(runtime, "porf"), 0o755);
  };
  const runs = async () =>
    (await readFile(path.join(root, "runs"), "utf8").catch(() => "")).split("\n").length - 1;

  beforeEach(async () => {
    root = await createTempDir("paseo-native-plugin-", { cleanup: "manual" });
    runtime = path.join(root, "runtime");
    cache = path.join(root, "cache");
    await mkdir(path.join(runtime, "sdk", "node_modules"), { recursive: true });
    await mkdir(path.join(runtime, "porffor-deps", "ada"), { recursive: true });
    await writeFile(path.join(runtime, "revision"), "one");
    await setPorffor(`echo run >> "${root}/runs"; for out; do :; done; cp plugin.mjs "$out"`);
  });
  afterEach(() => removeTempDir(root));

  test("builds once per bundle and Paseo build", async () => {
    const first = await compileNativePlugin("bundle a", runtime, cache);
    expect(await readFile(first, "utf8")).toBe("bundle a");
    expect(await compileNativePlugin("bundle a", runtime, cache)).toBe(first);
    expect(await runs()).toBe(1);

    const second = await compileNativePlugin("bundle b", runtime, cache);
    expect(second).not.toBe(first);
    await writeFile(path.join(runtime, "revision"), "two");
    expect(await compileNativePlugin("bundle a", runtime, cache)).not.toBe(first);
    expect(await runs()).toBe(3);
  });

  test("reports the compiler output and caches nothing after a failure", async () => {
    await setPorffor("echo 'clang: not found' >&2; exit 1");
    await expect(compileNativePlugin("bundle", runtime, cache)).rejects.toThrow(
      /exit 1.*clang: not found/s,
    );
    expect((await readdir(cache)).filter((name) => name.endsWith(".plugin"))).toEqual([]);
  });

  test("reports only the errors of a log full of warnings, and builds outside the system temp folder", async () => {
    await setPorffor(
      'echo "a.c:1: warning: deprecated" >&2; echo "ld: error: no space in $TMPDIR" >&2; exit 1',
    );
    const failure = await compileNativePlugin("bundle", runtime, cache).catch(
      (error: Error) => error.message,
    );
    expect(failure).toContain(`ld: error: no space in ${path.join(cache, "build")}`);
    expect(failure).not.toContain("warning");
  });

  test("serializes concurrent builds on the shared build directory and reuses cached output", async () => {
    await setPorffor(
      `echo run >> "${root}/runs"; sleep 0.15; for out; do :; done; cp plugin.mjs "$out"`,
    );
    const [firstA, firstB, secondA] = await Promise.all([
      compileNativePlugin("bundle alpha", runtime, cache),
      compileNativePlugin("bundle beta", runtime, cache),
      compileNativePlugin("bundle alpha", runtime, cache),
    ]);
    expect(firstA).toBe(secondA);
    expect(firstA).not.toBe(firstB);
    expect(await readFile(firstA, "utf8")).toBe("bundle alpha");
    expect(await readFile(firstB, "utf8")).toBe("bundle beta");
    expect(await runs()).toBe(2);
  });

  test("reclaims a stale build lock left behind by a dead compiler process", async () => {
    const lockDir = path.join(cache, "build.lock");
    await mkdir(lockDir, { recursive: true });
    await writeFile(path.join(lockDir, "pid"), "99999999\n");

    const executable = await compileNativePlugin("bundle recovered", runtime, cache);
    expect(await readFile(executable, "utf8")).toBe("bundle recovered");
    expect(await runs()).toBe(1);
  });

  test("returns prebuilt executables from plugin-runtime/prebuilt without compiling", async () => {
    await setPorffor("echo 'should never invoke porf' >&2; exit 1");
    const prebuiltDir = path.join(runtime, NATIVE_PLUGIN_PREBUILT_DIR);
    await mkdir(prebuiltDir, { recursive: true });
    const name = nativePluginExecutableName("one", "bundle prebuilt");
    const prebuilt = path.join(prebuiltDir, name);
    await writeFile(prebuilt, "prebuilt binary");
    await chmod(prebuilt, 0o755);

    const resolved = await compileNativePlugin("bundle prebuilt", runtime, cache);
    expect(resolved).toBe(prebuilt);
    expect(await runs()).toBe(0);

    // Works even when no cache directory is provided.
    expect(await compileNativePlugin("bundle prebuilt", runtime, undefined)).toBe(prebuilt);
    expect(await runs()).toBe(0);

    // A revision mismatch misses prebuilt and falls back to the compiler.
    await writeFile(path.join(runtime, "revision"), "two");
    await expect(compileNativePlugin("bundle prebuilt", runtime, cache)).rejects.toThrow(
      /should never invoke porf/,
    );
  });

  test("formats deterministic executable names for Unix and Windows", () => {
    const unixName = nativePluginExecutableName("rev-1", "export default {}", "linux");
    const macName = nativePluginExecutableName("rev-1", "export default {}", "darwin");
    const winName = nativePluginExecutableName("rev-1", "export default {}", "win32");
    expect(unixName).toBe(macName);
    expect(unixName).toMatch(/^[0-9a-f]{32}\.plugin$/);
    expect(winName).toBe(`${unixName}.exe`);
  });
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveNativeDaemonBinary } from "./local-daemon.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-local-daemon-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("resolveNativeDaemonBinary", () => {
  it("prefers hexu-paseo-daemon when both preferred and legacy exist", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "paseo-daemon"), "legacy");
    writeFileSync(path.join(dir, "hexu-paseo-daemon"), "hexu");
    expect(resolveNativeDaemonBinary(dir, "linux")).toBe(path.join(dir, "hexu-paseo-daemon"));
  });

  it("falls back to legacy paseo-daemon when preferred is absent", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "paseo-daemon.exe"), "legacy");
    expect(resolveNativeDaemonBinary(dir, "win32")).toBe(path.join(dir, "paseo-daemon.exe"));
  });

  it("returns hexu-paseo-daemon when neither exists", () => {
    const dir = makeTempDir();
    expect(resolveNativeDaemonBinary(dir, "darwin")).toBe(path.join(dir, "hexu-paseo-daemon"));
  });
});

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { resolvePaseoHome } from "./paseo-home.js";
describe("resolvePaseoHome", () => {
  test.each([
    ["unset", {}],
    ["empty", { PASEO_HOME: "" }],
    ["whitespace", { PASEO_HOME: " \t\n " }],
    ["blank HEXU_HOME and PASEO_HOME", { HEXU_HOME: " \t ", PASEO_HOME: " " }],
  ])("uses the default home when PASEO_HOME is %s", (_label, env) => {
    expect(resolvePaseoHome(env)).toBe(path.join(homedir(), ".paseo"));
  });

  test("resolves an explicit relative PASEO_HOME against the working directory", () => {
    expect(resolvePaseoHome({ PASEO_HOME: "." })).toBe(process.cwd());
  });

  test("trims surrounding whitespace and expands Windows-style tilde in PASEO_HOME", () => {
    expect(resolvePaseoHome({ PASEO_HOME: "  ~/custom-paseo  " })).toBe(
      path.join(homedir(), "custom-paseo"),
    );
    expect(resolvePaseoHome({ PASEO_HOME: " ~\\win-paseo " })).toBe(
      path.join(homedir(), "win-paseo"),
    );
  });

  test("resolves PASEO_HOME without creating it", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "paseo-home-parent-"));
    const paseoHome = path.join(parent, "home");
    try {
      expect(resolvePaseoHome({ PASEO_HOME: paseoHome })).toBe(paseoHome);
      expect(existsSync(paseoHome)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("prefers HEXU_HOME over PASEO_HOME and resolves to <HEXU_HOME>/server/paseo", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "hexu-home-parent-"));
    const hexuRoot = path.join(parent, "hexu");
    const paseoOverride = path.join(parent, "other-paseo");
    try {
      expect(resolvePaseoHome({ HEXU_HOME: `  ${hexuRoot}  `, PASEO_HOME: paseoOverride })).toBe(
        path.join(hexuRoot, "server", "paseo"),
      );
      expect(existsSync(hexuRoot)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("falls through to PASEO_HOME when HEXU_HOME is blank and expands tilde in HEXU_HOME", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "hexu-home-blank-"));
    const paseoHome = path.join(parent, "paseo");
    try {
      expect(resolvePaseoHome({ HEXU_HOME: " \t\n ", PASEO_HOME: paseoHome })).toBe(paseoHome);
      expect(resolvePaseoHome({ HEXU_HOME: "~/nonexistent-hexu-home-test" })).toBe(
        path.join(homedir(), "nonexistent-hexu-home-test", "server", "paseo"),
      );
      expect(resolvePaseoHome({ HEXU_HOME: "~\\nonexistent-hexu-home-win" })).toBe(
        path.join(homedir(), "nonexistent-hexu-home-win", "server", "paseo"),
      );
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

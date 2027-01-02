import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { createExternalProcessEnv } from "../paseo-env.js";
import { workspaceShadows } from "./directory-shadows.js";
import { resolveWorkspaceSandboxConfig, WorkspaceSandboxManager } from "./index.js";

function settings(rules: object[]) {
  return {
    PATH: process.env.PATH,
    PASEO_WORKSPACE_SHADOWS: JSON.stringify(
      rules.map((rule) => ({
        workspaceId: "wks_a",
        enabled: true,
        readOnly: true,
        ...rule,
      })),
    ),
  };
}

it("keeps the launcher policy out of external process environments", () => {
  expect(createExternalProcessEnv(settings([]))).not.toHaveProperty("PASEO_WORKSPACE_SHADOWS");
});

it.each(["/", "/sys", "/etc/passwd", "/dev", "/proc/self", "/tmp/../etc", "relative"])(
  "refuses unsafe mount paths %s",
  (target) => {
    expect(() => workspaceShadows(settings([{ target }]), "linux")).toThrow();
    expect(() =>
      workspaceShadows(settings([{ target: "/data/app", source: target }]), "linux"),
    ).toThrow();
  },
);

describe.skipIf(process.platform !== "linux")("Linux workspace launches", () => {
  async function fixture(mode: "none" | "process-group" = "none") {
    const home = createTempDirSync("workspace-shadow-");
    const target = path.join(home, ".agents");
    const source = path.join(home, "other skills");
    mkdirSync(target);
    mkdirSync(source);
    const env = settings([{ target }, { target, source, workspaceId: "wks_b" }]);
    const manager = new WorkspaceSandboxManager({
      paseoHome: home,
      env,
      config: resolveWorkspaceSandboxConfig({ persisted: { mode }, env }).config,
    });
    await manager.initialize();
    return { manager, target, source };
  }

  it("does not wrap unrelated launches or launches without a workspace", async () => {
    const { manager } = await fixture();
    expect(manager.enabled).toBe(true);
    expect(manager.hasShadows("wks_a")).toBe(true);
    for (const id of [undefined, "wks_c"]) {
      expect((await manager.prepareLaunch(id, { wrap: ["/plugin"] })).wrap).toEqual(["/plugin"]);
    }
  });

  const hasBwrap = spawnSync("bwrap", ["--dev-bind", "/", "/", "--", "/bin/true"]).status === 0;
  it.skipIf(!hasBwrap)(
    "overrides global content per workspace with containment disabled",
    async () => {
      const { manager, target, source } = await fixture();
      writeFileSync(path.join(target, "global"), "global");
      writeFileSync(path.join(source, "custom"), "custom");
      for (const [id, expected] of [
        ["wks_a", ""],
        ["wks_b", "custom\n"],
      ] as const) {
        const wrap = (await manager.prepareLaunch(id)).wrap!;
        const result = spawnSync(
          wrap[0],
          [...wrap.slice(1), "/bin/sh", "-c", 'test ! -w "$1" && ls "$1"', "sh", target],
          { encoding: "utf8" },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe(expected);
      }
    },
  );

  it.skipIf(!hasBwrap)(
    "keeps resource containment outside shadows and plugins inside",
    async () => {
      const { manager, target } = await fixture("process-group");
      const prepared = await manager.prepareLaunch("wks_a", { wrap: ["/plugin", "arg"] });
      expect(prepared.backend).toBe("process-group");
      expect(prepared.wrap![0]).toBe("/bin/sh");
      expect(prepared.wrap!.slice(-7)).toEqual([
        "--tmpfs",
        target,
        "--remount-ro",
        target,
        "--",
        "/plugin",
        "arg",
      ]);
    },
  );

  it.skipIf(!hasBwrap)("rejects a symlink substituted after startup", async () => {
    const { manager, target } = await fixture();
    renameSync(target, target + ".old");
    symlinkSync("/etc", target);
    await expect(manager.prepareLaunch("wks_a")).rejects.toThrow("Unsafe workspace");
  });
});

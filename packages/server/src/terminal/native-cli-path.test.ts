import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createTempDirSync } from "../test-utils/temp-dir.js";
import { resolvePaseoCliExecutablePath } from "./paseo-cli-path.js";

test("native terminal hooks prefer the bundled hexud and still find older releases", async () => {
  const root = createTempDirSync("native cli ");
  const ext = process.platform === "win32" ? ".exe" : "";
  const legacy = join(root, `paseo${ext}`);
  const current = join(root, `hexud${ext}`);
  try {
    vi.stubGlobal("process", {
      ...process,
      versions: { ...process.versions, v8: "0.0.0" },
      execPath: join(root, `paseo-worker${ext}`),
      env: { ...process.env, PASEO_CLI: "" },
    });
    expect(await resolvePaseoCliExecutablePath()).toBeNull();
    writeFileSync(legacy, "");
    expect(await resolvePaseoCliExecutablePath()).toBe(legacy);
    writeFileSync(current, "");
    expect(await resolvePaseoCliExecutablePath()).toBe(current);
    process.env.PASEO_CLI = legacy;
    expect(await resolvePaseoCliExecutablePath()).toBe(legacy);
  } finally {
    vi.unstubAllGlobals();
  }
});

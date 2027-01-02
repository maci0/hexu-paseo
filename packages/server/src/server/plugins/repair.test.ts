import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { ManagedPluginSources } from "./managed-source.js";

it("repairs stale npm records and preserves valid neighboring metadata", async () => {
  const home = await createTempDir("plugin-repair-");
  const root = path.join(home, "plugins");
  const version = path.join(root, "example", "d597882b-fd19-4c6e-893b-badc0a32ce1c");
  const installed = path.join(version, "node_modules", "@example", "plugin");
  const metadata = path.join(root, "sources.json");
  const remote = "https://example.test/other.git";
  await mkdir(installed, { recursive: true });
  await Promise.all([
    writeFile(
      metadata,
      JSON.stringify({
        example: { kind: "git", remote },
        damaged: false,
        other: { kind: "git", remote },
      }),
    ),
    writeFile(path.join(installed, "paseo-plugin.json"), JSON.stringify({ id: "example" })),
    writeFile(path.join(installed, "index.server.ts"), "export default () => {};"),
    writeFile(
      path.join(installed, "package.json"),
      JSON.stringify({
        name: "@example/plugin",
        version: "1.2.3",
      }),
    ),
    writeFile(
      path.join(version, "package.json"),
      JSON.stringify({
        dependencies: { "@example/plugin": "1.2.3" },
      }),
    ),
    writeFile(
      path.join(version, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "node_modules/@example/plugin": {
            version: "1.2.3",
            resolved: "https://example.test/plugin.tgz",
            integrity: "sha512-fixture",
          },
        },
      }),
    ),
  ]);

  const config = { example: { path: installed }, local: { path: home } };
  const sources = new ManagedPluginSources(home);
  await sources.repair(config);
  expect(JSON.parse(await readFile(metadata, "utf8"))).toEqual({
    example: { kind: "npm" },
    other: { kind: "git", remote },
  });
  const restarted = new ManagedPluginSources(home);
  expect(await restarted.describe("example", installed)).toEqual({
    identity: { kind: "npm", packageName: "@example/plugin", pluginPath: "." },
    currentRevision: "1.2.3",
  });
  expect(await restarted.describe("local", home)).toEqual({
    identity: { kind: "directory", path: home },
  });
  const repaired = await readFile(metadata, "utf8");
  await restarted.repair(config);
  expect(await readFile(metadata, "utf8")).toBe(repaired);
});

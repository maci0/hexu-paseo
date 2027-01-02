import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { resolveNativeWorkerBinary } from "./native-worker-resolution.js";

const dirs: string[] = [];

function makeTempRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-native-worker-res-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveNativeWorkerBinary", () => {
  test.skipIf(process.platform === "win32")(
    "follows opt/hexu/current symlink when a new release is activated",
    () => {
      const root = makeTempRoot();
      const opt = path.join(root, "opt", "hexu");
      const rel1 = path.join(opt, "paseo-0.23.0-porffor-linux-x64");
      const rel2 = path.join(opt, "paseo-0.23.0-porffor-linux-x64-2");
      mkdirSync(rel1, { recursive: true });
      mkdirSync(rel2, { recursive: true });
      const daemon1 = path.join(rel1, "paseo-daemon");
      const worker1 = path.join(rel1, "paseo-worker");
      const worker2 = path.join(rel2, "paseo-worker");
      writeFileSync(daemon1, "");
      writeFileSync(worker1, "");
      writeFileSync(worker2, "");
      const current = path.join(opt, "current");
      symlinkSync("paseo-0.23.0-porffor-linux-x64", current);

      expect(resolveNativeWorkerBinary({ execPath: daemon1, env: {}, platform: "linux" })).toBe(
        realpathSync(worker1),
      );

      // Flip `current` symlink like `tp update` does.
      rmSync(current);
      symlinkSync("paseo-0.23.0-porffor-linux-x64-2", current);

      expect(resolveNativeWorkerBinary({ execPath: daemon1, env: {}, platform: "linux" })).toBe(
        realpathSync(worker2),
      );
      // Also handles Linux `(deleted)` suffix when the binary was replaced in place.
      expect(
        resolveNativeWorkerBinary({
          execPath: `${daemon1} (deleted)`,
          env: {},
          platform: "linux",
        }),
      ).toBe(realpathSync(worker2));
    },
  );

  test("follows Windows opt/hexu/current pointer file", () => {
    const root = makeTempRoot();
    const opt = path.join(root, "opt", "hexu");
    const rel1 = path.join(opt, "paseo-0.23.0-porffor-windows-x64");
    const rel2 = path.join(opt, "paseo-0.23.0-porffor-windows-x64-2");
    mkdirSync(rel1, { recursive: true });
    mkdirSync(rel2, { recursive: true });
    const daemon1 = path.join(rel1, "paseo-daemon.exe");
    const worker2 = path.join(rel2, "paseo-worker.exe");
    writeFileSync(daemon1, "");
    writeFileSync(worker2, "");
    writeFileSync(path.join(opt, "current"), "paseo-0.23.0-porffor-windows-x64-2\n");

    expect(resolveNativeWorkerBinary({ execPath: daemon1, env: {}, platform: "win32" })).toBe(
      realpathSync(worker2),
    );
  });

  test("prefers PASEO_WORKER_BIN when set and existing", () => {
    const root = makeTempRoot();
    const override = path.join(root, "custom-worker");
    writeFileSync(override, "");
    expect(
      resolveNativeWorkerBinary({
        execPath: path.join(root, "paseo-daemon"),
        env: { PASEO_WORKER_BIN: override },
        platform: "linux",
      }),
    ).toBe(realpathSync(override));
  });

  test.each(["linux", "darwin", "win32"] as const)(
    "prefers hexu-paseo-worker over paseo-worker on %s",
    (platform) => {
      const root = makeTempRoot();
      const ext = platform === "win32" ? ".exe" : "";
      const execPath = path.join(root, `hexu-paseo-daemon${ext}`);
      const preferred = path.join(root, `hexu-paseo-worker${ext}`);
      const resolve = () => resolveNativeWorkerBinary({ execPath, env: {}, platform });

      expect(resolve()).toBe(preferred);
      writeFileSync(path.join(root, `paseo-worker${ext}`), "");
      expect(resolve()).toBe(path.join(root, `paseo-worker${ext}`));
      writeFileSync(preferred, "");
      expect(resolve()).toBe(preferred);
    },
  );

  test("finds hexu-paseo-worker in the active release when the running release has the old name", () => {
    const root = makeTempRoot();
    const opt = path.join(root, "opt", "hexu");
    const oldRelease = path.join(opt, "old");
    const newRelease = path.join(opt, "new");
    mkdirSync(oldRelease, { recursive: true });
    mkdirSync(newRelease);
    writeFileSync(path.join(oldRelease, "paseo-worker"), "");
    writeFileSync(path.join(newRelease, "hexu-paseo-worker"), "");
    writeFileSync(path.join(opt, "current"), "new\n");

    expect(
      resolveNativeWorkerBinary({
        execPath: path.join(oldRelease, "paseo-daemon"),
        env: {},
        platform: "linux",
      }),
    ).toBe(realpathSync(path.join(newRelease, "hexu-paseo-worker")));
  });

  test("falls back to sibling paseo-worker outside opt/hexu", () => {
    const root = makeTempRoot();
    const daemon = path.join(root, "paseo-daemon");
    const worker = path.join(root, "paseo-worker");
    writeFileSync(daemon, "");
    writeFileSync(worker, "");
    expect(resolveNativeWorkerBinary({ execPath: daemon, env: {}, platform: "linux" })).toBe(
      worker,
    );
  });
});

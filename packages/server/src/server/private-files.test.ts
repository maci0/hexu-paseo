import fs, { promises as asyncFs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTempDir } from "../test-utils/temp-dir.js";
import { writePrivateFileAtomic, writePrivateFileAtomicSync } from "./private-files.js";

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

/** Records what the target holds at each flush, which must come before the replacement. */
async function recordFlushes(file: string): Promise<string[]> {
  const seen: string[] = [];
  const record = () => seen.push(fs.readFileSync(file, "utf8"));
  const flushSync = fs.fsyncSync;
  vi.spyOn(fs, "fsyncSync").mockImplementation((descriptor) => {
    record();
    flushSync(descriptor);
  });
  syncBuiltinESMExports();
  const probe = await asyncFs.open(file, "r");
  const prototype = Object.getPrototypeOf(probe) as typeof probe;
  await probe.close();
  const flush = prototype.sync;
  vi.spyOn(prototype, "sync").mockImplementation(async function (this: typeof probe) {
    record();
    await flush.call(this);
  });
  return seen;
}

it("flushes the new contents before they replace the old", async () => {
  const directory = await createTempDir("paseo-private-files-");
  const file = path.join(directory, "config.json");
  await asyncFs.writeFile(file, "old");
  const flushes = await recordFlushes(file);

  writePrivateFileAtomicSync(file, "sync");
  await writePrivateFileAtomic(file, "async");
  expect(flushes).toEqual(["old", "sync"]);
  expect(await asyncFs.readFile(file, "utf8")).toBe("async");
  // Windows reports only whether a file is writable; the profile folder's ACL keeps it private.
  const mode = process.platform === "win32" ? 0o666 : 0o600;
  expect((await asyncFs.stat(file)).mode & 0o777).toBe(mode);
  expect(await asyncFs.readdir(directory)).toEqual(["config.json"]);

  writePrivateFileAtomicSync(file, "unflushed", { flush: false });
  await writePrivateFileAtomic(file, "unflushed", { flush: false });
  expect(flushes).toHaveLength(2);
});

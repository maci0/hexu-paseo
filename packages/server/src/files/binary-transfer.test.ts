import { createHash } from "node:crypto";
import { mkdir, symlink, truncate, writeFile } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readExplorerBinaryTransferChunk } from "../server/file-explorer/service.js";
import { BINARY_TRANSFER_CHUNK_BYTES, BINARY_TRANSFER_MAX_BYTES } from "./binary-transfer.js";

describe("binary artifact transfer", () => {
  let temporary: string;
  let root: string;

  beforeEach(async () => {
    temporary = await createTempDir("binary-transfer-", { cleanup: "manual" });
    root = path.join(temporary, "workspace");
    await mkdir(root);
  });

  afterEach(async () => {
    await removeTempDir(temporary);
  });

  const allowed = () => {};

  it("returns bounded binary pages and a whole-file SHA-256", async () => {
    const chunkBytes = BINARY_TRANSFER_CHUNK_BYTES;
    const fixture = Buffer.alloc(chunkBytes + 51);
    for (let offset = 0; offset < fixture.length; offset++) fixture[offset] = offset % 256;
    await writeFile(path.join(root, "artifact.bin"), fixture);
    const file = { root, relativePath: "artifact.bin" };
    const first = await readExplorerBinaryTransferChunk(file, { offset: 0 }, allowed);
    const last = await readExplorerBinaryTransferChunk(
      file,
      { offset: chunkBytes, revision: first.revision },
      allowed,
    );
    expect(first.sha256).toBeUndefined();
    expect(first.size).toBe(fixture.length);
    expect(last.offset).toBe(chunkBytes);
    expect(Buffer.from(first.data, "base64")).toHaveLength(chunkBytes);
    expect(
      Buffer.concat([Buffer.from(first.data, "base64"), Buffer.from(last.data, "base64")]),
    ).toEqual(fixture);
    expect(last.sha256).toBe(createHash("sha256").update(fixture).digest("hex"));

    await writeFile(path.join(root, "artifact.bin"), Buffer.alloc(fixture.length + 1));
    await expect(
      readExplorerBinaryTransferChunk(
        file,
        { offset: chunkBytes, revision: first.revision },
        allowed,
      ),
    ).rejects.toThrow("File changed");
  });

  it("rejects absolute and traversing paths", async () => {
    for (const relativePath of [
      "../secret.bin",
      "/tmp/secret.bin",
      "out/../secret.bin",
      "out\\secret.bin",
    ]) {
      await expect(
        readExplorerBinaryTransferChunk({ root, relativePath }, { offset: 0 }, allowed),
      ).rejects.toThrow("relative to the workspace");
    }
  });

  it.skipIf(process.platform === "win32")("rejects symlinks escaping the workspace", async () => {
    const outside = path.join(temporary, "outside.bin");
    await writeFile(outside, Buffer.from([0, 255]));
    await symlink(outside, path.join(root, "escape.bin"));
    await expect(
      readExplorerBinaryTransferChunk({ root, relativePath: "escape.bin" }, { offset: 0 }, allowed),
    ).rejects.toThrow("outside of workspace");
  });

  it("handles empty files and rejects invalid offsets and oversized artifacts", async () => {
    const target = path.join(root, "empty.bin");
    await writeFile(target, "");
    const file = { root, relativePath: "empty.bin" };
    await expect(
      readExplorerBinaryTransferChunk(file, { offset: 0 }, allowed),
    ).resolves.toMatchObject({
      offset: 0,
      size: 0,
      data: "",
      sha256: createHash("sha256").digest("hex"),
    });
    await expect(readExplorerBinaryTransferChunk(file, { offset: -1 }, allowed)).rejects.toThrow(
      "Invalid artifact offset",
    );
    await truncate(target, BINARY_TRANSFER_MAX_BYTES + 1);
    await expect(readExplorerBinaryTransferChunk(file, { offset: 0 }, allowed)).rejects.toThrow(
      "transfer limit",
    );
  });
});

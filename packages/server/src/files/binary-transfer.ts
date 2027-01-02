import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";

export const BINARY_TRANSFER_CHUNK_BYTES = 128 * 1024;
export const BINARY_TRANSFER_MAX_BYTES = 64 * 1024 * 1024;

export function assertBinaryTransferPath(relativePath: string): void {
  if (
    !relativePath ||
    relativePath.length > 1024 ||
    /[\\:\p{Cc}]/u.test(relativePath) ||
    relativePath.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error("Artifact path must be relative to the workspace");
  }
}

async function readChunk(handle: FileHandle, offset: number, size: number): Promise<Buffer> {
  const chunk = Buffer.alloc(Math.min(BINARY_TRANSFER_CHUNK_BYTES, size - offset));
  let read = 0;
  while (read < chunk.length) {
    const { bytesRead } = await handle.read(chunk, read, chunk.length - read, offset + read);
    if (!bytesRead) throw new Error("File changed during transfer");
    read += bytesRead;
  }
  return chunk;
}

export async function readBinaryTransferChunk(
  handle: FileHandle,
  size: number,
  offset: number,
): Promise<{ data: string; sha256?: string }> {
  if (size > BINARY_TRANSFER_MAX_BYTES)
    throw new Error("Artifact exceeds the 64 MiB transfer limit");
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > size ||
    (offset === size && size !== 0) ||
    offset % BINARY_TRANSFER_CHUNK_BYTES !== 0
  ) {
    throw new Error("Invalid artifact offset");
  }
  const chunk = await readChunk(handle, offset, size);
  const data = chunk.toString("base64");
  if (offset + chunk.length < size) return { data };

  const hash = createHash("sha256");
  for (let position = 0; position < offset; position += BINARY_TRANSFER_CHUNK_BYTES) {
    hash.update(await readChunk(handle, position, size));
  }
  return { data, sha256: hash.update(chunk).digest("hex") };
}

import { readFileSync } from "node:fs";
import { PluginIdSchema } from "@getpaseo/protocol/messages";
import { PluginRegistryIdentitySchema } from "@getpaseo/protocol/plugin-registry";
import { z } from "zod";

// COMPAT(plugin-source-record): Older Git records omit kind and carry redundant artifact fields.
export const ManagedPluginRecordSchema = z.union([
  z.object({
    kind: z.literal("git").default("git"),
    remote: z.string().min(1),
    registry: PluginRegistryIdentitySchema.optional(),
  }),
  z.object({ kind: z.literal("npm"), registry: PluginRegistryIdentitySchema.optional() }),
]);
export type ManagedPluginRecord = z.infer<typeof ManagedPluginRecordSchema>;

export function readManagedRecords(metadataPath: string): {
  records: Record<string, ManagedPluginRecord>;
  damaged: boolean;
} {
  // Valid plugin IDs can coincide with Object.prototype keys.
  const records: Record<string, ManagedPluginRecord> = Object.create(null);
  let raw: string;
  try {
    raw = readFileSync(metadataPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { records, damaged: false };
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { records, damaged: true };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { records, damaged: true };
  }
  let damaged = false;
  for (const [id, entry] of Object.entries(value)) {
    const record = ManagedPluginRecordSchema.safeParse(entry);
    if (PluginIdSchema.safeParse(id).success && record.success) {
      records[id] = record.data;
    } else {
      damaged = true;
    }
  }
  return { records, damaged };
}

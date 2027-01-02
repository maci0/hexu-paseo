import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { EVENT_TOPIC_MAX_BYTES } from "@getpaseo/protocol/events";
import { DaemonPermissionSchema } from "@getpaseo/protocol/daemon-permissions";
import { PluginIdSchema, PluginRequirementsSchema } from "@getpaseo/protocol/plugin-config";
import {
  assertPluginCompatibility,
  validatePluginRequirements,
} from "@getpaseo/protocol/plugin-requirements";
import { compileEventPattern, compilePluginPublishPatterns } from "../events/index.js";

const MANIFEST_FILENAME = "paseo-plugin.json";
const PluginBuildCommandSchema = z
  .array(z.string().refine((argument) => argument.trim().length > 0))
  .min(1);
// Manifest asset paths use forward slashes and stay inside the plugin package.
const PluginAssetPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value === value.trim() &&
      !value.startsWith("/") &&
      !/[\\:?#\p{Cc}]/u.test(value) &&
      !value.split("/").includes("..") &&
      !value.endsWith("/") &&
      value.split("/").at(-1) !== ".",
    "Expected a relative file path inside the plugin package",
  );
const WasmPath = PluginAssetPathSchema.refine((value) => value.endsWith(".wasm"));
const WasmManifest = z
  .strictObject({
    abi: z.literal(1),
    ui: WasmPath.optional(),
    server: WasmPath.optional(),
  })
  .refine(({ ui, server }) => ui || server, "Missing WASM role");
const PluginEventSubscriptionManifestSchema = z.strictObject({
  pattern: z.string().min(1).max(EVENT_TOPIC_MAX_BYTES),
  maxBatch: z.number().int().min(1).max(64).default(16),
});
const PluginEventsManifestSchema = z.strictObject({
  publishes: z.array(z.string().min(1).max(EVENT_TOPIC_MAX_BYTES)).max(32).optional(),
  subscribes: z.array(PluginEventSubscriptionManifestSchema).max(16).optional(),
  permissions: z.array(DaemonPermissionSchema).max(16).optional(),
});
export const PluginManifestPermissionSchema = z.enum(["network", "loopback_http"]);
export type PluginManifestPermission = z.infer<typeof PluginManifestPermissionSchema>;
const DeclarativeUiScreenSchema = z.object({
  id: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(256),
  icon: z.string().trim().min(1).max(64).optional(),
  isSettings: z.boolean().optional(),
});
const DeclarativeUiManifest = z.object({
  schema: z.literal("hexu.ui.elements@1").optional(),
  renderMethod: z.string().trim().min(1).max(96).optional(),
  actionMethod: z.string().trim().min(1).max(96).optional(),
  subscriptionMethod: z.string().trim().min(1).max(96).optional(),
  screens: z.array(DeclarativeUiScreenSchema).max(16).optional(),
});
const PluginManifestSchema = z
  .object({
    id: PluginIdSchema,
    name: z.string().trim().min(1).optional(),
    description: z.string().trim().min(1).optional(),
    icon: PluginAssetPathSchema.refine(
      (value) => /\.png$/i.test(value),
      "Expected a relative path to a PNG",
    ).optional(),
    media: z.array(z.union([PluginAssetPathSchema, z.url({ protocol: /^https$/ })])).optional(),
    requirements: PluginRequirementsSchema.strip().optional(),
    permissions: z.array(PluginManifestPermissionSchema).max(16).optional(),
    build: z.array(PluginBuildCommandSchema).min(1).optional(),
    wasm: WasmManifest.optional(),
    events: PluginEventsManifestSchema.optional(),
    ui: DeclarativeUiManifest.optional(),
    managerActions: z.unknown().optional(),
    managerSummary: z.unknown().optional(),
  })
  .refine(
    (manifest) => !(manifest.wasm && manifest.build),
    "WASM plugins cannot run build commands",
  )
  .superRefine((manifest, ctx) => {
    if (!manifest.events) return;
    if (manifest.events.publishes) {
      try {
        compilePluginPublishPatterns(manifest.id, manifest.events.publishes);
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          path: ["events", "publishes"],
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (manifest.events.subscribes) {
      for (let i = 0; i < manifest.events.subscribes.length; i++) {
        const entry = manifest.events.subscribes[i];
        try {
          compileEventPattern(entry.pattern);
        } catch (error) {
          ctx.addIssue({
            code: "custom",
            path: ["events", "subscribes", i, "pattern"],
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  });

export function hasLoopbackHttpManifestPermission(
  manifest: Pick<PluginManifest, "permissions">,
): boolean {
  return Boolean(
    manifest.permissions?.some(
      (permission) => permission === "loopback_http" || permission === "network",
    ),
  );
}

const KNOWN_REQUIREMENT_KEYS = new Set(Object.keys(PluginRequirementsSchema.shape));

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export async function readPluginManifest(directory: string): Promise<PluginManifest> {
  const manifestPath = path.join(directory, MANIFEST_FILENAME);
  const info = await stat(manifestPath).catch(() => null);
  if (!info?.isFile()) throw new Error(`Plugin manifest is missing: ${manifestPath}`);
  const raw: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
  const rawRequirements =
    typeof raw === "object" && raw !== null ? Reflect.get(raw, "requirements") : undefined;
  if (
    typeof rawRequirements === "object" &&
    rawRequirements !== null &&
    !Array.isArray(rawRequirements)
  ) {
    const unknown = Object.keys(rawRequirements).filter((key) => !KNOWN_REQUIREMENT_KEYS.has(key));
    if (unknown.length > 0) {
      console.warn(
        `[Plugins] Manifest ${manifestPath} ignored unknown requirements keys: ${unknown.join(", ")}`,
      );
    }
  }
  const manifest = PluginManifestSchema.parse(raw);
  validatePluginRequirements(manifest.requirements);
  return manifest;
}

/** The manifest of a plugin this daemon is about to run: right ID, satisfied requirements. */
export async function readDaemonPluginManifest(input: {
  directory: string;
  version: string;
  builtinId?: string;
}): Promise<PluginManifest> {
  const { directory, version, builtinId } = input;
  const manifest = await readPluginManifest(directory);
  if (builtinId !== undefined && manifest.id !== builtinId) {
    throw new Error(`Built-in plugin ${builtinId} has manifest ID ${manifest.id}`);
  }
  assertPluginCompatibility({ ...manifest, version, runtime: "daemon" });
  return manifest;
}

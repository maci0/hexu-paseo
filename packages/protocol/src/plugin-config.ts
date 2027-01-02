import { z } from "zod";

export const PluginIdSchema = z.string().regex(/^[a-z][a-z0-9-]*$/);
// Semver validation belongs at the manifest/runtime boundary, not on the wire.
export const PluginRequirementsSchema = z.object({
  paseo: z.string().optional(),
  app: z.string().optional(),
});
export type PluginRequirements = z.infer<typeof PluginRequirementsSchema>;

export const LoopbackHttpGrantSchema = z.object({
  enabled: z.boolean(),
  /** Host-side secret reference (for example "env:HEXU_LOOPBACK_LLM_TOKEN"). Never chosen by the guest. */
  authSecretRef: z.string().min(1).max(128).optional(),
  /** Enforce host-side Bearer auth before invoking the plugin (default: true, fail-closed). */
  requireAuth: z.boolean().optional(),
  /** Provider IDs the plugin may list and invoke via loopback HTTP. */
  allowedProviders: z.array(z.string().min(1).max(128)).max(32).optional(),
  /** Optional model IDs or "provider/model" targets the plugin may invoke. */
  allowedModels: z.array(z.string().min(1).max(256)).max(64).optional(),
  /** Allow ephemeral provider turns to invoke filesystem/shell/provider tools (default: false). */
  allowTools: z.boolean().optional(),
  /** Optional port allowlist for loopback HTTP binding. */
  allowedPorts: z.array(z.number().int().min(1).max(65535)).max(8).optional(),
  /** Maximum concurrent in-flight loopback HTTP requests (default: 4, max: 32). */
  maxConcurrency: z.number().int().min(1).max(32).optional(),
  /** Maximum loopback HTTP requests per 60-second window (default: 60, max: 600). */
  maxRequestsPerMinute: z.number().int().min(1).max(600).optional(),
  /** Maximum estimated/reported tokens per 60-second window (default: 200000, max: 10000000). */
  maxTokensPerMinute: z.number().int().min(1).max(10_000_000).optional(),
});
export type LoopbackHttpGrant = z.infer<typeof LoopbackHttpGrantSchema>;

export const PluginCapabilitiesGrantSchema = z.object({
  loopbackHttp: z.union([z.boolean(), LoopbackHttpGrantSchema]).optional(),
});
export type PluginCapabilitiesGrant = z.infer<typeof PluginCapabilitiesGrantSchema>;

export const DirectoryPluginSourceSchema = z.object({
  source: z.literal("directory"),
  path: z.string().min(1),
  enabled: z.boolean().optional(),
  // COMPAT(pluginRequired): added in v0.20.4, older configs and daemons omit this field; remove compat note after 2027-06-09.
  required: z.boolean().optional(),
  /** Explicit host capability grants for this plugin (default-off / fail-closed). */
  capabilities: PluginCapabilitiesGrantSchema.optional(),
});

export const PluginSourceSchema = z.discriminatedUnion("source", [DirectoryPluginSourceSchema]);

export type PluginSource = z.infer<typeof PluginSourceSchema>;

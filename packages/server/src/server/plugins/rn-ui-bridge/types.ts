import { z } from "zod";

export const UI_BRIDGE_RENDER_METHOD = "hexu.ui_bridge.render";
export const UI_BRIDGE_ACTION_METHOD = "hexu.ui_bridge.action";

export const UI_ELEMENTS_SCHEMA_V1 = "hexu.ui.elements@1";

export type BridgeSourceKind = "wasm-ui" | "declarative-ui";

export type BridgeSemanticTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "danger"
  | "muted";

export interface BridgeScreenMeta {
  /** Normalized Paseo contribution ID matching /^[a-z][a-z0-9-]*$/ */
  id: string;
  /** Original screen ID emitted by ui.wasm or declarative UI */
  rawId: string;
  title: string;
  icon?: string;
  isSettings?: boolean;
}

export interface BridgeCommandMeta {
  /** Normalized Paseo slash command name matching /^[a-z][a-z0-9-]*$/ */
  name: string;
  /** Original command ID (e.g. "/loopback-llm") */
  rawId: string;
  title: string;
  context: "workspace" | "agent";
  argumentHint: string;
  screenId?: string;
}

export interface BridgeMetadata {
  pluginId: string;
  pluginName: string;
  sourceKind: BridgeSourceKind;
  screens: BridgeScreenMeta[];
  commands: BridgeCommandMeta[];
  subscriptionMethod?: string;
}

export interface BridgeEffect {
  kind: "copy" | "toast" | "openScreen" | "openUrl";
  text?: string;
  message?: string;
  variant?: string;
  screenId?: string;
  url?: string;
}

export interface BridgeUiNode {
  kind: string;
  id?: string;
  rawKind?: string;
  [key: string]: unknown;
}

export interface BridgeScreenSnapshot {
  id: string;
  title: string;
  tree: BridgeUiNode;
}

export interface BridgeRenderResponse {
  schema: string;
  revision: number;
  gen: number;
  streamCursor?: number;
  screen: BridgeScreenSnapshot;
  screens: Array<{ id: string; title: string }>;
  effects: BridgeEffect[];
  redacted?: boolean;
}

export const BridgeRenderInputSchema = z.object({
  screenId: z.string().max(128).optional(),
  sessionId: z.string().max(128).optional(),
  params: z.record(z.string().max(64), z.string().max(512)).optional(),
});

export type BridgeRenderInput = z.infer<typeof BridgeRenderInputSchema>;

export const BridgeActionEventSchema = z.object({
  kind: z.string().min(1).max(64),
  id: z.string().max(128).optional(),
  elementId: z.string().max(128).optional(),
  actionId: z.string().max(128).optional(),
  fieldId: z.string().max(128).optional(),
  value: z.unknown().optional(),
  stage: z.enum(["direct", "armed", "confirmed", "cancelled"]).optional(),
  confirmToken: z.string().max(256).optional(),
  gen: z.number().int().nonnegative().optional(),
});

export const BridgeActionInputSchema = z.object({
  screenId: z.string().max(128).optional(),
  sessionId: z.string().max(128).optional(),
  runId: z.string().max(128).optional(),
  baseRevision: z.number().int().nonnegative().optional(),
  clientMutationId: z.string().max(128).optional(),
  drafts: z.record(z.string().max(128), z.string().max(4096)).optional(),
  event: BridgeActionEventSchema,
});

export type BridgeActionInput = z.infer<typeof BridgeActionInputSchema>;

export function normalizeContributionId(raw: string, fallbackPrefix = "screen"): string {
  const cleaned = raw
    .trim()
    .replace(/^\/+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  if (/^[a-z][a-z0-9-]*$/.test(cleaned)) return cleaned;
  if (/^[0-9]/.test(cleaned)) return `${fallbackPrefix}-${cleaned}`;
  return fallbackPrefix;
}

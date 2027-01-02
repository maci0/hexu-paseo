import type { EventSource } from "@getpaseo/protocol/events";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import {
  compileEventPattern,
  matchesCompiledPattern,
  type CompiledEventPattern,
} from "./topics.js";

/**
 * Reserved namespaces owned exclusively by Core and the Daemon.
 * Plugins and RPC callers can never publish into these namespaces.
 */
export const RESERVED_EVENT_NAMESPACES: ReadonlySet<string> = new Set([
  "agent",
  "workspace",
  "daemon",
  "plugin",
  "provider",
  "session",
  "board",
  "system",
  "connector",
  "rpc",
  "_inbox",
]);

/**
 * Logical permissions accepted by the event bus ACL.
 * Supports Paseo's canonical `DaemonPermission` values plus the logical `agent.read` alias
 * (which maps to `workspace.read` on Paseo sessions).
 */
export type EventCapability = DaemonPermission | "agent.read";

export class EventAccessDeniedError extends Error {
  readonly code = "access_denied" as const;
  readonly requiredPermissions: readonly EventCapability[];

  constructor(
    message: string,
    requiredPermissions: readonly EventCapability[] = [],
  ) {
    super(message);
    this.name = "EventAccessDeniedError";
    this.requiredPermissions = requiredPermissions;
  }
}

export interface PluginEventPolicy {
  readonly publishes: readonly CompiledEventPattern[];
  readonly subscribePermissions?: readonly EventCapability[];
}

export interface EventPublishAuthContext {
  readonly source: EventSource;
  readonly callerPermissions?: readonly EventCapability[];
  readonly pluginPolicy?: PluginEventPolicy;
  readonly viaRpc?: boolean;
}

/**
 * Explicit workspace visibility scope: NEVER treat an empty set as global ("all").
 */
export type WorkspaceEventScope =
  | { readonly kind: "all" }
  | { readonly kind: "none" }
  | { readonly kind: "set"; readonly workspaceIds: ReadonlySet<string> };

export function workspaceScopeFromIds(
  ids: ReadonlySet<string> | readonly string[] | null | undefined,
): WorkspaceEventScope {
  if (ids === null || ids === undefined) return { kind: "all" };
  const set = ids instanceof Set ? ids : new Set(ids);
  if (set.size === 0) return { kind: "none" };
  return { kind: "set", workspaceIds: set };
}

export interface EventSubscribeAuthContext {
  readonly permissions: readonly EventCapability[];
  readonly pluginId?: string;
  readonly workspaceScope?: WorkspaceEventScope;
  readonly allowedWorkspaceIds?: ReadonlySet<string> | null;
  readonly getPluginPolicy?: (pluginId: string) => PluginEventPolicy | undefined;
}

export function requiredReadCapabilitiesForNamespace(
  namespace: string,
  customPluginId?: string,
  getPluginPolicy?: (pluginId: string) => PluginEventPolicy | undefined,
): readonly EventCapability[] {
  switch (namespace) {
    case "agent":
    case "session":
      return ["agent.read", "workspace.read", "hub.execute"];
    case "workspace":
    case "board":
      return ["workspace.read", "hub.execute"];
    case "plugin":
    case "daemon":
    case "provider":
    case "system":
    case "connector":
    case "rpc":
      return ["daemon.read"];
    case "custom": {
      if (customPluginId) {
        const declared = getPluginPolicy?.(customPluginId)?.subscribePermissions;
        if (declared && declared.length > 0) return declared;
      }
      return ["daemon.read", "workspace.read"];
    }
    default:
      return ["daemon.read"];
  }
}

function hasAnyCapability(
  held: ReadonlySet<string>,
  required: readonly EventCapability[],
): boolean {
  for (const perm of required) {
    if (held.has(perm)) return true;
  }
  return false;
}

/**
 * Enforces publish ownership fail-closed:
 * - Only `core` and `daemon` (never RPC callers) may publish reserved namespaces.
 * - Within `rpc.*`, ONLY metadata-only `rpc.completed` notifications are allowed on the public
 *   pub/sub bus; private unicast RPC calls/replies are strictly isolated in `UnicastRpcRouter`.
 * - Plugins may ONLY publish `custom.<own_plugin_id>.*` matching manifest `events.publishes`.
 * - Non-plugin RPC callers (`events.emit`) may ONLY publish `custom.*` and require
 *   `daemon.manage` or `workspace.write`.
 */
export function assertCanPublishEvent(
  topic: string,
  topicSegments: readonly string[],
  context: EventPublishAuthContext,
): void {
  const namespace = topicSegments[0];

  if (namespace === "_inbox" || (namespace === "rpc" && topic !== "rpc.completed")) {
    throw new EventAccessDeniedError(
      `Private RPC topic "${topic}" cannot be published to the public pub/sub bus; use UnicastRpcRouter`,
    );
  }

  if (context.source.kind === "plugin") {
    const pluginId = context.source.pluginId;
    if (!pluginId) {
      throw new EventAccessDeniedError("Plugin event source must include pluginId");
    }
    if (RESERVED_EVENT_NAMESPACES.has(namespace)) {
      throw new EventAccessDeniedError(
        `Plugin "${pluginId}" cannot publish to reserved namespace "${namespace}.*"`,
      );
    }
    if (namespace !== "custom" || topicSegments.length < 3 || topicSegments[1] !== pluginId) {
      throw new EventAccessDeniedError(
        `Plugin "${pluginId}" may only publish under "custom.${pluginId}.*" (got "${topic}")`,
      );
    }
    const allowedPatterns = context.pluginPolicy?.publishes ?? [];
    const declared = allowedPatterns.some((pattern) =>
      matchesCompiledPattern(pattern, topic, topicSegments),
    );
    if (!declared) {
      throw new EventAccessDeniedError(
        `Plugin "${pluginId}" must declare "${topic}" in paseo-plugin.json events.publishes`,
      );
    }
    return;
  }

  if (context.viaRpc) {
    if (
      RESERVED_EVENT_NAMESPACES.has(namespace) ||
      namespace !== "custom" ||
      topicSegments.length < 3
    ) {
      throw new EventAccessDeniedError(
        `RPC events.emit may only publish under "custom.<namespace>.*" (got "${topic}")`,
      );
    }
    const held = new Set<string>(context.callerPermissions ?? []);
    const required: readonly EventCapability[] = ["daemon.manage", "workspace.write"];
    if (!hasAnyCapability(held, required)) {
      throw new EventAccessDeniedError(
        `Caller lacks permission to emit custom event "${topic}"`,
        required,
      );
    }
    return;
  }

  return;
}

/**
 * Validates subscribe / list authorization at subscription time (fail-closed).
 */
export function assertCanSubscribePattern(
  pattern: CompiledEventPattern,
  context: EventSubscribeAuthContext,
): void {
  const held = new Set<string>(context.permissions);
  const first = pattern.segments[0];

  if (first === ">" || first === "*") {
    const anyRead: readonly EventCapability[] = [
      "daemon.read",
      "workspace.read",
      "agent.read",
      "hub.execute",
    ];
    if (!hasAnyCapability(held, anyRead)) {
      throw new EventAccessDeniedError(
        `Caller is not authorized to subscribe to "${pattern.raw}"`,
        anyRead,
      );
    }
    return;
  }

  const customPluginId =
    first === "custom" &&
    pattern.segments.length >= 2 &&
    pattern.segments[1] !== "*" &&
    pattern.segments[1] !== ">"
      ? pattern.segments[1]
      : undefined;

  if (first === "custom" && customPluginId && context.pluginId === customPluginId) {
    return;
  }

  const required = requiredReadCapabilitiesForNamespace(
    first,
    customPluginId,
    context.getPluginPolicy,
  );
  if (!hasAnyCapability(held, required)) {
    throw new EventAccessDeniedError(
      `Caller is not authorized to subscribe to "${pattern.raw}"`,
      required,
    );
  }
}

export function canReadEvent(
  topicSegments: readonly string[],
  workspaceId: string | undefined,
  context: EventSubscribeAuthContext,
): boolean {
  const namespace = topicSegments[0];
  const scope: WorkspaceEventScope =
    context.workspaceScope ?? workspaceScopeFromIds(context.allowedWorkspaceIds);

  const isWorkspaceScopedNamespace =
    namespace === "workspace" || namespace === "board" || namespace === "agent" || namespace === "session";

  if (scope.kind === "none") {
    if (workspaceId !== undefined || isWorkspaceScopedNamespace) {
      return false;
    }
  } else if (scope.kind === "set") {
    if (workspaceId !== undefined) {
      if (!scope.workspaceIds.has(workspaceId)) return false;
    } else if (isWorkspaceScopedNamespace) {
      return false;
    }
  }

  const customPluginId = namespace === "custom" ? topicSegments[1] : undefined;
  if (namespace === "custom" && customPluginId && context.pluginId === customPluginId) {
    return true;
  }

  const held = new Set<string>(context.permissions);
  const required = requiredReadCapabilitiesForNamespace(
    namespace,
    customPluginId,
    context.getPluginPolicy,
  );
  return hasAnyCapability(held, required);
}

export function compilePluginPublishPatterns(
  pluginId: string,
  patterns: readonly string[] | undefined,
): CompiledEventPattern[] {
  if (!patterns || patterns.length === 0) return [];
  return patterns.map((raw) => {
    const compiled = compileEventPattern(raw);
    if (
      compiled.segments.length < 3 ||
      compiled.segments[0] !== "custom" ||
      compiled.segments[1] !== pluginId
    ) {
      throw new EventAccessDeniedError(
        `Plugin "${pluginId}" manifest events.publishes entry "${raw}" must stay under "custom.${pluginId}.*"`,
      );
    }
    return compiled;
  });
}

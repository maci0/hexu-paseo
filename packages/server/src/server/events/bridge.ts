import type { DaemonEventBus } from "./bus.js";

export interface AgentLifecycleBridgeEvent {
  readonly type: string;
  readonly agentId?: string;
  readonly agent?: {
    readonly id: string;
    readonly workspaceId?: string | null;
    readonly status?: string;
    readonly lifecycle?: string;
    readonly provider?: string;
    readonly internal?: boolean;
  };
}

export interface WorkspaceMutationBridgeEvent {
  readonly kind: string;
  readonly workspace?: {
    readonly id?: string;
    readonly workspaceId?: string;
    readonly name?: string;
    readonly branch?: string | null;
    readonly workspaceKind?: string;
    readonly archivedAt?: string | null;
  } | null;
}

export interface PluginLifecycleBridgeEvent {
  readonly kind: "loaded" | "draining" | "unloaded";
  readonly pluginId: string;
  readonly runtime?: "node" | "wasm" | "client_only";
}

export interface RpcCompletedBridgeInput {
  readonly method: string;
  readonly target?: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly callerKind: string;
}

/**
 * RPC message types that never emit `rpc.completed` to prevent feedback loops and ring flooding
 * while clients observe the event bus or maintain heartbeats.
 */
const RPC_OBSERVABILITY_SKIP_PREFIXES = ["events."];
const RPC_OBSERVABILITY_SKIP_EXACT = new Set([
  "ping",
  "client_heartbeat",
  "subscription.release.request",
]);

export function shouldEmitRpcCompleted(method: string): boolean {
  if (RPC_OBSERVABILITY_SKIP_EXACT.has(method)) return false;
  for (const prefix of RPC_OBSERVABILITY_SKIP_PREFIXES) {
    if (method.startsWith(prefix)) return false;
  }
  return true;
}

function deriveRpcTarget(method: string): string {
  if (method.startsWith("agent") || method.includes("_agent")) return "agent";
  if (method.startsWith("workspace") || method.includes("workspace")) return "workspace";
  if (method.startsWith("plugin.")) return "plugin";
  if (method.startsWith("provider") || method.includes("provider")) return "provider";
  if (method.startsWith("daemon.") || method.includes("daemon")) return "daemon";
  if (method.startsWith("terminal") || method.includes("terminal")) return "terminal";
  if (method.startsWith("checkout") || method.startsWith("diff.")) return "checkout";
  if (method.startsWith("fs.") || method.startsWith("file")) return "files";
  if (method.startsWith("schedule/") || method.startsWith("loop/")) return "automation";
  return "session";
}

export interface DaemonEventBridge {
  onAgentEvent(event: AgentLifecycleBridgeEvent): void;
  onAgentArchived(agentId: string, workspaceId?: string | null): void;
  onWorkspaceMutation(mutation: WorkspaceMutationBridgeEvent): void;
  onPluginLifecycle(event: PluginLifecycleBridgeEvent): void;
  onProviderFallback(input: {
    agentId?: string;
    workspaceId?: string | null;
    fromProvider: string;
    toProvider: string;
    reason?: string;
  }): void;
  onDaemonInterruptedChanged(input: { interruptedAgentIds: readonly string[] }): void;
  onRpcCompleted(input: RpcCompletedBridgeInput): void;
}

interface AgentLifecycleState {
  status: string;
  lifecycle: string;
  workspaceId?: string;
}

/**
 * Single canonical lifecycle bridge into `DaemonEventBus`.
 * Translates daemon-internal state changes into redacted canonical topics once without altering
 * any existing Paseo hooks or legacy client broadcasts.
 */
export function createDaemonEventBridge(bus: DaemonEventBus): DaemonEventBridge {
  const lastAgentState = new Map<string, AgentLifecycleState>();

  const publishAgentRemoved = (agentId: string): void => {
    const prev = lastAgentState.get(agentId);
    lastAgentState.delete(agentId);
    bus.publish({
      topic: "agent.status.changed",
      source: { kind: "daemon" },
      agentId,
      workspaceId: prev?.workspaceId,
      redaction: "metadata_only",
      payload: {
        previousStatus: prev?.status ?? "unknown",
        status: "removed",
        lifecycle: "removed",
      },
    });
  };

  const publishAgentTurnChange = (
    agent: NonNullable<AgentLifecycleBridgeEvent["agent"]>,
    previousLifecycle: string | undefined,
    { status, lifecycle, workspaceId }: AgentLifecycleState,
  ): void => {
    if (lifecycle === "running" && previousLifecycle !== "running") {
      bus.publish({
        topic: "agent.turn.started",
        source: { kind: "daemon" },
        agentId: agent.id,
        workspaceId,
        redaction: "metadata_only",
        payload: {
          status,
          ...(agent.provider ? { provider: agent.provider } : {}),
        },
      });
    } else if (previousLifecycle === "running" && lifecycle !== "running") {
      bus.publish({
        topic: "agent.turn.finished",
        source: { kind: "daemon" },
        agentId: agent.id,
        workspaceId,
        redaction: "metadata_only",
        payload: {
          status,
          lifecycle,
          ...(agent.provider ? { provider: agent.provider } : {}),
        },
      });
    }
  };

  return {
    onAgentEvent(event) {
      if (event.type === "agent_removed" && event.agentId) {
        publishAgentRemoved(event.agentId);
        return;
      }

      if (event.type !== "agent_state" || !event.agent || event.agent.internal) {
        return;
      }

      const agent = event.agent;
      const status = agent.status ?? agent.lifecycle ?? "unknown";
      const lifecycle = agent.lifecycle ?? status;
      const workspaceId = agent.workspaceId ?? undefined;
      const prev = lastAgentState.get(agent.id);

      lastAgentState.set(agent.id, { status, lifecycle, workspaceId });

      if (!prev || prev.status !== status || prev.lifecycle !== lifecycle) {
        bus.publish({
          topic: "agent.status.changed",
          source: { kind: "daemon" },
          agentId: agent.id,
          workspaceId,
          redaction: "metadata_only",
          payload: {
            previousStatus: prev?.status ?? null,
            status,
            lifecycle,
            ...(agent.provider ? { provider: agent.provider } : {}),
          },
        });
      }

      publishAgentTurnChange(agent, prev?.lifecycle, { status, lifecycle, workspaceId });
    },

    onAgentArchived(agentId, workspaceId) {
      lastAgentState.delete(agentId);
      bus.publish({
        topic: "agent.archived",
        source: { kind: "daemon" },
        agentId,
        workspaceId: workspaceId ?? undefined,
        redaction: "metadata_only",
        payload: {
          archived: true,
        },
      });
    },

    onWorkspaceMutation(mutation) {
      const workspace = mutation.workspace;
      if (!workspace) return;
      const workspaceId = workspace.id ?? workspace.workspaceId;
      if (!workspaceId) return;
      bus.publish({
        topic: "workspace.updated",
        source: { kind: "daemon" },
        workspaceId,
        redaction: "metadata_only",
        payload: {
          kind: mutation.kind,
          ...(workspace.name ? { name: workspace.name } : {}),
          ...(workspace.branch ? { branch: workspace.branch } : {}),
          ...(workspace.workspaceKind ? { workspaceKind: workspace.workspaceKind } : {}),
          archived: Boolean(workspace.archivedAt),
        },
      });
    },

    onPluginLifecycle(event) {
      bus.publish({
        topic: `plugin.${event.kind}`,
        source: { kind: "daemon" },
        redaction: "metadata_only",
        payload: {
          pluginId: event.pluginId,
          ...(event.runtime ? { runtime: event.runtime } : {}),
        },
      });
    },

    onProviderFallback(input) {
      bus.publish({
        topic: "provider.fallback.triggered",
        source: { kind: "daemon" },
        agentId: input.agentId,
        workspaceId: input.workspaceId ?? undefined,
        redaction: "metadata_only",
        payload: {
          fromProvider: input.fromProvider,
          toProvider: input.toProvider,
          ...(input.reason ? { reason: input.reason } : {}),
        },
      });
    },

    onDaemonInterruptedChanged(input) {
      bus.publish({
        topic: "daemon.interrupted.changed",
        source: { kind: "daemon" },
        redaction: "metadata_only",
        payload: {
          count: input.interruptedAgentIds.length,
          agentIds: input.interruptedAgentIds.slice(0, 64),
        },
      });
    },

    onRpcCompleted(input) {
      if (!shouldEmitRpcCompleted(input.method)) return;
      bus.publish({
        topic: "rpc.completed",
        source: { kind: "daemon" },
        redaction: "metadata_only",
        payload: {
          method: input.method,
          target: input.target ?? deriveRpcTarget(input.method),
          durationMs: Math.max(0, Math.round(input.durationMs)),
          ok: input.ok,
          ...(input.errorCode ? { errorCode: input.errorCode } : {}),
          callerKind: input.callerKind,
        },
      });
    },
  };
}

import type { AgentRecordChange, AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import type { WorkspaceRegistry } from "../workspace-registry.js";

export interface AgentTitlePublisher {
  publishAgentTitleChanged(workspaceId: string, agentId: string): boolean;
}

function hasScopeId(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function resolveChangedTitleScope(
  change: AgentRecordChange,
): { workspaceId: string; agentId: string } | null {
  const { previous, next } = change;
  if (!previous || !next) return null;
  if ((previous.title ?? null) === (next.title ?? null)) return null;
  if (previous.internal || next.internal) return null;
  if (!hasScopeId(previous.id) || !hasScopeId(next.id) || previous.id !== next.id) return null;
  if (
    !hasScopeId(previous.workspaceId) ||
    !hasScopeId(next.workspaceId) ||
    previous.workspaceId !== next.workspaceId
  ) {
    return null;
  }
  return { workspaceId: next.workspaceId, agentId: next.id };
}

function isCurrentWorkspaceMember(
  record: StoredAgentRecord | null,
  workspaceId: string,
  agentId: string,
): boolean {
  return (
    record !== null &&
    record.id === agentId &&
    !record.internal &&
    record.workspaceId === workspaceId
  );
}

/**
 * Watches agent storage for title updates on non-internal workspace agents and notifies `publisher`
 * with scope identifiers only, after verifying the workspace exists and the agent still belongs to
 * it.
 */
export function subscribeAgentTitleChanges(
  storage: Pick<AgentStorage, "onRecordChange" | "get">,
  workspaces: Pick<WorkspaceRegistry, "get">,
  publisher: AgentTitlePublisher,
  onError: () => void,
): () => void {
  let disposed = false;

  const reportError = (): void => {
    if (disposed) return;
    try {
      onError();
    } catch {
      // Keep background record-change handling free of unhandled rejections.
    }
  };

  const publishVerifiedTitleChange = async (
    workspaceId: string,
    agentId: string,
  ): Promise<void> => {
    try {
      const workspace = await workspaces.get(workspaceId);
      if (disposed || !workspace || workspace.workspaceId !== workspaceId) {
        return;
      }

      const current = await storage.get(agentId);
      if (disposed || !isCurrentWorkspaceMember(current, workspaceId, agentId)) {
        return;
      }

      const published = publisher.publishAgentTitleChanged(workspaceId, agentId);
      if (!published) {
        reportError();
      }
    } catch {
      reportError();
    }
  };

  const unsubscribe = storage.onRecordChange((change) => {
    if (disposed) return;
    const scope = resolveChangedTitleScope(change);
    if (!scope) return;
    void publishVerifiedTitleChange(scope.workspaceId, scope.agentId);
  });

  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
  };
}

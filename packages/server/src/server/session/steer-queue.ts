import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { AgentMessageDelivery } from "../agent/agent-messages/index.js";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import { isEditableQueueItem } from "../agent/agent-messages/internal/queue-state.js";

type QueueRequest = Extract<
  SessionInboundMessage,
  {
    type: "queue.list.request" | "queue.edit.request" | "queue.delete.request";
  }
>;

export async function handleSteerQueueRequest(
  msg: QueueRequest,
  deps: {
    resolveVisibleAgent(agentId: string): Promise<object>;
    actor: { accountId?: string; permissions: readonly DaemonPermission[] };
    delivery: Pick<AgentMessageDelivery, "list" | "edit" | "withdraw">;
    flush(agentId: string): Promise<void>;
    emit(message: SessionOutboundMessage): void;
  },
): Promise<void> {
  const { requestId, agentId } = msg;
  let error: string | null = null;
  try {
    const target = await deps.resolveVisibleAgent(agentId);
    if ("error" in target) throw new Error(String(target.error));
    if (msg.type === "queue.list.request") {
      const { held, items } = await deps.delivery.list(agentId);
      deps.emit({
        type: "queue.list.response",
        payload: {
          requestId,
          agentId,
          held,
          error: null,
          items: items.map((item) => ({
            id: item.id,
            text: item.text,
            state: item.state,
            held: item.held,
            editable: isEditableQueueItem(item, deps.actor),
          })),
        },
      });
      return;
    }
    if (msg.type === "queue.edit.request") {
      const result = await deps.delivery.edit(agentId, msg.messageId, {
        text: msg.text,
        beforeId: msg.beforeId,
        actor: deps.actor,
      });
      if (result.status !== "edited") error = result.status;
    } else {
      const result = await deps.delivery.withdraw(agentId, msg.messageId);
      if (result.status !== "withdrawn") error = result.status;
    }
    if (error === null) await deps.flush(agentId);
  } catch (cause) {
    error = String(cause);
  }
  const payload = { requestId, agentId, error };
  switch (msg.type) {
    case "queue.list.request":
      return deps.emit({
        type: "queue.list.response",
        payload: { ...payload, held: false, items: [] },
      });
    case "queue.edit.request":
      return deps.emit({ type: "queue.edit.response", payload });
    case "queue.delete.request":
      return deps.emit({ type: "queue.delete.response", payload });
  }
}

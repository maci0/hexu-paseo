import type {
  EventsAckRequest,
  EventsCatalogRequest,
  EventsEmitRequest,
  EventsListRequest,
  EventsSubscribeRequest,
  EventsUnsubscribeRequest,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "../../messages.js";
import type { DaemonPermission } from "../../authorization/index.js";
import type { SessionDelivery, OwnedSubscription } from "../owned-subscriptions/index.js";
import {
  EventAccessDeniedError,
  EventCausalDepthError,
  EventCursorError,
  EventPayloadTooLargeError,
  EventQuotaExceededError,
  InvalidEventPatternError,
  InvalidEventPayloadError,
  InvalidEventTopicError,
  type DaemonEventBus,
  type EventBusSubscriptionHandle,
  type WorkspaceEventScope,
} from "../../events/index.js";

export type EventsInboundMessage =
  | EventsCatalogRequest
  | EventsListRequest
  | EventsSubscribeRequest
  | EventsUnsubscribeRequest
  | EventsAckRequest
  | EventsEmitRequest;

export function isEventsRequest(msg: SessionInboundMessage): msg is EventsInboundMessage {
  return (
    msg.type === "events.catalog.request" ||
    msg.type === "events.list.request" ||
    msg.type === "events.subscribe.request" ||
    msg.type === "events.unsubscribe.request" ||
    msg.type === "events.ack.request" ||
    msg.type === "events.emit.request"
  );
}

export interface EventsSessionOptions {
  readonly eventBus: DaemonEventBus;
  readonly delivery: SessionDelivery;
  readonly emit: (msg: SessionOutboundMessage) => void;
  readonly emitForSource: (msg: SessionOutboundMessage, source?: object) => void;
  readonly getPermissions: () => readonly DaemonPermission[];
  readonly getPluginId: () => string | undefined;
  readonly getPrincipalId?: () => string | undefined;
  readonly getWorkspaceScope?: () => WorkspaceEventScope;
  readonly getAllowedWorkspaceIds?: () => ReadonlySet<string> | null;
}

interface ActiveEventSubscription {
  readonly owner: OwnedSubscription;
  readonly busHandle: EventBusSubscriptionHandle;
}

function resolveSubscribePatterns(msg: EventsSubscribeRequest) {
  if (msg.patterns && msg.patterns.length > 0) return msg.patterns;
  return msg.pattern ? [msg.pattern] : [">"];
}

/**
 * Headless daemon RPC surface for `events.bus` v1 / `events.subscriptions` v1:
 * - `events.catalog.request`
 * - `events.list.request`
 * - `events.subscribe.request`
 * - `events.unsubscribe.request`
 * - `events.ack.request`
 * - `events.emit.request`
 */
export class EventsSession {
  private readonly subscriptions = new Map<string, ActiveEventSubscription>();
  private readonly options: EventsSessionOptions;

  constructor(options: EventsSessionOptions) {
    this.options = options;
  }

  handle(msg: EventsInboundMessage, source?: object): void {
    try {
      switch (msg.type) {
        case "events.catalog.request":
          this.handleCatalog(msg, source);
          return;
        case "events.list.request":
          this.handleList(msg, source);
          return;
        case "events.subscribe.request":
          this.handleSubscribe(msg, source);
          return;
        case "events.unsubscribe.request":
          this.handleUnsubscribe(msg, source);
          return;
        case "events.ack.request":
          this.handleAck(msg, source);
          return;
        case "events.emit.request":
          this.handleEmit(msg, source);
          return;
      }
    } catch (error) {
      this.emitRpcError(msg, error, source);
    }
  }

  close(): void {
    const active = [...this.subscriptions.values()];
    this.subscriptions.clear();
    for (const entry of active) {
      entry.busHandle.unsubscribe();
    }
  }

  /**
   * Releases all active event subscriptions when session permissions or workspace scope change
   * so revoked principals cannot retain stale subscriptions across narrowed grants.
   */
  revokeOnAuthChange(): void {
    const active = [...this.subscriptions.values()];
    this.subscriptions.clear();
    for (const entry of active) {
      entry.busHandle.unsubscribe();
      void entry.owner.release();
    }
  }

  private handleCatalog(msg: EventsCatalogRequest, source?: object): void {
    const result = this.options.eventBus.getCatalog({
      permissions: this.options.getPermissions(),
      pluginId: this.options.getPluginId(),
      allowedWorkspaceIds: this.options.getAllowedWorkspaceIds?.() ?? null,
    });
    this.options.emitForSource(
      {
        type: "events.catalog.response",
        payload: {
          requestId: msg.requestId,
          busEpoch: result.busEpoch,
          topics: [...result.topics],
          ring: result.ring,
          activeSubscriptions: result.activeSubscriptions,
        },
      },
      source,
    );
  }

  private handleList(msg: EventsListRequest, source?: object): void {
    const result = this.options.eventBus.list({
      pattern: msg.pattern,
      sinceSeq: msg.sinceSeq,
      afterSeq: msg.afterSeq,
      busEpoch: msg.busEpoch,
      scopeFilterFingerprint: msg.scopeFilterFingerprint,
      cursor: msg.cursor,
      limit: msg.limit,
      workspaceId: msg.workspaceId,
      agentId: msg.agentId,
      permissions: this.options.getPermissions(),
      principalId: this.options.getPrincipalId?.(),
      pluginId: this.options.getPluginId(),
      workspaceScope: this.options.getWorkspaceScope?.(),
      allowedWorkspaceIds: this.options.getAllowedWorkspaceIds?.() ?? null,
    });
    this.options.emitForSource(
      {
        type: "events.list.response",
        payload: {
          requestId: msg.requestId,
          busEpoch: result.busEpoch,
          scopeFilterFingerprint: result.scopeFilterFingerprint,
          events: [...result.events],
          ring: result.ring,
          ...(result.lagged ? { lagged: result.lagged } : {}),
        },
      },
      source,
    );
  }

  private handleSubscribe(msg: EventsSubscribeRequest, source?: object): void {
    const patterns = resolveSubscribePatterns(msg);

    const bufferedBeforeResponse: SessionOutboundMessage[] = [];
    let responseSent = false;
    let subscriptionId = "";

    const owner = this.options.delivery.begin("events_bus", undefined, () => {
      const entry = this.subscriptions.get(owner.responseId);
      if (entry) {
        this.subscriptions.delete(owner.responseId);
        entry.busHandle.unsubscribe();
      }
    });
    subscriptionId = owner.responseId;

    const pushOrBuffer = (outbound: SessionOutboundMessage): void => {
      if (!responseSent) {
        bufferedBeforeResponse.push(outbound);
        return;
      }
      owner.emit(outbound);
    };

    let busHandle: EventBusSubscriptionHandle;
    try {
      busHandle = this.options.eventBus.subscribe({
        patterns,
        sinceSeq: msg.sinceSeq,
        afterSeq: msg.afterSeq,
        busEpoch: msg.busEpoch,
        scopeFilterFingerprint: msg.scopeFilterFingerprint,
        cursor: msg.cursor,
        workspaceId: msg.workspaceId,
        agentId: msg.agentId,
        permissions: this.options.getPermissions(),
        principalId: this.options.getPrincipalId?.(),
        pluginId: this.options.getPluginId(),
        workspaceScope: this.options.getWorkspaceScope?.(),
        allowedWorkspaceIds: this.options.getAllowedWorkspaceIds?.() ?? null,
        onEvent: (frame) => {
          pushOrBuffer({
            type: "events.event",
            payload: {
              subscriptionId,
              event: frame.envelope,
            },
          });
        },
        onLagged: (lagged, cursor) => {
          pushOrBuffer({
            type: "events.control",
            payload: {
              subscriptionId,
              kind: "lagged",
              reason: lagged.reason,
              busEpoch: lagged.busEpoch,
              dropped: lagged.dropped,
              nextSeq: lagged.nextSeq,
              resyncRequired: true,
              cursor,
              ...(lagged.lagCounter !== undefined ? { lagCounter: lagged.lagCounter } : {}),
              ...(lagged.resyncToken !== undefined ? { resyncToken: lagged.resyncToken } : {}),
            },
          });
        },
      });
    } catch (error) {
      void owner.release();
      throw error;
    }

    this.subscriptions.set(subscriptionId, { owner, busHandle });
    this.options.emitForSource(
      {
        type: "events.subscribe.response",
        payload: {
          requestId: msg.requestId,
          subscriptionId,
          busEpoch: busHandle.busEpoch,
          generation: busHandle.getGeneration(),
          scopeFilterFingerprint: busHandle.scopeFilterFingerprint,
          patterns: [...busHandle.patterns],
          cursor: busHandle.getCursor(),
          ring: busHandle.ring,
        },
      },
      source,
    );
    responseSent = true;

    for (const queued of bufferedBeforeResponse) {
      owner.emit(queued);
    }
  }

  private handleUnsubscribe(msg: EventsUnsubscribeRequest, source?: object): void {
    const entry = this.subscriptions.get(msg.subscriptionId);
    let removed = false;
    if (entry) {
      this.subscriptions.delete(msg.subscriptionId);
      entry.busHandle.unsubscribe();
      void entry.owner.release();
      removed = true;
    }
    this.options.emitForSource(
      {
        type: "events.unsubscribe.response",
        payload: {
          requestId: msg.requestId,
          subscriptionId: msg.subscriptionId,
          removed,
        },
      },
      source,
    );
  }

  private handleAck(msg: EventsAckRequest, source?: object): void {
    const entry = this.subscriptions.get(msg.subscriptionId);
    if (!entry) {
      throw new EventCursorError("invalid_ack", `Unknown subscription "${msg.subscriptionId}"`);
    }
    const cursor = entry.busHandle.ack(msg.busEpoch, msg.deliveredSeq, {
      generation: msg.generation,
      scopeFilterFingerprint: msg.scopeFilterFingerprint,
      resyncComplete: msg.resyncComplete,
      resyncToken: msg.resyncToken,
    });
    // COMPAT(eventCursor): numeric ACK callers still receive numeric sequences.
    const deliveredSeq =
      typeof msg.deliveredSeq === "number" ? entry.busHandle.getAckedSeq() : cursor.deliveredSeq;
    this.options.emitForSource(
      {
        type: "events.ack.response",
        payload: {
          requestId: msg.requestId,
          subscriptionId: msg.subscriptionId,
          busEpoch: cursor.busEpoch,
          generation: cursor.generation,
          deliveredSeq,
          scopeFilterFingerprint: cursor.scopeFilterFingerprint,
          resyncRequired: entry.busHandle.isResyncRequired(),
          cursor: { ...cursor, deliveredSeq },
        },
      },
      source,
    );
    entry.busHandle.flush();
  }

  private handleEmit(msg: EventsEmitRequest, source?: object): void {
    const pluginId = this.options.getPluginId();
    const frame = this.options.eventBus.publish({
      topic: msg.topic,
      source: pluginId ? { kind: "plugin", pluginId } : { kind: "daemon" },
      payload: msg.payload,
      workspaceId: msg.workspaceId,
      agentId: msg.agentId,
      schemaVersion: msg.schemaVersion,
      correlationId: msg.correlationId,
      strictSizeCap: true,
      viaRpc: true,
      callerPermissions: this.options.getPermissions(),
    });
    this.options.emitForSource(
      {
        type: "events.emit.response",
        payload: {
          requestId: msg.requestId,
          event: frame.envelope,
        },
      },
      source,
    );
  }

  private emitRpcError(msg: EventsInboundMessage, error: unknown, source?: object): void {
    let code = "handler_error";
    if (error instanceof EventAccessDeniedError) {
      code = error.code;
    } else if (
      error instanceof EventCausalDepthError ||
      error instanceof EventCursorError ||
      error instanceof EventQuotaExceededError ||
      error instanceof InvalidEventTopicError ||
      error instanceof InvalidEventPatternError ||
      error instanceof InvalidEventPayloadError ||
      error instanceof EventPayloadTooLargeError
    ) {
      code = error.code;
    }
    const message = error instanceof Error ? error.message : String(error);
    this.options.emitForSource(
      {
        type: "rpc_error",
        payload: {
          requestId: msg.requestId,
          requestType: msg.type,
          error: message,
          code,
        },
      },
      source,
    );
  }
}

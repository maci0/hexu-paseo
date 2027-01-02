import { describe, expect, it } from "vitest";
import type { SessionOutboundMessage } from "../../messages.js";
import type { DaemonPermission } from "../../authorization/index.js";
import { DaemonEventBus } from "../../events/index.js";
import { SessionDelivery } from "../owned-subscriptions/index.js";
import { EventsSession } from "./events-session.js";

function createHarness(options?: {
  permissions?: readonly DaemonPermission[];
  pluginId?: string;
  capacity?: number;
}) {
  const eventBus = new DaemonEventBus({ capacity: options?.capacity ?? 16 });
  const sent: SessionOutboundMessage[] = [];
  let source = {};
  const delivery = new SessionDelivery((_src, msg) => {
    sent.push(msg);
  });
  delivery.attach(source, true);

  const session = new EventsSession({
    eventBus,
    delivery,
    emit: (msg) => sent.push(msg),
    emitForSource: (msg) => sent.push(msg),
    getPermissions: () =>
      options?.permissions ?? ["daemon.read", "workspace.read", "workspace.write"],
    getPluginId: () => options?.pluginId,
  });

  const handle = (msg: Parameters<EventsSession["handle"]>[0]) => {
    void delivery.request(source, msg, () => {
      session.handle(msg, source);
    });
  };

  const reconnect = async () => {
    await delivery.detach(source);
    source = {};
    delivery.attach(source, true);
  };

  return { eventBus, session, delivery, sent, handle, reconnect };
}

describe("EventsSession headless RPCs", () => {
  it("preserves a verified wire cursor across disconnects until resync succeeds", async () => {
    const h = createHarness({ capacity: 4 });
    const publish = () =>
      h.eventBus.publish({ topic: "agent.turn.started", source: { kind: "daemon" } });
    const subscribe = (
      cursor?: import("@getpaseo/protocol/events").EventCursor,
      pattern = "agent.>",
    ) => {
      h.sent.length = 0;
      h.handle({ type: "events.subscribe.request", requestId: "subscribe", pattern, cursor });
      const response = h.sent.find((m) => m.type === "events.subscribe.response");
      if (!response) throw new Error("Missing subscribe response");
      return response.payload;
    };
    const getAck = () => {
      const response = h.sent.findLast((m) => m.type === "events.ack.response");
      if (!response) throw new Error("Missing ACK response");
      return response.payload.cursor;
    };
    const first = subscribe();
    publish();
    h.handle({
      type: "events.ack.request",
      requestId: "ack",
      subscriptionId: first.subscriptionId,
      busEpoch: first.busEpoch,
      generation: first.generation,
      deliveredSeq: "1",
    });
    const verified = getAck();
    expect(verified).toMatchObject({ deliveredSeq: "1", generation: 0, needsSnapshot: false });
    await h.reconnect();
    expect(h.eventBus.activeSubscriptionCount).toBe(0);
    publish();
    publish();

    const gap = subscribe(verified, "agent.turn.>");
    const fenced = { ...verified, needsSnapshot: true };
    expect(gap.cursor).toEqual(fenced);
    expect(gap.scopeFilterFingerprint).not.toBe(verified.scopeFilterFingerprint);
    expect(h.sent.find((m) => m.type === "events.control")?.payload.cursor).toEqual(fenced);
    await h.reconnect();
    expect(h.eventBus.activeSubscriptionCount).toBe(0);

    publish();
    const resumed = subscribe(gap.cursor);
    expect(resumed.cursor).toEqual(fenced);
    expect(h.sent.some((m) => m.type === "events.event")).toBe(false);
    const lag = h.sent.find((m) => m.type === "events.control");
    h.handle({
      type: "events.ack.request",
      requestId: "resync",
      subscriptionId: resumed.subscriptionId,
      busEpoch: resumed.busEpoch,
      generation: resumed.generation,
      deliveredSeq: "4",
      resyncComplete: true,
      resyncToken: lag?.payload.resyncToken,
    });
    expect(getAck()).toEqual({
      ...verified,
      deliveredSeq: "4",
      generation: 1,
      needsSnapshot: false,
    });
  });

  it("supports catalog, list, subscribe, replay, lag control frames, ack, unsubscribe, and emit", () => {
    const h = createHarness({ capacity: 4 });

    for (let i = 1; i <= 5; i++) {
      h.eventBus.publish({
        topic: "agent.turn.started",
        source: { kind: "daemon" },
        agentId: "a1",
        workspaceId: "w1",
        payload: { turn: i },
      });
    }

    // 1. Catalog
    h.handle({ type: "events.catalog.request", requestId: "req-cat" });
    const cat = h.sent.find((m) => m.type === "events.catalog.response");
    expect(cat?.type).toBe("events.catalog.response");
    if (cat?.type === "events.catalog.response") {
      expect(cat.payload.busEpoch).toBe(h.eventBus.busEpoch);
      expect(cat.payload.ring.oldestSeq).toBe(2);
      expect(cat.payload.ring.latestSeq).toBe(5);
      expect(cat.payload.topics.some((t) => t.topic === "agent.turn.started")).toBe(true);
    }

    // 2. List with sinceSeq=0 triggers ring_evicted lag frame
    h.handle({
      type: "events.list.request",
      requestId: "req-list",
      pattern: "agent.>",
      sinceSeq: 0,
      limit: 10,
    });
    const listResp = h.sent.find((m) => m.type === "events.list.response");
    expect(listResp?.type).toBe("events.list.response");
    let fp = "";
    if (listResp?.type === "events.list.response") {
      fp = listResp.payload.scopeFilterFingerprint;
      expect(listResp.payload.lagged?.reason).toBe("ring_evicted");
      expect(listResp.payload.events.map((e) => e.seq)).toEqual([2, 3, 4, 5]);
    }

    // 3. Subscribe with validated busEpoch + scopeFilterFingerprint + sinceSeq=4 replays seq 5, then live seq 6
    h.sent.length = 0;
    h.handle({
      type: "events.subscribe.request",
      requestId: "req-sub",
      pattern: "agent.>",
      sinceSeq: 4,
      busEpoch: h.eventBus.busEpoch,
      scopeFilterFingerprint: fp,
    });
    const subResp = h.sent.find((m) => m.type === "events.subscribe.response");
    expect(subResp?.type).toBe("events.subscribe.response");
    const subId =
      subResp?.type === "events.subscribe.response" ? subResp.payload.subscriptionId : "";
    expect(subId).toBeTruthy();

    h.eventBus.publish({
      topic: "agent.turn.finished",
      source: { kind: "daemon" },
      agentId: "a1",
      workspaceId: "w1",
      payload: { turn: 5 },
    });

    const pushedSeqs = h.sent
      .filter(
        (m): m is Extract<SessionOutboundMessage, { type: "events.event" }> =>
          m.type === "events.event",
      )
      .map((m) => m.payload.event.seq);
    expect(pushedSeqs).toEqual([5, 6]);

    // 4. Ack canonical cursor
    h.handle({
      type: "events.ack.request",
      requestId: "req-ack",
      subscriptionId: subId,
      busEpoch: h.eventBus.busEpoch,
      generation: 0,
      scopeFilterFingerprint: fp,
      deliveredSeq: 6,
    });
    const ackResp = h.sent.find((m) => m.type === "events.ack.response");
    expect(ackResp?.type).toBe("events.ack.response");
    if (ackResp?.type === "events.ack.response") {
      expect(ackResp.payload.deliveredSeq).toBe(6);
      expect(ackResp.payload.cursor.busEpoch).toBe(h.eventBus.busEpoch);
      expect(ackResp.payload.cursor.scopeFilterFingerprint).toBe(fp);
    }

    // 5. Unsubscribe stops further delivery
    h.sent.length = 0;
    h.handle({
      type: "events.unsubscribe.request",
      requestId: "req-unsub",
      subscriptionId: subId,
    });
    const unsubResp = h.sent.find((m) => m.type === "events.unsubscribe.response");
    expect(unsubResp?.type).toBe("events.unsubscribe.response");
    if (unsubResp?.type === "events.unsubscribe.response") {
      expect(unsubResp.payload.removed).toBe(true);
    }

    h.eventBus.publish({
      topic: "agent.turn.started",
      source: { kind: "daemon" },
      payload: { turn: 6 },
    });
    expect(h.sent.filter((m) => m.type === "events.event")).toHaveLength(0);

    // 6. Emit custom event succeeds; spoofing reserved namespace returns access_denied rpc_error
    h.handle({
      type: "events.emit.request",
      requestId: "req-emit-ok",
      topic: "custom.cli.ping",
      payload: { hello: "world", apiKey: "sk-live-secret1234567890abcd" },
    });
    const emitResp = h.sent.find((m) => m.type === "events.emit.response");
    expect(emitResp?.type).toBe("events.emit.response");
    if (emitResp?.type === "events.emit.response") {
      expect((emitResp.payload.event.payload as Record<string, unknown>).apiKey).toBe("[REDACTED]");
    }

    h.handle({
      type: "events.emit.request",
      requestId: "req-emit-bad",
      topic: "agent.turn.started",
      payload: {},
    });
    const emitErr = h.sent.find(
      (m) => m.type === "rpc_error" && m.payload.requestId === "req-emit-bad",
    );
    expect(emitErr?.type).toBe("rpc_error");
    if (emitErr?.type === "rpc_error") {
      expect(emitErr.payload.code).toBe("access_denied");
    }

    h.session.close();
  });

  it("enforces fail-closed subscribe ACL for unauthorized callers", () => {
    const h = createHarness({ permissions: ["workspace.read"] });
    h.handle({
      type: "events.subscribe.request",
      requestId: "req-denied",
      pattern: "daemon.>",
    });
    const err = h.sent.find((m) => m.type === "rpc_error" && m.payload.requestId === "req-denied");
    expect(err?.type).toBe("rpc_error");
    if (err?.type === "rpc_error") {
      expect(err.payload.code).toBe("access_denied");
    }
    h.session.close();
  });
});

import { describe, expect, it } from "vitest";
import {
  EventEnvelopeSchema,
  EventCursorSchema,
  EventSequenceSchema,
  EventsAckRequestSchema,
  EventsAckResponseSchema,
  EventsCatalogRequestSchema,
  EventsCatalogResponseSchema,
  EventsControlMessageSchema,
  EventsEmitRequestSchema,
  EventsEmitResponseSchema,
  EventsEventMessageSchema,
  EventsListRequestSchema,
  EventsListResponseSchema,
  EventsSubscribeRequestSchema,
  EventsSubscribeResponseSchema,
  EventsUnsubscribeRequestSchema,
  EventsUnsubscribeResponseSchema,
} from "./events.js";
import { SessionInboundMessageSchema, SessionOutboundMessageSchema } from "./messages.js";
import { findStrictObjectPaths } from "./validation/wire-schema-audit.js";

describe("events protocol schemas", () => {
  it("parses canonical event envelopes with busEpoch, correlationId, and causalDepth", () => {
    const parsed = EventEnvelopeSchema.parse({
      busEpoch: "epoch-01",
      seq: 42,
      eventId: "evt_01",
      topic: "agent.turn.started",
      source: { kind: "daemon" },
      workspaceId: "ws-1",
      agentId: "agent-1",
      occurredAtMs: 1700000000000,
      schemaVersion: 1,
      redaction: "redacted",
      payload: { provider: "codex" },
      correlationId: "corr-1",
      causalDepth: 1,
    });

    expect(parsed.seq).toBe(42);
    expect(parsed.busEpoch).toBe("epoch-01");
    expect(parsed.correlationId).toBe("corr-1");
    expect(parsed.causalDepth).toBe(1);
  });

  it("keeps decimal u64 cursors lossless and validates ACK generations", () => {
    const cursor = {
      busEpoch: "epoch-01",
      generation: 3,
      scopeFilterFingerprint: "fp-01",
      deliveredSeq: "18446744073709551615",
      needsSnapshot: true,
    };
    expect(EventCursorSchema.parse(cursor)).toEqual(cursor);
    expect(EventSequenceSchema.safeParse("18446744073709551616").success).toBe(false);
    expect(EventSequenceSchema.safeParse("99999999999999999999").success).toBe(false);
    expect(EventSequenceSchema.safeParse("01").success).toBe(false);
    expect(EventSequenceSchema.parse(12)).toBe(12);
    const ack = {
      type: "events.ack.request",
      requestId: "ack",
      subscriptionId: "sub-1",
      busEpoch: cursor.busEpoch,
      deliveredSeq: cursor.deliveredSeq,
      resyncComplete: true,
      resyncToken: "spent",
    };
    expect(EventsAckRequestSchema.safeParse(ack).success).toBe(false);
    expect(EventsAckRequestSchema.parse({ ...ack, generation: 3 }).deliveredSeq).toBe(
      cursor.deliveredSeq,
    );
  });

  it("registers all events RPCs including canonical cursor and events.ack in session unions", () => {
    const inbound = [
      { type: "events.catalog.request", requestId: "r1" },
      {
        type: "events.list.request",
        requestId: "r2",
        pattern: "agent.*",
        sinceSeq: 10,
        busEpoch: "epoch-01",
        scopeFilterFingerprint: "fp-01",
        limit: 50,
      },
      {
        type: "events.subscribe.request",
        requestId: "r3",
        pattern: "workspace.>",
        cursor: {
          busEpoch: "epoch-01",
          generation: 0,
          scopeFilterFingerprint: "fp-01",
          deliveredSeq: 5,
        },
      },
      { type: "events.unsubscribe.request", requestId: "r4", subscriptionId: "sub-1" },
      {
        type: "events.ack.request",
        requestId: "r5",
        subscriptionId: "sub-1",
        busEpoch: "epoch-01",
        generation: 0,
        scopeFilterFingerprint: "fp-01",
        deliveredSeq: 12,
      },
      {
        type: "events.emit.request",
        requestId: "r6",
        topic: "custom.demo.ping",
        payload: { ok: true },
      },
    ];
    for (const msg of inbound) {
      expect(SessionInboundMessageSchema.parse(msg)).toMatchObject({ type: msg.type });
    }

    const envelope = {
      busEpoch: "epoch-01",
      seq: 1,
      eventId: "e1",
      topic: "custom.demo.ping",
      source: { kind: "plugin" as const, pluginId: "demo" },
      occurredAtMs: 1700000000000,
      schemaVersion: 1,
      redaction: "redacted" as const,
      payload: { ok: true },
    };
    const ring = { busEpoch: "epoch-01", oldestSeq: 1, latestSeq: 1, capacity: 2048, buffered: 1 };

    const outbound = [
      {
        type: "events.catalog.response",
        payload: {
          requestId: "r1",
          busEpoch: "epoch-01",
          topics: [
            {
              topic: "custom.demo.ping",
              schemaVersion: 1,
              publishers: ["plugin:demo"],
              activeSubscribers: 1,
              publishedCount: 1,
              lastOccurredAtMs: 1700000000000,
            },
          ],
          ring,
          activeSubscriptions: 1,
        },
      },
      {
        type: "events.list.response",
        payload: {
          requestId: "r2",
          busEpoch: "epoch-01",
          scopeFilterFingerprint: "fp-01",
          events: [envelope],
          ring,
        },
      },
      {
        type: "events.subscribe.response",
        payload: {
          requestId: "r3",
          subscriptionId: "sub-1",
          busEpoch: "epoch-01",
          generation: 0,
          scopeFilterFingerprint: "fp-01",
          patterns: ["workspace.>"],
          ring,
        },
      },
      {
        type: "events.unsubscribe.response",
        payload: {
          requestId: "r4",
          subscriptionId: "sub-1",
          removed: true,
        },
      },
      {
        type: "events.ack.response",
        payload: {
          requestId: "r5",
          subscriptionId: "sub-1",
          busEpoch: "epoch-01",
          generation: 0,
          deliveredSeq: 12,
          scopeFilterFingerprint: "fp-01",
          resyncRequired: false,
          cursor: {
            busEpoch: "epoch-01",
            generation: 0,
            scopeFilterFingerprint: "fp-01",
            deliveredSeq: 12,
          },
        },
      },
      {
        type: "events.emit.response",
        payload: {
          requestId: "r6",
          event: envelope,
        },
      },
      {
        type: "events.event",
        payload: {
          subscriptionId: "sub-1",
          event: envelope,
        },
      },
      {
        type: "events.control",
        payload: {
          subscriptionId: "sub-1",
          kind: "lagged",
          reason: "epoch_mismatch",
          busEpoch: "epoch-02",
          dropped: 12,
          nextSeq: 1,
          resyncRequired: true,
        },
      },
    ];
    for (const msg of outbound) {
      expect(SessionOutboundMessageSchema.parse(msg)).toMatchObject({ type: msg.type });
    }
  });

  it("keeps all wire schemas non-strict for forward compatibility", () => {
    const schemas = [
      EventsCatalogRequestSchema,
      EventsListRequestSchema,
      EventsSubscribeRequestSchema,
      EventsUnsubscribeRequestSchema,
      EventsAckRequestSchema,
      EventsEmitRequestSchema,
      EventsCatalogResponseSchema,
      EventsListResponseSchema,
      EventsSubscribeResponseSchema,
      EventsUnsubscribeResponseSchema,
      EventsAckResponseSchema,
      EventsEmitResponseSchema,
      EventsEventMessageSchema,
      EventsControlMessageSchema,
    ];
    for (const schema of schemas) {
      expect(findStrictObjectPaths(schema)).toEqual([]);
    }
  });
});

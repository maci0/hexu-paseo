import { z } from "zod";

export const EVENT_BUS_PROTOCOL_VERSION = 1;
export const EVENT_TOPIC_MAX_BYTES = 256;
export const EVENT_PAYLOAD_MAX_BYTES = 16 * 1024;
export const EVENT_BUS_DEFAULT_CAPACITY = 2048;
export const EVENT_BUS_MAX_CAPACITY = 4096;
export const EVENT_LIST_DEFAULT_LIMIT = 100;
export const EVENT_LIST_MAX_LIMIT = 500;

export const EventSourceKindSchema = z.enum(["core", "daemon", "plugin"]);
export type EventSourceKind = z.infer<typeof EventSourceKindSchema>;

export const EventSourceSchema = z.object({
  kind: EventSourceKindSchema,
  pluginId: z.string().min(1).max(128).optional(),
});
export type EventSource = z.infer<typeof EventSourceSchema>;

export const EventRedactionSchema = z.enum(["redacted", "metadata_only"]);
export type EventRedaction = z.infer<typeof EventRedactionSchema>;

export const EventLagReasonSchema = z.enum([
  "ring_evicted",
  "epoch_mismatch",
  "filter_changed",
  "slow_consumer",
]);
export type EventLagReason = z.infer<typeof EventLagReasonSchema>;

// Keep the exact u64 bound in the structural validator used by generated codecs.
const maxU64 = "18446744073709551615";
const belowMaxU64 = Array.from(maxU64, (digit, index) => {
  const min = index === 0 ? 1 : 0;
  const max = Number(digit) - 1;
  if (max < min) return null;
  return `${maxU64.slice(0, index)}[${min}-${max}][0-9]{${maxU64.length - index - 1}}`;
}).filter((prefix) => prefix !== null);
const decimalU64 = new RegExp(`^(?:0|[1-9][0-9]{0,18}|${belowMaxU64.join("|")}|${maxU64})$`);

export const EventSequenceSchema = z.union([
  z.number().int().nonnegative(),
  z.string().regex(decimalU64),
]);
export type EventSequence = z.infer<typeof EventSequenceSchema>;

export const EventCursorSchema = z.object({
  busEpoch: z.string().min(1).max(128),
  generation: z.number().int().nonnegative().default(0),
  scopeFilterFingerprint: z.string().min(1).max(128),
  deliveredSeq: EventSequenceSchema,
  needsSnapshot: z.boolean().optional(),
});
export type EventCursor = z.infer<typeof EventCursorSchema>;

export const EventEnvelopeSchema = z.object({
  busEpoch: z.string().min(1).max(128).optional(),
  seq: z.number().int().nonnegative(),
  eventId: z.string().min(1).max(128),
  topic: z.string().min(1).max(EVENT_TOPIC_MAX_BYTES),
  source: EventSourceSchema,
  workspaceId: z.string().min(1).max(128).optional(),
  agentId: z.string().min(1).max(128).optional(),
  occurredAtMs: z.number().int().nonnegative(),
  schemaVersion: z.number().int().positive(),
  redaction: EventRedactionSchema,
  payload: z.unknown(),
  correlationId: z.string().min(1).max(128).optional(),
  causalDepth: z.number().int().nonnegative().optional(),
});
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

export const EventLaggedFrameSchema = z.object({
  kind: z.literal("lagged"),
  reason: EventLagReasonSchema,
  busEpoch: z.string().min(1).max(128),
  dropped: z.number().int().nonnegative(),
  nextSeq: z.number().int().nonnegative(),
  resyncRequired: z.literal(true),
  lagCounter: z.number().int().nonnegative().optional(),
  resyncToken: z.string().min(1).max(256).optional(),
});
export type EventLaggedFrame = z.infer<typeof EventLaggedFrameSchema>;

export const EventRingStatsSchema = z.object({
  busEpoch: z.string().min(1).max(128),
  oldestSeq: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  capacity: z.number().int().positive(),
  buffered: z.number().int().nonnegative(),
});
export type EventRingStats = z.infer<typeof EventRingStatsSchema>;

export const EventCatalogTopicSchema = z.object({
  topic: z.string().min(1).max(EVENT_TOPIC_MAX_BYTES),
  schemaVersion: z.number().int().positive(),
  publishers: z.array(z.string().min(1).max(128)),
  activeSubscribers: z.number().int().nonnegative(),
  publishedCount: z.number().int().nonnegative(),
  lastOccurredAtMs: z.number().int().nonnegative().optional(),
});
export type EventCatalogTopic = z.infer<typeof EventCatalogTopicSchema>;

// ============================================================================
// Inbound RPC Messages (Client -> Daemon)
// ============================================================================

export const EventsCatalogRequestSchema = z.object({
  type: z.literal("events.catalog.request"),
  requestId: z.string(),
});
export type EventsCatalogRequest = z.infer<typeof EventsCatalogRequestSchema>;

export const EventsListRequestSchema = z.object({
  type: z.literal("events.list.request"),
  requestId: z.string(),
  pattern: z.string().min(1).max(EVENT_TOPIC_MAX_BYTES).optional(),
  sinceSeq: EventSequenceSchema.optional(),
  afterSeq: EventSequenceSchema.optional(),
  busEpoch: z.string().min(1).max(128).optional(),
  scopeFilterFingerprint: z.string().min(1).max(128).optional(),
  cursor: EventCursorSchema.optional(),
  limit: z.number().int().positive().max(EVENT_LIST_MAX_LIMIT).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  agentId: z.string().min(1).max(128).optional(),
});
export type EventsListRequest = z.infer<typeof EventsListRequestSchema>;

export const EventsSubscribeRequestSchema = z.object({
  type: z.literal("events.subscribe.request"),
  requestId: z.string(),
  pattern: z.string().min(1).max(EVENT_TOPIC_MAX_BYTES).optional(),
  patterns: z.array(z.string().min(1).max(EVENT_TOPIC_MAX_BYTES)).min(1).max(32).optional(),
  sinceSeq: EventSequenceSchema.optional(),
  afterSeq: EventSequenceSchema.optional(),
  busEpoch: z.string().min(1).max(128).optional(),
  scopeFilterFingerprint: z.string().min(1).max(128).optional(),
  cursor: EventCursorSchema.optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  agentId: z.string().min(1).max(128).optional(),
});
export type EventsSubscribeRequest = z.infer<typeof EventsSubscribeRequestSchema>;

export const EventsUnsubscribeRequestSchema = z.object({
  type: z.literal("events.unsubscribe.request"),
  requestId: z.string(),
  subscriptionId: z.string().min(1),
});
export type EventsUnsubscribeRequest = z.infer<typeof EventsUnsubscribeRequestSchema>;

export const EventsAckRequestSchema = z.object({
  type: z.literal("events.ack.request"),
  requestId: z.string(),
  subscriptionId: z.string().min(1),
  busEpoch: z.string().min(1).max(128),
  generation: z.number().int().nonnegative(),
  scopeFilterFingerprint: z.string().min(1).max(128).optional(),
  deliveredSeq: EventSequenceSchema,
  resyncComplete: z.boolean().optional(),
  resyncToken: z.string().min(1).max(256).optional(),
});
export type EventsAckRequest = z.infer<typeof EventsAckRequestSchema>;

export const EventsEmitRequestSchema = z.object({
  type: z.literal("events.emit.request"),
  requestId: z.string(),
  topic: z.string().min(1).max(EVENT_TOPIC_MAX_BYTES),
  payload: z.unknown().optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  agentId: z.string().min(1).max(128).optional(),
  schemaVersion: z.number().int().positive().optional(),
  correlationId: z.string().min(1).max(128).optional(),
});
export type EventsEmitRequest = z.infer<typeof EventsEmitRequestSchema>;

// ============================================================================
// Outbound RPC & Stream Messages (Daemon -> Client)
// ============================================================================

export const EventsCatalogResponseSchema = z.object({
  type: z.literal("events.catalog.response"),
  payload: z.object({
    requestId: z.string(),
    busEpoch: z.string().min(1).max(128),
    topics: z.array(EventCatalogTopicSchema),
    ring: EventRingStatsSchema,
    activeSubscriptions: z.number().int().nonnegative(),
  }),
});
export type EventsCatalogResponse = z.infer<typeof EventsCatalogResponseSchema>;

export const EventsListResponseSchema = z.object({
  type: z.literal("events.list.response"),
  payload: z.object({
    requestId: z.string(),
    busEpoch: z.string().min(1).max(128),
    scopeFilterFingerprint: z.string().min(1).max(128),
    events: z.array(EventEnvelopeSchema),
    ring: EventRingStatsSchema,
    lagged: EventLaggedFrameSchema.optional(),
  }),
});
export type EventsListResponse = z.infer<typeof EventsListResponseSchema>;

export const EventsSubscribeResponseSchema = z.object({
  type: z.literal("events.subscribe.response"),
  payload: z.object({
    requestId: z.string(),
    subscriptionId: z.string(),
    busEpoch: z.string().min(1).max(128),
    generation: z.number().int().nonnegative(),
    scopeFilterFingerprint: z.string().min(1).max(128),
    patterns: z.array(z.string()),
    cursor: EventCursorSchema.optional(),
    ring: EventRingStatsSchema,
  }),
});
export type EventsSubscribeResponse = z.infer<typeof EventsSubscribeResponseSchema>;

export const EventsUnsubscribeResponseSchema = z.object({
  type: z.literal("events.unsubscribe.response"),
  payload: z.object({
    requestId: z.string(),
    subscriptionId: z.string(),
    removed: z.boolean(),
  }),
});
export type EventsUnsubscribeResponse = z.infer<typeof EventsUnsubscribeResponseSchema>;

export const EventsAckResponseSchema = z.object({
  type: z.literal("events.ack.response"),
  payload: z.object({
    requestId: z.string(),
    subscriptionId: z.string(),
    busEpoch: z.string().min(1).max(128),
    generation: z.number().int().nonnegative(),
    deliveredSeq: EventSequenceSchema,
    scopeFilterFingerprint: z.string().min(1).max(128),
    resyncRequired: z.boolean(),
    cursor: EventCursorSchema,
  }),
});
export type EventsAckResponse = z.infer<typeof EventsAckResponseSchema>;

export const EventsEmitResponseSchema = z.object({
  type: z.literal("events.emit.response"),
  payload: z.object({
    requestId: z.string(),
    event: EventEnvelopeSchema,
  }),
});
export type EventsEmitResponse = z.infer<typeof EventsEmitResponseSchema>;

export const EventsEventMessageSchema = z.object({
  type: z.literal("events.event"),
  payload: z.object({
    subscriptionId: z.string(),
    event: EventEnvelopeSchema,
  }),
});
export type EventsEventMessage = z.infer<typeof EventsEventMessageSchema>;

export const EventsControlMessageSchema = z.object({
  type: z.literal("events.control"),
  payload: z.object({
    subscriptionId: z.string(),
    kind: z.literal("lagged"),
    reason: EventLagReasonSchema,
    busEpoch: z.string().min(1).max(128),
    dropped: z.number().int().nonnegative(),
    nextSeq: z.number().int().nonnegative(),
    resyncRequired: z.literal(true),
    lagCounter: z.number().int().nonnegative().optional(),
    resyncToken: z.string().min(1).max(256).optional(),
    cursor: EventCursorSchema.optional(),
  }),
});
export type EventsControlMessage = z.infer<typeof EventsControlMessageSchema>;

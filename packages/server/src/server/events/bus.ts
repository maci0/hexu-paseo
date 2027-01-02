import { createHash, randomUUID } from "node:crypto";
import {
  EVENT_BUS_DEFAULT_CAPACITY,
  EVENT_BUS_MAX_CAPACITY,
  EVENT_LIST_DEFAULT_LIMIT,
  EVENT_LIST_MAX_LIMIT,
  type EventCatalogTopic,
  type EventCursor,
  type EventSequence,
  type EventEnvelope,
  type EventLaggedFrame,
  type EventRedaction,
  type EventRingStats,
  type EventSource,
} from "@getpaseo/protocol/events";
import {
  assertCanPublishEvent,
  assertCanSubscribePattern,
  canReadEvent,
  compilePluginPublishPatterns,
  workspaceScopeFromIds,
  type EventCapability,
  type EventPublishAuthContext,
  type EventSubscribeAuthContext,
  type PluginEventPolicy,
  type WorkspaceEventScope,
} from "./acl.js";
import { sanitizeEventPayload } from "./redaction.js";
import {
  compileEventPattern,
  matchesCompiledPattern,
  TopicSubscriptionIndex,
  validateEventTopic,
  type CompiledEventPattern,
} from "./topics.js";

/** Canonical topic families registered for catalog discoverability (aligned with hexu-core). */
export const CANONICAL_EVENT_TOPICS: readonly string[] = [
  "agent.turn.started",
  "agent.turn.finished",
  "agent.status.changed",
  "agent.archived",
  "workspace.updated",
  "board.card.created",
  "board.card.updated",
  "board.post.created",
  "plugin.loaded",
  "plugin.draining",
  "plugin.unloaded",
  "daemon.interrupted.changed",
  "provider.fallback.triggered",
  "system.egress.audit",
  "connector.health.changed",
  "rpc.completed",
];

export const DEFAULT_MAX_SUBSCRIPTIONS = 512;
export const DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL = 64;
export const DEFAULT_MAX_QUEUED_BYTES_PER_PRINCIPAL = 4 * 1024 * 1024;
export const DEFAULT_MAX_QUEUED_BYTES_TOTAL = 16 * 1024 * 1024;
export const MAX_EVENT_CAUSAL_DEPTH = 4;

export class EventCursorError extends Error {
  readonly code: "epoch_mismatch" | "invalid_ack" | "resync_required";

  constructor(code: "epoch_mismatch" | "invalid_ack" | "resync_required", message: string) {
    super(message);
    this.name = "EventCursorError";
    this.code = code;
  }
}

export class EventQuotaExceededError extends Error {
  readonly code = "quota_exceeded" as const;

  constructor(message: string) {
    super(message);
    this.name = "EventQuotaExceededError";
  }
}

export class EventCausalDepthError extends Error {
  readonly code = "causal_depth_exceeded" as const;

  constructor(depth: number, maxDepth: number = MAX_EVENT_CAUSAL_DEPTH) {
    super(`Event causal hop depth ${depth} exceeds maximum ${maxDepth}`);
    this.name = "EventCausalDepthError";
  }
}

export interface PublishedEventFrame {
  readonly envelope: Readonly<EventEnvelope>;
  /** Single pre-serialized JSON frame shared across all fan-out subscribers. */
  readonly serialized: string;
  /** Single pre-encoded UTF-8 buffer shared across all fan-out subscribers (zero per-subscriber re-encoding). */
  readonly serializedBuffer: Buffer;
  /** UTF-8 byte length of `serialized` for O(1) quota accounting. */
  readonly serializedBytes: number;
}

interface RingRecord {
  readonly envelope: Readonly<EventEnvelope>;
  readonly serialized: string;
  readonly serializedBuffer: Buffer;
  readonly serializedBytes: number;
  readonly segments: readonly string[];
}

interface TopicCatalogRecord {
  schemaVersion: number;
  publishers: Set<string>;
  publishedCount: number;
  lastOccurredAtMs?: number;
}

export interface PublishEventInput {
  readonly topic: string;
  readonly source: EventSource;
  readonly payload?: unknown;
  readonly workspaceId?: string;
  readonly agentId?: string;
  readonly occurredAtMs?: number;
  readonly schemaVersion?: number;
  readonly redaction?: EventRedaction;
  readonly correlationId?: string;
  readonly causalDepth?: number;
  readonly strictSizeCap?: boolean;
  readonly viaRpc?: boolean;
  readonly callerPermissions?: readonly EventCapability[];
}

export interface EventBusSubscribeOptions {
  readonly patterns: readonly string[];
  readonly sinceSeq?: EventSequence;
  readonly afterSeq?: EventSequence;
  readonly busEpoch?: string;
  readonly scopeFilterFingerprint?: string;
  readonly cursor?: EventCursor;
  readonly workspaceId?: string;
  readonly agentId?: string;
  readonly permissions: readonly EventCapability[];
  readonly principalId?: string;
  readonly tenantId?: string;
  readonly grantsEpoch?: string;
  readonly pluginId?: string;
  readonly workspaceScope?: WorkspaceEventScope;
  readonly allowedWorkspaceIds?: ReadonlySet<string> | null;
  readonly maxQueue?: number;
  readonly canAccept?: () => boolean;
  readonly onEvent: (frame: PublishedEventFrame) => void;
  readonly onLagged?: (lagged: EventLaggedFrame, cursor: EventCursor) => void;
}

export interface EventBusAckOptions {
  readonly generation?: number;
  readonly scopeFilterFingerprint?: string;
  readonly resyncComplete?: boolean;
  readonly resyncToken?: string;
}

export interface EventBusSubscriptionHandle {
  readonly id: string;
  readonly busEpoch: string;
  readonly scopeFilterFingerprint: string;
  readonly patterns: readonly string[];
  readonly ring: EventRingStats;
  getGeneration(): number;
  getLagCounter(): number;
  getActiveResyncToken(): string | null;
  getDeliveredSeq(): number;
  getAckedSeq(): number;
  getCursor(): EventCursor;
  isResyncRequired(): boolean;
  ack(busEpoch: string, deliveredSeq: EventSequence, options?: EventBusAckOptions): EventCursor;
  flush(): void;
  unsubscribe(): boolean;
}

export interface EventBusListOptions {
  readonly pattern?: string;
  readonly sinceSeq?: EventSequence;
  readonly afterSeq?: EventSequence;
  readonly busEpoch?: string;
  readonly scopeFilterFingerprint?: string;
  readonly cursor?: EventCursor;
  readonly limit?: number;
  readonly workspaceId?: string;
  readonly agentId?: string;
  readonly permissions: readonly EventCapability[];
  readonly principalId?: string;
  readonly tenantId?: string;
  readonly grantsEpoch?: string;
  readonly pluginId?: string;
  readonly workspaceScope?: WorkspaceEventScope;
  readonly allowedWorkspaceIds?: ReadonlySet<string> | null;
}

export interface EventBusListResult {
  readonly busEpoch: string;
  readonly scopeFilterFingerprint: string;
  readonly events: readonly Readonly<EventEnvelope>[];
  readonly ring: EventRingStats;
  readonly lagged?: EventLaggedFrame;
}

export interface EventBusCatalogResult {
  readonly busEpoch: string;
  readonly topics: readonly EventCatalogTopic[];
  readonly ring: EventRingStats;
  readonly activeSubscriptions: number;
}

interface InternalSubscription {
  readonly id: string;
  readonly principalKey: string;
  readonly scopeFilterFingerprint: string;
  readonly patterns: readonly CompiledEventPattern[];
  readonly workspaceId?: string;
  readonly agentId?: string;
  readonly auth: EventSubscribeAuthContext;
  readonly maxQueue: number;
  readonly canAccept?: () => boolean;
  readonly onEvent: (frame: PublishedEventFrame) => void;
  readonly onLagged?: (lagged: EventLaggedFrame, cursor: EventCursor) => void;
  active: boolean;
  replaying: boolean;
  draining: boolean;
  generation: number;
  lagCounter: number;
  activeResyncToken: string | null;
  resyncCutSeq: number;
  liveBuffer: PublishedEventFrame[];
  /** Ordered bounded FIFO per-subscriber mailbox ensuring strict seq ordering under re-entrant publish. */
  mailbox: PublishedEventFrame[];
  mailboxHead: number;
  queuedBytes: number;
  pendingLag: EventLaggedFrame | null;
  droppedCount: number;
  lastEnqueuedSeq: number;
  lastDeliveredSeq: number;
  ackedSeq: number;
  priorCursor?: EventCursor;
  resyncRequired: boolean;
}

function sourceLabel(source: EventSource): string {
  return source.kind === "plugin" && source.pluginId ? `plugin:${source.pluginId}` : source.kind;
}

/**
 * Computes a deterministic fingerprint over `(patterns, principalId, tenantId, workspaceScope,
 * grantsEpoch, workspaceId, agentId)` so narrowed permissions or changed scope invalidate old
 * cursors fail-closed.
 */
export function computeEventFilterFingerprint(input: {
  readonly patterns: readonly CompiledEventPattern[];
  readonly principalId?: string;
  readonly tenantId?: string;
  readonly workspaceScope?: WorkspaceEventScope | ReadonlySet<string> | null;
  readonly grantsEpoch?: string;
  readonly permissions?: readonly EventCapability[];
  readonly workspaceId?: string;
  readonly agentId?: string;
}): string {
  const normalizedPatterns = [
    ...new Set(input.patterns.map((pattern) => pattern.normalized)),
  ].sort();
  const scope: WorkspaceEventScope =
    input.workspaceScope && "kind" in input.workspaceScope
      ? input.workspaceScope
      : workspaceScopeFromIds(input.workspaceScope as ReadonlySet<string> | null | undefined);
  const normalizedScope = scope.kind === "set" ? [...scope.workspaceIds].sort() : scope.kind;
  const permissions = [...new Set(input.permissions)].sort();
  const effectiveGrantsEpoch = input.grantsEpoch ?? permissions.join(",");
  const canonical = JSON.stringify({
    patterns: normalizedPatterns,
    principalId: input.principalId ?? null,
    tenantId: input.tenantId ?? null,
    workspaceScope: normalizedScope,
    grantsEpoch: effectiveGrantsEpoch,
    ...(input.grantsEpoch === undefined ? {} : { permissions }),
    workspaceId: input.workspaceId ?? null,
    agentId: input.agentId ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export interface DaemonEventBusOptions {
  readonly capacity?: number;
  readonly maxSubscriptions?: number;
  readonly maxSubscriptionsPerPrincipal?: number;
  readonly maxQueuedBytesPerPrincipal?: number;
  readonly maxQueuedBytesTotal?: number;
  readonly maxCausalDepth?: number;
}

/**
 * Single canonical high-performance in-process pub/sub bus (`events.bus` v1 / `events.subscriptions` v1).
 *
 * Security & correctness invariants:
 * 1. `busEpoch` is always a CSPRNG 128-bit UUIDv4 generated per bus incarnation (never a counter).
 *    Non-zero resume cursors require BOTH matching `busEpoch` AND matching `scopeFilterFingerprint`.
 * 2. `scopeFilterFingerprint` hashes `(patterns, principalId, tenantId, workspaceScope, grantsEpoch)`
 *    so narrowed permissions invalidate prior cursors fail-closed.
 * 3. Cursor ACK fencing: `ackedSeq` initializes from the validated resume cursor, ACK checks
 *    `deliveredSeq <= sub.lastDeliveredSeq` (never `latestSeq`), and `resyncRequired` stays true
 *    across `Lagged` until explicit `ack(..., { resyncComplete: true })`.
 * 4. Strictly separated from private unicast RPC (`UnicastRpcRouter`); zero wildcard RPC leak.
 * 5. Ordered bounded per-subscriber FIFO mailbox guarantees strict sequence order even when a
 *    subscriber callback re-entrantly invokes `publish()`.
 * 6. Quota admission enforced BEFORE allocating subscriber buffers or exceeding queued byte caps.
 */
function nextPowerOfTwo(value: number, max: number): number {
  let n = 1;
  while (n < value && n < max) n <<= 1;
  return n;
}

export class DaemonEventBus {
  readonly busEpoch: string;
  readonly capacity: number;
  private readonly ringMask: number;
  readonly maxSubscriptions: number;
  readonly maxSubscriptionsPerPrincipal: number;
  readonly maxQueuedBytesPerPrincipal: number;
  readonly maxQueuedBytesTotal: number;
  readonly maxCausalDepth: number;

  private readonly ring: Array<RingRecord | undefined>;
  private ringHead = 0;
  private ringSize = 0;
  private nextSeq = 1;
  private latestSeq = 0;

  private readonly index = new TopicSubscriptionIndex<InternalSubscription>();
  private readonly subscriptions = new Map<string, InternalSubscription>();
  private readonly subscriptionsByPrincipal = new Map<string, number>();
  private readonly queuedBytesByPrincipal = new Map<string, number>();
  private totalQueuedBytes = 0;

  private readonly catalog = new Map<string, TopicCatalogRecord>();
  private readonly pluginPolicies = new Map<string, PluginEventPolicy>();

  // Reused scratch set for zero-allocation topic fan-out at depth 0.
  private readonly scratchMatched = new Set<InternalSubscription>();
  private matchDepth = 0;
  // Global FIFO drain queue across subscriptions so re-entrant publish() calls strictly append
  // behind in-flight deliveries and never overtake earlier sequence numbers.
  private readonly pendingDrainSubs = new Set<InternalSubscription>();
  private drainLoopRunning = false;

  constructor(options?: DaemonEventBusOptions) {
    this.busEpoch = randomUUID();
    const requested = Math.max(
      1,
      Math.min(EVENT_BUS_MAX_CAPACITY, Math.floor(options?.capacity ?? EVENT_BUS_DEFAULT_CAPACITY)),
    );
    // Power-of-2 ring buffer enables bitwise `& ringMask` wrap-around with zero modulo or O(N) shifts.
    this.capacity = nextPowerOfTwo(requested, EVENT_BUS_MAX_CAPACITY);
    this.ringMask = this.capacity - 1;
    this.maxSubscriptions = Math.max(
      1,
      Math.floor(options?.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS),
    );
    this.maxSubscriptionsPerPrincipal = Math.max(
      1,
      Math.floor(options?.maxSubscriptionsPerPrincipal ?? DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL),
    );
    this.maxQueuedBytesPerPrincipal = Math.max(
      1024,
      Math.floor(options?.maxQueuedBytesPerPrincipal ?? DEFAULT_MAX_QUEUED_BYTES_PER_PRINCIPAL),
    );
    this.maxQueuedBytesTotal = Math.max(
      1024,
      Math.floor(options?.maxQueuedBytesTotal ?? DEFAULT_MAX_QUEUED_BYTES_TOTAL),
    );
    this.maxCausalDepth = Math.max(
      1,
      Math.floor(options?.maxCausalDepth ?? MAX_EVENT_CAUSAL_DEPTH),
    );
    this.ring = Array.from<RingRecord | undefined>({ length: this.capacity });

    for (const topic of CANONICAL_EVENT_TOPICS) {
      this.catalog.set(topic, {
        schemaVersion: 1,
        publishers: new Set<string>(["daemon"]),
        publishedCount: 0,
      });
    }
  }

  registerPluginPolicy(
    pluginId: string,
    policy: {
      publishes?: readonly string[];
      subscribePermissions?: readonly EventCapability[];
    },
  ): void {
    const publishes = compilePluginPublishPatterns(pluginId, policy.publishes);
    this.pluginPolicies.set(pluginId, {
      publishes,
      subscribePermissions: policy.subscribePermissions,
    });
  }

  unregisterPluginPolicy(pluginId: string): void {
    this.pluginPolicies.delete(pluginId);
  }

  getPluginPolicy(pluginId: string): PluginEventPolicy | undefined {
    return this.pluginPolicies.get(pluginId);
  }

  getRingStats(): EventRingStats {
    if (this.ringSize === 0) {
      return {
        busEpoch: this.busEpoch,
        oldestSeq: 0,
        latestSeq: this.latestSeq,
        capacity: this.capacity,
        buffered: 0,
      };
    }
    const oldest = this.ring[this.ringHead]!;
    return {
      busEpoch: this.busEpoch,
      oldestSeq: oldest.envelope.seq,
      latestSeq: this.latestSeq,
      capacity: this.capacity,
      buffered: this.ringSize,
    };
  }

  get activeSubscriptionCount(): number {
    return this.subscriptions.size;
  }

  get currentQueuedBytes(): number {
    return this.totalQueuedBytes;
  }

  validatePublish(input: PublishEventInput): void {
    this.preparePublish(input);
  }

  private preparePublish(input: PublishEventInput) {
    const segments = validateEventTopic(input.topic);
    const causalDepth = input.causalDepth ?? 0;
    if (causalDepth > this.maxCausalDepth) {
      throw new EventCausalDepthError(causalDepth, this.maxCausalDepth);
    }

    const pluginPolicy =
      input.source.kind === "plugin" && input.source.pluginId
        ? this.pluginPolicies.get(input.source.pluginId)
        : undefined;

    const authContext: EventPublishAuthContext = {
      source: input.source,
      callerPermissions: input.callerPermissions,
      pluginPolicy,
      viaRpc: input.viaRpc,
    };
    assertCanPublishEvent(input.topic, segments, authContext);

    const sanitized = sanitizeEventPayload(input.payload, {
      strictSizeCap: input.strictSizeCap ?? (input.viaRpc || input.source.kind === "plugin"),
      redaction: input.redaction,
    });

    return { segments, causalDepth, sanitized };
  }

  publish(input: PublishEventInput): PublishedEventFrame {
    const { segments, causalDepth, sanitized } = this.preparePublish(input);
    if (!Number.isSafeInteger(this.nextSeq)) throw new RangeError("Event sequence exhausted");
    const seq = this.nextSeq++;
    this.latestSeq = seq;
    const occurredAtMs = input.occurredAtMs ?? Date.now();
    const schemaVersion = input.schemaVersion ?? 1;

    const frozenSource: Readonly<EventSource> = Object.freeze(
      input.source.pluginId
        ? { kind: input.source.kind, pluginId: input.source.pluginId }
        : { kind: input.source.kind },
    );

    const envelope: Readonly<EventEnvelope> = Object.freeze({
      busEpoch: this.busEpoch,
      seq,
      eventId: `evt_${seq.toString(36)}_${randomUUID().slice(0, 8)}`,
      topic: input.topic,
      source: frozenSource,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      occurredAtMs,
      schemaVersion,
      redaction: sanitized.redaction,
      payload: sanitized.payload,
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(causalDepth > 0 ? { causalDepth } : {}),
    });

    const serialized = JSON.stringify(envelope);
    const serializedBuffer = Buffer.from(serialized, "utf8");
    const serializedBytes = serializedBuffer.byteLength;
    const frame: PublishedEventFrame = Object.freeze({
      envelope,
      serialized,
      serializedBuffer,
      serializedBytes,
    });

    this.appendToRing({ envelope, serialized, serializedBuffer, serializedBytes, segments });
    this.recordCatalog(input.topic, schemaVersion, frozenSource, occurredAtMs);

    if (this.index.isEmpty) {
      return frame;
    }

    // Phase 1: enqueue `frame` into every matching subscriber's bounded FIFO mailbox BEFORE
    // invoking any callback. Reuse `scratchMatched` at depth 0 for zero per-publish Set allocation.
    const matched = this.matchDepth === 0 ? this.scratchMatched : new Set<InternalSubscription>();
    matched.clear();
    this.matchDepth++;
    try {
      this.index.matchInto(input.topic, segments, matched);
      for (const sub of matched) {
        if (!sub.active) continue;
        if (!this.matchesSubscriptionFilters(sub, envelope, segments)) continue;
        if (sub.replaying) {
          sub.liveBuffer.push(frame);
        } else {
          this.enqueueForSubscriber(sub, frame);
        }
      }
    } finally {
      if (matched === this.scratchMatched) {
        this.scratchMatched.clear();
      }
      this.matchDepth--;
    }

    // Phase 2: drain queued subscriber mailboxes in FIFO order if we are at the outermost call.
    this.runDrainLoop();

    return frame;
  }

  subscribe(options: EventBusSubscribeOptions): EventBusSubscriptionHandle {
    const rawPatterns = options.patterns.length > 0 ? options.patterns : [">"];
    const compiledPatterns = rawPatterns.map((raw) => compileEventPattern(raw));

    const resolvedScope =
      options.workspaceScope ?? workspaceScopeFromIds(options.allowedWorkspaceIds);
    const auth: EventSubscribeAuthContext = {
      permissions: options.permissions,
      pluginId: options.pluginId,
      workspaceScope: resolvedScope,
      getPluginPolicy: (pluginId) => this.pluginPolicies.get(pluginId),
    };

    for (const pattern of compiledPatterns) {
      assertCanSubscribePattern(pattern, auth);
    }

    // Quota admission BEFORE allocating any subscription or replay buffers.
    const principalKey =
      options.principalId ?? (options.pluginId ? `plugin:${options.pluginId}` : "anonymous");
    if (this.subscriptions.size >= this.maxSubscriptions) {
      throw new EventQuotaExceededError(
        `Host event subscription limit reached (${this.maxSubscriptions})`,
      );
    }
    const principalSubs = this.subscriptionsByPrincipal.get(principalKey) ?? 0;
    if (principalSubs >= this.maxSubscriptionsPerPrincipal) {
      throw new EventQuotaExceededError(
        `Principal "${principalKey}" event subscription limit reached (${this.maxSubscriptionsPerPrincipal})`,
      );
    }

    const scopeFilterFingerprint = computeEventFilterFingerprint({
      patterns: compiledPatterns,
      principalId:
        options.principalId ?? (options.pluginId ? `plugin:${options.pluginId}` : undefined),
      tenantId: options.tenantId,
      workspaceScope: resolvedScope,
      grantsEpoch: options.grantsEpoch,
      permissions: options.permissions,
      workspaceId: options.workspaceId,
      agentId: options.agentId,
    });

    const ring = this.getRingStats();
    const resumeCheck = this.evaluateResumeCursor({
      cursor: options.cursor,
      sinceSeq: options.sinceSeq,
      afterSeq: options.afterSeq,
      busEpoch: options.busEpoch,
      scopeFilterFingerprint: options.scopeFilterFingerprint,
      expectedFilterFingerprint: scopeFilterFingerprint,
      ring,
    });

    const id = `evsub_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const maxQueue = Math.max(1, Math.min(4096, options.maxQueue ?? 256));

    const sub: InternalSubscription = {
      id,
      principalKey,
      scopeFilterFingerprint,
      patterns: compiledPatterns,
      workspaceId: options.workspaceId,
      agentId: options.agentId,
      auth,
      maxQueue,
      canAccept: options.canAccept,
      onEvent: options.onEvent,
      onLagged: options.onLagged,
      active: true,
      replaying: true,
      draining: false,
      generation: options.cursor?.generation ?? 0,
      lagCounter: 0,
      activeResyncToken: null,
      resyncCutSeq: 0,
      liveBuffer: [],
      mailbox: [],
      mailboxHead: 0,
      queuedBytes: 0,
      pendingLag: null,
      droppedCount: 0,
      lastEnqueuedSeq: resumeCheck.initialAckedSeq,
      lastDeliveredSeq: resumeCheck.initialAckedSeq,
      ackedSeq: resumeCheck.initialAckedSeq,
      priorCursor: options.cursor && Object.freeze({ ...options.cursor }),
      resyncRequired: Boolean(resumeCheck.lagged),
    };

    this.subscriptions.set(id, sub);
    this.subscriptionsByPrincipal.set(principalKey, principalSubs + 1);
    for (const pattern of compiledPatterns) {
      this.index.add(pattern, sub);
    }

    try {
      this.replayToLive(sub, resumeCheck.replayAfterSeq, resumeCheck.lagged);
    } catch (error) {
      this.unsubscribe(id);
      throw error;
    }

    return {
      id,
      busEpoch: this.busEpoch,
      scopeFilterFingerprint,
      patterns: compiledPatterns.map((p) => p.raw),
      ring,
      getGeneration: () => sub.generation,
      getLagCounter: () => sub.lagCounter,
      getActiveResyncToken: () => sub.activeResyncToken,
      getDeliveredSeq: () => sub.lastDeliveredSeq,
      getAckedSeq: () => sub.ackedSeq,
      getCursor: () => this.subscriptionCursor(sub),
      isResyncRequired: () => sub.resyncRequired,
      ack: (busEpoch, deliveredSeq, ackOptions) => this.ack(id, busEpoch, deliveredSeq, ackOptions),
      flush: () => this.flushSubscriber(sub),
      unsubscribe: () => this.unsubscribe(id),
    };
  }

  /**
   * Explicitly acknowledges a subscription cursor position (`{ busEpoch, generation,
   * scopeFilterFingerprint, deliveredSeq, needsSnapshot }`). Enforces strict ACK fencing:
   * - `busEpoch` must match `this.busEpoch`
   * - `deliveredSeq <= sub.lastDeliveredSeq` (NEVER up to `latestSeq`)
   * - `generation` must match, as must any supplied `scopeFilterFingerprint`
   * - While `resyncRequired` is true, normal ACKs fail closed unless `resyncComplete: true`
   */
  ack(
    subscriptionId: string,
    busEpoch: string,
    sequence: EventSequence,
    options?: EventBusAckOptions,
  ): EventCursor {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub || !sub.active) {
      throw new EventCursorError("invalid_ack", `Unknown subscription "${subscriptionId}"`);
    }
    if (busEpoch !== this.busEpoch) {
      throw new EventCursorError(
        "epoch_mismatch",
        `Subscription ack busEpoch "${busEpoch}" does not match current busEpoch "${this.busEpoch}"`,
      );
    }
    if (
      options?.scopeFilterFingerprint !== undefined &&
      options.scopeFilterFingerprint !== sub.scopeFilterFingerprint
    ) {
      throw new EventCursorError(
        "invalid_ack",
        `Subscription ack scopeFilterFingerprint "${options.scopeFilterFingerprint}" does not match "${sub.scopeFilterFingerprint}"`,
      );
    }
    if (options?.generation !== sub.generation) {
      throw new EventCursorError(
        "invalid_ack",
        `Subscription ack generation ${options?.generation} does not match ${sub.generation}`,
      );
    }
    const deliveredSeq = Number(sequence);
    if (!Number.isSafeInteger(deliveredSeq) || deliveredSeq < 0) {
      throw new EventCursorError(
        "invalid_ack",
        `Ack deliveredSeq ${deliveredSeq} must be a nonnegative integer`,
      );
    }
    if (sub.resyncRequired) {
      this.completeResync(sub, deliveredSeq, options);
      return this.subscriptionCursor(sub);
    }
    if (options.resyncComplete || options.resyncToken !== undefined) {
      throw new EventCursorError("invalid_ack", "No active resync token");
    }
    if (deliveredSeq > sub.lastDeliveredSeq) {
      throw new EventCursorError(
        "invalid_ack",
        `Ack deliveredSeq ${deliveredSeq} exceeds last delivered seq ${sub.lastDeliveredSeq}`,
      );
    }
    if (deliveredSeq > sub.ackedSeq) {
      sub.ackedSeq = deliveredSeq;
      sub.priorCursor = undefined;
    }

    return this.subscriptionCursor(sub);
  }

  private completeResync(
    sub: InternalSubscription,
    deliveredSeq: number,
    options: EventBusAckOptions,
  ): void {
    if (options?.resyncComplete !== true) {
      throw new EventCursorError(
        "resync_required",
        `Subscription "${sub.id}" has an unresynced lag gap; complete resync before acking`,
      );
    }
    if (sub.activeResyncToken === null || options.resyncToken !== sub.activeResyncToken) {
      throw new EventCursorError(
        "resync_required",
        `Subscription "${sub.id}" resyncToken is missing or stale (lagCounter=${sub.lagCounter})`,
      );
    }
    // Validate snapshotSeq covers the lost range AND prior acked cursor (never accept stale snapshot).
    const minRequiredSeq = Math.max(sub.resyncCutSeq, sub.ackedSeq);
    if (deliveredSeq < minRequiredSeq || deliveredSeq > this.latestSeq) {
      throw new EventCursorError(
        "resync_required",
        `Resync snapshotSeq ${deliveredSeq} must cover lost range [${minRequiredSeq}, ${this.latestSeq}]`,
      );
    }
    sub.resyncRequired = false;
    sub.activeResyncToken = null;
    sub.pendingLag = null;
    sub.resyncCutSeq = 0;
    sub.generation++;
    sub.ackedSeq = deliveredSeq;
    sub.priorCursor = undefined;
    for (
      let frame = this.peekMailbox(sub);
      frame && frame.envelope.seq <= deliveredSeq;
      frame = this.peekMailbox(sub)
    ) {
      this.shiftMailbox(sub);
      this.releaseQueuedBytes(sub, frame.serializedBytes);
    }
    if (deliveredSeq > sub.lastDeliveredSeq) {
      sub.lastDeliveredSeq = deliveredSeq;
    }
  }

  private subscriptionCursor(sub: InternalSubscription): EventCursor {
    if (sub.resyncRequired && sub.priorCursor) {
      return Object.freeze({
        ...sub.priorCursor,
        deliveredSeq: String(sub.priorCursor.deliveredSeq),
        needsSnapshot: true,
      });
    }
    return Object.freeze({
      busEpoch: this.busEpoch,
      generation: sub.generation,
      scopeFilterFingerprint: sub.scopeFilterFingerprint,
      deliveredSeq: String(sub.ackedSeq),
      needsSnapshot: sub.resyncRequired,
    });
  }

  unsubscribe(subscriptionId: string): boolean {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return false;
    sub.active = false;
    sub.replaying = false;
    sub.liveBuffer.length = 0;
    this.releaseQueuedBytes(sub, sub.queuedBytes);
    sub.mailbox.length = 0;
    sub.mailboxHead = 0;
    sub.pendingLag = null;
    this.pendingDrainSubs.delete(sub);
    this.subscriptions.delete(subscriptionId);

    const remaining = (this.subscriptionsByPrincipal.get(sub.principalKey) ?? 1) - 1;
    if (remaining <= 0) this.subscriptionsByPrincipal.delete(sub.principalKey);
    else this.subscriptionsByPrincipal.set(sub.principalKey, remaining);

    for (const pattern of sub.patterns) {
      this.index.remove(pattern, sub);
    }
    return true;
  }

  list(options: EventBusListOptions): EventBusListResult {
    const compiled = compileEventPattern(options.pattern ?? ">");
    const resolvedScope =
      options.workspaceScope ?? workspaceScopeFromIds(options.allowedWorkspaceIds);
    const auth: EventSubscribeAuthContext = {
      permissions: options.permissions,
      pluginId: options.pluginId,
      workspaceScope: resolvedScope,
      getPluginPolicy: (pluginId) => this.pluginPolicies.get(pluginId),
    };
    assertCanSubscribePattern(compiled, auth);

    const scopeFilterFingerprint = computeEventFilterFingerprint({
      patterns: [compiled],
      principalId:
        options.principalId ?? (options.pluginId ? `plugin:${options.pluginId}` : undefined),
      tenantId: options.tenantId,
      workspaceScope: resolvedScope,
      grantsEpoch: options.grantsEpoch,
      permissions: options.permissions,
      workspaceId: options.workspaceId,
      agentId: options.agentId,
    });

    const limit = Math.max(
      1,
      Math.min(EVENT_LIST_MAX_LIMIT, options.limit ?? EVENT_LIST_DEFAULT_LIMIT),
    );
    const ring = this.getRingStats();
    const resumeCheck = this.evaluateResumeCursor({
      cursor: options.cursor,
      sinceSeq: options.sinceSeq,
      afterSeq: options.afterSeq,
      busEpoch: options.busEpoch,
      scopeFilterFingerprint: options.scopeFilterFingerprint,
      expectedFilterFingerprint: scopeFilterFingerprint,
      ring,
    });

    const matched: Readonly<EventEnvelope>[] = [];
    for (let i = 0; i < this.ringSize; i++) {
      const idx = (this.ringHead + i) & this.ringMask;
      const record = this.ring[idx];
      if (!record) continue;
      if (
        resumeCheck.replayAfterSeq !== undefined &&
        record.envelope.seq <= resumeCheck.replayAfterSeq
      ) {
        continue;
      }
      if (options.workspaceId && record.envelope.workspaceId !== options.workspaceId) continue;
      if (options.agentId && record.envelope.agentId !== options.agentId) continue;
      if (!matchesCompiledPattern(compiled, record.envelope.topic, record.segments)) continue;
      if (!canReadEvent(record.segments, record.envelope.workspaceId, auth)) continue;
      matched.push(record.envelope);
    }

    let events = matched;
    if (matched.length > limit) {
      events =
        resumeCheck.replayAfterSeq !== undefined
          ? matched.slice(0, limit)
          : matched.slice(matched.length - limit);
    }

    return {
      busEpoch: this.busEpoch,
      scopeFilterFingerprint,
      events,
      ring,
      ...(resumeCheck.lagged ? { lagged: resumeCheck.lagged } : {}),
    };
  }

  getCatalog(options: {
    permissions: readonly EventCapability[];
    pluginId?: string;
    allowedWorkspaceIds?: ReadonlySet<string> | null;
  }): EventBusCatalogResult {
    const auth: EventSubscribeAuthContext = {
      permissions: options.permissions,
      pluginId: options.pluginId,
      allowedWorkspaceIds: null,
      getPluginPolicy: (pluginId) => this.pluginPolicies.get(pluginId),
    };

    const topics: EventCatalogTopic[] = [];
    for (const [topic, record] of this.catalog) {
      const segments = topic.split(".");
      if (!canReadEvent(segments, undefined, auth)) continue;
      topics.push({
        topic,
        schemaVersion: record.schemaVersion,
        publishers: [...record.publishers].sort(),
        activeSubscribers: this.index.countMatches(topic, segments),
        publishedCount: record.publishedCount,
        ...(record.lastOccurredAtMs !== undefined
          ? { lastOccurredAtMs: record.lastOccurredAtMs }
          : {}),
      });
    }
    topics.sort((a, b) => a.topic.localeCompare(b.topic));

    return {
      busEpoch: this.busEpoch,
      topics,
      ring: this.getRingStats(),
      activeSubscriptions: this.subscriptions.size,
    };
  }

  private evaluateResumeCursor(input: {
    readonly cursor?: EventCursor;
    readonly sinceSeq?: EventSequence;
    readonly afterSeq?: EventSequence;
    readonly busEpoch?: string;
    readonly scopeFilterFingerprint?: string;
    readonly expectedFilterFingerprint: string;
    readonly ring: EventRingStats;
  }): { replayAfterSeq?: number; initialAckedSeq: number; lagged?: EventLaggedFrame } {
    const { cursor, ring } = input;
    const sequence = cursor ? cursor.deliveredSeq : (input.sinceSeq ?? input.afterSeq);
    const requestedSeq = Number(sequence ?? 0);
    const { busEpoch, scopeFilterFingerprint } = cursor ?? input;
    const { oldestSeq, latestSeq, buffered } = ring;
    const nextAvailableSeq = buffered > 0 ? oldestSeq : this.nextSeq;
    const requiresIdentity = requestedSeq > 0;

    const lag = (
      reason: EventLaggedFrame["reason"],
      dropped: number,
      initialAckedSeq = 0,
      replayAfterSeq = 0,
    ) => ({
      replayAfterSeq,
      initialAckedSeq,
      lagged: Object.freeze({
        kind: "lagged" as const,
        reason,
        busEpoch: this.busEpoch,
        dropped,
        nextSeq: nextAvailableSeq,
        resyncRequired: true as const,
      }),
    });

    if ((requiresIdentity || busEpoch !== undefined) && busEpoch !== this.busEpoch) {
      return lag("epoch_mismatch", latestSeq);
    }
    if (
      (requiresIdentity || scopeFilterFingerprint !== undefined) &&
      scopeFilterFingerprint !== input.expectedFilterFingerprint
    ) {
      return lag("filter_changed", 0);
    }
    if (sequence === undefined) return { initialAckedSeq: 0 };
    if (!Number.isSafeInteger(requestedSeq) || requestedSeq < 0 || requestedSeq > latestSeq) {
      return lag("epoch_mismatch", latestSeq);
    }
    if (requestedSeq + 1 < oldestSeq) {
      return lag("ring_evicted", oldestSeq - requestedSeq - 1, requestedSeq, oldestSeq - 1);
    }
    if (cursor?.needsSnapshot) {
      return lag("slow_consumer", 0, requestedSeq, requestedSeq);
    }
    return { replayAfterSeq: requestedSeq, initialAckedSeq: requestedSeq };
  }

  private appendToRing(record: RingRecord): void {
    if (this.ringSize < this.capacity) {
      const writeIdx = (this.ringHead + this.ringSize) & this.ringMask;
      this.ring[writeIdx] = record;
      this.ringSize++;
    } else {
      this.ring[this.ringHead] = record;
      this.ringHead = (this.ringHead + 1) & this.ringMask;
    }
  }

  private recordCatalog(
    topic: string,
    schemaVersion: number,
    source: EventSource,
    occurredAtMs: number,
  ): void {
    let record = this.catalog.get(topic);
    if (!record) {
      record = {
        schemaVersion,
        publishers: new Set<string>(),
        publishedCount: 0,
      };
      this.catalog.set(topic, record);
    }
    record.schemaVersion = schemaVersion;
    record.publishers.add(sourceLabel(source));
    record.publishedCount++;
    record.lastOccurredAtMs = occurredAtMs;
  }

  private matchesSubscriptionFilters(
    sub: InternalSubscription,
    envelope: Readonly<EventEnvelope>,
    segments: readonly string[],
  ): boolean {
    if (sub.workspaceId && envelope.workspaceId !== sub.workspaceId) return false;
    if (sub.agentId && envelope.agentId !== sub.agentId) return false;
    return canReadEvent(segments, envelope.workspaceId, sub.auth);
  }

  private replayToLive(
    sub: InternalSubscription,
    afterSeq: number | undefined,
    lagged: EventLaggedFrame | undefined,
  ): void {
    const replayCutoffSeq = this.latestSeq;

    if (lagged) {
      sub.pendingLag = this.stampLagFrame(sub, lagged);
      this.pendingDrainSubs.add(sub);
    }

    if (!sub.resyncRequired && afterSeq !== undefined) {
      this.enqueueReplayMatching(sub, afterSeq, replayCutoffSeq);
      this.drainSingleSubscriber(sub);
    }

    // Replay callbacks can buffer live events. Cut over only after replay is queued.
    sub.replaying = false;
    if (sub.liveBuffer.length > 0) {
      const liveBatch = sub.liveBuffer;
      sub.liveBuffer = [];
      for (const frame of liveBatch) {
        if (!sub.active) break;
        if (frame.envelope.seq <= sub.lastEnqueuedSeq) continue;
        this.enqueueForSubscriber(sub, frame);
      }
    }

    // Deliver queued live frames and lag controls after replay cutover.
    this.runDrainLoop();
  }

  private enqueueReplayMatching(
    sub: InternalSubscription,
    afterSeq: number,
    cutoffSeq: number,
  ): void {
    const replay: RingRecord[] = [];
    for (let i = 0; i < this.ringSize; i++) {
      const idx = (this.ringHead + i) & this.ringMask;
      const record = this.ring[idx];
      if (!record) continue;
      if (record.envelope.seq <= afterSeq) continue;
      if (record.envelope.seq > cutoffSeq) break;
      if (
        !sub.patterns.some((pattern) =>
          matchesCompiledPattern(pattern, record.envelope.topic, record.segments),
        )
      ) {
        continue;
      }
      if (!this.matchesSubscriptionFilters(sub, record.envelope, record.segments)) continue;
      replay.push(record);
    }
    for (const record of replay) {
      if (!sub.active || sub.resyncRequired) return;
      if (
        this.mailboxSize(sub) >= sub.maxQueue ||
        !this.canAdmitQueuedBytes(sub.principalKey, record.serializedBytes)
      ) {
        this.drainSingleSubscriber(sub);
        if (!sub.active) return;
      }
      this.enqueueForSubscriber(sub, record);
    }
  }

  private mailboxSize(sub: InternalSubscription): number {
    return sub.mailbox.length - sub.mailboxHead;
  }

  private shiftMailbox(sub: InternalSubscription): PublishedEventFrame | undefined {
    if (sub.mailboxHead >= sub.mailbox.length) return undefined;
    const item = sub.mailbox[sub.mailboxHead++];
    if (sub.mailboxHead >= sub.mailbox.length) {
      sub.mailbox.length = 0;
      sub.mailboxHead = 0;
    } else if (sub.mailboxHead >= 64 && sub.mailboxHead * 2 >= sub.mailbox.length) {
      sub.mailbox = sub.mailbox.slice(sub.mailboxHead);
      sub.mailboxHead = 0;
    }
    return item;
  }

  private peekMailbox(sub: InternalSubscription): PublishedEventFrame | undefined {
    return sub.mailboxHead < sub.mailbox.length ? sub.mailbox[sub.mailboxHead] : undefined;
  }

  private canAdmitQueuedBytes(principalKey: string, bytes: number): boolean {
    const principalBytes = this.queuedBytesByPrincipal.get(principalKey) ?? 0;
    return (
      principalBytes + bytes <= this.maxQueuedBytesPerPrincipal &&
      this.totalQueuedBytes + bytes <= this.maxQueuedBytesTotal
    );
  }

  private reserveQueuedBytes(sub: InternalSubscription, bytes: number): void {
    sub.queuedBytes += bytes;
    this.totalQueuedBytes += bytes;
    this.queuedBytesByPrincipal.set(
      sub.principalKey,
      (this.queuedBytesByPrincipal.get(sub.principalKey) ?? 0) + bytes,
    );
  }

  private releaseQueuedBytes(sub: InternalSubscription, bytes: number): void {
    if (bytes <= 0) return;
    sub.queuedBytes = Math.max(0, sub.queuedBytes - bytes);
    this.totalQueuedBytes = Math.max(0, this.totalQueuedBytes - bytes);
    const nextPrincipal = Math.max(
      0,
      (this.queuedBytesByPrincipal.get(sub.principalKey) ?? 0) - bytes,
    );
    if (nextPrincipal === 0) this.queuedBytesByPrincipal.delete(sub.principalKey);
    else this.queuedBytesByPrincipal.set(sub.principalKey, nextPrincipal);
  }

  private enqueueForSubscriber(sub: InternalSubscription, frame: PublishedEventFrame): void {
    if (!sub.active) return;
    if (frame.envelope.seq <= sub.lastEnqueuedSeq) return;

    // Enforce bounded queue count AND principal/host byte quotas BEFORE pushing into mailbox.
    let droppedNow = 0;
    while (
      this.mailboxSize(sub) > 0 &&
      (this.mailboxSize(sub) >= sub.maxQueue ||
        !this.canAdmitQueuedBytes(sub.principalKey, frame.serializedBytes))
    ) {
      const evicted = this.shiftMailbox(sub)!;
      this.releaseQueuedBytes(sub, evicted.serializedBytes);
      droppedNow++;
    }

    if (!this.canAdmitQueuedBytes(sub.principalKey, frame.serializedBytes)) {
      sub.droppedCount += droppedNow + 1;
      sub.resyncRequired = true;
      sub.lastEnqueuedSeq = frame.envelope.seq;
      sub.pendingLag = this.stampLagFrame(sub, {
        kind: "lagged",
        reason: "slow_consumer",
        busEpoch: this.busEpoch,
        dropped: sub.droppedCount,
        nextSeq: frame.envelope.seq + 1,
        resyncRequired: true,
      });
      this.pendingDrainSubs.add(sub);
      return;
    }

    if (droppedNow > 0) {
      sub.droppedCount += droppedNow;
      sub.resyncRequired = true;
      const nextSeq = this.peekMailbox(sub)?.envelope.seq ?? frame.envelope.seq;
      sub.pendingLag = this.stampLagFrame(sub, {
        kind: "lagged",
        reason: "slow_consumer",
        busEpoch: this.busEpoch,
        dropped: sub.droppedCount,
        nextSeq,
        resyncRequired: true,
      });
    }

    this.reserveQueuedBytes(sub, frame.serializedBytes);
    sub.mailbox.push(frame);
    sub.lastEnqueuedSeq = frame.envelope.seq;
    this.pendingDrainSubs.add(sub);
  }

  private runDrainLoop(): void {
    if (this.drainLoopRunning) return;
    this.drainLoopRunning = true;
    try {
      while (this.pendingDrainSubs.size > 0) {
        const batch = [...this.pendingDrainSubs];
        this.pendingDrainSubs.clear();
        for (const sub of batch) {
          this.drainSingleSubscriber(sub);
        }
      }
    } finally {
      this.drainLoopRunning = false;
    }
  }

  private drainSingleSubscriber(sub: InternalSubscription): void {
    if (!sub.active || sub.draining) return;
    sub.draining = true;
    try {
      if (sub.pendingLag) {
        const lag = sub.pendingLag;
        sub.pendingLag = null;
        sub.droppedCount = 0;
        sub.resyncRequired = true;
        sub.onLagged?.(lag, this.subscriptionCursor(sub));
      }

      while (sub.active && !sub.resyncRequired && this.mailboxSize(sub) > 0) {
        if (sub.canAccept && !sub.canAccept()) break;
        if (!sub.active || sub.resyncRequired) break;
        const next = this.shiftMailbox(sub)!;
        this.releaseQueuedBytes(sub, next.serializedBytes);
        if (next.envelope.seq <= sub.lastDeliveredSeq) continue;
        // Re-check scope & ACL at dequeue time before invoking callback.
        if (!this.matchesSubscriptionFilters(sub, next.envelope, next.envelope.topic.split("."))) {
          continue;
        }
        sub.lastDeliveredSeq = next.envelope.seq;
        sub.onEvent(next);
      }
    } finally {
      sub.draining = false;
    }
  }

  private stampLagFrame(sub: InternalSubscription, base: EventLaggedFrame): EventLaggedFrame {
    sub.lagCounter++;
    sub.resyncRequired = true;
    // Capture bus head and lost-range upper bound atomically in the same critical section.
    const snapshotSeq = this.latestSeq;
    const lostUpperBound = Math.max(
      snapshotSeq,
      sub.ackedSeq,
      base.nextSeq > 0 ? base.nextSeq - 1 : 0,
    );
    sub.resyncCutSeq = Math.max(sub.resyncCutSeq, lostUpperBound);
    const tokenPayload = `${sub.id}:${sub.generation}:${sub.lagCounter}:${sub.resyncCutSeq}`;
    const resyncToken = createHash("sha256")
      .update(`${this.busEpoch}:${tokenPayload}`)
      .digest("hex")
      .slice(0, 32);
    sub.activeResyncToken = resyncToken;
    return Object.freeze({
      ...base,
      lagCounter: sub.lagCounter,
      resyncToken,
    });
  }

  private flushSubscriber(sub: InternalSubscription): void {
    if (!sub.active) return;
    if (sub.pendingLag || this.mailboxSize(sub) > 0) {
      this.pendingDrainSubs.add(sub);
      this.runDrainLoop();
    }
  }
}

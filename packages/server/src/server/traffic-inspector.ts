import type {
  GatewayTrafficCallerKind,
  GatewayTrafficDirection,
  GatewayTrafficDisposition,
  GatewayTrafficObservation,
  GatewayTrafficRecentPayload,
  GatewayTrafficStatsPayload,
  GatewayTrafficStatus,
  GatewayTrafficTransport,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import type { DaemonPermission } from "./authorization/index.js";
import type { SessionAuthMethod } from "./websocket-server.js";

export type RouteOwner = "JsPaseo" | "RustCore";
export type BarrierOutcome = "Proceed" | "Wait" | "Reject";
export type RouteDisposition = GatewayTrafficDisposition;
export type TrafficTransport = GatewayTrafficTransport;
export type TrafficDirection = GatewayTrafficDirection;
export type TrafficCompletionStatus = GatewayTrafficStatus;
export type TrafficCallerKind = GatewayTrafficCallerKind;
export type TrafficObservation = GatewayTrafficObservation;
export type TrafficStatsSnapshot = Omit<GatewayTrafficStatsPayload, "requestId">;
export type TrafficRecentSnapshot = Omit<GatewayTrafficRecentPayload, "requestId">;

export type OutboundFrameKind = "push" | "chunk" | "terminal" | "stale_reply";

/**
 * Structured route decision that keeps execution ownership, passive observation, and causal
 * barrier gating orthogonal:
 * - `owner`: who owns execution ("JsPaseo" or "RustCore"). Slice 0 always assigns "JsPaseo".
 * - `observe`: whether metadata telemetry should be recorded (false suppresses self-traffic
 *   without altering route ownership or conflating with ForwardOnly/ForwardOpaque).
 * - `barrier`: causal barrier outcome before execution. When `owner === "RustCore"` and
 *   `barrier !== "Proceed"`, dispatch MUST fail closed or wait and NEVER fall through to JS.
 */
export interface RouteDecision {
  readonly owner: RouteOwner;
  readonly observe: boolean;
  readonly barrier: BarrierOutcome;
  readonly disposition: RouteDisposition;
}

export const DEFAULT_TRAFFIC_RING_CAPACITY = 1024;
export const DEFAULT_TRAFFIC_OBSERVER_QUEUE_CAPACITY = 1024;
export const DEFAULT_TRAFFIC_RECENT_LIMIT = 100;
const MAX_TRACKED_METHODS = 512;
const OVERFLOW_METHOD_BUCKET = "__other__";
const SAFE_ERROR_CODE_PATTERN = /^[a-zA-Z0-9._:-]{1,64}$/;
const MAX_METADATA_ID_LENGTH = 128;

const INSPECTOR_SELF_TRAFFIC_PREFIX = "gateway.traffic.";
const INSPECTOR_SELF_TRAFFIC_METHODS = new Set<string>([
  "gateway.traffic.stats",
  "gateway.traffic.stats.request",
  "gateway.traffic.stats.response",
  "gateway.traffic.recent",
  "gateway.traffic.recent.request",
  "gateway.traffic.recent.response",
]);

/**
 * Outbound messages carrying a requestId that represent intermediate streaming or progress updates
 * rather than terminal request completion. These never evict an in-flight ledger entry.
 */
export const INTERMEDIATE_CHUNK_OUTBOUND_TYPES: ReadonlySet<string> = new Set([
  "agent.create.update",
  "assistant_chunk",
  "daemon.update.progress",
  "dictation_stream_ack",
  "dictation_stream_partial",
  "plugin.rpc.event",
  "provider.installation.update.progress",
  "usage.list_reports.update",
  "workspace.create.update",
  "workspace_setup_progress",
]);

export interface LiveAuthorizationDecision {
  readonly allowed: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export interface AuthenticatedTrafficContext {
  readonly sessionEpoch: number;
  readonly direction: TrafficDirection;
  readonly requestId: string;
  readonly principalId: string;
  readonly authMethod: SessionAuthMethod;
  readonly workspaceId?: string;
  readonly transport: TrafficTransport;
  readonly callerKind: TrafficCallerKind;
  readonly method: string;
  readonly payloadBytes: number;
  /** Live permission resolver evaluated per dispatch; never cached across revocations. */
  readonly getLivePermissions?: () => readonly DaemonPermission[];
  /** Optional static ceiling applied strictly as an intersection ceiling on top of live permissions. */
  readonly permissionCeiling?: readonly DaemonPermission[];
  /** Optional live authorization check executed before any interceptor owns a request. */
  readonly checkLiveAuthorization?: () => LiveAuthorizationDecision;
}

export type RouteDecisionClassifier = (ctx: AuthenticatedTrafficContext) => RouteDecision;
export type RouteClassifier = (ctx: AuthenticatedTrafficContext) => RouteDisposition;

export interface TrafficInterceptorReplySink {
  send(message: SessionOutboundMessage): void;
  sendError(error: string, code?: string): void;
}

export interface TrafficInterceptorResult {
  readonly status: TrafficCompletionStatus;
  readonly errorCode?: string;
}

export interface TrafficInterceptor {
  readonly id: string;
  matches?(ctx: AuthenticatedTrafficContext): boolean;
  intercept(
    ctx: AuthenticatedTrafficContext,
    message: SessionInboundMessage,
    reply: TrafficInterceptorReplySink,
  ): Promise<TrafficInterceptorResult | void>;
}

export type TrafficObserverCallback = (observation: TrafficObservation) => void;

export interface TrafficInspectorOptions {
  readonly classifierMode?: string;
  readonly decisionClassifier?: RouteDecisionClassifier;
  /** Shorthand disposition classifier adapted into RouteDecision with barrier=Proceed. */
  readonly classifier?: RouteClassifier;
  readonly ringCapacity?: number;
  readonly observerQueueCapacity?: number;
  readonly nowMs?: () => number;
  readonly monotonicNow?: () => number;
}

export class UnauthenticatedTrafficContextError extends Error {
  readonly code = "unauthenticated_traffic_context";

  constructor(message: string) {
    super(message);
    this.name = "UnauthenticatedTrafficContextError";
  }
}

export class DuplicateRequestReservationError extends Error {
  readonly code = "duplicate_request_id";

  constructor(reservationKey: string) {
    super(`Duplicate in-flight request reservation: ${reservationKey}`);
    this.name = "DuplicateRequestReservationError";
  }
}

interface InflightLedgerEntry {
  readonly attemptToken: number;
  readonly owner: RouteOwner;
  readonly method: string;
  chunkCount: number;
  errorCode?: string;
}

export function isInspectorSelfTraffic(method: string): boolean {
  return (
    INSPECTOR_SELF_TRAFFIC_METHODS.has(method) || method.startsWith(INSPECTOR_SELF_TRAFFIC_PREFIX)
  );
}

/**
 * Pure Slice 0 default decision classifier:
 * - Zero routes migrated yet: owner is always "JsPaseo", barrier is always "Proceed".
 * - Inspector self-traffic sets `observe: false` without altering `owner` or `disposition`.
 */
export function defaultRouteDecisionClassifier(ctx: AuthenticatedTrafficContext): RouteDecision {
  return {
    owner: "JsPaseo",
    observe: !isInspectorSelfTraffic(ctx.method),
    barrier: "Proceed",
    disposition: "InspectAndForward",
  };
}

export function defaultRouteClassifier(ctx: AuthenticatedTrafficContext): RouteDisposition {
  return defaultRouteDecisionClassifier(ctx).disposition;
}

function decisionFromDisposition(disposition: RouteDisposition): RouteDecision {
  if (disposition === "Intercept") {
    return {
      owner: "RustCore",
      observe: true,
      barrier: "Proceed",
      disposition: "Intercept",
    };
  }
  return {
    owner: "JsPaseo",
    observe: disposition === "InspectAndForward",
    barrier: "Proceed",
    disposition,
  };
}

/**
 * Computes effective permissions from live permissions and an optional static ceiling.
 * Ceilings are strictly upper bounds and never grant or freeze revoked permissions.
 */
export function resolveEffectiveLivePermissions(
  livePermissions: readonly DaemonPermission[],
  ceiling?: readonly DaemonPermission[],
): readonly DaemonPermission[] {
  if (!ceiling) {
    return livePermissions;
  }
  const ceilingSet = new Set<DaemonPermission>(ceiling);
  return livePermissions.filter((permission) => ceilingSet.has(permission));
}

export function sanitizeErrorCode(code: string | undefined): string | undefined {
  if (typeof code !== "string" || code.length === 0) {
    return undefined;
  }
  return SAFE_ERROR_CODE_PATTERN.test(code) ? code : "error";
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += input[i]!;
    }
  }
  return out;
}

function sanitizeMetadataId(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const safe = stripControlChars(trimmed);
  if (safe.length === 0) {
    return undefined;
  }
  return safe.length <= MAX_METADATA_ID_LENGTH ? safe : safe.slice(0, MAX_METADATA_ID_LENGTH);
}

function extractOutboundRequestId(message: SessionOutboundMessage): string | undefined {
  if (!("payload" in message) || !message.payload || typeof message.payload !== "object") {
    return undefined;
  }
  const payload = message.payload as { requestId?: unknown };
  return typeof payload.requestId === "string" && payload.requestId.length > 0
    ? payload.requestId
    : undefined;
}

function extractOutboundErrorCode(message: SessionOutboundMessage): string | undefined {
  if (message.type !== "rpc_error") {
    return undefined;
  }
  const payload = message.payload as { code?: unknown };
  return typeof payload.code === "string" ? sanitizeErrorCode(payload.code) : "rpc_error";
}

function makeReservationKey(
  sessionEpoch: number,
  direction: TrafficDirection,
  requestId: string,
): string {
  return `${sessionEpoch}:${direction}:${requestId}`;
}

function clampCapacity(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.min(DEFAULT_TRAFFIC_RING_CAPACITY, Math.floor(value)));
}

function extractErrorCodeFromThrown(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") {
      return sanitizeErrorCode(code) ?? "handler_error";
    }
  }
  return "handler_error";
}

function isAbortLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return error.name === "AbortError" || code === "ABORT_ERR";
}

export interface ForwardDispatchResult {
  readonly status?: TrafficCompletionStatus;
  readonly errorCode?: string;
}

export interface TrafficDispatchOptions {
  readonly context: AuthenticatedTrafficContext;
  readonly message?: SessionInboundMessage;
  readonly forward: () => Promise<ForwardDispatchResult | void>;
  readonly reply: TrafficInterceptorReplySink;
  readonly isDisconnected?: () => boolean;
  readonly onReserved?: (attemptToken: number) => void;
}

export interface TrafficDispatchOutcome {
  readonly decision: RouteDecision;
  readonly disposition: RouteDisposition;
  readonly owner: RouteOwner | "rejected";
  readonly status: TrafficCompletionStatus;
  readonly errorCode?: string;
  readonly observed: boolean;
}

/**
 * Post-hello, post-auth, post-permission logical-message inspection and interception seam.
 *
 * Guarantees:
 * - Strictly monotonic, non-reused session epoch allocation (never Date.now() fallback).
 * - Fail-closed rejection of pre-hello or unauthenticated contexts (sessionEpoch <= 0).
 * - RouteDecision separates RouteOwner, observe flag, and BarrierOutcome cleanly:
 *   self-traffic sets observe=false without altering ownership, and RustCore routes with
 *   barrier != Proceed never fall through to JsPaseo.
 * - Single-owner execution keyed by (sessionEpoch, direction, requestId) with duplicate-ID
 *   isolation and zero dual execution.
 * - Intermediate chunks never evict in-flight ledger entries; unknown replies are never push.
 * - Bounded recent ring and bounded drop-counted observer queue with zero polling timers.
 */
export class TrafficInspector {
  private readonly classifierMode: string;
  private readonly decisionClassifier: RouteDecisionClassifier;
  private readonly ringCapacity: number;
  private readonly observerQueueCapacity: number;
  private readonly nowMs: () => number;
  private readonly monotonicNow: () => number;

  private nextSessionEpoch = 1;
  private nextSyntheticRequestSeq = 1;
  private nextAttemptToken = 1;

  private readonly interceptors = new Map<string, TrafficInterceptor>();
  private readonly inflightLedger = new Map<string, InflightLedgerEntry>();
  private readonly observers = new Set<TrafficObserverCallback>();

  private readonly ring: Array<TrafficObservation | undefined>;
  private ringHead = 0;
  private ringCount = 0;

  private readonly observerQueue: TrafficObservation[] = [];
  private observerDrainScheduled = false;
  private observerDrainPaused = false;
  private droppedCount = 0;
  private staleReplyCount = 0;

  private totalObserved = 0;
  private readonly countsByMethod = new Map<string, number>();
  private readonly countsByTransport = new Map<string, number>();
  private readonly countsByStatus = new Map<string, number>();
  private readonly countsByDisposition = new Map<string, number>();

  constructor(options: TrafficInspectorOptions = {}) {
    this.classifierMode = options.classifierMode ?? "slice0_observe_all";
    if (options.decisionClassifier) {
      this.decisionClassifier = options.decisionClassifier;
    } else if (options.classifier) {
      const legacyClassifier = options.classifier;
      this.decisionClassifier = (ctx) => decisionFromDisposition(legacyClassifier(ctx));
    } else {
      this.decisionClassifier = defaultRouteDecisionClassifier;
    }
    this.ringCapacity = clampCapacity(options.ringCapacity, DEFAULT_TRAFFIC_RING_CAPACITY);
    this.observerQueueCapacity = clampCapacity(
      options.observerQueueCapacity,
      DEFAULT_TRAFFIC_OBSERVER_QUEUE_CAPACITY,
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.ring = Array.from({ length: this.ringCapacity }, () => undefined);
  }

  /** Allocates a strictly monotonic, non-reused authenticated session epoch (>= 1). */
  public allocateSessionEpoch(): number {
    const epoch = this.nextSessionEpoch;
    this.nextSessionEpoch += 1;
    return epoch;
  }

  /** Synthesizes a unique correlation ID for inbound logical messages lacking a requestId. */
  public allocateSyntheticRequestId(sessionEpoch: number): string {
    const seq = this.nextSyntheticRequestSeq;
    this.nextSyntheticRequestSeq += 1;
    return `msg:${sessionEpoch}:${seq}`;
  }

  public registerInterceptor(interceptor: TrafficInterceptor): () => void {
    if (!interceptor.id || interceptor.id.trim().length === 0) {
      throw new Error("TrafficInterceptor id must be non-empty");
    }
    if (this.interceptors.has(interceptor.id)) {
      throw new Error(`TrafficInterceptor already registered: ${interceptor.id}`);
    }
    this.interceptors.set(interceptor.id, interceptor);
    return () => {
      if (this.interceptors.get(interceptor.id) === interceptor) {
        this.interceptors.delete(interceptor.id);
      }
    };
  }

  public subscribe(observer: TrafficObserverCallback): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  /** Pauses or resumes async observer draining (for deterministic backpressure testing). */
  public setObserverDrainPaused(paused: boolean): void {
    this.observerDrainPaused = paused;
    if (!paused && this.observerQueue.length > 0) {
      this.scheduleObserverDrain();
    }
  }

  /** Flushes queued observations synchronously to registered observers if not paused. */
  public drainObserverQueue(): number {
    if (this.observerDrainPaused || this.observerQueue.length === 0) {
      return 0;
    }
    let delivered = 0;
    while (!this.observerDrainPaused && this.observerQueue.length > 0) {
      const next = this.observerQueue.shift()!;
      delivered += 1;
      for (const observer of this.observers) {
        try {
          observer(next);
        } catch {
          // Observer errors never impact control or RPC execution.
        }
      }
    }
    return delivered;
  }

  /**
   * Classifies an outbound logical message against the active in-flight ledger.
   *
   * - Messages without requestId are classified as "push".
   * - Correlated messages whose (sessionEpoch, requestId) is not in-flight are "stale_reply"
   *   and are NEVER treated as "push".
   * - Intermediate streaming/progress frames are "chunk" and NEVER remove the in-flight entry.
   * - Terminal replies are "terminal" and record non-duplicate rpc_error codes onto the entry.
   */
  public observeOutboundFrame(
    sessionEpoch: number,
    message: SessionOutboundMessage,
    attemptToken: number | undefined,
    isCurrentEpoch = true,
  ): OutboundFrameKind {
    const requestId = extractOutboundRequestId(message);
    if (!requestId) {
      return "push";
    }
    const key = makeReservationKey(sessionEpoch, "inbound", requestId);
    const entry = this.inflightLedger.get(key);
    if (!isCurrentEpoch || !entry || entry.attemptToken !== attemptToken) {
      this.staleReplyCount += 1;
      return "stale_reply";
    }
    if (INTERMEDIATE_CHUNK_OUTBOUND_TYPES.has(message.type)) {
      entry.chunkCount += 1;
      return "chunk";
    }
    if (message.type === "rpc_error") {
      const code = extractOutboundErrorCode(message);
      // Duplicate-ID rejections must never settle or corrupt the genuine in-flight entry.
      if (code && code !== "duplicate_request_id" && entry.errorCode === undefined) {
        entry.errorCode = code;
      }
    }
    return "terminal";
  }

  public isInFlight(sessionEpoch: number, direction: TrafficDirection, requestId: string): boolean {
    return this.inflightLedger.has(makeReservationKey(sessionEpoch, direction, requestId));
  }

  public getActiveInflightCount(): number {
    return this.inflightLedger.size;
  }

  public classifyDecision(ctx: AuthenticatedTrafficContext): RouteDecision {
    this.assertAuthenticatedContext(ctx);
    const raw = this.decisionClassifier(ctx);
    return isInspectorSelfTraffic(ctx.method) ? { ...raw, observe: false } : raw;
  }

  public classify(ctx: AuthenticatedTrafficContext): RouteDisposition {
    return this.classifyDecision(ctx).disposition;
  }

  /** Records a single terminal observation for requests rejected at the Session authorization gate. */
  public recordTerminalRejection(
    ctx: AuthenticatedTrafficContext,
    errorCode: string,
    durationMs = 0,
  ): boolean {
    this.assertAuthenticatedContext(ctx);
    const decision = this.classifyDecision(ctx);
    if (!decision.observe || isInspectorSelfTraffic(ctx.method)) {
      return false;
    }
    this.recordObservation(ctx, decision.disposition, durationMs, "error", errorCode);
    return true;
  }

  public async dispatch(options: TrafficDispatchOptions): Promise<TrafficDispatchOutcome> {
    const { context, forward, reply, isDisconnected, onReserved } = options;
    this.assertAuthenticatedContext(context);

    const decision = this.classifyDecision(context);
    const key = makeReservationKey(context.sessionEpoch, context.direction, context.requestId);

    const duplicate = this.rejectDuplicate(context, reply, decision);
    if (duplicate) return duplicate;

    // RustCore / Intercept ownership: NEVER falls through to JsPaseo on barrier block or error.
    if (decision.owner === "RustCore" || decision.disposition === "Intercept") {
      return this.dispatchIntercepted(key, decision, options);
    }

    // Causal barrier on JsPaseo routes also fails closed when rejected/blocked.
    if (decision.barrier !== "Proceed") {
      const errorCode = decision.barrier === "Wait" ? "barrier_wait" : "barrier_rejected";
      reply.sendError(`Causal barrier blocked ${context.method}`, errorCode);
      if (decision.observe) {
        this.recordObservation(context, decision.disposition, 0, "error", errorCode);
      }
      return {
        decision,
        disposition: decision.disposition,
        owner: "rejected",
        status: "error",
        errorCode,
        observed: decision.observe,
      };
    }

    return this.dispatchForwarded(key, decision, context, forward, isDisconnected, onReserved);
  }

  public rejectDuplicate(
    context: AuthenticatedTrafficContext,
    reply: TrafficInterceptorReplySink,
    decision?: RouteDecision,
  ): TrafficDispatchOutcome | undefined {
    if (!this.isInFlight(context.sessionEpoch, context.direction, context.requestId)) return;
    decision ??= this.classifyDecision(context);
    reply.send({
      type: "protocol_diagnostic",
      payload: {
        code: "duplicate_request_id",
        duplicateRequestId: context.requestId,
      },
    });
    if (decision.observe) {
      this.recordObservation(context, decision.disposition, 0, "error", "duplicate_request_id");
    }
    return {
      decision,
      disposition: decision.disposition,
      owner: "rejected",
      status: "error",
      errorCode: "duplicate_request_id",
      observed: decision.observe,
    };
  }

  public getStats(): TrafficStatsSnapshot {
    return {
      classifierMode: this.classifierMode,
      defaultDisposition: "InspectAndForward",
      totalObserved: this.totalObserved,
      byMethod: Object.fromEntries(this.countsByMethod),
      byTransport: Object.fromEntries(this.countsByTransport),
      byStatus: Object.fromEntries(this.countsByStatus),
      byDisposition: Object.fromEntries(this.countsByDisposition),
      droppedCount: this.droppedCount,
      staleReplyCount: this.staleReplyCount,
      ringCapacity: this.ringCapacity,
      ringSize: this.ringCount,
      observerQueueCapacity: this.observerQueueCapacity,
      observerQueueSize: this.observerQueue.length,
      activeInflightCount: this.inflightLedger.size,
      registeredInterceptors: this.interceptors.size,
    };
  }

  public getRecent(limit = DEFAULT_TRAFFIC_RECENT_LIMIT): TrafficRecentSnapshot {
    const safeLimit = Math.max(
      1,
      Math.min(
        this.ringCapacity,
        Number.isFinite(limit) ? Math.floor(limit) : DEFAULT_TRAFFIC_RECENT_LIMIT,
      ),
    );
    const count = Math.min(this.ringCount, safeLimit);
    const entries: TrafficObservation[] = [];
    const startOffset = this.ringCount - count;
    const oldestIndex =
      this.ringCount === this.ringCapacity
        ? this.ringHead
        : (this.ringHead - this.ringCount + this.ringCapacity) % this.ringCapacity;
    for (let i = 0; i < count; i += 1) {
      const idx = (oldestIndex + startOffset + i) % this.ringCapacity;
      const entry = this.ring[idx];
      if (entry) {
        entries.push(entry);
      }
    }
    return {
      entries,
      droppedCount: this.droppedCount,
      ringCapacity: this.ringCapacity,
      ringSize: this.ringCount,
    };
  }

  private assertAuthenticatedContext(ctx: AuthenticatedTrafficContext): void {
    if (!Number.isSafeInteger(ctx.sessionEpoch) || ctx.sessionEpoch <= 0) {
      throw new UnauthenticatedTrafficContextError(
        "Traffic inspection requires a positive monotonic authenticated sessionEpoch",
      );
    }
    if (typeof ctx.principalId !== "string" || ctx.principalId.trim().length === 0) {
      throw new UnauthenticatedTrafficContextError(
        "Traffic inspection requires an authenticated principalId",
      );
    }
    if (typeof ctx.requestId !== "string" || ctx.requestId.trim().length === 0) {
      throw new UnauthenticatedTrafficContextError(
        "Traffic inspection requires a non-empty requestId",
      );
    }
  }

  private findSingleInterceptor(
    ctx: AuthenticatedTrafficContext,
  ): { interceptor: TrafficInterceptor } | { errorCode: string; errorMessage: string } {
    const matching: TrafficInterceptor[] = [];
    for (const interceptor of this.interceptors.values()) {
      if (!interceptor.matches || interceptor.matches(ctx)) {
        matching.push(interceptor);
      }
    }
    if (matching.length === 0) {
      return {
        errorCode: "interceptor_unavailable",
        errorMessage: `No registered traffic interceptor for ${ctx.method}`,
      };
    }
    if (matching.length > 1) {
      return {
        errorCode: "interceptor_conflict",
        errorMessage: `Ambiguous traffic interceptors registered for ${ctx.method}`,
      };
    }
    return { interceptor: matching[0]! };
  }

  private resolveInterceptedPreflight(
    decision: RouteDecision,
    ctx: AuthenticatedTrafficContext,
    message: SessionInboundMessage | undefined,
  ):
    | { ok: true; interceptor: TrafficInterceptor; message: SessionInboundMessage }
    | { ok: false; errorCode: string; errorMessage: string } {
    // Causal barrier gate: NEVER fall through to JsPaseo when barrier is Wait or Reject.
    if (decision.barrier !== "Proceed") {
      return {
        ok: false,
        errorCode: decision.barrier === "Wait" ? "barrier_wait" : "barrier_rejected",
        errorMessage: `Causal barrier blocked RustCore route ${ctx.method}`,
      };
    }

    // Live authorization check runs before any interceptor executes so revocations are never frozen.
    if (ctx.checkLiveAuthorization) {
      const authDecision = ctx.checkLiveAuthorization();
      if (!authDecision.allowed) {
        return {
          ok: false,
          errorCode: sanitizeErrorCode(authDecision.code) ?? "access_denied",
          errorMessage: authDecision.reason ?? `Session is not authorized for ${ctx.method}`,
        };
      }
    }

    if (!message) {
      return {
        ok: false,
        errorCode: "interceptor_unsupported_frame",
        errorMessage: `No logical message available to intercept ${ctx.method}`,
      };
    }

    const resolved = this.findSingleInterceptor(ctx);
    if (!("interceptor" in resolved)) {
      return { ok: false, errorCode: resolved.errorCode, errorMessage: resolved.errorMessage };
    }
    return { ok: true, interceptor: resolved.interceptor, message };
  }

  private async dispatchIntercepted(
    key: string,
    decision: RouteDecision,
    { context: ctx, message, reply, isDisconnected, onReserved }: TrafficDispatchOptions,
  ): Promise<TrafficDispatchOutcome> {
    const attemptToken = this.nextAttemptToken;
    this.nextAttemptToken += 1;
    const entry: InflightLedgerEntry = {
      attemptToken,
      owner: "RustCore",
      method: ctx.method,
      chunkCount: 0,
    };
    this.inflightLedger.set(key, entry);

    const startMs = this.monotonicNow();
    let status: TrafficCompletionStatus = "ok";
    let errorCode: string | undefined;

    try {
      onReserved?.(attemptToken);
      const preflight = this.resolveInterceptedPreflight(decision, ctx, message);
      if (!preflight.ok) {
        // Fail closed: never fall back to the legacy JsPaseo handler on RustCore/Intercept routes.
        status = "error";
        errorCode = preflight.errorCode;
        reply.sendError(preflight.errorMessage, preflight.errorCode);
        return {
          decision,
          disposition: decision.disposition,
          owner: "RustCore",
          status,
          errorCode,
          observed: decision.observe,
        };
      }

      const result = await preflight.interceptor.intercept(ctx, preflight.message, reply);
      if (isDisconnected?.()) {
        status = "disconnected";
      } else if (result) {
        status = result.status;
        errorCode = sanitizeErrorCode(result.errorCode);
      } else if (entry.errorCode) {
        status = "error";
        errorCode = entry.errorCode;
      }
      return {
        decision,
        disposition: decision.disposition,
        owner: "RustCore",
        status,
        ...(errorCode ? { errorCode } : {}),
        observed: decision.observe,
      };
    } catch (error) {
      if (isDisconnected?.()) {
        status = "disconnected";
      } else if (isAbortLikeError(error)) {
        status = "cancelled";
      } else {
        status = "error";
        errorCode = extractErrorCodeFromThrown(error);
        reply.sendError(`Intercepted request failed for ${ctx.method}`, errorCode);
      }
      return {
        decision,
        disposition: decision.disposition,
        owner: "RustCore",
        status,
        ...(errorCode ? { errorCode } : {}),
        observed: decision.observe,
      };
    } finally {
      const current = this.inflightLedger.get(key);
      if (current?.attemptToken === attemptToken) {
        this.inflightLedger.delete(key);
      }
      const durationMs = Math.max(0, this.monotonicNow() - startMs);
      if (decision.observe) {
        this.recordObservation(ctx, decision.disposition, durationMs, status, errorCode);
      }
    }
  }

  private async dispatchForwarded(
    key: string,
    decision: RouteDecision,
    ctx: AuthenticatedTrafficContext,
    forward: () => Promise<ForwardDispatchResult | void>,
    isDisconnected?: () => boolean,
    onReserved?: (attemptToken: number) => void,
  ): Promise<TrafficDispatchOutcome> {
    const attemptToken = this.nextAttemptToken;
    this.nextAttemptToken += 1;
    const entry: InflightLedgerEntry = {
      attemptToken,
      owner: "JsPaseo",
      method: ctx.method,
      chunkCount: 0,
    };
    this.inflightLedger.set(key, entry);

    const startMs = this.monotonicNow();
    let status: TrafficCompletionStatus = "ok";
    let errorCode: string | undefined;
    let rethrowError: unknown;
    let hasError = false;

    try {
      onReserved?.(attemptToken);
      const result = await forward();
      if (isDisconnected?.()) {
        status = "disconnected";
      } else if (result?.status) {
        status = result.status;
        errorCode = sanitizeErrorCode(result.errorCode);
      } else if (entry.errorCode) {
        status = "error";
        errorCode = entry.errorCode;
      }
    } catch (error) {
      hasError = true;
      rethrowError = error;
      if (isDisconnected?.()) {
        status = "disconnected";
      } else if (isAbortLikeError(error)) {
        status = "cancelled";
      } else {
        status = "error";
        errorCode = extractErrorCodeFromThrown(error);
      }
    } finally {
      const current = this.inflightLedger.get(key);
      if (current?.attemptToken === attemptToken) {
        this.inflightLedger.delete(key);
      }
      const durationMs = Math.max(0, this.monotonicNow() - startMs);
      if (decision.observe) {
        this.recordObservation(ctx, decision.disposition, durationMs, status, errorCode);
      }
    }

    if (hasError) {
      throw rethrowError;
    }

    return {
      decision,
      disposition: decision.disposition,
      owner: "JsPaseo",
      status,
      ...(errorCode ? { errorCode } : {}),
      observed: decision.observe,
    };
  }

  private recordObservation(
    ctx: AuthenticatedTrafficContext,
    disposition: RouteDisposition,
    durationMs: number,
    status: TrafficCompletionStatus,
    errorCode?: string,
  ): void {
    // Hard guard: inspector self-traffic never enters stats, ring, or observer queue.
    if (isInspectorSelfTraffic(ctx.method)) {
      return;
    }

    const safeWorkspaceId = sanitizeMetadataId(ctx.workspaceId);
    const safeErrorCode = sanitizeErrorCode(errorCode);
    const observation: TrafficObservation = {
      event: "rpc.completed",
      timestampMs: this.nowMs(),
      requestId: sanitizeMetadataId(ctx.requestId) ?? "unknown",
      sessionEpoch: ctx.sessionEpoch,
      transport: ctx.transport,
      direction: ctx.direction,
      method: sanitizeMetadataId(ctx.method) ?? "unknown",
      durationMs: Math.max(0, Math.round(durationMs * 1000) / 1000),
      status,
      ...(safeErrorCode ? { errorCode: safeErrorCode } : {}),
      payloadBytes: Math.max(0, Math.floor(ctx.payloadBytes)),
      callerKind: ctx.callerKind,
      disposition,
      principalId: sanitizeMetadataId(ctx.principalId) ?? "unknown",
      authMethod: ctx.authMethod,
      ...(safeWorkspaceId ? { workspaceId: safeWorkspaceId } : {}),
    };

    this.totalObserved += 1;
    this.incrementBoundedCounter(this.countsByMethod, observation.method, MAX_TRACKED_METHODS);
    this.incrementCounter(this.countsByTransport, observation.transport);
    this.incrementCounter(this.countsByStatus, observation.status);
    this.incrementCounter(this.countsByDisposition, observation.disposition);

    this.ring[this.ringHead] = observation;
    this.ringHead = (this.ringHead + 1) % this.ringCapacity;
    if (this.ringCount < this.ringCapacity) {
      this.ringCount += 1;
    }

    if (this.observers.size === 0 && !this.observerDrainPaused) {
      return;
    }

    if (this.observerQueue.length >= this.observerQueueCapacity) {
      this.droppedCount += 1;
      return;
    }

    this.observerQueue.push(observation);
    if (!this.observerDrainPaused) {
      this.scheduleObserverDrain();
    }
  }

  private scheduleObserverDrain(): void {
    if (this.observerDrainScheduled || this.observerDrainPaused) {
      return;
    }
    this.observerDrainScheduled = true;
    queueMicrotask(() => {
      this.observerDrainScheduled = false;
      this.drainObserverQueue();
    });
  }

  private incrementCounter(map: Map<string, number>, key: string): void {
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  private incrementBoundedCounter(map: Map<string, number>, key: string, maxKeys: number): void {
    if (map.has(key) || map.size < maxKeys) {
      map.set(key, (map.get(key) ?? 0) + 1);
      return;
    }
    map.set(OVERFLOW_METHOD_BUCKET, (map.get(OVERFLOW_METHOD_BUCKET) ?? 0) + 1);
  }
}

import { randomUUID } from "node:crypto";
import type { DaemonEventBridge } from "./bridge.js";

export type UnicastRpcTerminalReason =
  | "completed"
  | "handler_error"
  | "no_responder"
  | "overloaded"
  | "timeout"
  | "aborted"
  | "disconnected"
  | "plugin_drained"
  | "peer_restarted"
  | "router_closed"
  | "outcome_unknown";

export class UnicastRpcError extends Error {
  readonly code: Exclude<UnicastRpcTerminalReason, "completed">;
  readonly causeCode?: Exclude<UnicastRpcTerminalReason, "completed">;

  constructor(
    code: Exclude<UnicastRpcTerminalReason, "completed">,
    message: string,
    causeCode?: Exclude<UnicastRpcTerminalReason, "completed">,
  ) {
    super(message);
    this.name = "UnicastRpcError";
    this.code = code;
    this.causeCode = causeCode;
  }
}

export interface UnicastRpcCallContext {
  readonly routerId: string;
  readonly callId: string;
  readonly responderIncarnationId: string;
  readonly target: string;
  readonly method: string;
  readonly callerKind: string;
  readonly deadlineMs: number | null;
  readonly signal: AbortSignal;
  /**
   * Fallible one-shot gate called right before executing an irreversible external side effect.
   * Returns `false` if the call is already settled, cancelled, expired, drained, or already started.
   * Responders MUST NOT execute the side effect when this returns `false`.
   */
  tryStartEffect(): boolean;
  /** Convenience alias preserved for callers checking side-effect initiation. */
  markSideEffectStarted(): boolean;
}

export type UnicastRpcHandler<TInput = unknown, TOutput = unknown> = (
  input: TInput,
  context: UnicastRpcCallContext,
) => TOutput | Promise<TOutput>;

export interface UnicastRpcCallOptions {
  readonly callerKind?: string;
  readonly timeoutMs?: number;
  /** Absolute wall-clock deadline in epoch ms; skips dispatch immediately if already passed. */
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

export interface UnicastRpcRouterOptions {
  readonly eventBridge?: DaemonEventBridge;
  /** Hard bound on total outstanding (queued + in-flight) unicast calls. */
  readonly maxOutstanding?: number;
  /** Separate hard bound on total retained payload bytes across in-flight calls. */
  readonly maxRetainedBytes?: number;
}

interface BoundResponder {
  readonly incarnationId: string;
  readonly target: string;
  readonly method: string;
  readonly handler: UnicastRpcHandler;
}

interface ActiveCallHandle {
  readonly callId: string;
  readonly incarnationId: string;
  readonly target: string;
  readonly method: string;
  readonly controller: AbortController;
  readonly terminate: (
    reason: Exclude<UnicastRpcTerminalReason, "completed">,
    message: string,
  ) => void;
}

function routeKey(target: string, method: string): string {
  return `${target}\u0000${method}`;
}

export const DEFAULT_MAX_OUTSTANDING_RPC_CALLS = 256;
export const DEFAULT_MAX_RETAINED_RPC_BYTES = 8 * 1024 * 1024;

/**
 * Strictly point-to-point private unicast RPC call/reply router.
 *
 * Guarantees:
 * - Completely isolated from `DaemonEventBus` wildcard pub/sub routing (0 wildcard observers
 *   on request or reply legs).
 * - Exactly 1 bound responder per `(target, method)` key (duplicate registration fails closed).
 * - Bounded total outstanding calls (`maxOutstanding`) checked BEFORE allocating a call handle.
 * - Enforces `deadlineMs` / `timeoutMs` and skips work immediately if cancelled/expired before dispatch.
 * - Propagates `AbortSignal` to in-flight handlers and distinguishes `outcome_unknown` when a
 *   failure interrupts a call after side-effect initiation.
 * - Host-owned per-incarnation call handle with a single terminal transition covering open
 *   failure, timeout, `AbortSignal`, disconnect, plugin drain, and `close()`.
 * - Optionally emits ONLY lightweight metadata-only `rpc.completed` notifications onto the
 *   public pub/sub bus (never raw request/response bodies or secrets).
 */
export class UnicastRpcRouter {
  readonly routerId: string = randomUUID();
  readonly maxOutstanding: number;
  readonly maxRetainedBytes: number;
  private readonly eventBridge?: DaemonEventBridge;
  private readonly responders = new Map<string, BoundResponder>();
  private readonly activeCalls = new Map<string, ActiveCallHandle>();
  private retainedBytes = 0;
  private closed = false;

  constructor(options?: DaemonEventBridge | UnicastRpcRouterOptions) {
    if (options && "onRpcCompleted" in options) {
      this.eventBridge = options;
      this.maxOutstanding = DEFAULT_MAX_OUTSTANDING_RPC_CALLS;
      this.maxRetainedBytes = DEFAULT_MAX_RETAINED_RPC_BYTES;
    } else {
      this.eventBridge = options?.eventBridge;
      this.maxOutstanding = Math.max(
        1,
        Math.floor(options?.maxOutstanding ?? DEFAULT_MAX_OUTSTANDING_RPC_CALLS),
      );
      this.maxRetainedBytes = Math.max(
        256,
        Math.floor(options?.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_RPC_BYTES),
      );
    }
  }

  registerResponder(
    target: string,
    method: string,
    handler: UnicastRpcHandler,
    incarnationId: string = randomUUID(),
  ): () => void {
    if (this.closed) {
      throw new UnicastRpcError("router_closed", "UnicastRpcRouter is closed");
    }
    const key = routeKey(target, method);
    if (this.responders.has(key)) {
      throw new Error(`Unicast RPC responder already bound for ${target}.${method}`);
    }
    const binding: BoundResponder = { incarnationId, target, method, handler };
    this.responders.set(key, binding);
    return () => {
      if (this.responders.get(key) === binding) {
        this.responders.delete(key);
        this.failIncarnation(
          incarnationId,
          "plugin_drained",
          `Responder drained: ${target}.${method}`,
        );
      }
    };
  }

  failIncarnation(
    incarnationId: string,
    reason: "disconnected" | "plugin_drained" | "peer_restarted",
    message: string,
  ): number {
    let terminated = 0;
    for (const handle of Array.from(this.activeCalls.values())) {
      if (handle.incarnationId !== incarnationId) continue;
      handle.terminate(reason, message);
      terminated++;
    }
    return terminated;
  }

  /**
   * Closes the router and immediately wakes all pending callers via their single terminal transition.
   */
  close(reason = "UnicastRpcRouter closed"): number {
    this.closed = true;
    this.responders.clear();
    let terminated = 0;
    for (const handle of Array.from(this.activeCalls.values())) {
      handle.terminate("router_closed", reason);
      terminated++;
    }
    return terminated;
  }

  get activeCallCount(): number {
    return this.activeCalls.size;
  }

  get currentRetainedBytes(): number {
    return this.retainedBytes;
  }

  call<TOutput = unknown>(
    target: string,
    method: string,
    input: unknown,
    options?: UnicastRpcCallOptions,
  ): Promise<TOutput> {
    const startedAt = performance.now();
    const nowWallMs = Date.now();
    const callerKind = options?.callerKind ?? "daemon";

    const rejectImmediate = (
      code: Exclude<UnicastRpcTerminalReason, "completed">,
      message: string,
    ): Promise<TOutput> => {
      const error = new UnicastRpcError(code, message);
      this.eventBridge?.onRpcCompleted({
        method: `${target}.${method}`,
        target,
        durationMs: performance.now() - startedAt,
        ok: false,
        errorCode: code,
        callerKind,
      });
      return Promise.reject(error);
    };

    if (this.closed) {
      return rejectImmediate(
        "router_closed",
        `Router closed before dispatching ${target}.${method}`,
      );
    }

    // Skip work immediately if already cancelled before dispatch.
    if (options?.signal?.aborted) {
      return rejectImmediate("aborted", `Call aborted before dispatch: ${target}.${method}`);
    }

    const timeoutMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
        ? options.timeoutMs
        : 30_000;
    const effectiveTimeoutMs =
      options?.deadlineMs !== undefined && Number.isFinite(options.deadlineMs)
        ? Math.min(timeoutMs, options.deadlineMs - nowWallMs)
        : timeoutMs;
    if (effectiveTimeoutMs <= 0) {
      return rejectImmediate(
        "timeout",
        `Call deadline expired before dispatch: ${target}.${method}`,
      );
    }
    const deadline = startedAt + effectiveTimeoutMs;
    const expired = () => performance.now() >= deadline;
    const resolvedDeadlineMs = nowWallMs + effectiveTimeoutMs;

    // Admission bounds (count AND retained payload bytes) checked BEFORE allocating a call handle.
    if (this.activeCalls.size >= this.maxOutstanding) {
      return rejectImmediate(
        "overloaded",
        `Unicast RPC outstanding call limit reached (${this.maxOutstanding})`,
      );
    }
    let payloadBytes = 0;
    try {
      const encoded = JSON.stringify(input ?? null);
      payloadBytes = encoded ? Buffer.byteLength(encoded, "utf8") : 0;
    } catch {
      payloadBytes = 256;
    }
    if (this.retainedBytes + payloadBytes > this.maxRetainedBytes) {
      return rejectImmediate(
        "overloaded",
        `Unicast RPC retained payload byte budget exceeded (${this.retainedBytes + payloadBytes} > ${this.maxRetainedBytes})`,
      );
    }

    const key = routeKey(target, method);
    const responder = this.responders.get(key);
    if (!responder) {
      return rejectImmediate("no_responder", `No responder bound for ${target}.${method}`);
    }

    const callId = randomUUID();
    const controller = new AbortController();

    return new Promise<TOutput>((resolve, reject) => {
      let settled = false;
      let sideEffectStarted = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        const current = this.activeCalls.get(callId);
        if (current === handle) {
          this.activeCalls.delete(callId);
        }
        this.retainedBytes = Math.max(0, this.retainedBytes - payloadBytes);
        options?.signal?.removeEventListener("abort", onAbort);
      };

      const finishOk = (value: TOutput, fromIncarnationId: string) => {
        if (settled) return;
        // Exact authoritative call handle + responder identity check (cannot swap replies or cross routers).
        if (
          this.activeCalls.get(callId) !== handle ||
          fromIncarnationId !== responder.incarnationId
        ) {
          return;
        }
        // Enforce deadline BEFORE accepting a late reply (even if timer callback hasn't fired yet).
        if (expired()) {
          finishErr("timeout", `Unicast RPC ${target}.${method} reply arrived after deadline`);
          return;
        }
        settled = true;
        cleanup();
        this.eventBridge?.onRpcCompleted({
          method: `${target}.${method}`,
          target,
          durationMs: performance.now() - startedAt,
          ok: true,
          callerKind,
        });
        resolve(value);
      };

      const finishErr = (code: Exclude<UnicastRpcTerminalReason, "completed">, message: string) => {
        if (settled) return;
        settled = true;
        const effectiveCode: Exclude<UnicastRpcTerminalReason, "completed"> =
          sideEffectStarted &&
          (code === "timeout" ||
            code === "aborted" ||
            code === "disconnected" ||
            code === "plugin_drained" ||
            code === "peer_restarted" ||
            code === "router_closed")
            ? "outcome_unknown"
            : code;
        const err = new UnicastRpcError(
          effectiveCode,
          effectiveCode === "outcome_unknown"
            ? `${message} (outcome unknown after side effect)`
            : message,
          effectiveCode === "outcome_unknown" ? code : undefined,
        );
        controller.abort(err);
        cleanup();
        this.eventBridge?.onRpcCompleted({
          method: `${target}.${method}`,
          target,
          durationMs: performance.now() - startedAt,
          ok: false,
          errorCode: effectiveCode,
          callerKind,
        });
        reject(err);
      };

      const onAbort = () => {
        finishErr("aborted", `Call aborted: ${target}.${method}`);
      };

      const handle: ActiveCallHandle = {
        callId,
        incarnationId: responder.incarnationId,
        target,
        method,
        controller,
        terminate: finishErr,
      };
      this.retainedBytes += payloadBytes;
      this.activeCalls.set(callId, handle);
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      const armTimeout = () => {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          finishErr(
            "timeout",
            `Unicast RPC ${target}.${method} timed out after ${effectiveTimeoutMs}ms`,
          );
          return;
        }
        timer = setTimeout(armTimeout, Math.min(Math.ceil(remaining), 2_147_483_647));
        timer.unref?.();
      };
      armTimeout();

      const tryStartEffect = (): boolean => {
        if (
          settled ||
          sideEffectStarted ||
          controller.signal.aborted ||
          this.closed ||
          this.activeCalls.get(callId) !== handle ||
          expired()
        ) {
          return false;
        }
        sideEffectStarted = true;
        return true;
      };

      const ctx: UnicastRpcCallContext = {
        routerId: this.routerId,
        callId,
        responderIncarnationId: responder.incarnationId,
        target,
        method,
        callerKind,
        deadlineMs: resolvedDeadlineMs,
        signal: controller.signal,
        tryStartEffect,
        markSideEffectStarted: tryStartEffect,
      };

      const boundIncarnationId = responder.incarnationId;
      Promise.resolve()
        .then(() => {
          if (settled || controller.signal.aborted || this.activeCalls.get(callId) !== handle) {
            throw new UnicastRpcError(
              "aborted",
              `Call aborted before execution: ${target}.${method}`,
            );
          }
          if (expired()) {
            throw new UnicastRpcError(
              "timeout",
              `Call expired before execution: ${target}.${method}`,
            );
          }
          return responder.handler(input, ctx);
        })
        .then(
          (result) => finishOk(result as TOutput, boundIncarnationId),
          (error) => {
            if (expired()) {
              finishErr("timeout", `Unicast RPC ${target}.${method} failed after deadline`);
            } else if (error instanceof UnicastRpcError) {
              finishErr(error.code, error.message);
            } else {
              finishErr("handler_error", error instanceof Error ? error.message : String(error));
            }
          },
        );
    });
  }
}

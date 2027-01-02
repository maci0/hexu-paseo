import { describe, expect, it, vi } from "vitest";
import {
  DaemonEventBus,
  EventAccessDeniedError,
  EventCausalDepthError,
  EventCursorError,
  EventPayloadTooLargeError,
  EventQuotaExceededError,
  InvalidEventTopicError,
  InvalidEventPatternError,
  compileEventPattern,
  computeEventFilterFingerprint,
  validateEventTopic,
  UnicastRpcError,
  UnicastRpcRouter,
  createDaemonEventBridge,
  matchesEventPattern,
  shouldEmitRpcCompleted,
  workspaceScopeFromIds,
  type PublishedEventFrame,
} from "./index.js";
import type { EventEnvelope, EventLaggedFrame } from "@getpaseo/protocol/events";

describe("DaemonEventBus topic matching & routing", () => {
  it("matches exact topics and strict NATS wildcards", () => {
    expect(matchesEventPattern("agent.turn.started", "agent.turn.started")).toBe(true);
    expect(matchesEventPattern("agent.turn.started", "agent.turn.finished")).toBe(false);

    expect(matchesEventPattern("agent.*.started", "agent.turn.started")).toBe(true);
    expect(matchesEventPattern("agent.*.started", "agent.a.b.started")).toBe(false);
    expect(matchesEventPattern("board.*.created", "board.card.created")).toBe(true);
    expect(matchesEventPattern("board.*.created", "board.post.created")).toBe(true);

    expect(matchesEventPattern("agent.>", "agent.archived")).toBe(true);
    expect(matchesEventPattern("agent.>", "agent.turn.started")).toBe(true);
    expect(() => compileEventPattern("agent.**")).toThrow(InvalidEventPatternError);
    expect(matchesEventPattern(">", "connector.health.changed")).toBe(true);
    expect(() => compileEventPattern("**")).toThrow(InvalidEventPatternError);
    expect(() => compileEventPattern("agent.>.started")).toThrow(InvalidEventPatternError);
    expect(matchesEventPattern("agent.>", "agent")).toBe(false);

    expect(matchesEventPattern("agent.*", "agent.archived")).toBe(true);
    expect(matchesEventPattern("agent.*", "agent.turn.started")).toBe(false);
    expect(matchesEventPattern("custom.foo.*", "custom.foo.bar")).toBe(true);
    expect(matchesEventPattern("custom.foo.*", "custom.foo.bar.baz")).toBe(false);
    expect(matchesEventPattern("custom.foo.*", "custom.foobar.baz")).toBe(false);
    expect(matchesEventPattern("*", "provider.fallback.triggered")).toBe(false);
    expect(matchesEventPattern("*", "provider")).toBe(true);
  });

  it("enforces the canonical byte and segment boundaries", () => {
    for (const value of ["a", "_start.-tail", "a".repeat(256), Array(16).fill("a").join(".")]) {
      expect(validateEventTopic(value).join(".")).toBe(value);
      expect(compileEventPattern(value).normalized).toBe(value);
    }
    for (const value of ["a".repeat(257), Array(17).fill("a").join("."), "é".repeat(128)]) {
      expect(() => validateEventTopic(value)).toThrow(InvalidEventTopicError);
      expect(() => compileEventPattern(value)).toThrow(InvalidEventPatternError);
    }
  });

  it("canonicalizes unordered filter inputs and distinguishes star from a subtree", () => {
    const permissions = ["daemon.read", "workspace.read"] as const;
    const patterns = ["agent.*", "workspace.>"].map(compileEventPattern);
    const first = computeEventFilterFingerprint({
      patterns,
      permissions,
      workspaceScope: new Set(["w1", "w2"]),
    });
    expect(
      computeEventFilterFingerprint({
        patterns: [patterns[1], patterns[0], patterns[1]],
        permissions: permissions.toReversed(),
        workspaceScope: new Set(["w2", "w1"]),
      }),
    ).toBe(first);
    expect(
      computeEventFilterFingerprint({
        patterns: [compileEventPattern("agent.>"), patterns[1]],
        permissions,
        workspaceScope: new Set(["w1", "w2"]),
      }),
    ).not.toBe(first);
  });

  it("rejects invalid topic syntax fail-closed", () => {
    const bus = new DaemonEventBus();
    for (const bad of ["", "Agent.Turn.Started", "agent..started"]) {
      expect(() => bus.publish({ topic: bad, source: { kind: "daemon" }, payload: {} })).toThrow(
        InvalidEventTopicError,
      );
    }
  });

  it("shares a single frozen envelope and single pre-serialized JSON string across fan-out", () => {
    const bus = new DaemonEventBus();
    const seenA: PublishedEventFrame[] = [];
    const seenB: PublishedEventFrame[] = [];

    bus.subscribe({
      patterns: ["agent.turn.started"],
      permissions: ["agent.read"],
      onEvent: (frame) => seenA.push(frame),
    });
    bus.subscribe({
      patterns: ["agent.>"],
      permissions: ["workspace.read"],
      onEvent: (frame) => seenB.push(frame),
    });

    const published = bus.publish({
      topic: "agent.turn.started",
      source: { kind: "daemon" },
      agentId: "a1",
      workspaceId: "w1",
      payload: { provider: "codex" },
    });

    expect(seenA).toHaveLength(1);
    expect(seenB).toHaveLength(1);
    expect(seenA[0]).toBe(published);
    expect(seenB[0]).toBe(published);
    expect(seenA[0].envelope).toBe(seenB[0].envelope);
    expect(seenA[0].serialized).toBe(seenB[0].serialized);
    expect(seenA[0].serializedBuffer).toBe(seenB[0].serializedBuffer);
    expect(Object.isFrozen(seenA[0].envelope)).toBe(true);
  });
});

describe("DaemonEventBus ring buffer, restart-safe cursors, ordering & ack fencing", () => {
  it("replays from validated cursor and emits ring_evicted lag frame when falling behind", () => {
    const bus = new DaemonEventBus({ capacity: 4 });
    const seed = bus.subscribe({
      patterns: ["workspace.*"],
      permissions: ["workspace.read"],
      onEvent: () => {},
    });
    const fp = seed.scopeFilterFingerprint;
    seed.unsubscribe();

    for (let i = 1; i <= 6; i++) {
      bus.publish({
        topic: "workspace.updated",
        source: { kind: "daemon" },
        workspaceId: "ws-1",
        payload: { step: i },
      });
    }

    const ring = bus.getRingStats();
    expect(ring.capacity).toBe(4);
    expect(ring.buffered).toBe(4);
    expect(ring.oldestSeq).toBe(3);
    expect(ring.latestSeq).toBe(6);

    const events: EventEnvelope[] = [];
    const lags: EventLaggedFrame[] = [];
    const sub = bus.subscribe({
      patterns: ["workspace.*"],
      sinceSeq: 1,
      busEpoch: bus.busEpoch,
      scopeFilterFingerprint: fp,
      permissions: ["workspace.read"],
      onEvent: (frame) => events.push(frame.envelope),
      onLagged: (lag) => lags.push(lag),
    });

    expect(lags).toHaveLength(1);
    expect(lags[0]).toMatchObject({
      kind: "lagged",
      reason: "ring_evicted",
      busEpoch: bus.busEpoch,
      dropped: 1,
      nextSeq: 3,
      resyncRequired: true,
      lagCounter: 1,
    });
    expect(lags[0].resyncToken).toBeTruthy();
    expect(events).toEqual([]);
    sub.unsubscribe();
  });

  it("replays all four full-ring frames when a callback rotates the ring", () => {
    const bus = new DaemonEventBus({ capacity: 4 });
    const publish = () => bus.publish({ topic: "agent.turn.started", source: { kind: "daemon" } });
    for (let i = 0; i < 4; i++) publish();

    const seen: number[] = [];
    const onLagged = vi.fn();
    const subscription = bus.subscribe({
      patterns: ["agent.>"],
      permissions: ["agent.read"],
      sinceSeq: 0,
      maxQueue: 2,
      onEvent: ({ envelope }) => {
        seen.push(envelope.seq);
        if (envelope.seq === 1) publish();
      },
      onLagged,
    });

    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(onLagged).not.toHaveBeenCalled();
    expect(subscription.ack(bus.busEpoch, 5, { generation: 0 }).deliveredSeq).toBe("5");
  });

  it("preserves strict FIFO ordering for later subscribers when an earlier subscriber publishes re-entrantly", () => {
    const bus = new DaemonEventBus();
    const seenA: number[] = [];
    const seenB: number[] = [];
    let reentered = false;

    const subA = bus.subscribe({
      patterns: ["agent.>"],
      permissions: ["agent.read"],
      onEvent: (frame) => {
        seenA.push(frame.envelope.seq);
        if (!reentered && frame.envelope.seq === 1) {
          reentered = true;
          // Re-entrantly publish seq 2 from inside subA's callback for seq 1!
          bus.publish({
            topic: "agent.turn.finished",
            source: { kind: "daemon" },
            payload: { step: 2 },
          });
        }
      },
    });
    const subB = bus.subscribe({
      patterns: ["agent.>"],
      permissions: ["agent.read"],
      onEvent: (frame) => {
        seenB.push(frame.envelope.seq);
      },
    });

    bus.publish({
      topic: "agent.turn.started",
      source: { kind: "daemon" },
      payload: { step: 1 },
    });

    // Neither subscriber sees out-of-order seqs or dropped seq 1!
    expect(seenA).toEqual([1, 2]);
    expect(seenB).toEqual([1, 2]);
    subA.unsubscribe();
    subB.unsubscribe();
  });

  it("rejects ACK > lastDeliveredSeq even when bus latestSeq is higher", () => {
    const bus = new DaemonEventBus();
    const sub = bus.subscribe({
      patterns: ["workspace.*"],
      permissions: ["workspace.read"],
      onEvent: () => {},
    });

    // Publish seq 1 (matches workspace.*) then seq 2..4 (daemon.*, NOT delivered to sub).
    bus.publish({
      topic: "workspace.updated",
      source: { kind: "daemon" },
      workspaceId: "w1",
      payload: {},
    });
    bus.publish({ topic: "plugin.loaded", source: { kind: "daemon" }, payload: { pluginId: "x" } });
    bus.publish({
      topic: "plugin.draining",
      source: { kind: "daemon" },
      payload: { pluginId: "x" },
    });
    bus.publish({
      topic: "plugin.unloaded",
      source: { kind: "daemon" },
      payload: { pluginId: "x" },
    });

    expect(bus.getRingStats().latestSeq).toBe(4);
    expect(sub.getDeliveredSeq()).toBe(1);

    // ACKing seq 4 (latestSeq) MUST fail because only seq 1 was delivered to this subscriber.
    expect(() => sub.ack(bus.busEpoch, 4, { generation: 0 })).toThrow(EventCursorError);
    expect(sub.ack(bus.busEpoch, 1, { generation: 0 }).deliveredSeq).toBe("1");
    sub.unsubscribe();
  });

  it("rejects absent scopeFilterFingerprint on non-zero resume and detects busEpoch mismatch after restart", () => {
    const busA = new DaemonEventBus({ capacity: 32 });
    const subA = busA.subscribe({
      patterns: ["agent.>"],
      permissions: ["agent.read"],
      onEvent: () => {},
    });
    for (let i = 0; i < 5; i++) {
      busA.publish({
        topic: "agent.status.changed",
        source: { kind: "daemon" },
        agentId: "a1",
        payload: { i },
      });
    }
    const savedCursor = subA.ack(busA.busEpoch, 5, { generation: 0 });
    expect(savedCursor).toEqual({
      busEpoch: busA.busEpoch,
      generation: 0,
      scopeFilterFingerprint: subA.scopeFilterFingerprint,
      deliveredSeq: "5",
      needsSnapshot: false,
    });
    subA.unsubscribe();

    // Absent scopeFilterFingerprint on same bus with non-zero sinceSeq MUST fail-closed with filter_changed.
    const missingFpLags: EventLaggedFrame[] = [];
    const subMissingFp = busA.subscribe({
      patterns: ["agent.>"],
      busEpoch: busA.busEpoch,
      sinceSeq: 3,
      permissions: ["agent.read"],
      onEvent: () => {},
      onLagged: (lag) => missingFpLags.push(lag),
    });
    expect(missingFpLags).toHaveLength(1);
    expect(missingFpLags[0].reason).toBe("filter_changed");
    expect(subMissingFp.isResyncRequired()).toBe(true);
    subMissingFp.unsubscribe();

    // Fresh daemon restart (new CSPRNG UUIDv4 busEpoch) triggers epoch_mismatch and does NOT skip 1..2.
    const busB = new DaemonEventBus({ capacity: 32 });
    expect(busB.busEpoch).not.toBe(busA.busEpoch);
    busB.publish({ topic: "agent.status.changed", source: { kind: "daemon" }, payload: { n: 1 } });
    busB.publish({ topic: "agent.status.changed", source: { kind: "daemon" }, payload: { n: 2 } });

    const resumedEvents: EventEnvelope[] = [];
    const resumedLags: EventLaggedFrame[] = [];
    const subB = busB.subscribe({
      patterns: ["agent.>"],
      cursor: savedCursor,
      permissions: ["agent.read"],
      onEvent: (frame) => resumedEvents.push(frame.envelope),
      onLagged: (lag) => resumedLags.push(lag),
    });

    expect(resumedLags).toHaveLength(1);
    expect(resumedLags[0].reason).toBe("epoch_mismatch");
    expect(resumedLags[0].busEpoch).toBe(busB.busEpoch);
    expect(resumedEvents).toEqual([]);
    subB.unsubscribe();
  });

  it("enforces single-use resync cut token (lagCounter) so a second lag during snapshot invalidates stale tokens", () => {
    const bus = new DaemonEventBus({ capacity: 16 });
    let accepting = false;
    const lags: EventLaggedFrame[] = [];

    const sub = bus.subscribe({
      patterns: ["agent.>"],
      permissions: ["agent.read"],
      maxQueue: 1,
      canAccept: () => accepting,
      onEvent: () => {},
      onLagged: (lag) => lags.push(lag),
    });

    // Trigger first slow_consumer lag (lagCounter=1).
    bus.publish({ topic: "agent.status.changed", source: { kind: "daemon" }, payload: { i: 1 } });
    bus.publish({ topic: "agent.status.changed", source: { kind: "daemon" }, payload: { i: 2 } });
    expect(lags).toHaveLength(1);
    const firstToken = lags[0].resyncToken!;
    expect(lags[0].lagCounter).toBe(1);

    // Trigger second lag while consumer is still snapshotting (lagCounter=2, new token).
    bus.publish({ topic: "agent.status.changed", source: { kind: "daemon" }, payload: { i: 3 } });
    expect(lags).toHaveLength(2);
    const secondToken = lags[1].resyncToken!;
    expect(lags[1].lagCounter).toBe(2);
    expect(secondToken).not.toBe(firstToken);

    accepting = true;
    sub.flush();
    expect(sub.getDeliveredSeq()).toBe(0);

    // Stale first token MUST fail closed.
    expect(() =>
      sub.ack(bus.busEpoch, 3, { generation: 0, resyncComplete: true, resyncToken: firstToken }),
    ).toThrow(EventCursorError);
    expect(sub.isResyncRequired()).toBe(true);

    // Stale snapshotSeq (1 < cutSeq 3) MUST fail closed even with the current token!
    expect(() =>
      sub.ack(bus.busEpoch, 1, { generation: 0, resyncComplete: true, resyncToken: secondToken }),
    ).toThrow(EventCursorError);
    expect(sub.isResyncRequired()).toBe(true);

    // Current second token with snapshotSeq >= cutSeq succeeds, bumps generation, and clears resyncRequired.
    const cursor = sub.ack(bus.busEpoch, 3, {
      generation: 0,
      resyncComplete: true,
      resyncToken: secondToken,
    });
    expect(cursor.deliveredSeq).toBe("3");
    expect(cursor.generation).toBe(1);
    expect(sub.isResyncRequired()).toBe(false);
    for (const generation of [undefined, 0, 1]) {
      expect(() =>
        sub.ack(bus.busEpoch, 3, {
          generation,
          resyncComplete: true,
          resyncToken: secondToken,
        }),
      ).toThrow(EventCursorError);
    }
    expect(() =>
      sub.ack(bus.busEpoch, 3, {
        generation: 1,
        resyncToken: "unknown",
      }),
    ).toThrow(EventCursorError);
    bus.publish({ topic: "agent.status.changed", source: { kind: "daemon" } });
    expect(sub.getDeliveredSeq()).toBe(4);
    sub.unsubscribe();
  });

  it("models explicit WorkspaceEventScope All | None | Set (empty list is None, never global)", () => {
    const bus = new DaemonEventBus();
    expect(workspaceScopeFromIds(null)).toEqual({ kind: "all" });
    expect(workspaceScopeFromIds([])).toEqual({ kind: "none" });
    expect(workspaceScopeFromIds(["ws-1"]).kind).toBe("set");

    const noneSeen: string[] = [];
    const setSeen: string[] = [];

    const subNone = bus.subscribe({
      patterns: [">"],
      permissions: ["workspace.read", "daemon.read"],
      workspaceScope: workspaceScopeFromIds([]),
      onEvent: (f) => noneSeen.push(f.envelope.topic),
    });
    const subSet = bus.subscribe({
      patterns: [">"],
      permissions: ["workspace.read", "daemon.read"],
      workspaceScope: workspaceScopeFromIds(["ws-1"]),
      onEvent: (f) => setSeen.push(`${f.envelope.topic}:${f.envelope.workspaceId ?? ""}`),
    });

    bus.publish({
      topic: "workspace.updated",
      source: { kind: "daemon" },
      workspaceId: "ws-1",
      payload: {},
    });
    bus.publish({
      topic: "workspace.updated",
      source: { kind: "daemon" },
      workspaceId: "ws-2",
      payload: {},
    });
    bus.publish({ topic: "plugin.loaded", source: { kind: "daemon" }, payload: { pluginId: "p" } });

    // Scope None sees daemon events without workspaceId, NEVER workspace-scoped events!
    expect(noneSeen).toEqual(["plugin.loaded"]);
    // Scope Set(ws-1) sees ws-1 and unscoped daemon events, NEVER ws-2!
    expect(setSeen).toEqual(["workspace.updated:ws-1", "plugin.loaded:"]);

    subNone.unsubscribe();
    subSet.unsubscribe();
  });

  it("enforces max causal hop depth to prevent infinite plugin event loops", () => {
    const bus = new DaemonEventBus({ maxCausalDepth: 2 });
    bus.registerPluginPolicy("a", { publishes: ["custom.a.*"] });

    expect(() =>
      bus.publish({
        topic: "custom.a.loop",
        source: { kind: "plugin", pluginId: "a" },
        causalDepth: 2,
        payload: {},
      }),
    ).not.toThrow();

    expect(() =>
      bus.publish({
        topic: "custom.a.loop",
        source: { kind: "plugin", pluginId: "a" },
        causalDepth: 3,
        payload: {},
      }),
    ).toThrow(EventCausalDepthError);
  });
});

describe("DaemonEventBus fail-closed ACLs, quotas & mandatory secret redaction", () => {
  it("prevents plugins and RPC callers from spoofing reserved namespaces or other plugins", () => {
    const bus = new DaemonEventBus();
    bus.registerPluginPolicy("alpha", { publishes: ["custom.alpha.*"] });

    expect(() =>
      bus.publish({
        topic: "agent.turn.started",
        source: { kind: "plugin", pluginId: "alpha" },
        payload: {},
      }),
    ).toThrow(EventAccessDeniedError);

    expect(() =>
      bus.publish({
        topic: "custom.beta.ping",
        source: { kind: "plugin", pluginId: "alpha" },
        payload: {},
      }),
    ).toThrow(EventAccessDeniedError);

    expect(() =>
      bus.publish({
        topic: "custom.undeclared.ping",
        source: { kind: "plugin", pluginId: "undeclared" },
        payload: {},
      }),
    ).toThrow(EventAccessDeniedError);

    const ok = bus.publish({
      topic: "custom.alpha.ready",
      source: { kind: "plugin", pluginId: "alpha" },
      payload: { ok: true },
    });
    expect(ok.envelope.topic).toBe("custom.alpha.ready");

    expect(() =>
      bus.publish({
        topic: "workspace.updated",
        source: { kind: "daemon" },
        viaRpc: true,
        callerPermissions: ["daemon.manage", "workspace.write"],
        payload: {},
      }),
    ).toThrow(EventAccessDeniedError);
  });

  it("enforces subscribe ACL fail-closed and redacts secrets + 16 KiB cap", () => {
    const bus = new DaemonEventBus();
    bus.registerPluginPolicy("demo", { publishes: ["custom.demo.*"] });

    expect(() =>
      bus.subscribe({
        patterns: ["daemon.>"],
        permissions: ["workspace.read"],
        onEvent: () => {},
      }),
    ).toThrow(EventAccessDeniedError);

    const frame = bus.publish({
      topic: "custom.demo.audit",
      source: { kind: "plugin", pluginId: "demo" },
      payload: {
        ok: true,
        apiKey: "sk-live-secret1234567890abcd",
        authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.secret",
        mcpEnv: { GITHUB_TOKEN: "ghp_1234567890123456789012345" },
        promptBody: "private prompt",
        fileContent: "raw file",
        tokenCount: 42,
      },
    });
    const payload = frame.envelope.payload as Record<string, unknown>;
    expect(payload.apiKey).toBe("[REDACTED]");
    expect(payload.authorization).toBe("[REDACTED]");
    expect(payload.mcpEnv).toBe("[REDACTED]");
    expect(payload.promptBody).toBe("[REDACTED]");
    expect(payload.fileContent).toBe("[REDACTED]");
    expect(payload.tokenCount).toBe(42);

    expect(() =>
      bus.publish({
        topic: "custom.demo.huge",
        source: { kind: "plugin", pluginId: "demo" },
        payload: { blob: "x".repeat(20_000) },
      }),
    ).toThrow(EventPayloadTooLargeError);
  });

  it("enforces quota admission before allocation for subscriber count and queued bytes", () => {
    const bus = new DaemonEventBus({
      maxSubscriptions: 3,
      maxSubscriptionsPerPrincipal: 2,
      maxQueuedBytesPerPrincipal: 1024,
      maxQueuedBytesTotal: 2048,
    });

    const s1 = bus.subscribe({
      patterns: ["agent.>"],
      principalId: "p1",
      permissions: ["agent.read"],
      onEvent: () => {},
    });
    const s2 = bus.subscribe({
      patterns: ["agent.>"],
      principalId: "p1",
      permissions: ["agent.read"],
      onEvent: () => {},
    });
    expect(() =>
      bus.subscribe({
        patterns: ["agent.>"],
        principalId: "p1",
        permissions: ["agent.read"],
        onEvent: () => {},
      }),
    ).toThrow(EventQuotaExceededError);

    const lags: EventLaggedFrame[] = [];
    const s3 = bus.subscribe({
      patterns: ["agent.>"],
      principalId: "p2",
      permissions: ["agent.read"],
      canAccept: () => false,
      onEvent: () => {},
      onLagged: (lag) => lags.push(lag),
    });
    expect(() =>
      bus.subscribe({
        patterns: ["agent.>"],
        principalId: "p3",
        permissions: ["agent.read"],
        onEvent: () => {},
      }),
    ).toThrow(EventQuotaExceededError);

    for (let i = 0; i < 10; i++) {
      bus.publish({
        topic: "agent.status.changed",
        source: { kind: "daemon" },
        payload: { pad: "a".repeat(300), i },
      });
    }
    expect(bus.currentQueuedBytes).toBeLessThanOrEqual(1024);
    expect(lags.length).toBeGreaterThan(0);

    s1.unsubscribe();
    s2.unsubscribe();
    s3.unsubscribe();
    expect(bus.currentQueuedBytes).toBe(0);
  });
});

describe("UnicastRpcRouter isolation, deadlines, byte budget & metadata-only rpc.completed", () => {
  it("fences effects and replies at the earlier monotonic deadline before the timer fires", async () => {
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(100);
    const router = new UnicastRpcRouter();
    try {
      let resume!: () => void;
      const waiting = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const tryEffect = vi.fn();
      router.registerResponder("demo", "work", async (_input, ctx) => {
        await waiting;
        tryEffect(ctx.tryStartEffect());
        return "late";
      });
      const result = router.call("demo", "work", null, {
        timeoutMs: 10,
        deadlineMs: Date.now() + 10_000,
      });
      await Promise.resolve();
      monotonic.mockReturnValue(110);
      resume();
      await expect(result).rejects.toMatchObject({ code: "timeout" });
      expect(tryEffect).toHaveBeenCalledWith(false);
    } finally {
      router.close();
      monotonic.mockRestore();
    }
  });

  it("isolates private RPCs from wildcard pub/sub and enforces deadlines, byte budgets, outcome_unknown, and close wakeups", async () => {
    const bus = new DaemonEventBus();
    const bridge = createDaemonEventBridge(bus);
    const rpc = new UnicastRpcRouter({
      eventBridge: bridge,
      maxOutstanding: 2,
      maxRetainedBytes: 512,
    });

    const wildcardEvents: EventEnvelope[] = [];
    const sub = bus.subscribe({
      patterns: [">"],
      permissions: ["daemon.read", "workspace.read"],
      onEvent: (frame) => wildcardEvents.push(frame.envelope),
    });

    for (const topic of ["rpc.plugin.secret_call", "_inbox.123"]) {
      expect(() =>
        bus.publish({ topic, source: { kind: "daemon" }, payload: { secretInput: "hidden" } }),
      ).toThrow(EventAccessDeniedError);
    }

    rpc.registerResponder("demo", "compute", async (input: unknown) => {
      const { value } = input as { value: number };
      return { doubled: value * 2, privateSecret: "never-on-bus" };
    });

    const result = await rpc.call<{ doubled: number }>(
      "demo",
      "compute",
      { value: 21, privateRequest: "never-on-bus" },
      { callerKind: "client" },
    );
    expect(result.doubled).toBe(42);
    expect(wildcardEvents).toHaveLength(1);
    expect(wildcardEvents[0].topic).toBe("rpc.completed");
    expect(JSON.stringify(wildcardEvents[0])).not.toContain("never-on-bus");
    expect(shouldEmitRpcCompleted("events.catalog.request")).toBe(false);

    // Retained payload byte budget rejected BEFORE dispatch.
    await expect(rpc.call("demo", "compute", { blob: "x".repeat(600) })).rejects.toMatchObject({
      code: "overloaded",
    });

    // Real deadline timer fires on silent responder and marks outcome_unknown if side effect started.
    let secondTryStartResult = true;
    rpc.registerResponder("demo", "silent", async (_input, ctx) => {
      expect(ctx.routerId).toBe(rpc.routerId);
      expect(ctx.tryStartEffect()).toBe(true);
      // One-shot gate: second call must return false.
      secondTryStartResult = ctx.tryStartEffect();
      return new Promise(() => {});
    });
    const silentErr = await rpc.call("demo", "silent", {}, { timeoutMs: 25 }).catch((err) => err);
    expect(secondTryStartResult).toBe(false);
    expect(silentErr).toBeInstanceOf(UnicastRpcError);
    expect((silentErr as UnicastRpcError).code).toBe("outcome_unknown");
    expect((silentErr as UnicastRpcError).causeCode).toBe("timeout");
    expect(rpc.activeCallCount).toBe(0);
    expect(rpc.currentRetainedBytes).toBe(0);

    sub.unsubscribe();
  });
});

describe("DaemonEventBus throughput micro-benchmark", () => {
  it("sustains high fan-out throughput across 10k events x 10 subscribers with bounded memory and lag detection", () => {
    const TOTAL_EVENTS = 10_000;
    const SUBSCRIBER_COUNT = 10;
    const RING_CAPACITY = 2048;

    const bus = new DaemonEventBus({ capacity: RING_CAPACITY });
    const counts = new Int32Array(SUBSCRIBER_COUNT);
    const latenciesUs = new Float64Array(TOTAL_EVENTS);

    const handles = Array.from({ length: SUBSCRIBER_COUNT }, (_, idx) =>
      bus.subscribe({
        patterns: idx % 2 === 0 ? ["agent.turn.finished"] : ["agent.>"],
        permissions: ["agent.read"],
        onEvent: () => {
          counts[idx]++;
        },
      }),
    );

    const seedFp = handles[0].scopeFilterFingerprint;
    const t0 = performance.now();
    for (let i = 0; i < TOTAL_EVENTS; i++) {
      const start = performance.now();
      bus.publish({
        topic: "agent.turn.finished",
        source: { kind: "daemon" },
        agentId: "agent-bench",
        workspaceId: "ws-bench",
        payload: { turn: i, durationMs: 12 },
      });
      latenciesUs[i] = (performance.now() - start) * 1000;
    }
    const elapsedMs = performance.now() - t0;

    for (const handle of handles) handle.unsubscribe();

    const totalDeliveries = counts.reduce((acc, n) => acc + n, 0);
    expect(totalDeliveries).toBe(TOTAL_EVENTS * SUBSCRIBER_COUNT);

    const ring = bus.getRingStats();
    expect(ring.buffered).toBe(RING_CAPACITY);
    expect(ring.oldestSeq).toBe(TOTAL_EVENTS - RING_CAPACITY + 1);
    expect(ring.latestSeq).toBe(TOTAL_EVENTS);

    const lags: EventLaggedFrame[] = [];
    const lateSub = bus.subscribe({
      patterns: ["agent.turn.finished"],
      sinceSeq: 1,
      busEpoch: bus.busEpoch,
      scopeFilterFingerprint: seedFp,
      permissions: ["agent.read"],
      onEvent: () => {},
      onLagged: (lag) => lags.push(lag),
    });
    expect(lags).toHaveLength(1);
    expect(lags[0].reason).toBe("ring_evicted");
    expect(lags[0].dropped).toBe(TOTAL_EVENTS - RING_CAPACITY - 1);
    expect(lags[0].nextSeq).toBe(TOTAL_EVENTS - RING_CAPACITY + 1);
    lateSub.unsubscribe();

    const sorted = Float64Array.from(latenciesUs).sort();
    const p50Us = sorted[Math.floor(sorted.length * 0.5)];
    const p95Us = sorted[Math.floor(sorted.length * 0.95)];
    const p99Us = sorted[Math.floor(sorted.length * 0.99)];
    const publishOpsPerSec = Math.round((TOTAL_EVENTS / elapsedMs) * 1000);
    const fanoutDeliveriesPerSec = Math.round((totalDeliveries / elapsedMs) * 1000);

    console.info(
      `[DaemonEventBus bench] events=${TOTAL_EVENTS} subs=${SUBSCRIBER_COUNT} deliveries=${totalDeliveries} elapsedMs=${elapsedMs.toFixed(2)} publishOpsPerSec=${publishOpsPerSec} fanoutDeliveriesPerSec=${fanoutDeliveriesPerSec} p50Us=${p50Us.toFixed(1)} p95Us=${p95Us.toFixed(1)} p99Us=${p99Us.toFixed(1)} ringBuffered=${ring.buffered}/${ring.capacity}`,
    );

    expect(publishOpsPerSec).toBeGreaterThan(2_000);
    expect(fanoutDeliveriesPerSec).toBeGreaterThan(20_000);
  });
});

describe("Restart & freeze/resume survival", () => {
  it("survives worker freeze across daemon reboot (busEpoch A ack=42 -> busEpoch B head=50) without silent skips and resolves pre-freeze RPC cleanly", async () => {
    // 1. Pre-reboot daemon (busEpoch A) advances to seq 42 and worker checkpoints cursor.
    const busA = new DaemonEventBus({ capacity: 64 });
    const rpcA = new UnicastRpcRouter();
    const workerSubA = busA.subscribe({
      patterns: ["agent.>"],
      principalId: "worker-frozen-1",
      permissions: ["agent.read"],
      onEvent: () => {},
    });
    for (let i = 1; i <= 42; i++) {
      busA.publish({
        topic: "agent.status.changed",
        source: { kind: "daemon" },
        agentId: "a1",
        payload: { step: i },
      });
    }
    const frozenCursor = workerSubA.ack(busA.busEpoch, 42, { generation: 0 });
    expect(frozenCursor.deliveredSeq).toBe("42");

    // Pre-freeze in-flight RPC call with side-effect started before daemon reboot.
    rpcA.registerResponder(
      "worker",
      "apply_patch",
      async (_input, ctx) => {
        ctx.markSideEffectStarted();
        return new Promise(() => {});
      },
      "daemon-incarnation-A",
    );
    const preFreezeRpc = rpcA.call("worker", "apply_patch", { id: 1 }).catch((err) => err);
    await Promise.resolve();

    // Simulate daemon reboot tearing down incarnation A.
    rpcA.failIncarnation("daemon-incarnation-A", "peer_restarted", "Daemon rebooted");
    const preFreezeErr = await preFreezeRpc;
    expect(preFreezeErr).toBeInstanceOf(UnicastRpcError);
    expect((preFreezeErr as UnicastRpcError).code).toBe("outcome_unknown");
    expect((preFreezeErr as UnicastRpcError).causeCode).toBe("peer_restarted");

    // 2. Post-reboot daemon (fresh busEpoch B) advances to head=50 before frozen worker wakes up.
    const busB = new DaemonEventBus({ capacity: 64 });
    expect(busB.busEpoch).not.toBe(busA.busEpoch);
    for (let i = 1; i <= 50; i++) {
      busB.publish({
        topic: "agent.status.changed",
        source: { kind: "daemon" },
        agentId: "a1",
        payload: { rebootStep: i },
      });
    }

    // 3. Frozen worker wakes up and attempts to resume with stale (busEpoch A, ack=42).
    const seenAfterWake: EventEnvelope[] = [];
    const wakeLags: EventLaggedFrame[] = [];
    const workerSubB = busB.subscribe({
      patterns: ["agent.>"],
      principalId: "worker-frozen-1",
      cursor: frozenCursor,
      permissions: ["agent.read"],
      onEvent: (f) => seenAfterWake.push(f.envelope),
      onLagged: (lag) => wakeLags.push(lag),
    });

    // Must emit explicit epoch_mismatch ResyncRequired and fence delivery until a snapshot.
    expect(wakeLags).toHaveLength(1);
    expect(wakeLags[0].reason).toBe("epoch_mismatch");
    expect(wakeLags[0].busEpoch).toBe(busB.busEpoch);
    expect(wakeLags[0].resyncRequired).toBe(true);
    expect(workerSubB.isResyncRequired()).toBe(true);
    expect(seenAfterWake).toEqual([]);
    expect(workerSubB.getCursor()).toEqual({ ...frozenCursor, needsSnapshot: true });

    // Normal ACK is fenced fail-closed until worker finishes snapshot resync with resyncToken.
    expect(() => workerSubB.ack(busB.busEpoch, 50, { generation: 0 })).toThrow(EventCursorError);
    const resumedCursor = workerSubB.ack(busB.busEpoch, 50, {
      generation: 0,
      resyncComplete: true,
      resyncToken: wakeLags[0].resyncToken,
    });
    expect(resumedCursor.busEpoch).toBe(busB.busEpoch);
    expect(resumedCursor.deliveredSeq).toBe("50");
    expect(resumedCursor.generation).toBe(1);
    expect(workerSubB.isResyncRequired()).toBe(false);

    workerSubA.unsubscribe();
    workerSubB.unsubscribe();
  });
});

import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { EventEmitter } from "node:events";
import type { Server as HTTPServer } from "node:http";
import type { SessionOutboundMessage, WSOutboundMessage } from "@getpaseo/protocol/messages";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { DaemonPermission } from "./authorization/index.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { DaemonEventBridge } from "./events/index.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import {
  asScheduleService,
  createProviderSnapshotManagerStub,
  createTestServerAuth,
  createTestServerResources,
} from "./test-utils/session-stubs.js";
import { TrafficInspector, type TrafficInterceptor } from "./traffic-inspector.js";
import { VoiceAssistantWebSocketServer, type WebSocketLike } from "./websocket-server.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";

const wsModuleMock = vi.hoisted(() => {
  class MockWebSocketServer {
    on() {
      return this;
    }

    close() {
      // no-op
    }
  }

  return { MockWebSocketServer };
});

vi.mock("ws", () => ({
  WebSocketServer: wsModuleMock.MockWebSocketServer,
}));

class FakeSocket extends EventEmitter implements WebSocketLike {
  readyState = 1;
  bufferedAmount = 0;
  readonly sentRaw: Array<string | Uint8Array | ArrayBuffer> = [];
  closedWith: { code?: number; reason?: string } | null = null;

  send(data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void): void {
    this.sentRaw.push(data);
    this.emit("outbound", data, typeof data !== "string");
    callback?.();
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = 3;
    this.emit("close", code ?? 1000, reason ?? "");
  }

  terminate(): void {
    this.close(1006, "terminated");
  }

  receiveJson(payload: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(payload), "utf8"), false);
  }

  parsedMessages(): WSOutboundMessage[] {
    const out: WSOutboundMessage[] = [];
    for (const raw of this.sentRaw) {
      if (typeof raw === "string") {
        out.push(JSON.parse(raw) as WSOutboundMessage);
      }
    }
    return out;
  }

  sessionMessages(): SessionOutboundMessage[] {
    return this.parsedMessages()
      .filter(
        (msg): msg is Extract<WSOutboundMessage, { type: "session" }> => msg.type === "session",
      )
      .map((msg) => msg.message);
  }
}

async function flushAsync(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function createHarness(trafficInspector?: TrafficInspector, eventBridge?: DaemonEventBridge) {
  const logger = pino({ level: "silent" });
  const agentManager = {
    subscribe: vi.fn(() => () => {}),
    onStop: () => () => {},
    setQueuedFollowUpHook: vi.fn(),
    releasePendingTurnClaim: vi.fn(),
    setAgentAttentionCallback: vi.fn(),
    getMetricsSnapshot: vi.fn(() => ({
      total: 0,
      byLifecycle: {},
      withActiveForegroundTurn: 0,
      timelineStats: { totalItems: 0, maxItemsPerAgent: 0 },
    })),
  };
  const daemonConfigStore = {
    onApply: vi.fn(() => () => {}),
    onChange: vi.fn(() => () => {}),
  };
  const serverResources = createTestServerResources();
  const server = new VoiceAssistantWebSocketServer(
    createStub<HTTPServer>({}),
    logger,
    "srv-traffic-test",
    createStub<AgentManager>(agentManager),
    createStub<AgentStorage>({ onRecordChange: () => () => {} }),
    createStub<DownloadTokenStore>({}),
    "/tmp/paseo-traffic-test",
    createStub<DaemonConfigStore>(daemonConfigStore),
    null,
    {
      allowedOrigins: new Set(),
      deferLocalListeners: true,
      ...serverResources,
      eventBridge,
      ...(trafficInspector ? { trafficInspector } : {}),
    } as never,
    createStub<WorkspaceAutoName>({
      scheduleForWorktree: () => {},
      scheduleForDirectory: () => {},
    }),
    createWorkspaceRuntimeStore(),
    createTestServerAuth({ database: serverResources.database }),
    undefined,
    undefined,
    undefined,
    "0.23.3-test",
    undefined,
    undefined,
    undefined,
    asScheduleService(),
    createStub<CheckoutDiffManager>({
      subscribe: vi.fn(),
      scheduleRefreshForCwd: vi.fn(),
      getMetrics: vi.fn(() => ({
        checkoutDiffTargetCount: 0,
        checkoutDiffSubscriptionCount: 0,
        checkoutDiffWatcherCount: 0,
        checkoutDiffFallbackRefreshTargetCount: 0,
      })),
      dispose: vi.fn(),
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    createProviderSnapshotManagerStub().manager,
  );
  return { server };
}

async function attachAndHello(
  server: VoiceAssistantWebSocketServer,
  socket: FakeSocket,
  options: {
    clientId: string;
    transport?: "direct" | "relay" | "hub";
    principalId?: string;
    permissions?: readonly DaemonPermission[];
    localIpc?: boolean;
    scopeWorkspaceId?: string;
  },
): Promise<void> {
  const permissions: readonly DaemonPermission[] = options.permissions ?? [
    "daemon.read",
    "daemon.manage",
    "workspace.read",
    "workspace.write",
  ];
  const internals = asInternals<{
    ownerIpcSockets: WeakSet<WebSocketLike>;
  }>(server);
  if (options.localIpc) {
    internals.ownerIpcSockets.add(socket);
  }
  await server.attachExternalSocket(
    socket,
    options.transport ? { transport: options.transport } : { transport: "direct" },
    {
      principalId: options.principalId ?? `principal-${options.clientId}`,
      permissions,
      authMethod: options.localIpc ? "local_credential" : "device_key",
      ...(options.scopeWorkspaceId
        ? { scope: { kind: "workspaces", workspaceIds: [options.scopeWorkspaceId] } }
        : {}),
    },
  );
  socket.receiveJson({
    type: "hello",
    clientId: options.clientId,
    clientType: "cli",
    protocolVersion: 1,
  });
  await flushAsync();
}

describe("VoiceAssistantWebSocketServer traffic inspection seam", () => {
  const servers: VoiceAssistantWebSocketServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()!;
      await server.close();
    }
  });

  it("never inspects or routes pre-hello session messages", async () => {
    const { server } = createHarness();
    servers.push(server);

    const pendingSocket = new FakeSocket();
    await server.attachExternalSocket(
      pendingSocket,
      { transport: "direct" },
      {
        principalId: "principal-pending",
        permissions: ["daemon.read"],
        authMethod: "device_key",
      },
    );

    // Send a session request before hello: must be rejected pre-hello with zero inspector entries.
    pendingSocket.receiveJson({
      type: "session",
      message: { type: "ping", requestId: "pre-hello-1" },
    });
    await flushAsync();

    expect(pendingSocket.closedWith?.code).toBe(4002);
    expect(server.getTrafficInspector().getStats().totalObserved).toBe(0);
    expect(server.getTrafficInspector().getRecent().entries).toHaveLength(0);
  });

  it("observes authenticated messages uniformly across direct WS, local IPC, SHM, and E2EE relay", async () => {
    const { server } = createHarness();
    servers.push(server);

    const directWs = new FakeSocket();
    await attachAndHello(server, directWs, { clientId: "client-direct", transport: "direct" });
    directWs.receiveJson({
      type: "session",
      message: { type: "ping", requestId: "req-direct" },
    });

    const ipcSocket = new FakeSocket();
    await attachAndHello(server, ipcSocket, {
      clientId: "client-ipc",
      transport: "direct",
      localIpc: true,
    });
    ipcSocket.receiveJson({
      type: "session",
      message: { type: "ping", requestId: "req-ipc" },
    });

    const relaySocket = new FakeSocket();
    await attachAndHello(server, relaySocket, { clientId: "client-relay", transport: "relay" });
    relaySocket.receiveJson({
      type: "session",
      message: { type: "ping", requestId: "req-relay" },
    });

    // Simulate a frame delivered via the SHM ring path on an authenticated local socket.
    const shmSocket = new FakeSocket();
    await attachAndHello(server, shmSocket, {
      clientId: "client-shm",
      transport: "direct",
      localIpc: true,
    });
    const internals = asInternals<{
      socketInboundViaShm: WeakSet<WebSocketLike>;
      handleRawMessage(ws: WebSocketLike, data: Buffer | string): void;
    }>(server);
    internals.socketInboundViaShm.add(shmSocket);
    try {
      internals.handleRawMessage(
        shmSocket,
        Buffer.from(
          JSON.stringify({
            type: "session",
            message: { type: "ping", requestId: "req-shm" },
          }),
          "utf8",
        ),
      );
    } finally {
      internals.socketInboundViaShm.delete(shmSocket);
    }

    await flushAsync();

    const stats = server.getTrafficInspector().getStats();
    expect(stats.totalObserved).toBe(4);
    expect(stats.byTransport).toEqual({
      direct_ws: 1,
      local_ipc: 1,
      relay: 1,
      shm: 1,
    });
    expect(stats.byMethod).toEqual({ ping: 4 });
    expect(stats.byStatus).toEqual({ ok: 4 });
    expect(stats.byDisposition).toEqual({ InspectAndForward: 4 });

    const epochs = server
      .getTrafficInspector()
      .getRecent()
      .entries.map((entry) => entry.sessionEpoch);
    expect(epochs).toEqual([1, 2, 3, 4]);
  });

  it("exposes permission-gated headless gateway.traffic.{stats,recent} RPCs with self-traffic suppression", async () => {
    const { server } = createHarness();
    servers.push(server);

    const readerSocket = new FakeSocket();
    await attachAndHello(server, readerSocket, {
      clientId: "client-reader",
      permissions: ["daemon.read"],
    });

    // Generate one observed ping first.
    readerSocket.receiveJson({
      type: "session",
      message: { type: "ping", requestId: "observed-ping-1" },
    });
    await flushAsync();

    // Query stats and recent multiple times: must return accurate metadata and never self-record.
    readerSocket.receiveJson({
      type: "session",
      message: { type: "gateway.traffic.stats.request", requestId: "stats-1" },
    });
    readerSocket.receiveJson({
      type: "session",
      message: { type: "gateway.traffic.recent.request", requestId: "recent-1", limit: 10 },
    });
    readerSocket.receiveJson({
      type: "session",
      message: { type: "gateway.traffic.stats.request", requestId: "stats-2" },
    });
    await flushAsync();

    const messages = readerSocket.sessionMessages();
    const stats1 = messages.find(
      (msg) => msg.type === "gateway.traffic.stats.response" && msg.payload.requestId === "stats-1",
    );
    const stats2 = messages.find(
      (msg) => msg.type === "gateway.traffic.stats.response" && msg.payload.requestId === "stats-2",
    );
    const recent1 = messages.find(
      (msg) =>
        msg.type === "gateway.traffic.recent.response" && msg.payload.requestId === "recent-1",
    );

    expect(stats1).toBeDefined();
    expect(stats2).toBeDefined();
    expect(recent1).toBeDefined();
    if (
      stats1?.type === "gateway.traffic.stats.response" &&
      stats2?.type === "gateway.traffic.stats.response" &&
      recent1?.type === "gateway.traffic.recent.response"
    ) {
      expect(stats1.payload.totalObserved).toBe(1);
      expect(stats2.payload.totalObserved).toBe(1);
      expect(stats1.payload.classifierMode).toBe("slice0_observe_all");
      expect(stats1.payload.droppedCount).toBe(0);
      expect(recent1.payload.entries).toHaveLength(1);
      expect(recent1.payload.entries[0]?.method).toBe("ping");
      expect(recent1.payload.entries[0]?.requestId).toBe("observed-ping-1");
    }

    // Principal without daemon.read / daemon.manage is denied.
    const unprivSocket = new FakeSocket();
    await attachAndHello(server, unprivSocket, {
      clientId: "client-unpriv",
      permissions: ["workspace.read"],
    });
    unprivSocket.receiveJson({
      type: "session",
      message: { type: "gateway.traffic.stats.request", requestId: "unpriv-stats" },
    });
    await flushAsync();

    const unprivErr = unprivSocket
      .sessionMessages()
      .find((msg) => msg.type === "rpc_error" && msg.payload.requestId === "unpriv-stats");
    expect(unprivErr).toBeDefined();
    if (unprivErr?.type === "rpc_error") {
      expect(unprivErr.payload.code).toBe("access_denied");
    }

    // Workspace-scoped session is denied daemon-wide traffic stats even with daemon.read.
    const scopedSocket = new FakeSocket();
    await attachAndHello(server, scopedSocket, {
      clientId: "client-scoped",
      permissions: ["daemon.read"],
      scopeWorkspaceId: "ws-only",
    });
    scopedSocket.receiveJson({
      type: "session",
      message: { type: "gateway.traffic.recent.request", requestId: "scoped-recent" },
    });
    await flushAsync();

    const scopedErr = scopedSocket
      .sessionMessages()
      .find((msg) => msg.type === "rpc_error" && msg.payload.requestId === "scoped-recent");
    expect(scopedErr).toBeDefined();
    if (scopedErr?.type === "rpc_error") {
      expect(scopedErr.payload.code).toBe("access_denied");
    }
  });

  it("leaves the pending client promise intact and reports duplicate completion as failed", async () => {
    const inspector = new TrafficInspector({
      classifier: (ctx) => (ctx.method === "ping" ? "Intercept" : "InspectAndForward"),
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    const intercept = vi.fn<TrafficInterceptor["intercept"]>(async (ctx, _message, reply) => {
      await promise;
      reply.send({
        type: "pong",
        payload: {
          requestId: ctx.requestId,
          clientSentAt: 1,
          serverReceivedAt: 2,
          serverSentAt: 3,
        },
      });
    });
    inspector.registerInterceptor({ id: "paused-ping", intercept });
    const onRpcCompleted = vi.fn();
    const { server } = createHarness(inspector, createStub<DaemonEventBridge>({ onRpcCompleted }));
    servers.push(server);
    const socket = new FakeSocket();
    await server.attachExternalSocket(
      socket,
      { transport: "direct" },
      {
        principalId: "duplicate-test",
        permissions: ["daemon.read"],
        authMethod: "device_key",
      },
    );
    const client = new DaemonClient({
      url: "ws://localhost",
      clientId: "client-duplicate",
      reconnect: { enabled: false },
      transportFactory: () => ({
        send: (data) => {
          socket.emit("message", data, typeof data !== "string");
        },
        close: () => socket.close(),
        onOpen: (handler) => {
          queueMicrotask(handler);
          return () => {};
        },
        onMessage: (handler) => {
          socket.on("outbound", handler);
          return () => {
            socket.off("outbound", handler);
          };
        },
        onClose: () => () => {},
        onError: () => () => {},
      }),
    });

    try {
      await client.connect();
      const complete = vi.fn();
      const ping = client.ping({ requestId: "shared" }).then(
        (result) => {
          complete(result);
          return result;
        },
        (error) => {
          complete(error);
          return error;
        },
      );
      await flushAsync();
      socket.receiveJson({ type: "session", message: { type: "ping", requestId: "shared" } });
      await flushAsync();
      expect(intercept).toHaveBeenCalledTimes(1);
      expect(socket.sessionMessages()).toContainEqual({
        type: "protocol_diagnostic",
        payload: { code: "duplicate_request_id", duplicateRequestId: "shared" },
      });
      expect(complete).not.toHaveBeenCalled();
      expect(onRpcCompleted).toHaveBeenCalledTimes(1);
      expect(onRpcCompleted).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "ping",
          ok: false,
          errorCode: "duplicate_request_id",
        }),
      );

      resolve();
      await expect(ping).resolves.toMatchObject({ requestId: "shared", serverSentAt: 3 });
      await flushAsync();
      expect(onRpcCompleted).toHaveBeenLastCalledWith(
        expect.objectContaining({ method: "ping", ok: true }),
      );
    } finally {
      resolve();
      await client.close();
    }
  });

  it("drops an old source reply when the resumed epoch uses the same request ID", async () => {
    const inspector = new TrafficInspector({ classifier: () => "Intercept" });
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const epochs: number[] = [];
    inspector.registerInterceptor({
      id: "resumed-ping",
      async intercept(ctx, _message, reply) {
        epochs.push(ctx.sessionEpoch);
        if (epochs.length === 1) {
          await first.promise;
          reply.sendError("Outdated reply", "handler_error");
        } else {
          await second.promise;
          reply.send({
            type: "pong",
            payload: {
              requestId: ctx.requestId,
              clientSentAt: 1,
              serverReceivedAt: 2,
              serverSentAt: 3,
            },
          });
        }
      },
    });
    const { server } = createHarness(inspector);
    servers.push(server);
    const original = new FakeSocket();
    const resumed = new FakeSocket();
    const hello = { clientId: "client-resumed", transport: "relay" } as const;
    const request = { type: "session", message: { type: "ping", requestId: "shared" } };
    try {
      await attachAndHello(server, original, hello);
      original.receiveJson(request);
      await flushAsync();
      await attachAndHello(server, resumed, hello);
      resumed.receiveJson(request);
      await flushAsync();
      expect(epochs).toHaveLength(2);
      expect(epochs[1]).toBeGreaterThan(epochs[0]!);

      first.resolve();
      await flushAsync();
      expect(inspector.getStats().staleReplyCount).toBe(1);
      expect(original.sessionMessages().some((message) => message.type === "rpc_error")).toBe(
        false,
      );
      expect(resumed.sessionMessages().some((message) => message.type === "rpc_error")).toBe(false);
      expect(inspector.isInFlight(epochs[1]!, "inbound", "shared")).toBe(true);

      second.resolve();
      await flushAsync();
      expect(resumed.sessionMessages()).toContainEqual({
        type: "pong",
        payload: { requestId: "shared", clientSentAt: 1, serverReceivedAt: 2, serverSentAt: 3 },
      });
      expect(inspector.getRecent().entries).toEqual([
        expect.objectContaining({ sessionEpoch: epochs[0], status: "disconnected" }),
        expect.objectContaining({ sessionEpoch: epochs[1], status: "ok" }),
      ]);
    } finally {
      first.resolve();
      second.resolve();
    }
  });

  it("supports a stub interceptor at the authenticated Session boundary with zero dual execution", async () => {
    const inspector = new TrafficInspector({
      classifier: (ctx) => (ctx.method === "ping" ? "Intercept" : "InspectAndForward"),
    });
    let interceptedCount = 0;
    inspector.registerInterceptor({
      id: "stub-ws-ping",
      matches: (ctx) => ctx.method === "ping",
      async intercept(ctx, _message, reply) {
        interceptedCount += 1;
        reply.send({
          type: "pong",
          payload: { requestId: ctx.requestId },
        } as SessionOutboundMessage);
        return { status: "ok" };
      },
    });

    const { server } = createHarness(inspector);
    servers.push(server);

    const socket = new FakeSocket();
    await attachAndHello(server, socket, { clientId: "client-intercept" });

    socket.receiveJson({
      type: "session",
      message: { type: "ping", requestId: "intercepted-1" },
    });
    await flushAsync();

    // Exactly one pong reply (from stub interceptor, zero dual execution from Session).
    const pongs = socket
      .sessionMessages()
      .filter((msg) => msg.type === "pong" && msg.payload.requestId === "intercepted-1");
    expect(interceptedCount).toBe(1);
    expect(pongs).toHaveLength(1);
    expect(inspector.getStats().totalObserved).toBe(1);
    expect(inspector.getStats().byDisposition.Intercept).toBe(1);

    // Live revocation takes effect immediately before the interceptor runs.
    server.updatePrincipalPermissions("principal-client-intercept", ["workspace.read"]);
    socket.receiveJson({
      type: "session",
      message: { type: "ping", requestId: "revoked-ping-2" },
    });
    await flushAsync();

    expect(interceptedCount).toBe(1);
    const revokedErr = socket
      .sessionMessages()
      .find((msg) => msg.type === "rpc_error" && msg.payload.requestId === "revoked-ping-2");
    expect(revokedErr).toBeDefined();
    if (revokedErr?.type === "rpc_error") {
      expect(revokedErr.payload.code).toBe("access_denied");
    }
  });
});

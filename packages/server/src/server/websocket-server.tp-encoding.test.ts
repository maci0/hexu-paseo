import { TurbopaseoServerSession } from "@getpaseo/protocol/turbopaseo";
import { expect, test, vi } from "vitest";
import { VoiceAssistantWebSocketServer } from "./websocket-server.js";

function harness() {
  const ws = { readyState: 1, terminate: vi.fn() };
  const fail = () => {
    throw new RangeError("encoding interrupted after a string was interned");
  };
  const server = Object.assign(Object.create(VoiceAssistantWebSocketServer.prototype), {
    sessions: new Map([[ws, {}]]),
    applicationSocketLease: { release: vi.fn() },
    socketIdentities: new WeakMap(),
    logger: { warn: vi.fn() },
    turbopaseoSessions: new WeakMap([[ws, { encodeOutbound: fail, encodeOutboundBatch: fail }]]),
    turbopaseoCoalescers: new WeakMap(),
    turbopaseoPending: new WeakMap(),
    canDeliverJsonToSocket: () => true,
    sendSocketFrame: vi.fn(),
  });
  return { server, ws, fail };
}

test.each(["coalesced", "single", "batch", "awaited"])(
  "discards the connection after a failed %s encoding",
  async (mode) => {
    const { server, ws, fail } = harness();
    if (mode === "awaited") {
      await expect(server.sendMessageToClientAndWait(ws, {})).rejects.toThrow(
        "Source message delivery unavailable",
      );
    } else {
      if (mode === "coalesced") {
        server.turbopaseoCoalescers.set(ws, {
          coalescer: { hasPending: () => true, flush: fail, clear: vi.fn() },
        });
      } else {
        server.turbopaseoPending.set(ws, mode === "batch" ? [{}, {}] : [{}]);
      }
      server.flushTurbopaseoOutbound(ws);
    }
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(server.turbopaseoSessions.has(ws)).toBe(false);
    expect(server.sendSocketFrame).not.toHaveBeenCalled();
  },
);

test("an awaited write never reuses the encoder after a failed preflush", async () => {
  const { server, ws, fail } = harness();
  const encodeOutbound = vi.fn();
  server.turbopaseoSessions.set(ws, { encodeOutbound, encodeOutboundBatch: fail });
  server.turbopaseoPending.set(ws, [{}, {}]);
  await expect(server.sendMessageToClientAndWait(ws, {})).rejects.toThrow(
    "Source message delivery unavailable",
  );
  expect(encodeOutbound).not.toHaveBeenCalled();
  expect(ws.terminate).toHaveBeenCalledOnce();
});

test("a partially encoded TP3 plugin list leaves references that a fresh reader cannot resolve", () => {
  const { server, ws, fail } = harness();
  const encoder = new TurbopaseoServerSession(undefined, 3, { streamDict: false });
  const list = (plugins: unknown[]) => ({
    type: "session",
    message: { type: "plugin.list.response", payload: { plugins } },
  });
  const plugin = { id: "accounts-example", enabled: true, status: "running" };
  server.turbopaseoSessions.set(ws, encoder);
  server.turbopaseoPending.set(ws, [
    list([
      plugin,
      {
        get status() {
          return fail();
        },
      },
    ]),
  ]);
  server.flushTurbopaseoOutbound(ws);
  expect(ws.terminate).toHaveBeenCalledOnce();
  expect(server.turbopaseoSessions.has(ws)).toBe(false);
  const next = list([plugin]);
  const fresh = new TurbopaseoServerSession(undefined, 3, { streamDict: false });
  expect(Buffer.from(fresh.encodeOutbound(next)).includes(plugin.id)).toBe(true);
  expect(Buffer.from(encoder.encodeOutbound(next)).includes(plugin.id)).toBe(false);
});

test("a failed session reconnects with JSON and skips TP3 replay", () => {
  const { server, ws, fail } = harness();
  const connection = server.sessions.get(ws);
  server.failTurbopaseoEncoding(ws, new RangeError());
  server.frameSocket = () => ({});
  server.createServerInfoMessage = vi.fn();
  server.sendToClient = vi.fn();
  server.tpResumeJournal = { replaySince: fail };
  const next = {};
  server.sendHelloResponse(next, connection, {
    capabilities: { turbopaseo: 1, turbopaseo_version: 3 },
    resume: { epoch: "old", seq: 1 },
  });
  expect(server.createServerInfoMessage.mock.calls[0][1]).toBe(0);
  expect(server.turbopaseoSessions.has(next)).toBe(false);
});

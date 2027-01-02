import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { Tp3UnixSocketAdapter } from "@getpaseo/protocol/turbopaseo-node";
import { describe, expect, test, vi } from "vitest";
import { Session } from "./session.js";
import { VoiceAssistantWebSocketServer, type WebSocketLike } from "./websocket-server.js";
import { SourceTransportClosedError } from "./websocket/source-transport-closed.js";

function setup(transport: "WebSocket" | "local IPC") {
  const logger = { debug: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const detachSocket = vi.fn(async () => {});
  const server = Object.assign(Object.create(VoiceAssistantWebSocketServer.prototype), {
    releasingSockets: new WeakSet(),
    handedOffTunnelSockets: new WeakSet(),
    frameSockets: new WeakMap(),
    pendingConnections: new WeakMap(),
    tp3ShmRings: new WeakMap(),
    turbopaseoCoalescers: new WeakMap(),
    turbopaseoSessions: new WeakMap(),
    sessions: new WeakMap(),
    logger,
    detachSocket,
  }) as {
    sessions: WeakMap<object, unknown>;
    bindSocketHandlers(socket: WebSocketLike): void;
    sendBinaryToClientAndWait(socket: WebSocketLike, frame: Uint8Array): Promise<void>;
    sendFrameToClient(
      socket: WebSocketLike,
      frame: Uint8Array,
      bytes: number,
      recordSent: () => void,
    ): void;
  };
  const session = Object.assign(Object.create(Session.prototype), {
    sessionLogger: logger,
  }) as { observeSourceSend(send: () => Promise<void>): Promise<void> };

  let completeWrite: ((error?: Error) => void) | undefined;
  const write = vi.fn((_data: unknown, callback?: (error?: Error) => void) => {
    completeWrite = callback;
    return true;
  });
  const stream = new Socket();
  const peer = transport === "local IPC" ? stream : new EventEmitter();
  vi.spyOn(stream, "write").mockImplementation(write);
  const socket =
    transport === "local IPC"
      ? (new Tp3UnixSocketAdapter(stream) as unknown as WebSocketLike)
      : Object.assign(peer, { readyState: 1, send: write, close: vi.fn(), terminate: vi.fn() });
  const terminate = vi.spyOn(socket, "terminate");
  server.sessions.set(socket, {
    session: { delivery: { permitsBinary: () => true } },
    connectionLogger: logger,
  });
  server.bindSocketHandlers(socket);

  return {
    socket,
    peer,
    write,
    terminate,
    logger,
    detachSocket,
    completeWrite(error: Error) {
      expect(completeWrite).toBeTypeOf("function");
      completeWrite!(error);
    },
    publish: () =>
      session.observeSourceSend(() => server.sendBinaryToClientAndWait(socket, Uint8Array.of(1))),
    sendWithoutWaiting: () => server.sendFrameToClient(socket, Uint8Array.of(1), 1, vi.fn()),
  };
}

describe.each(["WebSocket", "local IPC"] as const)("%s source writes", (transport) => {
  test.each(["EPIPE", "ECONNRESET"])("stops queued writes on callback %s", async (code) => {
    const source = setup(transport);
    const error = Object.assign(new Error(`write ${code}`), { code });

    const first = source.publish();
    const queued = source.publish();
    expect(source.write).toHaveBeenCalledTimes(1);
    expect(source.socket.readyState).toBe(1);
    source.completeWrite(error);
    expect(source.terminate).toHaveBeenCalledOnce();

    await expect(first).rejects.toBeInstanceOf(SourceTransportClosedError);
    await expect(queued).rejects.toBeInstanceOf(SourceTransportClosedError);
    await expect(source.publish()).rejects.toBeInstanceOf(SourceTransportClosedError);
    source.peer.emit("error", error);
    source.peer.emit("close");

    expect(source.write).toHaveBeenCalledTimes(1);
    expect(source.detachSocket).toHaveBeenCalledExactlyOnceWith(source.socket, { error });
    expect(source.logger.debug).toHaveBeenCalledExactlyOnceWith(
      { err: error },
      "Client disconnected",
    );
    expect(source.logger.error).not.toHaveBeenCalled();
    expect(source.logger.warn).not.toHaveBeenCalled();
  });

  test.each(["EPIPE", "ECONNRESET"])("stops writes on socket error %s", async (code) => {
    const source = setup(transport);
    const error = Object.assign(new Error(`write ${code}`), { code });

    const first = source.publish();
    expect(source.write).toHaveBeenCalledTimes(1);
    source.peer.emit("error", error);
    expect(source.terminate).toHaveBeenCalledOnce();
    source.completeWrite(error);

    await expect(first).rejects.toBeInstanceOf(SourceTransportClosedError);
    await expect(source.publish()).rejects.toBeInstanceOf(SourceTransportClosedError);
    expect(source.write).toHaveBeenCalledTimes(1);
    expect(source.logger.debug).toHaveBeenCalledOnce();
    expect(source.logger.error).not.toHaveBeenCalled();
    expect(source.logger.warn).not.toHaveBeenCalled();
  });

  test("observes failures from writes that do not wait for drain", async () => {
    const source = setup(transport);
    source.sendWithoutWaiting();
    source.completeWrite(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

    expect(source.terminate).toHaveBeenCalledOnce();
    await expect(source.publish()).rejects.toBeInstanceOf(SourceTransportClosedError);
    expect(source.write).toHaveBeenCalledTimes(1);
    expect(source.logger.warn).not.toHaveBeenCalled();
  });

  test("keeps error logging for protocol failures", async () => {
    const source = setup(transport);
    const error = Object.assign(new Error("Invalid frame"), { code: "WS_ERR_INVALID_OPCODE" });
    source.peer.emit("error", error);

    await expect(source.publish()).rejects.toBeInstanceOf(SourceTransportClosedError);
    expect(source.logger.error).toHaveBeenCalledExactlyOnceWith({ err: error }, "Client error");
    expect(source.logger.debug).not.toHaveBeenCalled();
    source.socket.terminate?.();
  });
});

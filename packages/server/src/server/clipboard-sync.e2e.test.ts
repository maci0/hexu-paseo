import { expect, test } from "vitest";
import { WebSocket } from "ws";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import type { WSOutboundMessage } from "./messages.js";

class ClipboardPeer {
  readonly frames: WSOutboundMessage[] = [];
  serverInfoFeatures: Record<string, unknown> = {};

  private constructor(private readonly socket: WebSocket) {
    socket.on("message", (data, binary) => {
      if (binary) return;
      const frame = JSON.parse(data.toString()) as WSOutboundMessage;
      this.frames.push(frame);
      if (
        frame.type === "session" &&
        frame.message.type === "status" &&
        frame.message.payload.status === "server_info"
      ) {
        const features = (frame.message.payload as { features?: Record<string, unknown> }).features;
        if (features) this.serverInfoFeatures = features;
      }
    });
  }

  static async connect(port: number, clientId: string): Promise<ClipboardPeer> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const peer = new ClipboardPeer(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(
      JSON.stringify({
        type: "hello",
        clientType: "browser",
        clientId,
        protocolVersion: 1,
        appVersion: "0.23.0",
        capabilities: { owned_subscriptions: true, explicit_event_subscriptions: true },
      }),
    );
    await expect
      .poll(
        () =>
          peer.frames.some(
            (frame) =>
              frame.type === "session" &&
              frame.message.type === "status" &&
              frame.message.payload.status === "server_info",
          ),
        { timeout: 10_000 },
      )
      .toBe(true);
    peer.frames.length = 0;
    return peer;
  }

  sendSession(message: Record<string, unknown>): void {
    this.socket.send(JSON.stringify({ type: "session", message }));
  }

  async subscribeClipboard(requestId: string): Promise<void> {
    this.sendSession({
      type: "session.events.set_subscription.request",
      requestId,
      events: ["clipboard.sync.update"],
      notifications: false,
    });
    await expect
      .poll(
        () =>
          this.frames.some(
            (frame) =>
              frame.type === "session" &&
              frame.message.type === "session.events.set_subscription.response" &&
              frame.message.payload.requestId === requestId,
          ),
        { timeout: 10_000 },
      )
      .toBe(true);
  }

  clipboardUpdates(): Array<{
    originId: string;
    originLabel?: string;
    contentHash: string;
    text: string;
    byteLength: number;
  }> {
    return this.frames.flatMap((frame) =>
      frame.type === "session" && frame.message.type === "clipboard.sync.update"
        ? [frame.message.payload]
        : [],
    );
  }

  close(): void {
    this.socket.close();
  }
}

test("clipboard.sync.publish broadcasts only to opted-in peers and excludes the sender", async () => {
  const daemon = await createTestPaseoDaemon();
  const peers: ClipboardPeer[] = [];
  try {
    const sender = await ClipboardPeer.connect(daemon.port, "clip-sender");
    const receiver = await ClipboardPeer.connect(daemon.port, "clip-receiver");
    const optedOut = await ClipboardPeer.connect(daemon.port, "clip-opted-out");
    peers.push(sender, receiver, optedOut);

    expect(sender.serverInfoFeatures.clipboardSync).toBe(true);

    await sender.subscribeClipboard("sub-sender");
    await receiver.subscribeClipboard("sub-receiver");

    sender.sendSession({
      type: "clipboard.sync.publish",
      originId: "host-a",
      originLabel: "Laptop",
      contentHash: "sha256-deadbeef",
      text: "synced snippet",
      byteLength: 14,
      sentAtMs: 1_700_000_000_123,
    });

    await expect
      .poll(() => receiver.clipboardUpdates(), { timeout: 10_000 })
      .toMatchObject([
        {
          originId: "host-a",
          originLabel: "Laptop",
          contentHash: "sha256-deadbeef",
          text: "synced snippet",
          byteLength: 14,
          sentAtMs: 1_700_000_000_123,
        },
      ]);

    // Flush the sender and opted-out sockets with a ping so any erroneous echo would arrive.
    sender.sendSession({ type: "ping", requestId: "p-sender", clientSentAt: 1 });
    optedOut.sendSession({ type: "ping", requestId: "p-out", clientSentAt: 1 });
    await expect
      .poll(
        () =>
          sender.frames.some(
            (f) =>
              f.type === "session" &&
              f.message.type === "pong" &&
              f.message.payload.requestId === "p-sender",
          ),
        { timeout: 10_000 },
      )
      .toBe(true);
    await expect
      .poll(
        () =>
          optedOut.frames.some(
            (f) =>
              f.type === "session" &&
              f.message.type === "pong" &&
              f.message.payload.requestId === "p-out",
          ),
        { timeout: 10_000 },
      )
      .toBe(true);

    expect(sender.clipboardUpdates()).toEqual([]);
    expect(optedOut.clipboardUpdates()).toEqual([]);
  } finally {
    for (const peer of peers) peer.close();
    await daemon.close();
  }
});

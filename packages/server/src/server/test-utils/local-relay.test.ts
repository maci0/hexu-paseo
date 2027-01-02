import { once } from "node:events";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import { TURBOPASEO_WS_PROTOCOL } from "@getpaseo/protocol/turbopaseo";
import { expect, test } from "vitest";
import { WebSocket } from "ws";
import { startLocalRelayBridge } from "./local-relay.js";

test("a replacement relay control socket learns about waiting clients", async () => {
  const relay = await startLocalRelayBridge();
  const url = (role: "server" | "client", connectionId?: string) =>
    buildRelayWebSocketUrl({
      endpoint: `127.0.0.1:${relay.port}`,
      useTls: false,
      serverId: "test-relay-control-resync",
      role,
      ...(connectionId ? { connectionId } : {}),
    });

  try {
    const probe = new WebSocket(url("server"), TURBOPASEO_WS_PROTOCOL);
    await once(probe, "message");
    const attachment = once(probe, "message");
    const client = new WebSocket(url("client"));
    const [notice] = await attachment;
    const { connectionId } = JSON.parse(notice.toString());
    expect(connectionId).toEqual(expect.any(String));

    client.send("buffered before daemon attachment");
    const closed = once(probe, "close");
    probe.close();
    await closed;

    const control = new WebSocket(url("server"));
    const [snapshot] = await once(control, "message");
    expect(JSON.parse(snapshot.toString())).toEqual({
      type: "sync",
      connectionIds: [connectionId],
    });

    const data = new WebSocket(url("server", connectionId));
    const [buffered] = await once(data, "message");
    expect(buffered.toString()).toBe("buffered before daemon attachment");
  } finally {
    await relay.close();
  }
});

import { lstat, readdir } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createTempDir } from "../test-utils/temp-dir.js";
import { VoiceAssistantWebSocketServer } from "./websocket-server.js";

async function setup() {
  const paseoHome = await createTempDir("tp3-listener-");
  vi.stubEnv("PASEO_TP3_UNIX_SOCKET", "");
  vi.stubEnv("PASEO_TP3_JOURNAL_SQLITE", "0");
  const attached = vi.fn();
  const server = Object.assign(Object.create(VoiceAssistantWebSocketServer.prototype), {
    paseoHome,
    connectionLifecycle: "starting",
    logger: { debug: vi.fn() },
    pendingConnections: new Map(),
    activeTp3ShmPaths: new Set(),
    snapshotSessionConnections: () => [],
    attachLocalTp3Socket: attached,
  }) as Pick<
    VoiceAssistantWebSocketServer,
    "startLocalListeners" | "broadcastHandoverAndPrepareShutdown"
  >;
  return { server, paseoHome, attached, socketPath: path.join(paseoHome, "tp3.sock") };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.skipIf(process.platform === "win32")("TP3 unix listener", () => {
  test("publishes an owner-only socket that accepts connections, then removes it", async () => {
    const { server, paseoHome, attached, socketPath } = await setup();
    await server.startLocalListeners();

    expect(await readdir(paseoHome)).toEqual(["tp3.sock"]);
    expect((await lstat(socketPath)).mode & 0o777).toBe(0o600);
    const client = createConnection(socketPath);
    await vi.waitFor(() => expect(attached).toHaveBeenCalledOnce());
    client.destroy();

    await server.broadcastHandoverAndPrepareShutdown();
    expect(await readdir(paseoHome)).toEqual([]);
  });

  test("leaves the socket of a daemon that took over the path", async () => {
    const old = await setup();
    const { server: next } = await setup();
    Object.assign(next, { paseoHome: old.paseoHome });
    await old.server.startLocalListeners();
    await next.startLocalListeners();
    const published = await lstat(old.socketPath);

    await old.server.broadcastHandoverAndPrepareShutdown();
    expect((await lstat(old.socketPath)).ino).toBe(published.ino);

    await next.broadcastHandoverAndPrepareShutdown();
    expect(await readdir(old.paseoHome)).toEqual([]);
  });

  test("leaves no socket behind when it stops while starting", async () => {
    const { server, paseoHome } = await setup();
    const started = server.startLocalListeners();
    await server.broadcastHandoverAndPrepareShutdown();
    await started;
    expect(await readdir(paseoHome)).toEqual([]);
  });
});

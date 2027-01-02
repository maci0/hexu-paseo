import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createRepo, startDaemon, waitFor } from "./fixtures.mjs";
import { browserJourney } from "./web.mjs";

const upstream = process.argv[2];
assert.ok(upstream, "Start the suite with scripts/hexu/interop/run.sh");
const load = createRequire(join(upstream, "package.json"));
const { DaemonClient } = await import(
  pathToFileURL(load.resolve("@getpaseo/client/internal/daemon-client"))
);
const { LiveHeartbeatCollection } = await import(pathToFileURL(load.resolve("@getpaseo/client")));
const { WebSocket } = load("ws");
const { chromium } = load("playwright");
const webDist = join(upstream, "packages/app/dist");
const model = "ten-second-stream";
const { isTurbopaseoFrame } = await import("../../../packages/protocol/dist/turbopaseo.js");

function connect(t, daemon, options = {}) {
  const sockets = [];
  const frames = [];
  const client = new DaemonClient({
    url: daemon.ws,
    clientId: `clsk_interop_${randomUUID()}`,
    clientType: "browser",
    appVersion: load("./package.json").version,
    connectTimeoutMs: 4000,
    reconnect: { enabled: true, baseDelayMs: 100, maxDelayMs: 500 },
    webSocketFactory: (url) => {
      assert.equal(url, daemon.ws);
      const socket = new WebSocket(url);
      sockets.push(socket);
      socket.on("message", (body, binary) => {
        frames.push(binary ? Buffer.from(body) : JSON.parse(body.toString()));
      });
      return socket;
    },
    ...options,
  });
  t.after(() => client.close());
  return { client, sockets, frames };
}

async function workspace(client, cwd, title) {
  const created = await client.createWorkspace({ source: { kind: "directory", path: cwd } });
  assert.equal(created.error, null);
  assert.ok(created.workspace?.id);
  await client.setWorkspaceTitle(created.workspace.id, title);
  return created.workspace.id;
}

async function agent(client, cwd, workspaceId, title) {
  return client.createAgent({ provider: "mock", model, cwd, workspaceId, title });
}

async function protocol(t, daemon) {
  const { client, sockets, frames } = connect(t, daemon);
  const cwd = await createRepo(daemon, "protocol");
  await client.connect();

  await t.test("HTTP health, WebSocket hello, features, host info and liveness", async () => {
    const health = await fetch(daemon.http + "/api/health");
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "ok");
    const response = await fetch(daemon.http + "/api/status");
    assert.equal(response.status, 200);
    const status = await response.json();
    assert.equal(status.serverId, daemon.serverId);
    assert.equal(status.listen, daemon.endpoint);
    assert.ok(status.version);
    assert.ok(status.hostname);
    const hello = client.getLastServerInfoMessage();
    assert.equal(hello.serverId, status.serverId);
    assert.equal(hello.features.ownedSubscriptions, true);
    assert.equal(hello.features.daemonStatusRpc, true);
    assert.equal((await client.listHosts()).self.serverId, status.serverId);
    assert.ok(await client.getDaemonStatus());
    assert.ok((await client.measureLatency()) >= 0);
    assert.equal(frames[0].type, "session");
    assert.equal(frames[0].message.payload.status, "server_info");
  });

  const workspaceId = await workspace(client, cwd, "Protocol interop");
  const session = await agent(client, cwd, workspaceId, "Interop session");

  async function reconnect() {
    const previous = sockets.at(-1);
    const statuses = [];
    const off = client.subscribeConnectionStatus(({ status }) => statuses.push(status));
    try {
      previous.terminate();
      await waitFor(
        "automatic reconnect",
        () => sockets.at(-1) !== previous && statuses.at(-1) === "connected",
      );
      assert.ok(statuses.some((status) => status !== "connected"));
      assert.equal(client.getLastServerInfoMessage().serverId, daemon.serverId);
    } finally {
      off();
    }
  }

  await t.test("workspace and agent listing, rename and status", async () => {
    const { entries } = await client.fetchWorkspaces();
    assert.equal(entries.find(({ id }) => id === workspaceId)?.title, "Protocol interop");
    const agents = await client.fetchAgents();
    assert.ok(agents.entries.some((entry) => entry.agent.id === session.id));
    assert.equal((await client.fetchAgent(session.id)).agent.status, "idle");
  });

  await t.test("Git status, diff and file reads", async () => {
    const content = "Modified interop fixture\n";
    await writeFile(join(cwd, "README.md"), content);
    const checkout = await client.getCheckoutStatus(cwd);
    assert.equal(checkout.isGit, true);
    assert.equal(checkout.isDirty, true);
    const diff = await client.getCheckoutDiff(cwd, { mode: "uncommitted" });
    assert.equal(diff.error, null);
    assert.match(
      JSON.stringify(diff.files.find(({ path }) => path === "README.md")),
      /Modified interop fixture/,
    );
    const file = await client.readFile(cwd, "README.md");
    assert.equal(Buffer.from(file.bytes).toString("utf8"), content);

    const committed = await client.checkoutCommit(cwd, {
      message: "Commit through the stock client",
      addAll: true,
    });
    assert.equal(committed.error, null);
    assert.equal((await client.getCheckoutStatus(cwd)).isDirty, false);
    assert.equal(Buffer.from((await client.readFile(cwd, "README.md")).bytes).toString(), content);
  });

  await t.test("agent prompts, streamed chunks, cancel and permission approval", async () => {
    const stream = [];
    const messages = client.observeEvents(["agent_permission_request"]);
    const requests = [];
    const off = messages.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "agent_permission_request" && message.payload.agentId === session.id) {
          requests.push(message.payload.request);
        }
      },
    });
    const timeline = client.subscribeAgentTimeline(session.id, (message) => {
      if (message.type === "agent_stream") stream.push(message.payload.event);
    });
    try {
      await messages.ready;
      await timeline.ready;
      await client.sendAgentMessage(session.id, "Stream until canceled.");
      await waitFor("a streamed assistant chunk", () =>
        stream.some(
          (event) => event.type === "timeline" && event.item.type === "assistant_message",
        ),
      );
      assert.equal((await client.fetchAgent(session.id)).agent.status, "running");
      await client.cancelAgent(session.id);
      await waitFor(
        "idle agent after cancellation",
        async () => (await client.fetchAgent(session.id)).agent.status === "idle",
      );

      await client.sendAgentMessage(session.id, "Emit a synthetic permission with long options.");
      const request = await waitFor("permission request", () => requests[0]);
      const approvalIndex = stream.length;
      const resolved = await client.respondToPermissionAndWait(session.id, request.id, {
        behavior: "allow",
      });
      assert.equal(resolved.resolution.behavior, "allow");
      await waitFor("approved turn completion", () =>
        stream.slice(approvalIndex).some(({ type }) => type === "turn_completed"),
      );
      assert.deepEqual((await client.fetchAgent(session.id)).agent.pendingPermissions, []);

      await client.sendAgentMessage(session.id, "Emit a synthetic permission with long options.");
      const denied = await waitFor("second permission request", () =>
        requests.find(({ id }) => id !== request.id),
      );
      await reconnect();
      const pending = (await client.fetchAgent(session.id)).agent.pendingPermissions;
      assert.ok(pending.some(({ id }) => id === denied.id));
      const deniedResult = await client.respondToPermissionAndWait(session.id, denied.id, {
        behavior: "deny",
      });
      assert.equal(deniedResult.resolution.behavior, "deny");
      await waitFor("denied turn completes without a pending permission", async () => {
        const current = (await client.fetchAgent(session.id)).agent;
        return current.status === "idle" && current.pendingPermissions.length === 0;
      });
    } finally {
      off();
      await timeline.release();
      await messages.release();
    }
  });

  await t.test("terminal binary stream, resize, reconnection and close", async () => {
    const result = await client.createTerminal(cwd, "Interop PTY", undefined, {
      command: "/bin/sh",
      workspaceId,
      size: { cols: 80, rows: 24 },
    });
    assert.equal(result.error, null);
    const id = result.terminal.id;
    let output = "";
    const observation = client.observeTerminal(id, (event) => {
      if (event.type === "output") output += Buffer.from(event.data).toString("utf8");
    });
    try {
      const subscription = await observation.ready;
      assert.equal(subscription.error, null);
      client.sendTerminalInput(id, { type: "resize", cols: 93, rows: 31 });
      client.sendTerminalInput(id, {
        type: "input",
        data: "printf 'interop-terminal:%s\\n' \"$(stty size)\"\r",
      });
      await waitFor("terminal output with resized dimensions", () =>
        output.includes("interop-terminal:31 93"),
      );
      assert.ok(frames.some(Buffer.isBuffer), "Expected the stock terminal binary channel");
      await reconnect();
      assert.ok((await client.listTerminals(cwd)).terminals.some((terminal) => terminal.id === id));
      const reattached = client.observeTerminal(id, (event) => {
        if (event.type === "output") output += Buffer.from(event.data).toString("utf8");
      });
      try {
        assert.equal((await reattached.ready).error, null);
        client.sendTerminalInput(id, {
          type: "input",
          data: "printf 'interop-reconnected:%s\\n' \"$(stty size)\"\r",
        });
        await waitFor("terminal output after reattachment", () =>
          output.includes("interop-reconnected:31 93"),
        );
      } finally {
        await reattached.release();
      }
    } finally {
      await observation.release();
      assert.equal((await client.killTerminal(id)).success, true);
    }
    assert.ok(!(await client.listTerminals(cwd)).terminals.some((terminal) => terminal.id === id));
  });

  await t.test("workspace board and plugin feeds through stock JSON RPC", async () => {
    const plugin = "workspace-board";
    assert.deepEqual(
      await client.listPlugins(),
      [],
      "The isolated home has no user-installed plugins",
    );
    await waitFor("built-in Board to enter the catalog", async () =>
      (await client.getPluginCatalog()).some(({ id }) => id === plugin),
    );
    const feed = client.observePluginRpc(plugin, "watch", { workspaceId });
    const events = [];
    const off = feed.subscribe({
      snapshot: () => {},
      update: (message) => events.push(message.payload),
    });
    try {
      await feed.ready;
      const text = "Stock JSON client board post";
      const { post, failed } = await client.invokePluginRpc(plugin, "post", { workspaceId, text });
      assert.deepEqual(failed, []);
      assert.equal(post.text, text);
      await waitFor("the board post from the subscription", () =>
        events
          .flatMap(({ event }) => event?.posts ?? [])
          .some((entry) => entry.id === post.id && entry.text === text),
      );
      const result = await client.invokePluginRpc(plugin, "pin", {
        workspaceId,
        postId: post.id,
        pinned: true,
      });
      assert.deepEqual(result.pinnedIds, [post.id]);
      await waitFor("the pinned post in the board feed", () =>
        events.some(({ event }) => event?.pinnedIds?.includes(post.id)),
      );
    } finally {
      off();
      await feed.release();
    }
  });

  await t.test("schedule and heartbeat round trips", async () => {
    assert.equal(client.getLastServerInfoMessage().features.liveHeartbeats, true);
    const heartbeats = client.sync(LiveHeartbeatCollection, {});
    const off = heartbeats.subscribe(() => {});
    const heartbeat = (id) => heartbeats.getSnapshot().data?.byId.get(id);
    let id;
    try {
      await waitFor(
        "initial heartbeat snapshot",
        () => heartbeats.getSnapshot().status === "ready",
      );
      const result = await client.scheduleCreate({
        name: "Interop heartbeat",
        prompt: "Wake synthetic agent",
        cadence: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
        target: { type: "agent", agentId: session.id },
      });
      assert.equal(result.error, null);
      id = result.schedule.id;
      assert.ok((await client.scheduleList()).schedules.some((schedule) => schedule.id === id));
      await waitFor("live heartbeat creation", () => heartbeat(id)?.status === "active");
      assert.equal((await client.schedulePause({ id })).schedule.status, "paused");
      await waitFor("live heartbeat pause", () => heartbeat(id)?.status === "paused");
      assert.equal((await client.scheduleResume({ id })).schedule.status, "active");
      await waitFor("live heartbeat resume", () => heartbeat(id)?.status === "active");
      client.sendHeartbeat({
        deviceType: "web",
        focusedAgentId: session.id,
        lastActivityAt: new Date().toISOString(),
        appVisible: true,
      });
      assert.ok((await client.measureLatency()) >= 0);
      assert.equal((await client.scheduleDelete({ id })).error, null);
      await waitFor("live heartbeat deletion", () => !heartbeat(id));
      assert.ok(!(await client.scheduleList()).schedules.some((schedule) => schedule.id === id));
      id = undefined;
    } finally {
      off();
      if (id) await client.scheduleDelete({ id });
    }
  });

  await t.test("detach a subagent through the stock client", async () => {
    const parentLabel = "paseo.parent-agent-id";
    const child = await client.createAgent({
      provider: "mock",
      model,
      cwd,
      workspaceId,
      title: "Detach fixture",
      callerAgentId: session.id,
      labels: { [parentLabel]: session.id },
    });
    assert.equal((await client.fetchAgent(child.id)).agent.labels[parentLabel], session.id);
    await client.detachAgent(child.id);
    const detached = (await client.fetchAgent(child.id)).agent;
    assert.equal(detached.labels?.[parentLabel], undefined);
    assert.equal(detached.workspaceId, workspaceId);
    assert.ok((await client.archiveAgent(child.id)).archivedAt);
  });

  await t.test(
    "a TP3 peer and the stock JSON client can list the same workspace concurrently",
    async () => {
      const turbo = new WebSocket(daemon.ws, { handshakeTimeout: 4_000 });
      const received = [];
      turbo.on("message", (body, binary) => {
        received.push(binary ? Buffer.from(body) : JSON.parse(body.toString()));
      });
      try {
        await once(turbo, "open", { signal: AbortSignal.timeout(4_000) });
        turbo.send(
          JSON.stringify({
            type: "hello",
            clientId: `clsk_tp3_${randomUUID()}`,
            clientType: "cli",
            protocolVersion: 1,
            capabilities: { turbopaseo: 3, turbopaseo_version: 3 },
          }),
        );
        const hello = await waitFor("the TP3 server hello", () => received[0]);
        assert.equal(hello.message.payload.serverId, daemon.serverId);
        assert.equal(hello.message.payload.features.turbopaseo, 3);
        turbo.send(
          JSON.stringify({
            type: "session",
            message: { type: "fetch_workspaces_request", requestId: randomUUID() },
          }),
        );
        assert.ok((await client.fetchWorkspaces()).entries.some(({ id }) => id === workspaceId));
        await waitFor("the TP3 workspace response", () =>
          received.some((frame) => Buffer.isBuffer(frame) && isTurbopaseoFrame(frame)),
        );
        assert.ok(!frames.some((frame) => Buffer.isBuffer(frame) && isTurbopaseoFrame(frame)));
      } finally {
        turbo.terminate();
      }
    },
  );

  await t.test("forced socket loss, automatic reconnect and persisted transcript", async () => {
    const updates = [];
    const timelineSync = client.subscribeAgentTimeline(session.id, (message) =>
      updates.push(message),
    );
    await timelineSync.ready;
    try {
      await reconnect();
      await waitFor("timeline subscription restoration", () =>
        updates.some(({ type }) => type === "agent.timeline.subscription_restored"),
      );
      assert.equal(client.getLastServerInfoMessage().serverId, daemon.serverId);
      const timeline = await client.fetchAgentTimeline(session.id);
      assert.match(
        JSON.stringify(timeline.entries),
        /Emit a synthetic permission with long options/,
      );
      assert.equal((await client.fetchAgent(session.id)).agent.status, "idle");
    } finally {
      await timelineSync.release();
    }
  });

  await t.test("archive agent and workspace", async () => {
    assert.ok((await client.archiveAgent(session.id)).archivedAt);
    assert.ok(!(await client.fetchAgents()).entries.some((entry) => entry.agent.id === session.id));
    const result = await client.archiveWorkspace(workspaceId, undefined, { force: true });
    assert.equal(result.error, null);
    assert.ok(!(await client.fetchWorkspaces()).entries.some(({ id }) => id === workspaceId));
  });
  await client.close();
}

for (const binary of [undefined, process.env.HEXU_SERVER_BINARY].filter(
  (value, index) => index === 0 || value,
)) {
  const label = binary ? "hexu-server" : "hexu-paseo Node";
  test(
    `${label}: access handshake requires the configured password`,
    { timeout: 65_000 },
    async (t) => {
      const password = randomUUID();
      const daemon = await startDaemon(t, null, { password, binary });
      const bad = connect(t, daemon, { password: "wrong password", reconnect: { enabled: false } });
      await assert.rejects(bad.client.connect(), /password|credential|auth/i);
      const good = connect(t, daemon, { password });
      await good.client.connect();
      assert.equal(good.client.getLastServerInfoMessage().serverId, daemon.serverId);
      await bad.client.close();
      await good.client.close();
    },
  );

  test(
    `${label}: upstream SDK and stock browser against one isolated daemon`,
    { timeout: 240_000 },
    async (t) => {
      const daemon = await startDaemon(t, webDist, { binary });
      await t.test("upstream client", { timeout: 130_000 }, (node) => protocol(node, daemon));
      await t.test("upstream browser journey", { timeout: 90_000 }, async (web) => {
        const { client } = connect(web, daemon);
        await client.connect();
        const cwd = await createRepo(daemon, "browser");
        const workspaceId = await workspace(client, cwd, "Browser interop");
        const session = await agent(client, cwd, workspaceId, "Interop browser agent");
        await browserJourney({ chromium, daemon, client, workspaceId, agentId: session.id, cwd });
        await client.close();
      });
    },
  );
}

import { createTempDir } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { SessionOpenWireRequest } from "./agent-tools.js";
import type { PluginRpcCaller } from "./index.js";
import {
  createPluginTestServiceForStore,
  createPluginTestStore,
} from "./test-fixtures/plugin-service-harness.js";

const examples = process.env.HEXU_WASM_EXAMPLES;
const shared = process.env.HEXU_WASM_SHARED;
const owner: PluginRpcCaller = {
  account: {
    id: "owner",
    service: false,
    label: "Owner",
    permissions: ["daemon.manage"],
    metadata: {},
  },
  origin: { transport: "local_ipc" },
  scopedSession: { principalId: "owner", authMethod: "local_credential" },
};

async function start() {
  const home = await createTempDir("wasm-service-");
  const service = createPluginTestServiceForStore({
    home,
    store: createPluginTestStore(home),
    daemonVersion: "0.23.3",
  });
  onTestFinished(async () => {
    await service.stopAllPlugins();
  });
  await service.start();
  return service;
}

test.skipIf(!shared)("runs the import-free dual-role counter", async () => {
  const service = await start();
  const { id } = await service.installDirectory({ path: shared! });
  expect(
    await service.invokePluginRpc(id, "counter.add", { count: 39, by: 3 }, owner),
  ).toMatchObject({ output: { count: 42 } });
});

test.skipIf(!examples)("loads real Rust and C modules through PluginService", async () => {
  const service = await start();
  for (const lang of ["rust", "c"]) {
    const id = "wasm-server-" + lang;
    const plugin = await service.installDirectory({ path: path.join(examples!, id) });
    expect(plugin.contextStats).toMatchObject({
      systemPromptBytes: 0,
      toolCount: 2,
      totalBytes: expect.any(Number),
      measuredAgents: 0,
    });
    expect(plugin.contextStats?.totalBytes).toBeGreaterThan(0);
  }
  const agent = {
    id: "test",
    workspaceId: "workspace",
    provider: "test",
    title: "Test",
    cwd: "/repo",
    parentAgentId: null,
    background: false,
    metadata: {},
  };
  const request: SessionOpenWireRequest = {
    ...agent,
    agentId: agent.id,
    purpose: "interactive",
    reason: "create",
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    labels: {},
    tools: [],
    env: {},
    mcpServers: {},
  };
  const open = async () => {
    await service.openSession(request);
    service.sessionLaunched(agent.id);
    return service.sessionTools(agent.id);
  };
  const tools = await open();
  expect(tools.map((t) => t.name).sort()).toEqual([
    "c_tally_add",
    "c_tally_read",
    "rust_tally_add",
    "rust_tally_read",
  ]);
  const restricted = await service.openSession({
    ...request,
    agentId: "restricted",
    capabilities: { ...request.capabilities, disabledTools: ["c_tally_add", "rust_tally_add"] },
  });
  expect(restricted.tools.map((tool) => tool.name).sort()).toEqual([
    "c_tally_read",
    "rust_tally_read",
  ]);
  service.closeSession("restricted");
  for (const lang of ["rust", "c"]) {
    const id = "wasm-server-" + lang;
    const add = tools.find((tool) => tool.name === lang + "_tally_add")!;
    const call = (input: unknown) =>
      service.callTool(id, add.pluginInstanceId, agent, add.name, input);
    const read = () => service.invokePluginRpc(id, "tally.read", {}, owner);
    expect(
      await service.invokePluginRpc(
        id,
        "hexu.actions.describe",
        { actionId: "rpc:tally.add" },
        owner,
      ),
    ).toMatchObject({ output: { actions: [{ id: "rpc:tally.add", input: add.inputSchema }] } });
    expect(await read()).toMatchObject({
      output: { count: 0 },
      requiredPermissions: ["daemon.manage"],
    });
    await expect(
      service.invokePluginRpc(
        id,
        "tally.read",
        {},
        {
          ...owner,
          account: { ...owner.account, permissions: [] },
        },
      ),
    ).rejects.toThrow();
    await expect(service.invokePluginRpc(id, "missing", {}, owner)).rejects.toThrow();
    expect((await call({ by: -1 })).isError).toBe(true);
    expect((await call({ by: 1.5 })).isError).toBe(true);
    expect((await call({ by: 1_000_001 })).isError).toBe(true);
    expect((await call({ by: 1, extra: true })).isError).toBe(true);
    const result = await call({ by: 39 });
    expect(JSON.parse(result.text!)).toEqual({ count: 39, nowMs: expect.any(Number) });
    await Promise.all([1, 2].map((by) => service.invokePluginRpc(id, "tally.add", { by }, owner)));
    expect(await read()).toMatchObject({ output: { count: 42 } });
    await service.reloadPlugin(id);
    expect(service.getLogs(id).map((e) => e.message)).toEqual(
      expect.arrayContaining(["Tally updated", "Tally stopped"]),
    );
    expect((await call({ by: 5 })).isError).toBe(true);
    expect(await read()).toMatchObject({ output: { count: 42 } });
    const current = (await open()).find((tool) => tool.name === lang + "_tally_read")!;
    const toolRead = () => service.callTool(id, current.pluginInstanceId, agent, current.name, {});
    expect(JSON.parse((await toolRead()).text!)).toMatchObject({ count: 42 });
    service.closeSession(agent.id);
    expect((await toolRead()).isError).toBe(true);
    await service.disablePlugin(id);
    await expect(read()).rejects.toThrow();
    await service.enablePlugin(id);
    expect(await read()).toMatchObject({ output: { count: 42 } });
    await open();
  }
});

const alias = process.env.HEXU_WASM_ALIAS;
test.skipIf(!alias)("alias shares versioned settings, releases watches and restarts", async () => {
  const home = await createTempDir("alias-service-");
  const changed: string[] = [];
  const service = createPluginTestServiceForStore({
    home,
    store: createPluginTestStore(home),
    daemonVersion: "0.23.3",
    settingsDirectory: path.join(home, "plugin-settings"),
  });
  onTestFinished(async () => {
    await service.stopAllPlugins();
  });
  await service.start();
  service.subscribeSettings((id, key) => changed.push(id + "/" + key));
  const { id } = await service.installDirectory({ path: alias! });
  const call = async (name: string, input: unknown = {}) =>
    (await service.invokePluginRpc(id, name, input, owner)).output;
  const watch = () => service.subscribePluginRpc(id, "alias.watch", {}, owner);
  const early = await watch();
  early.release();
  await early.ready;
  const events: unknown[] = [];
  const live = await watch();
  await live.ready;
  live.attach({ event: (event) => events.push(event), closed: () => {} });
  expect(events).toEqual([{ revision: "missing", aliases: {} }]);
  const values = { aliases: { gm: "good morning", a: "/gm {args}" } };
  const write = { revision: "missing", values };
  const [saved, conflict] = await Promise.all([
    call("settings.aliases.write", write),
    call("settings.aliases.write", write),
  ]);
  expect(saved).toMatchObject({ status: "saved", values });
  expect(conflict).toMatchObject({ status: "conflict" });
  expect(changed).toEqual([id + "/aliases"]);
  expect(events).toEqual([
    { revision: "missing", aliases: {} },
    { revision: expect.any(String), ...values },
  ]);
  live.release();
  await service.reloadPlugin(id);
  expect(await call("settings.aliases.read")).toEqual({ ...(saved as object), status: "ready" });
  const args = { ...values, name: "a", args: "all" };
  expect(await call("alias.expand", args)).toEqual({ kind: "prompt", text: "good morning all" });
  const prompt = "Review the source. ".repeat(27_500);
  expect(
    await call("alias.expand", { aliases: { big: prompt }, name: "big", args: "all" }),
  ).toEqual({ kind: "prompt", text: prompt + " all" });
  if (process.env.HEXU_WASM_BENCH) {
    for (const method of ["alias.expand", "settings.aliases.read"]) {
      const input = method === "alias.expand" ? args : {};
      const timings: number[] = [];
      for (let i = 0; i < 1020; i++) {
        const before = performance.now();
        await call(method, input);
        if (i >= 20) timings.push((performance.now() - before) * 1000);
      }
      timings.sort((a, b) => a - b);
      console.log(method, "us p50/p95/p99", timings[500], timings[950], timings[990]);
    }
  }
  expect(await call("settings.aliases.reset", saved)).toMatchObject({
    status: "saved",
    values: { aliases: {} },
  });
  expect(events).toHaveLength(2);
});

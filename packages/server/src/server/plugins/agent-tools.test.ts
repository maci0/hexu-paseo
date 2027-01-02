import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test } from "vitest";
import { z } from "zod";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  defineAgentTool,
  type PluginNotificationSendInput,
  type PluginNotifications,
} from "@getpaseo/plugin/server";
import {
  agentToolMetadataSchema,
  PluginAgentTools,
  serializeAgentTool,
  type AttachedAgentTool,
} from "./agent-tools.js";
import type { AgentManager } from "../agent/agent-manager.js";
import { createPaseoMcpServer } from "../agent/mcp-server-core.js";
import { registerPluginTools } from "../agent/tools/plugin-tools.js";
import { serializePaseoToolInputParameters } from "../agent/tools/paseo-tool-serialization.js";
import type { PaseoToolCatalog, PaseoToolDefinition } from "../agent/tools/types.js";

test("agent tool schemas survive the process boundary and catalog round trip", () => {
  const input = z
    .object({
      title: z.string().min(1).describe("Issue title"),
      state: z.enum(["open", "closed"]),
      tags: z.array(z.string()).optional(),
      nested: z.object({ enabled: z.boolean() }),
    })
    .describe("Create an issue");
  const tool = defineAgentTool({
    name: "create_issue",
    description: "Create",
    input,
    execute: () => ({ text: "done" }),
  });
  const metadata = JSON.parse(JSON.stringify(serializeAgentTool(tool)));
  const restored = z.fromJSONSchema(metadata.inputSchema);
  expect(
    serializePaseoToolInputParameters({
      ...metadata,
      inputSchema: restored,
      handler: async () => ({ content: [] }),
    }),
  ).toEqual({
    ...metadata.inputSchema,
    $schema: "https://json-schema.org/draft/2020-12/schema",
    additionalProperties: {},
    properties: {
      ...metadata.inputSchema.properties,
      nested: { ...metadata.inputSchema.properties.nested, additionalProperties: {} },
    },
  });
  expect(restored.parse({ title: "Bug", state: "open", nested: { enabled: true } })).toEqual({
    title: "Bug",
    state: "open",
    nested: { enabled: true },
  });
  expect(
    restored.safeParse({ title: "", state: "unknown", nested: { enabled: true } }).success,
  ).toBe(false);
});

test("PluginAgentTools.call passes notifications to tool execute", async () => {
  const sent: PluginNotificationSendInput[] = [];
  const notifications: PluginNotifications = {
    async send(input) {
      sent.push(input);
      return { status: "sent", notificationId: "notif-1" };
    },
  };
  const paseo = createPaseoApi(
    new DaemonClient({ url: "ws://127.0.0.1:1/ws", clientId: "agent-tools-unit" }),
  );
  const tools = new PluginAgentTools();
  tools.attach("agent-1", [
    defineAgentTool({
      name: "notify_user",
      description: "Send a notification",
      input: z.object({ message: z.string() }),
      async execute({ message }, context) {
        const result = await context.notifications.send({
          title: "Done",
          body: message,
          open: { type: "agent", agentId: context.agent.id },
        });
        return { text: JSON.stringify(result) };
      },
    }),
  ]);

  const result = await tools.call({
    requestId: "req-1",
    agent: {
      id: "agent-1",
      workspaceId: "wks-1",
      parentAgentId: null,
      provider: "codex",
      cwd: "/repo",
      title: "Agent",
      background: false,
      metadata: {},
    },
    name: "notify_user",
    input: { message: "All green" },
    paseo,
    notifications,
  });

  expect(result.isError).not.toBe(true);
  expect(JSON.parse(result.text!)).toEqual({ status: "sent", notificationId: "notif-1" });
  expect(sent).toEqual([
    {
      title: "Done",
      body: "All green",
      open: { type: "agent", agentId: "agent-1" },
    },
  ]);
});

test("serializeAgentTool and PluginAgentTools.attach preserve alwaysLoad without altering omitted tools", () => {
  const input = z.object({ query: z.string() });
  const eagerTool = defineAgentTool({
    name: "manager_quick_tool",
    description: "Always loaded",
    input,
    alwaysLoad: true,
    execute: () => ({ text: "ok" }),
  });
  const deferredTool = defineAgentTool({
    name: "manager_deferred_tool",
    description: "Explicitly deferred",
    input,
    alwaysLoad: false,
    execute: () => ({ text: "ok" }),
  });
  const defaultTool = defineAgentTool({
    name: "legacy_plugin_tool",
    description: "Omits alwaysLoad",
    input,
    execute: () => ({ text: "ok" }),
  });

  const eagerMetadata = serializeAgentTool(eagerTool);
  const deferredMetadata = serializeAgentTool(deferredTool);
  const defaultMetadata = serializeAgentTool(defaultTool);

  expect(eagerMetadata.alwaysLoad).toBe(true);
  expect(deferredMetadata.alwaysLoad).toBe(false);
  expect(defaultMetadata.alwaysLoad).toBeUndefined();
  expect(Object.hasOwn(defaultMetadata, "alwaysLoad")).toBe(false);

  const store = new PluginAgentTools();
  const attached = store.attach("agent-1", [eagerTool, deferredTool, defaultTool]);
  expect(attached.map((tool) => ({ name: tool.name, alwaysLoad: tool.alwaysLoad }))).toEqual([
    { name: "manager_quick_tool", alwaysLoad: true },
    { name: "manager_deferred_tool", alwaysLoad: false },
    { name: "legacy_plugin_tool", alwaysLoad: undefined },
  ]);

  expect(
    agentToolMetadataSchema.safeParse({
      name: "bad_flag",
      description: "Invalid alwaysLoad",
      inputSchema: { type: "object" },
      alwaysLoad: "yes",
    }).success,
  ).toBe(false);
});

test("registerPluginTools and createPaseoMcpServer forward alwaysLoad via MCP _meta", async () => {
  const input = z.object({ id: z.string() });
  const attachedTools: AttachedAgentTool[] = [
    {
      ...serializeAgentTool(
        defineAgentTool({
          name: "quick_tool",
          description: "Loaded eagerly",
          input,
          alwaysLoad: true,
          execute: () => ({ text: "ok" }),
        }),
      ),
      pluginId: "manager",
      pluginInstanceId: "inst-1",
    },
    {
      ...serializeAgentTool(
        defineAgentTool({
          name: "lazy_tool",
          description: "Explicitly deferred",
          input,
          alwaysLoad: false,
          execute: () => ({ text: "ok" }),
        }),
      ),
      pluginId: "manager",
      pluginInstanceId: "inst-1",
    },
    {
      ...serializeAgentTool(
        defineAgentTool({
          name: "default_tool",
          description: "Default host behavior",
          input,
          execute: () => ({ text: "ok" }),
        }),
      ),
      pluginId: "manager",
      pluginInstanceId: "inst-1",
    },
  ];

  const tools = new Map<string, PaseoToolDefinition>();
  const agentManager = {
    getPluginTools: (agentId: string) => (agentId === "agent-1" ? attachedTools : []),
    executePluginTool: async () => ({ text: "ok" }),
  } as unknown as AgentManager;

  registerPluginTools({
    agentManager,
    callerAgentId: "agent-1",
    scope: "agent",
    tools,
    builtinNames: new Set(),
  });

  expect(tools.get("quick_tool")?.alwaysLoad).toBe(true);
  expect(tools.get("lazy_tool")?.alwaysLoad).toBe(false);
  expect(tools.get("default_tool")?.alwaysLoad).toBeUndefined();

  const catalog: PaseoToolCatalog = {
    tools,
    getTool: (name) => tools.get(name),
    executeTool: async (name, rawInput, context) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Unknown tool: ${name}`);
      return tool.handler(rawInput, context ?? {});
    },
  };

  const server = createPaseoMcpServer(catalog, { name: "test-mcp", version: "1.0.0" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const listed = await client.listTools();
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
    expect(byName.get("quick_tool")?._meta).toEqual({ "anthropic/alwaysLoad": true });
    expect(byName.get("lazy_tool")?._meta).toEqual({ "anthropic/alwaysLoad": false });
    expect(byName.get("default_tool")?._meta).toBeUndefined();
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { expect, test } from "vitest";
import { z } from "zod";

import { createPaseoMcpServer } from "../server/agent/mcp-server-core.js";
import type { PaseoToolDefinition } from "../server/agent/tools/types.js";

const echo: PaseoToolDefinition = {
  name: "echo",
  description: "Echo a value.",
  group: "plugin",
  scope: "agent",
  permission: "workspace.read",
  inputSchema: { value: z.string().min(1).describe("Text to echo.") },
  handler: async () => ({ content: [] }),
};

async function listTools(...definitions: PaseoToolDefinition[]) {
  const tools = new Map(definitions.map((tool) => [tool.name, tool]));
  const server = createPaseoMcpServer(
    {
      tools,
      getTool: (name) => tools.get(name),
      executeTool: async () => ({ content: [] }),
    },
    { name: "test", version: "1" },
    { lazyTools: true },
  );
  const client = new Client({ name: "test", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

test("keeps eager and voice tools fully described", async () => {
  const tools = await listTools(
    echo,
    { ...echo, name: "eager", alwaysLoad: true },
    { ...echo, name: "speak", group: "voice" },
  );
  expect(tools.find(({ name }) => name === "echo")?.inputSchema).toEqual({ type: "object" });
  for (const name of ["eager", "speak"]) {
    expect(tools.find((tool) => tool.name === name)?.inputSchema).toMatchObject({
      type: "object",
      properties: { value: { type: "string", minLength: 1, description: "Text to echo." } },
      required: ["value"],
    });
  }
});

test("retains full registration if a tool already owns the lookup name", async () => {
  const tools = await listTools(echo, { ...echo, name: "get_tool_schema" });
  expect(tools.map(({ name }) => name).sort()).toEqual(["echo", "get_tool_schema"]);
  expect(tools.map(({ inputSchema }) => inputSchema)).toMatchObject([
    { required: ["value"] },
    { required: ["value"] },
  ]);
});

test("an empty catalog exposes no lookup tool", async () => {
  expect(await listTools()).toEqual([]);
});

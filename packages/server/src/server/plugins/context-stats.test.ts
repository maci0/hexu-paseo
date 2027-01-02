import {
  PluginCatalogGetResponseSchema,
  PluginListItemSchema,
  PluginListResponseSchema,
} from "@getpaseo/protocol/messages";
import { expect, test } from "vitest";
import { measureContext, measurePromptContributions } from "./context-stats.js";

test("attributes UTF-8 bytes across appended, reordered, duplicated and removed prompt entries", () => {
  const output = (...appendSystemPrompt: string[]) => ({ appendSystemPrompt });
  expect(
    measurePromptContributions(
      ["base"],
      [
        { pluginId: "first", output: output("base", "abcd", "é", "removed") },
        { pluginId: "second", output: output("é", "base", "abcd", "é", "☕") },
        { pluginId: "third", output: output("é", "base", "abcd", "é", "☕") },
      ],
    ),
  ).toEqual(
    new Map([
      ["first", 6],
      ["second", 5],
    ]),
  );
});

test("bounds and orders tool details without truncating aggregate bytes", () => {
  const tools = Array.from({ length: 25 }, (_, i) => ({
    name: `tool_${i.toString().padStart(2, "0")}`,
    description: "é".repeat(i),
    inputSchema: { type: "object" },
  }));
  const stats = measureContext(3, tools, 2);
  const schemaBytes = tools.reduce(
    (bytes, tool) => bytes + Buffer.byteLength(JSON.stringify(tool)),
    0,
  );
  expect(stats).toMatchObject({
    toolCount: 25,
    toolSchemaBytes: schemaBytes,
    toolSchemaTokens: Math.ceil(schemaBytes / 4),
    totalBytes: schemaBytes + 3,
    totalTokens: Math.ceil((schemaBytes + 3) / 4),
    measuredAgents: 2,
  });
  expect(stats.tools.map(({ name }) => name)).toEqual(
    tools
      .slice(5)
      .toReversed()
      .map(({ name }) => name),
  );
});

test("list and catalog schemas accept optional stats and older readers ignore them", () => {
  const legacy = { id: "fixture", path: "/plugins/fixture", enabled: true, status: "running" };
  const contextStats = measureContext(9, [], 1);
  const plugin = { ...legacy, contextStats };
  const catalog = { id: legacy.id, clientBundleHash: "cached" };
  expect(PluginListItemSchema.parse(legacy)).toEqual(legacy);
  expect(PluginListItemSchema.omit({ contextStats: true }).parse(plugin)).toEqual(legacy);
  expect(
    PluginListResponseSchema.parse({
      type: "plugin.list.response",
      payload: { requestId: "list", plugins: [plugin, legacy] },
    }).payload.plugins,
  ).toEqual([plugin, legacy]);
  expect(
    PluginCatalogGetResponseSchema.parse({
      type: "plugin.catalog.get.response",
      payload: { requestId: "catalog", plugins: [{ ...catalog, contextStats }, catalog] },
    }).payload.plugins,
  ).toEqual([{ ...catalog, contextStats }, catalog]);
});

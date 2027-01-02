import type { McpServer, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { z } from "zod";

import { serializePaseoToolInputParameters } from "../server/agent/tools/paseo-tool-serialization.js";
import type { PaseoToolCatalog, PaseoToolDefinition } from "../server/agent/tools/types.js";

export const LAZY_TOOLS_HEADER = "x-hexu-lazy-tools";
const LOOKUP_TOOL = "get_tool_schema";

export function registerToolSchemaLookup(server: McpServer, catalog: PaseoToolCatalog): boolean {
  // A plugin can already own this name. Keep its original catalog in that case.
  if (catalog.tools.has(LOOKUP_TOOL)) return false;
  if (![...catalog.tools.values()].some(shouldDeferToolSchema)) return false;

  server.registerTool(
    LOOKUP_TOOL,
    {
      description: "Get a tool's argument schema before calling it.",
      inputSchema: z.object({ name: z.string().min(1) }) as StandardSchemaWithJSON<
        { name: string },
        { name: string }
      >,
    },
    ({ name }) => {
      const tool = catalog.getTool(name);
      if (!tool) {
        return { isError: true, content: [{ type: "text", text: "Unknown tool." }] };
      }
      const schema = { name, inputSchema: serializePaseoToolInputParameters(tool) };
      return {
        content: [{ type: "text", text: JSON.stringify(schema) }],
        structuredContent: schema,
      };
    },
  );
  return true;
}

function shouldDeferToolSchema(tool: PaseoToolDefinition): boolean {
  return !tool.alwaysLoad && tool.group !== "voice" && tool.inputSchema !== undefined;
}

export function compactToolInputSchema(
  tool: PaseoToolDefinition,
): StandardSchemaWithJSON | undefined {
  const input = tool.inputSchema;
  if (!input || !shouldDeferToolSchema(tool)) return input as StandardSchemaWithJSON | undefined;
  const schema = input instanceof z.ZodType ? input : z.object(input);
  const standard = schema["~standard"];

  // Replace only the advertised shape. Calls still run the original SDK validator.
  return {
    "~standard": {
      version: standard.version,
      vendor: standard.vendor,
      validate: (value) => standard.validate(value),
      jsonSchema: {
        input: () => ({ type: "object" }),
        output: (options) => standard.jsonSchema.output(options),
      },
    },
  };
}

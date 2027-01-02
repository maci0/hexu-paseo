import type { PaseoApi } from "@getpaseo/client";
import type { z } from "zod";
import type { PluginHookAgent } from "./lifecycle.js";
import type { PluginNotifications } from "./notifications.js";

export interface AgentToolContext {
  agent: PluginHookAgent;
  paseo: PaseoApi;
  notifications: PluginNotifications;
  signal: AbortSignal;
}

export interface AgentToolResult {
  text?: string;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface AgentToolDefinition {
  name: string;
  title?: string;
  description: string;
  input: z.ZodType;
  /**
   * Whether hosts that support deferred tool loading should include this tool eagerly on every
   * turn rather than deferring it behind tool search. When omitted, the host keeps its default.
   */
  alwaysLoad?: boolean;
  execute(input: unknown, context: AgentToolContext): AgentToolResult | Promise<AgentToolResult>;
}

export function defineAgentTool<Input extends z.ZodType>(tool: {
  name: string;
  title?: string;
  description: string;
  input: Input;
  alwaysLoad?: boolean;
  execute(
    input: z.output<Input>,
    context: AgentToolContext,
  ): AgentToolResult | Promise<AgentToolResult>;
}): AgentToolDefinition {
  if (!/^[a-z][a-z0-9_]*$/.test(tool.name) || tool.name.length > 64) {
    throw new Error(`Invalid agent tool name: ${tool.name}`);
  }
  return tool;
}

import type { PluginContextStats } from "@getpaseo/protocol/messages";
import type { SessionOpenWireRequest } from "./agent-tools.js";

const MAX_TOOL_DETAILS = 20;
const tokens = (bytes: number) => Math.ceil(bytes / 4);

export function measureContext(
  systemPromptBytes: number,
  definitions: readonly SessionOpenWireRequest["tools"][number][],
  measuredAgents: number,
): PluginContextStats {
  let toolSchemaBytes = 0;
  const tools = definitions.map(({ name, description, inputSchema }) => {
    const bytes = Buffer.byteLength(JSON.stringify({ name, description, inputSchema }));
    toolSchemaBytes += bytes;
    return { name, bytes, tokens: tokens(bytes) };
  });
  tools.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  const totalBytes = systemPromptBytes + toolSchemaBytes;
  return {
    systemPromptBytes,
    systemPromptTokens: tokens(systemPromptBytes),
    toolCount: tools.length,
    toolSchemaBytes,
    toolSchemaTokens: tokens(toolSchemaBytes),
    totalBytes,
    totalTokens: tokens(totalBytes),
    tools: tools.slice(0, MAX_TOOL_DETAILS),
    measuredAgents,
  };
}

/** Attribute only the final prompt, preserving the owner of retained or reordered entries. */
export function measurePromptContributions(
  base: readonly string[] | undefined,
  contributions: readonly {
    pluginId: string;
    output: Pick<SessionOpenWireRequest, "appendSystemPrompt">;
  }[],
): Map<string, number> {
  interface Entry {
    text: string;
    owner?: string;
  }
  const entries: Entry[] = base?.map((text) => ({ text })) ?? [];
  for (const { pluginId, output } of contributions) {
    const next = output.appendSystemPrompt ?? [];
    let prefix = 0;
    while (prefix < entries.length && entries[prefix].text === next[prefix]) prefix++;
    if (prefix === entries.length) {
      for (let i = prefix; i < next.length; i++) entries.push({ text: next[i], owner: pluginId });
      continue;
    }
    const retained = new Map<string, Entry[]>();
    for (let i = entries.length - 1; i >= prefix; i--) {
      const entry = entries[i];
      const copies = retained.get(entry.text);
      if (copies) copies.push(entry);
      else retained.set(entry.text, [entry]);
    }
    entries.length = prefix;
    for (let i = prefix; i < next.length; i++) {
      const text = next[i];
      entries.push(retained.get(text)?.pop() ?? { text, owner: pluginId });
    }
  }
  const sizes = new Map<string, number>();
  for (const { text, owner } of entries) {
    if (owner !== undefined) sizes.set(owner, (sizes.get(owner) ?? 0) + Buffer.byteLength(text));
  }
  return sizes;
}

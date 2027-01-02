import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ImportEntry } from "./import.js";
import { inspectMcpServer } from "../server/agent/mcp-client-connection.js";

const MAX_PAGES = 32;

async function countPages(
  list: (cursor?: string) => Promise<{ count: number; nextCursor?: string }>,
) {
  let count = 0;
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await list(cursor);
    count += result.count;
    cursor = result.nextCursor;
    if (cursor === undefined) return { count, truncated: false };
    if (seen.has(cursor)) break;
    seen.add(cursor);
  }
  return { count, truncated: true };
}

async function discover(client: Client) {
  const capabilities = client.getServerCapabilities();
  const [tools, resources, templates] = await Promise.all([
    capabilities?.tools &&
      countPages(async (cursor) => {
        const result = await client.listTools({ cursor });
        return { count: result.tools.length, nextCursor: result.nextCursor };
      }),
    capabilities?.resources &&
      countPages(async (cursor) => {
        const result = await client.listResources({ cursor });
        return { count: result.resources.length, nextCursor: result.nextCursor };
      }),
    capabilities?.resources &&
      countPages(async (cursor) => {
        const result = await client.listResourceTemplates({ cursor });
        return { count: result.resourceTemplates.length, nextCursor: result.nextCursor };
      }),
  ]);
  return {
    tools: tools?.count ?? 0,
    resources: resources?.count ?? 0,
    templates: templates?.count ?? 0,
    truncated: Boolean(tools?.truncated || resources?.truncated || templates?.truncated),
  };
}

export async function probeMcpServer(entry: ImportEntry, cwd: string) {
  let config = entry.config;
  if (config.type !== "stdio") {
    const headers = new Headers(config.headers);
    for (const [name, variable] of Object.entries(entry.headerEnv ?? {})) {
      const value = process.env[variable];
      if (value === undefined) return { status: "credentials_missing" as const };
      headers.set(name, value);
    }
    if (entry.bearerEnv) {
      const token = process.env[entry.bearerEnv];
      if (!token) return { status: "credentials_missing" as const };
      headers.set("Authorization", `Bearer ${token}`);
    }
    config = { ...config, headers: Object.fromEntries(headers.entries()) };
  }
  const result = await inspectMcpServer(
    {
      config,
      cwd,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      clientName: "hexu",
    },
    discover,
  );
  if (
    result.status === "authorization_required" &&
    config.type !== "stdio" &&
    Object.hasOwn(config.headers ?? {}, "authorization")
  ) {
    return { status: "credentials_rejected" as const };
  }
  return result;
}

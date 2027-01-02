import { createServer, type Server } from "node:http";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readImport } from "./import.js";
import { probeMcpServer } from "./diagnostics.js";
import { McpImportSession } from "./session.js";

let home: string;
let server: Server | undefined;

beforeEach(async () => {
  home = await createTempDir("mcp-import-", { cleanup: "manual" });
});

afterEach(async () => {
  const active = server;
  server = undefined;
  if (active) {
    active.closeAllConnections();
    await new Promise<void>((resolve) => active.close(() => resolve()));
  }
  await removeTempDir(home);
});

async function source(directory: string, filename: string, contents: string) {
  await mkdir(join(home, directory), { recursive: true });
  await writeFile(join(home, directory, filename), contents);
}

describe("MCP import preview", () => {
  it("keeps launch details and credentials on the host", async () => {
    const secret = "fixture-secret";
    await source(
      ".cursor",
      "mcp.json",
      JSON.stringify({
        mcpServers: {
          remote: {
            url: "https://example.test/mcp?token=" + secret,
            headers: { Authorization: secret },
          },
          local: { command: "runner", args: [secret], env: { TOKEN: secret } },
          invalid: { url: "file:///tmp/source" },
          disabled: { command: "runner", disabled: true },
        },
      }),
    );
    const importer = new McpImportSession(home);
    const preview = await importer.preview("editor");
    expect(preview).toMatchObject({
      status: "ready",
      skipped: 2,
      entries: [
        { index: 0, name: "remote", transport: "http" },
        { index: 1, name: "local", transport: "stdio" },
      ],
    });
    expect(JSON.stringify(preview)).not.toContain(secret);
    expect(await importer.probe("stale", 1)).toEqual({ status: "preview_expired" });
    await importer.preview("toml");
    expect(await importer.probe(preview.previewId!, 1)).toEqual({ status: "preview_expired" });
  });

  it("reads TOML and retains credential references inside the daemon", async () => {
    await source(
      ".codex",
      "config.toml",
      `
      [mcp_servers.remote]
      url = "https://example.test/mcp"
      bearer_token_env_var = "MCP_FIXTURE_TOKEN"
      [mcp_servers.local]
      command = "runner"
      args = ["serve"]
      [mcp_servers.local.env]
      API_KEY = "fixture-secret"
    `,
    );
    const result = await readImport("toml", home);
    expect(result).toMatchObject({
      status: "ready",
      entries: [
        { name: "remote", bearerEnv: "MCP_FIXTURE_TOKEN", config: { type: "http" } },
        {
          name: "local",
          config: { command: "runner", args: ["serve"], env: { API_KEY: "fixture-secret" } },
        },
      ],
    });
  });

  it("rejects oversized files and does not follow a final symlink", async () => {
    await source(".cursor", "mcp.json", " ".repeat(256 * 1024 + 1));
    expect(await readImport("editor", home)).toMatchObject({ status: "unreadable", entries: [] });
    await rm(join(home, ".cursor", "mcp.json"));
    await source(".", "elsewhere.json", "{}");
    await symlink(join(home, "elsewhere.json"), join(home, ".cursor", "mcp.json"));
    expect(await readImport("editor", home)).toMatchObject({ status: "unreadable", entries: [] });
  });
});

describe("MCP connection test", () => {
  it("discovers resources and templates across pages and observes authorization changes", async () => {
    const seen: string[] = [];
    let requireToken = false;
    server = createServer(async (req, res) => {
      if (requireToken && req.headers.authorization !== "Bearer fixture-secret") {
        res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="fixture"' });
        res.end("fixture-secret");
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const message = JSON.parse(body);
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const cursor = message.params?.cursor;
      seen.push(`${message.method}:${cursor ?? ""}`);
      const results: Record<string, unknown> = {
        initialize: {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { resources: {}, tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        },
        "tools/list": { tools: [] },
        "resources/list": {
          resources: [{ uri: "fixture://secret", name: "fixture-secret" }],
          ...(cursor ? {} : { nextCursor: "next-resource" }),
        },
        "resources/templates/list": {
          resourceTemplates: [{ uriTemplate: "fixture://{id}", name: "fixture-secret" }],
          ...(cursor ? {} : { nextCursor: "next-template" }),
        },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: results[message.method] }));
    });
    await new Promise<void>((resolve, reject) =>
      server!.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing TCP address");
    const url = `http://127.0.0.1:${address.port}/mcp`;
    const entry = { name: "fixture", config: { type: "http" as const, url } };
    const connected = {
      status: "connected",
      details: { tools: 0, resources: 2, templates: 2, truncated: false },
    };
    expect(await probeMcpServer(entry, home)).toEqual(connected);
    expect(seen).toContain("resources/list:next-resource");
    expect(seen).toContain("resources/templates/list:next-template");
    requireToken = true;
    expect(
      await probeMcpServer({ ...entry, bearerEnv: "W07_MISSING_FIXTURE_CREDENTIAL" }, home),
    ).toEqual({
      status: "credentials_missing",
    });
    expect(
      await probeMcpServer(
        {
          ...entry,
          config: { ...entry.config, headers: { Authorization: "Bearer expired" } },
        },
        home,
      ),
    ).toEqual({ status: "credentials_rejected" });
    expect(await probeMcpServer(entry, home)).toEqual({ status: "authorization_required" });
    expect(
      await probeMcpServer(
        {
          ...entry,
          config: { ...entry.config, headers: { Authorization: "Bearer fixture-secret" } },
        },
        home,
      ),
    ).toEqual(connected);
  });
});

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ProviderEvent,
  ProviderLaunch,
  ProviderUpdateReport,
} from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { createMicroagentProvider } from "./provider.js";
import { MISSING_PROVIDER_MESSAGE } from "./health.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-microagent-provider-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeFakeMicroagent(
  dir: string,
  options: {
    version?: string;
    models?: string[];
    updateCheckJson?: Record<string, unknown>;
    updateExitCode?: number;
    failPromptMissingProvider?: boolean;
    emitToolCalls?: boolean;
  } = {},
): Promise<string> {
  const scriptPath = path.join(dir, "fake-microagent.mjs");
  const version = options.version ?? "microagent 0.71.0 (ReleaseSmall)";
  const models = options.models ?? ["deepseek/deepseek-v4-flash", "glm-5.3"];
  const updateCheckJson = options.updateCheckJson ?? {
    tag: "v0.72.0",
    current: false,
    relation: "behind",
  };
  const updateExitCode = options.updateExitCode ?? 0;

  const source = `#!${process.execPath}
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write(${JSON.stringify(`${version}\n`)});
  process.exit(0);
}
if (args[0] === "update" && args.includes("--check")) {
  process.stdout.write(${JSON.stringify(`${JSON.stringify(updateCheckJson)}\n`)});
  process.exit(0);
}
if (args[0] === "update") {
  process.stdout.write("Installed v0.72.0\\n");
  process.exit(${updateExitCode});
}

const rl = createInterface({ input: process.stdin });
function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: { close: {}, delete: {}, list: {}, resume: {} },
        },
        agentInfo: { name: "microagent", title: "microagent", version: "0.71.0" },
        authMethods: [],
      },
    });
    return;
  }
  if (req.method === "session/new") {
    const models = ${JSON.stringify(models)};
    send({
      id: req.id,
      result: {
        sessionId: "sess_test_1",
        modes: {
          currentModeId: "auto",
          availableModes: [
            { id: "auto", name: "Auto", description: "Auto mode" },
            { id: "code", name: "Code", description: "Code mode" },
          ],
        },
        configOptions: [
          {
            id: "mode",
            name: "Session Mode",
            category: "mode",
            type: "select",
            currentValue: "auto",
            options: [
              { value: "auto", name: "Auto", description: "Auto mode" },
              { value: "code", name: "Code", description: "Code mode" },
            ],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: models[0],
            options: models.map((id) => ({ value: id, name: id, description: "Model" })),
          },
        ],
      },
    });
    return;
  }
  if (req.method === "session/prompt") {
    if (${JSON.stringify(Boolean(options.failPromptMissingProvider))}) {
      send({
        id: req.id,
        error: {
          code: -32603,
          message: "No provider is configured: set an API key and base URL",
        },
      });
      return;
    }
    if (${JSON.stringify(Boolean(options.emitToolCalls))}) {
      send({
        method: "session/update",
        params: {
          sessionId: req.params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_edit_1",
            title: "edit",
            name: "edit",
            kind: "edit",
            rawInput: { path: "hello.txt", old_string: "a", new_string: "b" },
            status: "pending",
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId: req.params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_edit_1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "ok" } }],
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId: req.params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_todo_1",
            title: "todo",
            name: "todo",
            kind: "other",
            rawInput: { items: [{ text: "Step 1", status: "done" }] },
            status: "pending",
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId: req.params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_todo_1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "1 of 1 done" } }],
          },
        },
      });
    }
    send({
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done." },
        },
      },
    });
    send({ id: req.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (req.method === "session/close") {
    send({ id: req.id, result: {} });
    return;
  }
});
`;
  await writeFile(scriptPath, source, "utf8");
  if (process.platform === "win32") {
    // Windows ignores shebangs, so the script gets a `.cmd` launcher.
    const launcher = path.join(dir, "fake-microagent.cmd");
    await writeFile(launcher, `@"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return launcher;
  }
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

function findEventByType<T extends ProviderEvent["type"]>(
  events: readonly ProviderEvent[],
  type: T,
): Extract<ProviderEvent, { type: T }> | undefined {
  return events.find((event): event is Extract<ProviderEvent, { type: T }> => event.type === type);
}

function findTurnEvent(
  events: readonly ProviderEvent[],
  state: "completed" | "failed" | "canceled",
): Extract<ProviderEvent, { type: "session.turn" }> | undefined {
  return events.find(
    (event): event is Extract<ProviderEvent, { type: "session.turn" }> =>
      event.type === "session.turn" && event.state === state,
  );
}

describe("createMicroagentProvider", () => {
  it("reports unavailable with install hint when binary is missing", async () => {
    const provider = createMicroagentProvider();
    const status = await provider.status?.({});
    expect(status?.available).toBe(false);
    expect(status?.diagnostic).toContain("microagent was not found");
  });

  it("rejects versions older than 0.22.0 and unconfigured installs without writing config.toml", async () => {
    const dir = await makeTempDir();
    const oldBin = await writeFakeMicroagent(dir, { version: "microagent 0.21.0" });
    const provider = createMicroagentProvider();

    const oldStatus = await provider.status?.({
      launch: { command: oldBin, args: ["acp"], env: { HOME: dir } },
    });
    expect(oldStatus?.available).toBe(false);
    expect(oldStatus?.diagnostic).toContain("older than 0.22.0");

    const currentBin = await writeFakeMicroagent(dir, { version: "microagent 0.71.0" });
    const unconfigured = await provider.status?.({
      launch: { command: currentBin, args: ["acp"], env: { HOME: dir } },
    });
    expect(unconfigured?.available).toBe(false);
    expect(unconfigured?.diagnostic).toContain("microagent setup");
    expect(unconfigured?.diagnostic).toContain("base_url and api_key");

    const configured = await provider.status?.({
      launch: {
        command: currentBin,
        args: ["acp"],
        env: {
          HOME: dir,
          MICROAGENT_BASE_URL: "https://api.example.com/v1",
          MICROAGENT_API_KEY: "sk-test",
        },
      },
    });
    expect(configured).toEqual({ available: true, diagnostic: "Configured (microagent 0.71.0)" });
  });

  it("supports installation inspect, update check, and self-update", async () => {
    const dir = await makeTempDir();
    const bin = await writeFakeMicroagent(dir);
    const provider = createMicroagentProvider();
    const launch = { command: bin, args: ["acp"], env: { HOME: dir }, resolved: true };
    const signal = new AbortController().signal;

    const inspected = await provider.installation?.inspect?.({ launch, signal });
    expect(inspected).toEqual({ status: "installed", version: "0.71.0" });

    const updateCheck = await provider.installation?.checkForUpdates?.({ launch, signal });
    expect(updateCheck).toEqual({ status: "available", versions: ["0.72.0"] });

    const reports: ProviderUpdateReport[] = [];
    const updated = await provider.installation?.update?.({
      launch,
      signal,
      report: (entry) => reports.push(entry),
    });
    expect(updated?.status).toBe("succeeded");
    expect(reports.some((r) => r.type === "stdout" && r.text.includes("Installed v0.72.0"))).toBe(
      true,
    );
  });

  it("discovers models and unattended mode metadata, strips ephemeral session.list, and maps tools", async () => {
    const dir = await makeTempDir();
    const bin = await writeFakeMicroagent(dir, { emitToolCalls: true });
    const provider = createMicroagentProvider();
    const launch: ProviderLaunch = {
      command: bin,
      args: ["acp"],
      env: {
        HOME: dir,
        MICROAGENT_BASE_URL: "https://api.example.com/v1",
        MICROAGENT_API_KEY: "sk-test",
      },
    };

    const connection = await provider.connect({
      launch,
      versions: [1],
      capabilities: [
        "prompt.message",
        "prompt.command",
        "session.configure",
        "session.list",
        "session.persistence",
        "permission",
        "request.cancel",
      ],
    });

    try {
      // Ephemeral session/list without loadSession should not advertise session.list.
      expect(connection.capabilities).not.toContain("session.list");

      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));

      await connection.send({ type: "catalog", requestId: "cat-1" });
      await expect.poll(() => findEventByType(events, "catalog")).toBeDefined();

      const catalogEvent = findEventByType(events, "catalog");
      expect(catalogEvent?.catalog.models.map((m) => m.id) ?? []).toEqual([
        "deepseek/deepseek-v4-flash",
        "glm-5.3",
      ]);
      const autoMode = catalogEvent?.catalog.modes.find((mode) => mode.id === "auto");
      expect(autoMode).toMatchObject({
        id: "auto",
        permissionTier: "dangerous",
        colorTier: "dangerous",
        isUnattended: true,
        icon: "ShieldOff",
      });

      await connection.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "s-1",
        history: "skip",
        config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect.poll(() => findEventByType(events, "session.ready")).toBeDefined();
      const openedEvent = findEventByType(events, "session.opened");
      expect(openedEvent?.capabilities).not.toContain("session.list");

      await connection.send({
        type: "session.prompt",
        sessionId: "s-1",
        prompt: {
          clientMessageId: "m-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "edit hello.txt" }] },
        },
      });
      await expect.poll(() => findTurnEvent(events, "completed")).toBeDefined();

      const editItems = events.filter(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.name === "edit",
      );
      expect(editItems.length).toBeGreaterThan(0);
      const lastEdit = editItems.at(-1);
      expect(
        lastEdit?.type === "timeline.item" && lastEdit.item.type === "tool_call"
          ? lastEdit.item.detail
          : undefined,
      ).toEqual({
        type: "edit",
        filePath: "hello.txt",
        oldString: "a",
        newString: "b",
      });

      const todoItem = events.find(
        (event) => event.type === "timeline.item" && event.item.type === "todo",
      );
      expect(
        todoItem?.type === "timeline.item" && todoItem.item.type === "todo"
          ? todoItem.item.items
          : [],
      ).toEqual([{ text: "Step 1", completed: true, status: "completed" }]);
    } finally {
      await connection.close();
    }
  });

  it("rewrites MissingProvider runtime prompt errors into actionable setup guidance", async () => {
    const dir = await makeTempDir();
    const bin = await writeFakeMicroagent(dir, { failPromptMissingProvider: true });
    const provider = createMicroagentProvider();
    const connection = await provider.connect({
      launch: { command: bin, args: ["acp"], env: { HOME: dir } },
      versions: [1],
      capabilities: ["prompt.message", "session.configure", "permission", "request.cancel"],
    });

    try {
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));

      await connection.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "s-err",
        history: "skip",
        config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect.poll(() => findEventByType(events, "session.ready")).toBeDefined();
      const openedEvent = findEventByType(events, "session.opened");
      expect(openedEvent?.capabilities).not.toContain("session.list");

      await connection.send({
        type: "session.prompt",
        sessionId: "s-err",
        prompt: {
          clientMessageId: "m-err",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "hi" }] },
        },
      });
      await expect.poll(() => findTurnEvent(events, "failed")).toBeDefined();

      const failedTurn = findTurnEvent(events, "failed");
      expect(failedTurn?.error?.message).toBe(MISSING_PROVIDER_MESSAGE);
    } finally {
      await connection.close();
    }
  });
});

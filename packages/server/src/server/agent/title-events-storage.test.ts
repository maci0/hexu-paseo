import { mkdirSync } from "node:fs";
import path from "node:path";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { describe, expect, it, onTestFinished } from "vitest";

import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { ProjectIconStore } from "../../utils/project-custom-icon.js";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { Session, type SessionOptions } from "../session.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "../sqlite-workspace-registry.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import {
  asCheckoutDiffManager,
  asDaemonConfigStore,
  asDownloadTokenStore,
  asGitHubService,
  asLiveHeartbeats,
  asPushNotifications,
  asScheduleService,
  asSessionInternals,
  asWorkspaceGitService,
  createAgentMessageDeliveryStub,
  createMessageReceiptsStub,
  createProviderSnapshotManagerStub,
  createTestCreationService,
  createTestProjectConfigResources,
  filterByType,
  findByType,
} from "../test-utils/session-stubs.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  type PersistedWorkspaceRecord,
} from "../workspace-registry.js";
import { createWorkspaceRuntimeStore } from "../workspace-runtime-store/index.js";
import { AgentManager } from "./agent-manager.js";
import { AgentStorage, agentStorageSchema, type StoredAgentRecord } from "./agent-storage.js";
import { createManagedAgent } from "./test-utils/managed-agent.js";
import { subscribeAgentTitleChanges, type AgentTitlePublisher } from "./title-events.js";

const LIVE_AGENT_ID = "11111111-1111-4111-8111-111111111111";
const CLOSED_AGENT_ID = "22222222-2222-4222-8222-222222222222";
const UNLOADED_AGENT_ID = "33333333-3333-4333-8333-333333333333";
const DIRECT_AGENT_ID = "44444444-4444-4444-8444-444444444444";
const MISSING_WS_AGENT_ID = "55555555-5555-4555-8555-555555555555";
const UNSCOPED_AGENT_ID = "66666666-6666-4666-8666-666666666666";
const INTERNAL_AGENT_ID = "77777777-7777-4777-8777-777777777777";
const MOVABLE_AGENT_ID = "88888888-8888-4888-8888-888888888888";
const POST_DISPOSE_AGENT_ID = "99999999-9999-4999-8999-999999999999";
const ERROR_AGENT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ABORT_AGENT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TWO_CLIENTS_AGENT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const SQLITE_ABORT_MESSAGE = "simulated sqlite abort";

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function installAgentUpdateAbortTrigger(database: DaemonDatabase): void {
  database.write((sql) => {
    sql.exec(`
      CREATE TEMP TRIGGER abort_agent_updates
      BEFORE UPDATE ON agents
      BEGIN
        SELECT RAISE(ABORT, '${SQLITE_ABORT_MESSAGE}');
      END;
    `);
  });
}

function removeAgentUpdateAbortTrigger(database: DaemonDatabase): void {
  database.write((sql) => {
    sql.exec("DROP TRIGGER IF EXISTS temp.abort_agent_updates;");
  });
}

function readRawSqliteTitle(database: DaemonDatabase, agentId: string): string | null {
  const row = database.read((sql) =>
    sql.get<{ title: string | null }>("SELECT title FROM agents WHERE id = ?", agentId),
  );
  return row ? row.title : null;
}

function makeWorkspaceRecord(
  cwd: string,
  overrides: Partial<PersistedWorkspaceRecord> = {},
): PersistedWorkspaceRecord {
  return createPersistedWorkspaceRecord({
    workspaceId: "ws-1",
    projectId: "proj-1",
    cwd,
    kind: "local_checkout",
    displayName: "Project",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });
}

function makeStoredRecord(
  cwd: string,
  overrides: Partial<StoredAgentRecord> = {},
): StoredAgentRecord {
  return {
    id: "agent-stored",
    provider: "codex",
    cwd,
    workspaceId: "ws-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    title: "Initial stored title",
    labels: {},
    metadata: {},
    lastStatus: "closed",
    config: null,
    ...overrides,
  };
}

function agentUpsertTitles(
  messages: SessionOutboundMessage[],
  agentId: string,
): Array<string | null> {
  return filterByType(messages, "agent_update")
    .filter((message) => message.payload.kind === "upsert" && message.payload.agent.id === agentId)
    .map((message) =>
      message.payload.kind === "upsert" ? (message.payload.agent.title ?? null) : null,
    );
}

async function flushSessionUpdates(sessions: readonly Session[]): Promise<void> {
  await Promise.all(
    sessions.map((session) =>
      asSessionInternals<{ agentUpdates: { flushPendingUpdates(): Promise<void> } }>(
        session,
      ).agentUpdates.flushPendingUpdates(),
    ),
  );
  await flushMicrotasks();
}

async function createStorageHarness(options?: {
  workspaces?: Array<Partial<PersistedWorkspaceRecord>>;
  publish?: (workspaceId: string, agentId: string) => boolean;
  onError?: () => void;
}) {
  const paseoHome = createTempDirSync("title-events-storage-");
  const cwd = path.join(paseoHome, "workspace");
  mkdirSync(cwd, { recursive: true });
  const logger = createTestLogger();
  const database = openDaemonDatabase({
    path: ":memory:",
    modules: [agentStorageSchema, workspaceRegistrySchema],
    logger,
  });
  const storage = new AgentStorage(path.join(paseoHome, "agents"), logger, { database });
  const workspaces = new SqliteWorkspaceRegistry({ database, paseoHome, logger });
  await storage.initialize();
  await workspaces.initialize();

  for (const workspaceOverrides of options?.workspaces ?? [{}]) {
    await workspaces.upsert(makeWorkspaceRecord(cwd, workspaceOverrides));
  }

  const manager = new AgentManager({
    clients: { codex: createTestAgentClient("codex") },
    registry: storage,
    logger,
  });

  const publishedCalls: unknown[][] = [];
  const errorCalls: unknown[][] = [];
  const publisher: AgentTitlePublisher = {
    publishAgentTitleChanged(...args) {
      publishedCalls.push(args);
      const [workspaceId, agentId] = args;
      return options?.publish ? options.publish(workspaceId, agentId) : true;
    },
  };
  const onError = (...args: unknown[]) => {
    errorCalls.push(args);
    options?.onError?.();
  };

  const dispose = subscribeAgentTitleChanges(storage, workspaces, publisher, onError);
  const sessions: Session[] = [];

  const projectRecord = createPersistedProjectRecord({
    projectId: "proj-1",
    projectKey: `dir:${cwd}`,
    rootPath: cwd,
    kind: "non_git",
    displayName: "Project",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

  function createInProcessClient(clientId: string): {
    session: Session;
    messages: SessionOutboundMessage[];
  } {
    const messages: SessionOutboundMessage[] = [];
    const sessionOptions: SessionOptions = {
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      creationService: createTestCreationService(),
      ...createTestProjectConfigResources(),
      clientId,
      onMessage: (message) => {
        messages.push(message);
      },
      onMessageToSource: (_source, message) => {
        messages.push(message);
      },
      logger,
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome,
      projectIconStore: new ProjectIconStore({ paseoHome }),
      agentManager: manager,
      agentStorage: storage,
      projectRegistry: {
        list: async () => [projectRecord],
        get: async (projectId) => (projectId === projectRecord.projectId ? projectRecord : null),
        getOrCreateActiveByRoot: async () => {
          throw new Error("Unexpected getOrCreateActiveByRoot in title-events test");
        },
        upsert: async () => {},
        archive: async () => false,
        remove: async () => false,
        initialize: async () => {},
        existsOnDisk: async () => false,
      },
      workspaceRegistry: workspaces,
      scheduleService: asScheduleService(),
      liveHeartbeats: asLiveHeartbeats(),
      checkoutDiffManager: asCheckoutDiffManager({ scheduleRefreshForCwd: () => {} }),
      github: asGitHubService({}),
      workspaceGitService: asWorkspaceGitService({}),
      daemonConfigStore: asDaemonConfigStore({
        readServicePorts: async () => undefined,
        get: () => ({ mcp: { injectIntoAgents: false }, providers: {} }),
        onChange: () => () => {},
      }),
      stt: null,
      tts: null,
      terminalManager: null,
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      permissions: OWNER_PERMISSIONS,
    };
    const session = new Session(sessionOptions);
    session.updateClientCapabilities({ all_providers: true });
    sessions.push(session);
    return { session, messages };
  }

  onTestFinished(async () => {
    dispose();
    for (const session of sessions.splice(0)) {
      await session.cleanup().catch(() => undefined);
    }
    removeAgentUpdateAbortTrigger(database);
    for (const agent of manager.listAgents({ includeInternal: true })) {
      await manager.closeAgent(agent.id).catch(() => undefined);
    }
    await manager.flush();
    await storage.flush();
    database.close();
  });

  return {
    cwd,
    database,
    storage,
    workspaces,
    manager,
    publishedCalls,
    errorCalls,
    dispose,
    createInProcessClient,
  };
}

describe("subscribeAgentTitleChanges with real storage", () => {
  it("publishes exactly once per live snapshot title change and ignores creation and no-op writes", async () => {
    const harness = await createStorageHarness({
      workspaces: [{ workspaceId: "ws-live" }],
    });

    const created = await harness.manager.createAgent(
      { provider: "codex", cwd: harness.cwd },
      LIVE_AGENT_ID,
      { workspaceId: "ws-live" },
    );
    await harness.manager.flush();
    await flushMicrotasks();

    expect(created.id).toBe(LIVE_AGENT_ID);
    expect((await harness.storage.get(LIVE_AGENT_ID))?.title).toBeNull();
    expect(harness.publishedCalls).toEqual([]);

    // First title (null -> string) through AgentManager.setTitle -> storage.applySnapshot.
    await harness.manager.setTitle(LIVE_AGENT_ID, "  Top secret live title  ");
    await flushMicrotasks();

    expect((await harness.storage.get(LIVE_AGENT_ID))?.title).toBe("Top secret live title");
    expect(harness.publishedCalls).toEqual([["ws-live", LIVE_AGENT_ID]]);

    // Subsequent rename (string -> string) through live updateAgentMetadata -> setTitle.
    await harness.manager.updateAgentMetadata(LIVE_AGENT_ID, { title: "Second live title" });
    await flushMicrotasks();

    expect((await harness.storage.get(LIVE_AGENT_ID))?.title).toBe("Second live title");
    expect(harness.publishedCalls).toEqual([
      ["ws-live", LIVE_AGENT_ID],
      ["ws-live", LIVE_AGENT_ID],
    ]);

    // No-op renames (exact, padded, empty, whitespace), label/metadata updates, and close must emit 0.
    await harness.manager.setTitle(LIVE_AGENT_ID, "Second live title");
    await harness.manager.setTitle(LIVE_AGENT_ID, "  Second live title  ");
    await harness.manager.setTitle(LIVE_AGENT_ID, "");
    await harness.manager.setTitle(LIVE_AGENT_ID, "   ");
    await harness.manager.updateAgentMetadata(LIVE_AGENT_ID, { title: "Second live title" });
    await harness.manager.setLabels(LIVE_AGENT_ID, { role: "worker" });
    await harness.manager.setMetadata(LIVE_AGENT_ID, { step: 1 });
    await harness.manager.closeAgent(LIVE_AGENT_ID);
    await harness.manager.flush();
    await flushMicrotasks();

    expect(harness.publishedCalls).toEqual([
      ["ws-live", LIVE_AGENT_ID],
      ["ws-live", LIVE_AGENT_ID],
    ]);
    expect(harness.publishedCalls.every((args) => args.length === 2)).toBe(true);
    expect(JSON.stringify(harness.publishedCalls)).not.toContain("Top secret live title");
    expect(JSON.stringify(harness.publishedCalls)).not.toContain("Second live title");
    expect(harness.errorCalls).toEqual([]);
  });

  it("publishes exactly once per stored metadata title change and ignores stored no-ops", async () => {
    const harness = await createStorageHarness({
      workspaces: [{ workspaceId: "ws-stored" }],
    });

    await harness.manager.createAgent(
      { provider: "codex", cwd: harness.cwd, title: "Before close" },
      CLOSED_AGENT_ID,
      { workspaceId: "ws-stored" },
    );
    await harness.manager.closeAgent(CLOSED_AGENT_ID);
    await harness.manager.flush();
    await flushMicrotasks();

    expect(harness.manager.getAgent(CLOSED_AGENT_ID)).toBeNull();
    expect(harness.publishedCalls).toEqual([]);

    await harness.manager.updateAgentMetadata(CLOSED_AGENT_ID, {
      title: "Secret closed rename",
    });
    await flushMicrotasks();

    expect((await harness.storage.get(CLOSED_AGENT_ID))?.title).toBe("Secret closed rename");
    expect(harness.publishedCalls).toEqual([["ws-stored", CLOSED_AGENT_ID]]);

    // Stored no-ops: same title, empty patch, labels/metadata-only, direct setTitle/upsert with same state.
    const unchangedRecord = (await harness.storage.get(CLOSED_AGENT_ID))!;
    await harness.manager.updateAgentMetadata(CLOSED_AGENT_ID, {
      title: "Secret closed rename",
    });
    await harness.manager.updateAgentMetadata(CLOSED_AGENT_ID, {});
    await harness.manager.updateAgentMetadata(CLOSED_AGENT_ID, {
      labels: { team: "core" },
    });
    await harness.manager.setMetadata(CLOSED_AGENT_ID, { note: "same title" });
    await harness.storage.setTitle(CLOSED_AGENT_ID, "Secret closed rename");
    await harness.storage.upsert(unchangedRecord);
    await flushMicrotasks();

    expect(harness.publishedCalls).toEqual([["ws-stored", CLOSED_AGENT_ID]]);

    // Pre-seeded stored-only agent that was never live in this manager.
    await harness.storage.upsert(
      makeStoredRecord(harness.cwd, {
        id: UNLOADED_AGENT_ID,
        workspaceId: "ws-stored",
        title: null,
      }),
    );
    await flushMicrotasks();
    expect(harness.publishedCalls).toEqual([["ws-stored", CLOSED_AGENT_ID]]);

    await harness.manager.updateAgentMetadata(UNLOADED_AGENT_ID, {
      title: "Named while unloaded",
    });
    await flushMicrotasks();

    expect((await harness.storage.get(UNLOADED_AGENT_ID))?.title).toBe("Named while unloaded");
    expect(harness.publishedCalls).toEqual([
      ["ws-stored", CLOSED_AGENT_ID],
      ["ws-stored", UNLOADED_AGENT_ID],
    ]);

    // Archived records are evicted from AgentStorage's active cache and re-read from SQLite.
    await harness.manager.archiveAgent(CLOSED_AGENT_ID);
    await flushMicrotasks();
    expect(harness.publishedCalls).toEqual([
      ["ws-stored", CLOSED_AGENT_ID],
      ["ws-stored", UNLOADED_AGENT_ID],
    ]);

    await harness.manager.updateAgentMetadata(CLOSED_AGENT_ID, {
      title: "Renamed after archive",
    });
    await flushMicrotasks();

    expect((await harness.storage.get(CLOSED_AGENT_ID))?.title).toBe("Renamed after archive");
    expect(harness.publishedCalls).toEqual([
      ["ws-stored", CLOSED_AGENT_ID],
      ["ws-stored", UNLOADED_AGENT_ID],
      ["ws-stored", CLOSED_AGENT_ID],
    ]);
    expect(JSON.stringify(harness.publishedCalls)).not.toContain("Secret closed rename");
    expect(JSON.stringify(harness.publishedCalls)).not.toContain("Named while unloaded");
    expect(JSON.stringify(harness.publishedCalls)).not.toContain("Renamed after archive");
    expect(harness.errorCalls).toEqual([]);
  });

  it("emits no notification and preserves state when SQLite aborts live or stored writes", async () => {
    const harness = await createStorageHarness({
      workspaces: [{ workspaceId: "ws-abort" }],
    });

    await harness.manager.createAgent(
      { provider: "codex", cwd: harness.cwd, title: "Committed live title" },
      ABORT_AGENT_ID,
      { workspaceId: "ws-abort" },
    );
    await harness.manager.flush();
    await flushMicrotasks();
    expect(harness.publishedCalls).toEqual([]);

    // Live snapshot path: SQLite BEFORE UPDATE trigger aborts the write transaction.
    installAgentUpdateAbortTrigger(harness.database);
    await expect(harness.manager.setTitle(ABORT_AGENT_ID, "Aborted live title")).rejects.toThrow(
      SQLITE_ABORT_MESSAGE,
    );
    await flushMicrotasks();

    expect((await harness.storage.get(ABORT_AGENT_ID))?.title).toBe("Committed live title");
    expect(readRawSqliteTitle(harness.database, ABORT_AGENT_ID)).toBe("Committed live title");
    expect(harness.publishedCalls).toEqual([]);
    expect(harness.errorCalls).toEqual([]);

    // Removing the abort allows the next live write to commit and publish exactly once.
    removeAgentUpdateAbortTrigger(harness.database);
    await harness.manager.setTitle(ABORT_AGENT_ID, "Recovered live title");
    await flushMicrotasks();

    expect((await harness.storage.get(ABORT_AGENT_ID))?.title).toBe("Recovered live title");
    expect(readRawSqliteTitle(harness.database, ABORT_AGENT_ID)).toBe("Recovered live title");
    expect(harness.publishedCalls).toEqual([["ws-abort", ABORT_AGENT_ID]]);

    // Stored metadata path: close the agent, re-arm SQLite abort, verify rejection + 0 events.
    await harness.manager.closeAgent(ABORT_AGENT_ID);
    await harness.manager.flush();
    await flushMicrotasks();
    expect(harness.manager.getAgent(ABORT_AGENT_ID)).toBeNull();
    expect(harness.publishedCalls).toEqual([["ws-abort", ABORT_AGENT_ID]]);

    installAgentUpdateAbortTrigger(harness.database);
    await expect(
      harness.manager.updateAgentMetadata(ABORT_AGENT_ID, { title: "Aborted stored title" }),
    ).rejects.toThrow(SQLITE_ABORT_MESSAGE);
    await flushMicrotasks();

    expect((await harness.storage.get(ABORT_AGENT_ID))?.title).toBe("Recovered live title");
    expect(readRawSqliteTitle(harness.database, ABORT_AGENT_ID)).toBe("Recovered live title");
    expect(harness.publishedCalls).toEqual([["ws-abort", ABORT_AGENT_ID]]);
    expect(harness.errorCalls).toEqual([]);

    // After removing the abort, stored rename commits and publishes exactly once more.
    removeAgentUpdateAbortTrigger(harness.database);
    await harness.manager.updateAgentMetadata(ABORT_AGENT_ID, { title: "Recovered stored title" });
    await flushMicrotasks();

    expect((await harness.storage.get(ABORT_AGENT_ID))?.title).toBe("Recovered stored title");
    expect(readRawSqliteTitle(harness.database, ABORT_AGENT_ID)).toBe("Recovered stored title");
    expect(harness.publishedCalls).toEqual([
      ["ws-abort", ABORT_AGENT_ID],
      ["ws-abort", ABORT_AGENT_ID],
    ]);
    expect(harness.errorCalls).toEqual([]);
  });

  it("handles direct storage applySnapshot title set/preserve/clear, setTitle, and remove", async () => {
    const harness = await createStorageHarness({
      workspaces: [{ workspaceId: "ws-direct" }],
    });
    const managed = createManagedAgent({
      id: DIRECT_AGENT_ID,
      provider: "codex",
      cwd: harness.cwd,
      workspaceId: "ws-direct",
    });

    // Create with null title -> no event.
    await harness.storage.applySnapshot(managed, { title: null });
    await flushMicrotasks();
    expect(harness.publishedCalls).toEqual([]);

    // Set title via snapshot -> exactly 1 event.
    await harness.storage.applySnapshot(managed, { title: "Snapshot title" });
    await flushMicrotasks();
    expect(harness.publishedCalls).toEqual([["ws-direct", DIRECT_AGENT_ID]]);

    // Omitting title preserves existing stored title -> no event.
    await harness.storage.applySnapshot({
      ...managed,
      updatedAt: new Date("2026-02-01T00:00:00Z"),
    });
    await flushMicrotasks();
    expect((await harness.storage.get(DIRECT_AGENT_ID))?.title).toBe("Snapshot title");
    expect(harness.publishedCalls).toEqual([["ws-direct", DIRECT_AGENT_ID]]);

    // Explicit null title clears it -> exactly 1 additional event.
    await harness.storage.applySnapshot(managed, { title: null });
    await flushMicrotasks();
    expect((await harness.storage.get(DIRECT_AGENT_ID))?.title).toBeNull();
    expect(harness.publishedCalls).toEqual([
      ["ws-direct", DIRECT_AGENT_ID],
      ["ws-direct", DIRECT_AGENT_ID],
    ]);

    // Direct storage.setTitle -> exactly 1 additional event; repeating same title is a no-op.
    await harness.storage.setTitle(DIRECT_AGENT_ID, "Storage setTitle");
    await harness.storage.setTitle(DIRECT_AGENT_ID, "Storage setTitle");
    await flushMicrotasks();
    expect((await harness.storage.get(DIRECT_AGENT_ID))?.title).toBe("Storage setTitle");
    expect(harness.publishedCalls).toEqual([
      ["ws-direct", DIRECT_AGENT_ID],
      ["ws-direct", DIRECT_AGENT_ID],
      ["ws-direct", DIRECT_AGENT_ID],
    ]);

    // Removing the agent emits next: null -> no event.
    await harness.storage.remove(DIRECT_AGENT_ID);
    await flushMicrotasks();
    expect(harness.publishedCalls).toEqual([
      ["ws-direct", DIRECT_AGENT_ID],
      ["ws-direct", DIRECT_AGENT_ID],
      ["ws-direct", DIRECT_AGENT_ID],
    ]);
    expect(harness.errorCalls).toEqual([]);
  });

  it("verifies workspace existence and filters unscoped, internal, moved, and post-dispose writes", async () => {
    const harness = await createStorageHarness({
      workspaces: [{ workspaceId: "ws-known" }, { workspaceId: "ws-other" }],
    });

    // Missing workspace: live and stored renames persist, but do not publish.
    await harness.manager.createAgent(
      { provider: "codex", cwd: harness.cwd, title: "Before" },
      MISSING_WS_AGENT_ID,
      { workspaceId: "ws-missing" },
    );
    await harness.manager.setTitle(MISSING_WS_AGENT_ID, "Live rename without workspace");
    await harness.manager.closeAgent(MISSING_WS_AGENT_ID);
    await harness.manager.updateAgentMetadata(MISSING_WS_AGENT_ID, {
      title: "Stored rename without workspace",
    });
    await flushMicrotasks();

    expect((await harness.storage.get(MISSING_WS_AGENT_ID))?.title).toBe(
      "Stored rename without workspace",
    );
    expect(harness.publishedCalls).toEqual([]);

    // Once the workspace exists in SQLite, subsequent title changes publish.
    await harness.workspaces.upsert(
      makeWorkspaceRecord(harness.cwd, { workspaceId: "ws-missing" }),
    );
    await harness.manager.updateAgentMetadata(MISSING_WS_AGENT_ID, {
      title: "Stored rename with workspace",
    });
    await flushMicrotasks();
    expect(harness.publishedCalls).toEqual([["ws-missing", MISSING_WS_AGENT_ID]]);

    // Unscoped agent (workspaceId: undefined) on both live and stored paths.
    await harness.manager.createAgent(
      { provider: "codex", cwd: harness.cwd, title: "Unscoped" },
      UNSCOPED_AGENT_ID,
      { workspaceId: undefined },
    );
    await harness.manager.setTitle(UNSCOPED_AGENT_ID, "Unscoped live rename");
    await harness.manager.closeAgent(UNSCOPED_AGENT_ID);
    await harness.manager.updateAgentMetadata(UNSCOPED_AGENT_ID, {
      title: "Unscoped stored rename",
    });
    await flushMicrotasks();
    expect(harness.publishedCalls).toEqual([["ws-missing", MISSING_WS_AGENT_ID]]);

    // Internal stored record in a valid workspace.
    const internalRecord = makeStoredRecord(harness.cwd, {
      id: INTERNAL_AGENT_ID,
      workspaceId: "ws-known",
      internal: true,
      title: "Internal before",
    });
    await harness.storage.upsert(internalRecord);
    await harness.manager.updateAgentMetadata(INTERNAL_AGENT_ID, { title: "Internal after" });
    await flushMicrotasks();
    expect((await harness.storage.get(INTERNAL_AGENT_ID))?.title).toBe("Internal after");
    expect(harness.publishedCalls).toEqual([["ws-missing", MISSING_WS_AGENT_ID]]);

    // Workspace move combined with title change in one stored upsert is dropped.
    const movable = makeStoredRecord(harness.cwd, {
      id: MOVABLE_AGENT_ID,
      workspaceId: "ws-known",
      title: "Before move",
    });
    await harness.storage.upsert(movable);
    await harness.storage.upsert({
      ...movable,
      workspaceId: "ws-other",
      title: "After move",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    await flushMicrotasks();
    expect(harness.publishedCalls).toEqual([["ws-missing", MISSING_WS_AGENT_ID]]);

    // Disposing the subscription stops notifications on both live and stored paths.
    await harness.manager.createAgent(
      { provider: "codex", cwd: harness.cwd, title: "Before dispose" },
      POST_DISPOSE_AGENT_ID,
      { workspaceId: "ws-known" },
    );
    await flushMicrotasks();
    harness.dispose();

    await harness.manager.setTitle(POST_DISPOSE_AGENT_ID, "Live after dispose");
    await harness.manager.updateAgentMetadata(MISSING_WS_AGENT_ID, {
      title: "Stored after dispose",
    });
    await flushMicrotasks();

    expect((await harness.storage.get(POST_DISPOSE_AGENT_ID))?.title).toBe("Live after dispose");
    expect((await harness.storage.get(MISSING_WS_AGENT_ID))?.title).toBe("Stored after dispose");
    expect(harness.publishedCalls).toEqual([["ws-missing", MISSING_WS_AGENT_ID]]);
    expect(harness.errorCalls).toEqual([]);
  });

  it("reports publisher failures without breaking real storage writes or later events", async () => {
    let attempt = 0;
    const harness = await createStorageHarness({
      workspaces: [{ workspaceId: "ws-err" }],
      publish: () => {
        attempt += 1;
        if (attempt === 1) return false;
        if (attempt === 2) throw new Error("publisher exploded");
        return true;
      },
    });

    await harness.manager.createAgent(
      { provider: "codex", cwd: harness.cwd, title: "Start" },
      ERROR_AGENT_ID,
      { workspaceId: "ws-err" },
    );
    await flushMicrotasks();

    // 1) Live snapshot path: publisher returns false.
    await harness.manager.setTitle(ERROR_AGENT_ID, "First secret rename");
    await flushMicrotasks();
    expect((await harness.storage.get(ERROR_AGENT_ID))?.title).toBe("First secret rename");
    expect(harness.errorCalls).toEqual([[]]);

    // 2) Stored metadata path: publisher throws.
    await harness.manager.closeAgent(ERROR_AGENT_ID);
    await harness.manager.updateAgentMetadata(ERROR_AGENT_ID, { title: "Second secret rename" });
    await flushMicrotasks();
    expect((await harness.storage.get(ERROR_AGENT_ID))?.title).toBe("Second secret rename");
    expect(harness.errorCalls).toEqual([[], []]);

    // 3) Subsequent stored metadata rename recovers cleanly.
    await harness.manager.updateAgentMetadata(ERROR_AGENT_ID, { title: "Third secret rename" });
    await flushMicrotasks();
    expect((await harness.storage.get(ERROR_AGENT_ID))?.title).toBe("Third secret rename");
    expect(harness.publishedCalls).toEqual([
      ["ws-err", ERROR_AGENT_ID],
      ["ws-err", ERROR_AGENT_ID],
      ["ws-err", ERROR_AGENT_ID],
    ]);
    expect(harness.errorCalls).toEqual([[], []]);
    expect(JSON.stringify(harness.publishedCalls)).not.toContain("secret rename");
    expect(JSON.stringify(harness.errorCalls)).not.toContain("secret rename");
  });

  it("delivers live and stored renames across two in-process client sessions with one title event per committed change", async () => {
    const harness = await createStorageHarness({
      workspaces: [{ workspaceId: "ws-clients" }],
    });
    const clientA = harness.createInProcessClient("client-a");
    const clientB = harness.createInProcessClient("client-b");

    await harness.manager.createAgent(
      { provider: "codex", cwd: harness.cwd, title: "Initial shared title" },
      TWO_CLIENTS_AGENT_ID,
      { workspaceId: "ws-clients" },
    );
    await harness.manager.flush();

    await clientA.session.handleMessage({
      type: "fetch_agents_request",
      requestId: "sub-a",
      subscribe: { subscriptionId: "agents-sub-a" },
    });
    await clientB.session.handleMessage({
      type: "fetch_agents_request",
      requestId: "sub-b",
      subscribe: { subscriptionId: "agents-sub-b" },
    });
    await flushSessionUpdates([clientA.session, clientB.session]);

    expect(findByType(clientA.messages, "fetch_agents_response")?.payload.requestId).toBe("sub-a");
    expect(findByType(clientB.messages, "fetch_agents_response")?.payload.requestId).toBe("sub-b");

    clientA.messages.length = 0;
    clientB.messages.length = 0;
    expect(harness.publishedCalls).toEqual([]);

    // Live path: client A renames -> both clients observe agent_update, publisher emits exactly once.
    await clientA.session.handleMessage({
      type: "update_agent_request",
      requestId: "req-live-1",
      agentId: TWO_CLIENTS_AGENT_ID,
      name: "Live rename from client A",
    });
    await flushSessionUpdates([clientA.session, clientB.session]);

    expect(findByType(clientA.messages, "update_agent_response")?.payload).toEqual({
      requestId: "req-live-1",
      agentId: TWO_CLIENTS_AGENT_ID,
      accepted: true,
      error: null,
    });
    expect(agentUpsertTitles(clientA.messages, TWO_CLIENTS_AGENT_ID)).toEqual([
      "Live rename from client A",
    ]);
    expect(agentUpsertTitles(clientB.messages, TWO_CLIENTS_AGENT_ID)).toEqual([
      "Live rename from client A",
    ]);
    expect(harness.publishedCalls).toEqual([["ws-clients", TWO_CLIENTS_AGENT_ID]]);

    // Live no-ops from client B (padded identical name, labels-only, blank rejected) emit 0 title events.
    clientA.messages.length = 0;
    clientB.messages.length = 0;
    await clientB.session.handleMessage({
      type: "update_agent_request",
      requestId: "req-live-noop-same",
      agentId: TWO_CLIENTS_AGENT_ID,
      name: "  Live rename from client A  ",
    });
    await clientB.session.handleMessage({
      type: "update_agent_request",
      requestId: "req-live-noop-labels",
      agentId: TWO_CLIENTS_AGENT_ID,
      labels: { updatedBy: "client-b" },
    });
    await clientB.session.handleMessage({
      type: "update_agent_request",
      requestId: "req-live-noop-blank",
      agentId: TWO_CLIENTS_AGENT_ID,
      name: "   ",
    });
    await flushSessionUpdates([clientA.session, clientB.session]);

    expect(
      filterByType(clientB.messages, "update_agent_response").map((m) => ({
        requestId: m.payload.requestId,
        accepted: m.payload.accepted,
      })),
    ).toEqual([
      { requestId: "req-live-noop-same", accepted: true },
      { requestId: "req-live-noop-labels", accepted: true },
      { requestId: "req-live-noop-blank", accepted: false },
    ]);
    expect(harness.publishedCalls).toEqual([["ws-clients", TWO_CLIENTS_AGENT_ID]]);

    // Live SQLite abort via client A rejects request, emits no bogus update, and emits 0 title events.
    clientA.messages.length = 0;
    clientB.messages.length = 0;
    installAgentUpdateAbortTrigger(harness.database);
    await clientA.session.handleMessage({
      type: "update_agent_request",
      requestId: "req-live-abort",
      agentId: TWO_CLIENTS_AGENT_ID,
      name: "Aborted live via client A",
    });
    await flushSessionUpdates([clientA.session, clientB.session]);
    removeAgentUpdateAbortTrigger(harness.database);

    expect(findByType(clientA.messages, "update_agent_response")?.payload).toEqual({
      requestId: "req-live-abort",
      agentId: TWO_CLIENTS_AGENT_ID,
      accepted: false,
      error: SQLITE_ABORT_MESSAGE,
    });
    expect(agentUpsertTitles(clientA.messages, TWO_CLIENTS_AGENT_ID)).toEqual([]);
    expect(agentUpsertTitles(clientB.messages, TWO_CLIENTS_AGENT_ID)).toEqual([]);
    expect((await harness.storage.get(TWO_CLIENTS_AGENT_ID))?.title).toBe(
      "Live rename from client A",
    );
    expect(harness.publishedCalls).toEqual([["ws-clients", TWO_CLIENTS_AGENT_ID]]);

    // Stored path: close live agent so updates go through writeStoredMetadata -> storage.upsert.
    await harness.manager.closeAgent(TWO_CLIENTS_AGENT_ID);
    await harness.manager.flush();
    await flushSessionUpdates([clientA.session, clientB.session]);
    expect(harness.manager.getAgent(TWO_CLIENTS_AGENT_ID)).toBeNull();

    clientA.messages.length = 0;
    clientB.messages.length = 0;
    await clientB.session.handleMessage({
      type: "update_agent_request",
      requestId: "req-stored-1",
      agentId: TWO_CLIENTS_AGENT_ID,
      name: "Stored rename from client B",
    });
    await flushSessionUpdates([clientA.session, clientB.session]);

    expect(findByType(clientB.messages, "update_agent_response")?.payload).toEqual({
      requestId: "req-stored-1",
      agentId: TWO_CLIENTS_AGENT_ID,
      accepted: true,
      error: null,
    });
    expect(agentUpsertTitles(clientA.messages, TWO_CLIENTS_AGENT_ID)).toEqual([
      "Stored rename from client B",
    ]);
    expect(agentUpsertTitles(clientB.messages, TWO_CLIENTS_AGENT_ID)).toEqual([
      "Stored rename from client B",
    ]);
    expect(harness.publishedCalls).toEqual([
      ["ws-clients", TWO_CLIENTS_AGENT_ID],
      ["ws-clients", TWO_CLIENTS_AGENT_ID],
    ]);

    // Stored no-ops from client A emit 0 title events.
    await clientA.session.handleMessage({
      type: "update_agent_request",
      requestId: "req-stored-noop-same",
      agentId: TWO_CLIENTS_AGENT_ID,
      name: "Stored rename from client B",
    });
    await clientA.session.handleMessage({
      type: "update_agent_request",
      requestId: "req-stored-noop-labels",
      agentId: TWO_CLIENTS_AGENT_ID,
      labels: { stage: "closed" },
    });
    await flushSessionUpdates([clientA.session, clientB.session]);
    expect(harness.publishedCalls).toEqual([
      ["ws-clients", TWO_CLIENTS_AGENT_ID],
      ["ws-clients", TWO_CLIENTS_AGENT_ID],
    ]);

    // Stored SQLite abort via client B rejects request and emits 0 title events.
    clientA.messages.length = 0;
    clientB.messages.length = 0;
    installAgentUpdateAbortTrigger(harness.database);
    await clientB.session.handleMessage({
      type: "update_agent_request",
      requestId: "req-stored-abort",
      agentId: TWO_CLIENTS_AGENT_ID,
      name: "Aborted stored via client B",
    });
    await flushSessionUpdates([clientA.session, clientB.session]);
    removeAgentUpdateAbortTrigger(harness.database);

    expect(findByType(clientB.messages, "update_agent_response")?.payload).toEqual({
      requestId: "req-stored-abort",
      agentId: TWO_CLIENTS_AGENT_ID,
      accepted: false,
      error: SQLITE_ABORT_MESSAGE,
    });
    expect(agentUpsertTitles(clientA.messages, TWO_CLIENTS_AGENT_ID)).toEqual([]);
    expect(agentUpsertTitles(clientB.messages, TWO_CLIENTS_AGENT_ID)).toEqual([]);
    expect((await harness.storage.get(TWO_CLIENTS_AGENT_ID))?.title).toBe(
      "Stored rename from client B",
    );
    expect(harness.publishedCalls).toEqual([
      ["ws-clients", TWO_CLIENTS_AGENT_ID],
      ["ws-clients", TWO_CLIENTS_AGENT_ID],
    ]);

    // Recovery after abort: client A renames stored agent -> both clients see it, publisher emits once.
    clientA.messages.length = 0;
    clientB.messages.length = 0;
    await clientA.session.handleMessage({
      type: "update_agent_request",
      requestId: "req-stored-recover",
      agentId: TWO_CLIENTS_AGENT_ID,
      name: "Stored recovered via client A",
    });
    await flushSessionUpdates([clientA.session, clientB.session]);

    expect(agentUpsertTitles(clientA.messages, TWO_CLIENTS_AGENT_ID)).toEqual([
      "Stored recovered via client A",
    ]);
    expect(agentUpsertTitles(clientB.messages, TWO_CLIENTS_AGENT_ID)).toEqual([
      "Stored recovered via client A",
    ]);
    expect(harness.publishedCalls).toEqual([
      ["ws-clients", TWO_CLIENTS_AGENT_ID],
      ["ws-clients", TWO_CLIENTS_AGENT_ID],
      ["ws-clients", TWO_CLIENTS_AGENT_ID],
    ]);
    expect(harness.errorCalls).toEqual([]);
  });
});

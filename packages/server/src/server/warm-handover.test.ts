import { describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import pino from "pino";
import { createTempDir } from "../test-utils/temp-dir.js";
import { openDaemonDatabase } from "./database/internal/daemon-database.js";
import {
  AgentStorage,
  agentStorageSchema,
  parseStoredAgentRecord,
} from "./agent/agent-storage.js";
import { createRestartRecovery } from "./agent/restart-recovery/index.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "./sqlite-workspace-registry.js";
import { acquirePidLock, getPidLockInfo, releasePidLock, takeoverPidLock } from "./pid-lock.js";
import { ServerInfoStatusPayloadSchema } from "@getpaseo/protocol/messages";
import { createPaseoDaemon, type PaseoDaemonConfig } from "./bootstrap.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";

const silentLogger = pino({ level: "silent" });

describe("warm handover primitives", () => {
  it("opens an already-WAL database concurrently and reloads WAL writes made during warm-up", async () => {
    const dir = await createTempDir("paseo-warm-wal-");
    const dbPath = path.join(dir, "paseo.db");
    const modules = [agentStorageSchema, workspaceRegistrySchema];
    const oldDb = openDaemonDatabase({ path: dbPath, modules, logger: silentLogger });
    const newDb = openDaemonDatabase({ path: dbPath, modules, logger: silentLogger });

    try {
      const oldWorkspaces = new SqliteWorkspaceRegistry({
        database: oldDb,
        paseoHome: dir,
        logger: silentLogger,
      });
      const newWorkspaces = new SqliteWorkspaceRegistry({
        database: newDb,
        paseoHome: dir,
        logger: silentLogger,
      });
      await oldWorkspaces.initialize();
      await newWorkspaces.initialize();

      const oldAgents = new AgentStorage(path.join(dir, "agents"), silentLogger, {
        database: oldDb,
      });
      const newAgents = new AgentStorage(path.join(dir, "agents"), silentLogger, {
        database: newDb,
      });
      await oldAgents.initialize();
      await newAgents.initialize();

      // Simulate concurrent writes by the live old daemon during Phase 1 warm-up.
      const now = new Date().toISOString();
      await oldWorkspaces.upsert({
        workspaceId: "ws_handover_1",
        projectId: "proj_handover_1",
        kind: "directory",
        displayName: "Handover Workspace",
        cwd: dir,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      });
      await oldAgents.upsert({
        id: "ag_handover_1",
        provider: "claude",
        cwd: dir,
        workspaceId: "ws_handover_1",
        title: "Written during warm-up",
        createdAt: new Date(now),
        updatedAt: new Date(now),
        status: "idle",
        lastActivityAt: new Date(now),
      });
      await oldAgents.flush();
      oldDb.flush();

      // Before activation reload, new standby cache does not yet see the concurrent write.
      expect((await newWorkspaces.listActive()).map((w) => w.workspaceId)).not.toContain(
        "ws_handover_1",
      );
      expect((await newAgents.listActive()).map((a) => a.id)).not.toContain("ag_handover_1");

      // Activation refreshes active caches from SQLite WAL.
      await newWorkspaces.reloadActiveFromDatabase();
      await newAgents.reloadActiveFromDatabase();

      expect((await newWorkspaces.listActive()).map((w) => w.workspaceId)).toContain(
        "ws_handover_1",
      );
      expect((await newAgents.listActive()).map((a) => a.id)).toContain("ag_handover_1");
    } finally {
      newDb.close();
      oldDb.close();
    }
  });

  it("atomically hands over paseo.pid without letting the old owner remove the new lock", async () => {
    const dir = await createTempDir("paseo-warm-pid-");
    await acquirePidLock(dir, "127.0.0.1:6767", { ownerPid: 11111 });
    const before = await getPidLockInfo(dir);
    expect(before?.pid).toBe(11111);

    await takeoverPidLock(
      dir,
      {
        listen: "127.0.0.1:6767",
        serverId: "srv_test",
        ownerEndpoint: "/tmp/owner-test.sock",
      },
      { ownerPid: 22222 },
    );

    // Old daemon releasing its lock after handover must leave the new owner intact.
    await releasePidLock(dir, { ownerPid: 11111 });

    const after = await getPidLockInfo(dir);
    expect(after?.pid).toBe(22222);
    expect(after?.serverId).toBe("srv_test");
    expect(after?.ownerEndpoint).toBe("/tmp/owner-test.sock");
  });

  it("advertises warmHandover in server_info features for client feature detection", () => {
    const parsed = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv_1",
      hostname: "host-1",
      version: "1.0.0",
      features: { warmHandover: true },
    });
    expect(parsed.features?.warmHandover).toBe(true);

    const stock = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv_stock",
      hostname: "host-stock",
      version: "0.23.0",
      features: {},
    });
    expect(stock.features?.warmHandover).toBeUndefined();
  });

  it("rebuilds restart-recovery pending set cleanly after post-flush cache reload without keeping stale pre-flush candidates", async () => {
    const dir = await createTempDir("paseo-warm-recovery-rebuild-");
    const dbPath = path.join(dir, "paseo.db");
    const modules = [agentStorageSchema];
    const oldDb = openDaemonDatabase({ path: dbPath, modules, logger: silentLogger });
    const standbyDb = openDaemonDatabase({ path: dbPath, modules, logger: silentLogger });

    try {
      const oldAgents = new AgentStorage(path.join(dir, "agents"), silentLogger, {
        database: oldDb,
      });
      const standbyAgents = new AgentStorage(path.join(dir, "agents"), silentLogger, {
        database: standbyDb,
      });
      await oldAgents.initialize();
      await standbyAgents.initialize();

      const now = new Date().toISOString();
      await oldAgents.upsert(
        parseStoredAgentRecord({
          id: "ag_stale_finished",
          provider: "codex",
          cwd: dir,
          lastStatus: "running",
          createdAt: now,
          updatedAt: now,
        }),
      );
      await oldAgents.flush();
      oldDb.flush();

      // Simulate old daemon finishing ag_stale_finished and starting ag_post_flush during warm-up.
      await oldAgents.upsert(
        parseStoredAgentRecord({
          id: "ag_stale_finished",
          provider: "codex",
          cwd: dir,
          lastStatus: "idle",
          resumeOnStartup: false,
          createdAt: now,
          updatedAt: now,
        }),
      );
      await oldAgents.upsert(
        parseStoredAgentRecord({
          id: "ag_post_flush",
          provider: "codex",
          cwd: dir,
          lastStatus: "running",
          createdAt: now,
          updatedAt: now,
        }),
      );
      await oldAgents.flush();
      oldDb.flush();

      const dispatched: string[] = [];
      const recovery = createRestartRecovery({
        storage: standbyAgents,
        settings: () => ({ enabled: true, prompt: "Resume working." }),
        eligible: async () => true,
        dispatch: async (agentId) => {
          dispatched.push(agentId);
        },
        report: () => {},
      });

      // Reload caches first, then prepareStartup strictly after reload.
      await standbyAgents.reloadActiveFromDatabase();
      await recovery.prepareStartup();

      expect(recovery.hasPending("ag_stale_finished")).toBe(false);
      expect(recovery.hasPending("ag_post_flush")).toBe(true);

      recovery.resumePending();
      const signal = new AbortController().signal;
      await recovery.waitForResume("ag_post_flush", signal);
      expect(dispatched).toEqual(["ag_post_flush"]);
    } finally {
      standbyDb.close();
      oldDb.close();
    }
  });

  it("freezes all standby storage and recovery side effects before activation and rebuilds recovery post-flush with monotonic handoverEpoch", async () => {
    const paseoHome = await createTempDir("paseo-warm-standby-freeze-");
    const dbPath = path.join(paseoHome, "paseo.db");
    const now = new Date().toISOString();

    // Seed an active database as if an old live daemon is currently running an agent.
    const liveDb = openDaemonDatabase({
      path: dbPath,
      modules: [agentStorageSchema, workspaceRegistrySchema],
      logger: silentLogger,
    });
    const liveAgents = new AgentStorage(path.join(paseoHome, "agents"), silentLogger, {
      database: liveDb,
    });
    await liveAgents.initialize();
    await liveAgents.upsert(
      parseStoredAgentRecord({
        id: "ag_live_finishes_during_warmup",
        provider: "claude",
        cwd: paseoHome,
        lastStatus: "running",
        resumeOnStartup: false,
        createdAt: now,
        updatedAt: now,
      }),
    );
    await liveAgents.flush();
    liveDb.flush();

    const standby = await createPaseoDaemon(
      {
        listen: "127.0.0.1:0",
        paseoHome,
        corsAllowedOrigins: [],
        hostnames: true,
        mcpEnabled: false,
        mcpDebug: false,
        agentClients: createTestAgentClients(),
        agentStoragePath: path.join(paseoHome, "agents"),
        relayEnabled: false,
        resumeOnStartup: true,
        appBaseUrl: "https://app.paseo.sh",
        warmStandby: true,
        handoverToken: "test-handover-token",
      } as PaseoDaemonConfig,
      silentLogger,
      {
        builtinPlugins: new BuiltinPluginLoader(undefined, []),
        lazyTerminalWorker: true,
      },
    );

    try {
      await standby.start();
      expect(standby.isStandby()).toBe(true);
      expect(standby.getWarmStatus()).toMatchObject({
        ready: true,
        standby: true,
        activated: false,
        quiesced: false,
      });

      // Verify standby made ZERO writes to agent storage before activation:
      // ag_live_finishes_during_warmup MUST remain lastStatus="running", resumeOnStartup=false.
      await liveAgents.reloadActiveFromDatabase();
      const untouched = await liveAgents.get("ag_live_finishes_during_warmup");
      expect(untouched?.lastStatus).toBe("running");
      expect(untouched?.resumeOnStartup).toBe(false);

      // Simulate the old live daemon finishing the first agent and starting a new one during warm-up,
      // then flushing to SQLite WAL right before handover cutover.
      await liveAgents.upsert(
        parseStoredAgentRecord({
          id: "ag_live_finishes_during_warmup",
          provider: "claude",
          cwd: paseoHome,
          lastStatus: "idle",
          resumeOnStartup: false,
          createdAt: now,
          updatedAt: now,
        }),
      );
      await liveAgents.upsert(
        parseStoredAgentRecord({
          id: "ag_started_during_warmup",
          provider: "claude",
          cwd: paseoHome,
          lastStatus: "running",
          resumeOnStartup: false,
          createdAt: now,
          updatedAt: now,
        }),
      );
      await liveAgents.flush();
      liveDb.flush();

      // If a durable handover-commit.json exists on disk and was aborted or belongs to another
      // candidate, standby refuses activation (409 conflict) and remains frozen in standby.
      await writeFile(
        path.join(paseoHome, "handover-commit.json"),
        JSON.stringify({
          protocol: 1,
          casVersion: 1,
          status: "aborted",
          handoverEpoch: 5,
          candidateId: "cand-epoch-5",
          predecessorCasVersion: 0,
          ownerPid: process.pid,
        }),
      );
      await expect(
        standby.activate({
          handoverEpoch: 5,
          candidateId: "cand-epoch-5",
          predecessorCasVersion: 0,
        }),
      ).rejects.toThrow(/aborted/i);
      expect(standby.isStandby()).toBe(true);

      // A different committed owner blocks activation on the same epoch.
      await writeFile(
        path.join(paseoHome, "handover-commit.json"),
        JSON.stringify({
          protocol: 1,
          casVersion: 2,
          status: "committed",
          handoverEpoch: 5,
          candidateId: "cand-winner-B",
          predecessorCasVersion: 1,
          ownerPid: process.pid,
        }),
      );
      await expect(
        standby.activate({
          handoverEpoch: 5,
          candidateId: "cand-epoch-5",
          predecessorCasVersion: 1,
        }),
      ).rejects.toThrow(/does not match activation tuple/);
      expect(standby.isStandby()).toBe(true);

      // Write matching durable committed receipt for cand-epoch-5 and activate cleanly.
      await writeFile(
        path.join(paseoHome, "handover-commit.json"),
        JSON.stringify({
          protocol: 1,
          casVersion: 3,
          status: "committed",
          handoverEpoch: 5,
          candidateId: "cand-epoch-5",
          predecessorCasVersion: 2,
          ownerPid: process.pid,
        }),
      );

      // Activate with fenced (handoverEpoch=5, candidateId="cand-epoch-5", predecessorCasVersion=2).
      const activated = await standby.activate({
        handoverEpoch: 5,
        candidateId: "cand-epoch-5",
        predecessorCasVersion: 2,
      });
      expect(activated.activated).toBe(true);
      expect(activated.handoverEpoch).toBe(5);
      expect(activated.candidateId).toBe("cand-epoch-5");
      expect(activated.casVersion).toBe(3);
      expect(standby.isStandby()).toBe(false);
      expect(standby.getWarmStatus()).toMatchObject({
        standby: false,
        activated: true,
        handoverEpoch: 5,
        candidateId: "cand-epoch-5",
      });

      // Stale epoch or conflicting candidateId at same epoch is rejected monotonically.
      await expect(
        standby.activate({ handoverEpoch: 4, candidateId: "cand-stale", predecessorCasVersion: 2 }),
      ).rejects.toThrow(/does not match activation tuple/);
      await expect(
        standby.activate({ handoverEpoch: 5, candidateId: "cand-other", predecessorCasVersion: 2 }),
      ).rejects.toThrow(/does not match activation tuple/);

      // Post-activation storage must reflect post-flush state:
      // - ag_live_finishes_during_warmup stayed idle and was NOT repaired/queued as stale running
      // - ag_started_during_warmup was reloaded from WAL and processed by prepareStartup()
      const finishedRec = await standby.agentStorage.get("ag_live_finishes_during_warmup");
      expect(finishedRec?.lastStatus).toBe("idle");
      expect(finishedRec?.resumeOnStartup).toBe(false);

      const postFlushRec = await standby.agentStorage.get("ag_started_during_warmup");
      expect(postFlushRec).not.toBeNull();
      expect(postFlushRec?.lastStatus).toBe("closed");
    } finally {
      await standby.stop();
      liveDb.close();
    }
  });

  it("leaves shared agent storage completely untouched when an unactivated standby aborts and stops", async () => {
    const paseoHome = await createTempDir("paseo-warm-standby-abort-");
    const dbPath = path.join(paseoHome, "paseo.db");
    const now = new Date().toISOString();

    const liveDb = openDaemonDatabase({
      path: dbPath,
      modules: [agentStorageSchema, workspaceRegistrySchema],
      logger: silentLogger,
    });
    const liveAgents = new AgentStorage(path.join(paseoHome, "agents"), silentLogger, {
      database: liveDb,
    });
    await liveAgents.initialize();
    await liveAgents.upsert(
      parseStoredAgentRecord({
        id: "ag_live_untouched",
        provider: "claude",
        cwd: paseoHome,
        lastStatus: "running",
        resumeOnStartup: false,
        createdAt: now,
        updatedAt: now,
      }),
    );
    await liveAgents.flush();
    liveDb.flush();

    const standby = await createPaseoDaemon(
      {
        listen: "127.0.0.1:0",
        paseoHome,
        corsAllowedOrigins: [],
        hostnames: true,
        mcpEnabled: false,
        mcpDebug: false,
        agentClients: createTestAgentClients(),
        agentStoragePath: path.join(paseoHome, "agents"),
        relayEnabled: false,
        resumeOnStartup: true,
        appBaseUrl: "https://app.paseo.sh",
        warmStandby: true,
        handoverToken: "test-handover-token",
      } as PaseoDaemonConfig,
      silentLogger,
      {
        builtinPlugins: new BuiltinPluginLoader(undefined, []),
        lazyTerminalWorker: true,
      },
    );

    try {
      await standby.start();
      expect(standby.isStandby()).toBe(true);
      await standby.stop();

      await liveAgents.reloadActiveFromDatabase();
      const record = await liveAgents.get("ag_live_untouched");
      expect(record?.lastStatus).toBe("running");
      expect(record?.resumeOnStartup).toBe(false);
    } finally {
      liveDb.close();
    }
  });
});

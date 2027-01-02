import { describe, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  SessionAuthorization,
  OWNER_PERMISSIONS,
} from "../../authorization/index.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import { parseStoredAgentRecord } from "../agent-storage.js";
import { withHomeAgentStorage } from "../../test-utils/agent-storage.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";

function inbound(type: SessionInboundMessage["type"]): SessionInboundMessage {
  return { type } as SessionInboundMessage;
}

function outbound(type: SessionOutboundMessage["type"]): SessionOutboundMessage {
  return { type } as SessionOutboundMessage;
}

describe("interrupted sessions RPC permissions and daemon flow", () => {
  test("enforces read permission for listInterrupted and write permission for resolveInterrupted", () => {
    const readOnly = new SessionAuthorization(["workspace.read"]);
    const writeOnly = new SessionAuthorization(["workspace.write"]);
    const daemonReadOnly = new SessionAuthorization(["daemon.read"]);
    const owner = new SessionAuthorization(OWNER_PERMISSIONS);

    expect(readOnly.allowsInbound(inbound("agents.listInterrupted"))).toBe(true);
    expect(readOnly.allowsOutbound(outbound("agents.listInterrupted.response"))).toBe(true);
    expect(readOnly.allowsOutbound(outbound("agents.interrupted.changed"))).toBe(true);
    expect(readOnly.allowsInbound(inbound("agents.resolveInterrupted"))).toBe(false);

    expect(writeOnly.allowsInbound(inbound("agents.resolveInterrupted"))).toBe(true);
    expect(writeOnly.allowsOutbound(outbound("agents.resolveInterrupted.response"))).toBe(true);
    expect(writeOnly.allowsInbound(inbound("agents.listInterrupted"))).toBe(false);

    expect(daemonReadOnly.allowsInbound(inbound("agents.listInterrupted"))).toBe(false);
    expect(daemonReadOnly.allowsInbound(inbound("agents.resolveInterrupted"))).toBe(false);

    expect(owner.allowsInbound(inbound("agents.listInterrupted"))).toBe(true);
    expect(owner.allowsInbound(inbound("agents.resolveInterrupted"))).toBe(true);
  });

  test(
    "lists interrupted sessions headlessly, resolves across connected windows, and downgrades resumeOnStartup for stock clients",
    async () => {
      const root = await mkdtemp(path.join(tmpdir(), "paseo-interrupted-rpc-"));
      const paseoHome = path.join(root, ".paseo");
      const now = new Date().toISOString();
      await withHomeAgentStorage(paseoHome, async (storage) => {
        await storage.upsert(
          parseStoredAgentRecord({
            id: "interrupted-1",
            title: "Build migration",
            provider: "codex",
            cwd: root,
            lastStatus: "running",
            createdAt: now,
            updatedAt: now,
          }),
        );
        await storage.upsert(
          parseStoredAgentRecord({
            id: "interrupted-2",
            title: "Check logs",
            provider: "codex",
            cwd: root,
            lastStatus: "running",
            createdAt: now,
            updatedAt: now,
          }),
        );
        await storage.upsert(
          parseStoredAgentRecord({
            id: "clean-idle",
            title: "Idle session",
            provider: "codex",
            cwd: root,
            lastStatus: "idle",
            createdAt: now,
            updatedAt: now,
          }),
        );
      });

      const handle = await createTestPaseoDaemon({
        paseoHomeRoot: root,
        resumeOnStartup: "prompt",
        agentClients: createTestAgentClients(),
      });
      const clientA = new DaemonClient({
        url: `ws://127.0.0.1:${handle.port}/ws`,
        clientId: "clsk_interrupted_a",
      });
      const clientB = new DaemonClient({
        url: `ws://127.0.0.1:${handle.port}/ws`,
        clientId: "clsk_interrupted_b",
      });
      const legacyClient = new DaemonClient({
        url: `ws://127.0.0.1:${handle.port}/ws`,
        clientId: "clsk_interrupted_legacy",
        capabilities: { [CLIENT_CAPS.resumeOnStartupModes]: false as unknown as true },
      });

      try {
        await Promise.all([clientA.connect(), clientB.connect(), legacyClient.connect()]);
        expect(clientA.getLastServerInfoMessage()?.features?.interruptedSessions).toBe(true);

        // Capable client sees string mode "prompt"; legacy/stock client sees boolean false.
        const cfgCapable = await clientA.getDaemonConfig();
        expect(cfgCapable.config.resumeOnStartup).toBe("prompt");
        const cfgLegacy = await legacyClient.getDaemonConfig();
        expect(cfgLegacy.config.resumeOnStartup).toBe(false);

        // Patching legacy boolean true normalizes to "auto" for capable clients and true for stock clients.
        await clientA.patchDaemonConfig({ resumeOnStartup: true });
        expect((await clientA.getDaemonConfig()).config.resumeOnStartup).toBe("auto");
        expect((await legacyClient.getDaemonConfig()).config.resumeOnStartup).toBe(true);
        await clientA.patchDaemonConfig({ resumeOnStartup: "prompt" });
        expect((await clientA.getDaemonConfig()).config.resumeOnStartup).toBe("prompt");

        // Headless list returns both interrupted agents and excludes clean idle agent.
        const listed = await clientA.listInterruptedAgents();
        expect(listed.batchId).toBeTruthy();
        expect(listed.sessions.map((s) => s.agentId).sort()).toEqual([
          "interrupted-1",
          "interrupted-2",
        ]);

        // Subscribe clientB to push notifications and dismiss all from clientA.
        const updates: Array<{ batchId: string | null; count: number }> = [];
        const sub = clientB.observeEvents(["agents.interrupted.changed"]);
        const off = sub.subscribe({
          snapshot: () => {},
          update: (message) => {
            if (message.type === "agents.interrupted.changed") {
              updates.push({
                batchId: message.payload.batchId,
                count: message.payload.sessions.length,
              });
            }
          },
        });
        try {
          await sub.ready;
          const resolved = await clientA.resolveInterruptedAgents({
            batchId: listed.batchId,
            dismissAll: true,
          });
          expect(resolved.dismissedIds.sort()).toEqual(["interrupted-1", "interrupted-2"]);
          expect(resolved.sessions).toEqual([]);
          expect(resolved.batchId).toBeNull();

          await expect
            .poll(() => updates.some((entry) => entry.batchId === null && entry.count === 0), {
              timeout: 5_000,
            })
            .toBe(true);
        } finally {
          off();
          await sub.release();
        }

        const afterDismiss = await clientA.listInterruptedAgents();
        expect(afterDismiss.sessions).toEqual([]);
        expect(afterDismiss.batchId).toBeNull();
      } finally {
        await Promise.allSettled([clientA.close(), clientB.close(), legacyClient.close()]);
        await handle.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

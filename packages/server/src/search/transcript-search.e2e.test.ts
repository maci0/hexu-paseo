import { expect, test } from "vitest";
import { DaemonClient } from "../server/test-utils/daemon-client.js";
import { createTestAgentClients } from "../server/test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../server/test-utils/paseo-daemon.js";

test("searches real daemon transcripts through the advertised RPC and preserves timeline reads", async () => {
  const agentClients = createTestAgentClients();
  const [provider] = Object.keys(agentClients);
  const daemon = await createTestPaseoDaemon({ agentClients });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.1.82",
  });
  try {
    await client.connect();
    expect(client.hostFeatures()?.search?.transcripts).toBe(true);
    const agent = await client.createAgent({
      provider,
      cwd: daemon.workDir,
      title: "Orchard notes",
    });
    await daemon.daemon.agentManager.appendTimelineItem(agent.id, {
      type: "assistant_message",
      text: "Review the Orchard timeline",
    });

    const first = await client.searchTranscripts({ query: "orchard", limit: 1 });
    expect(first.hits).toEqual([
      {
        agentId: agent.id,
        kind: "title",
        title: "Orchard notes",
        snippet: "Orchard notes",
        anchor: null,
      },
    ]);
    expect(first.nextCursor).not.toBeNull();
    const second = await client.searchTranscripts({ query: "orchard", cursor: first.nextCursor! });
    expect(second.nextCursor).toBeNull();
    expect(second.hits).toEqual([
      expect.objectContaining({
        agentId: agent.id,
        kind: "assistant_message",
        anchor: expect.objectContaining({ epoch: expect.any(String), seq: expect.any(Number) }),
      }),
    ]);
    await expect(client.fetchAgentTimeline(agent.id)).resolves.toBeDefined();
  } finally {
    await client.close();
    await daemon.close();
  }
});

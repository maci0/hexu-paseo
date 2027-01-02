import { describe, expect, it, onTestFinished } from "vitest";
import { agentStorageSchema } from "../server/agent/agent-storage-table.js";
import { createStoredAgentTimeline, timelineSchema } from "../server/agent/timeline/index.js";
import { openDaemonDatabase, type DaemonDatabase } from "../server/database/index.js";
import { nextTestDatabasePath } from "../server/test-utils/test-database-path.js";
import { createTestLogger } from "../test-utils/test-logger.js";
import { TranscriptIndex } from "./transcript-index.js";

function addAgent(database: DaemonDatabase, id: string, title: string, internal = 0) {
  database.write((sql) =>
    sql.run(
      "INSERT INTO agents(id, provider, cwd, title, internal, last_status, created_at, updated_at, record_json) " +
        "VALUES (?, 'fixture', '/repo', ?, ?, 'idle', '', '', '{}')",
      id,
      title,
      internal,
    ),
  );
}

function fixture() {
  const logger = createTestLogger();
  const path = nextTestDatabasePath();
  const openDatabase = () =>
    openDaemonDatabase({ path, logger, modules: [agentStorageSchema, timelineSchema] });
  const database = openDatabase();
  const timeline = createStoredAgentTimeline(database);
  const index = TranscriptIndex.open(database, logger)!;
  onTestFinished(async () => {
    await timeline.close();
    database.close();
  });
  return { database, timeline, index, openDatabase, logger };
}

describe("transcript index", () => {
  it("backfills every hit kind and returns stable anchors across pages", async () => {
    const { database, timeline, index } = fixture();
    addAgent(database, "visible", "Project dahlia");
    addAgent(database, "hidden", "dahlia elsewhere");
    addAgent(database, "internal", "dahlia internal", 1);
    const scope = { agentId: "visible" };
    await timeline.open(scope);
    await timeline.append(scope, [
      {
        item: { type: "turn_started", provider: "fixture", turnId: "turn-dahlia" },
        turnId: "turn-dahlia",
      },
      { item: { type: "user_message", text: "Find Dahlia" }, turnId: "turn-dahlia" },
      { item: { type: "assistant_message", text: "Dahlia response" }, turnId: "turn-dahlia" },
      { item: { type: "reasoning", text: "Dahlia notes" }, turnId: "turn-dahlia" },
      {
        item: {
          type: "tool_call",
          callId: "call",
          name: "Find",
          detail: { type: "plain_text", text: "dahlia data" },
          status: "running",
          error: null,
        },
        turnId: "turn-dahlia",
      },
    ]);

    const request = {
      type: "search.transcripts.query.request",
      requestId: "request",
      query: "DAHLIA",
      limit: 2,
    } as const;
    const allows = (id: string) => id !== "hidden";
    const first = await index.query(request, allows);
    const second = await index.query({ ...request, cursor: first.nextCursor! }, allows);
    const third = await index.query({ ...request, cursor: second.nextCursor! }, allows);
    const hits = [...first.hits, ...second.hits, ...third.hits];
    expect(hits.map((hit) => hit.kind)).toEqual([
      "title",
      "turn",
      "user_message",
      "assistant_message",
      "reasoning",
      "tool_call",
    ]);
    expect(hits.every((hit) => hit.agentId === "visible")).toBe(true);
    expect(hits[0]?.anchor).toBeNull();
    expect(hits[3]?.snippet).toBe("Dahlia response");
    expect(hits.slice(1).map((hit) => hit.anchor?.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(hits[1]?.anchor).toMatchObject({ turnId: "turn-dahlia", subagentId: null });
    expect(hits[5]?.callId).toBe("call");
    expect(third.nextCursor).toBeNull();
  });

  it("tracks streamed changes, renames, retirement and deletion and rebuilds after reopen", async () => {
    const { database, timeline, index, logger, openDatabase } = fixture();
    addAgent(database, "agent", '東京 "branch"');
    const scope = { agentId: "agent" };
    await timeline.open(scope);
    const search = (query: string, source = index) =>
      source.query(
        { type: "search.transcripts.query.request", requestId: "request", query },
        () => true,
      );
    expect((await search("東京")).hits).toHaveLength(1);
    expect((await search('"branch"')).hits).toHaveLength(1);
    expect((await search('" OR *')).hits).toEqual([]);

    await timeline.ingest(scope, {
      item: { type: "assistant_message", text: "alpha" },
      turnId: "turn",
    });
    expect((await search("alpha")).hits).toHaveLength(1);
    await timeline.ingest(scope, {
      item: { type: "assistant_message", text: "beta" },
      turnId: "turn",
    });
    expect((await search("alphabeta")).hits).toHaveLength(1);

    database.write((sql) => {
      sql.run("UPDATE agents SET title = ? WHERE id = ?", "renamed", "agent");
      sql.run("UPDATE timeline_rows SET retired_by = 3 WHERE item_type = 'assistant_message'");
    });
    expect((await search("東京")).hits).toEqual([]);
    expect((await search("alpha")).hits).toEqual([]);
    const reopenedDatabase = openDatabase();
    try {
      const reopened = TranscriptIndex.open(reopenedDatabase, logger)!;
      expect((await search("renamed", reopened)).hits).toHaveLength(1);
    } finally {
      reopenedDatabase.close();
    }

    database.write((sql) => sql.run("DELETE FROM agents WHERE id = ?", "agent"));
    expect((await search("renamed")).hits).toEqual([]);
  });
});

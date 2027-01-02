import { describe, expect, it, onTestFinished } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { nextTestDatabasePath } from "../../test-utils/test-database-path.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import { limitAgentTimelineItemContent } from "../agent-timeline-content.js";
import { openDaemonDatabase, type ReadSql } from "../../database/index.js";
import type { AgentTimelineBackend } from "./internal/backend.js";
import { MemoryTimelineBackend } from "./internal/memory-backend.js";
import { searchTimeline, TIMELINE_SEARCH_PAGE_SIZE } from "./internal/search.js";
import { SqliteTimelineBackend, timelineSchema } from "./internal/sqlite-backend.js";
import { AgentTimeline, type TimelineEntry, type TimelineScope } from "./index.js";
import { DeferredTimelineBackend, openTestTimelineDatabase } from "./testing.js";

const scope: TimelineScope = { agentId: "search" };

/**
 * What a search returned before it read pages: every active projected row anchored after the
 * cursor, bounded as a walk bounds it, matched one at a time.
 */
async function walkSearch(memory: MemoryTimelineBackend, query: string, cursor = 0) {
  const locations: Array<{ seq: number; role: "user" | "assistant"; count: number }> = [];
  for (const row of memory.readRows(scope)) {
    if (row.seqStart <= cursor) continue;
    const item = limitAgentTimelineItemContent(row.item);
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const single = { seqStart: row.seqStart, seqEnd: row.seqEnd, item };
    const [match] = (await searchTimeline({ query, batches: oneBatch(single) })).locations;
    if (!match) continue;
    if (locations.length === TIMELINE_SEARCH_PAGE_SIZE) {
      return { locations, nextCursor: locations.at(-1)!.seq };
    }
    locations.push(match);
  }
  return { locations, nextCursor: null };
}

async function* oneBatch<T>(row: T) {
  yield [row];
}

function seededRandom(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x1_0000_0000) * bound);
  };
}

const FRAGMENTS = [
  "alpha",
  "Beta",
  "GAMMA ray",
  "kelvin",
  "\u212Aelvin",
  "straße",
  "STRASSE",
  "İstanbul",
  "ſhort",
  "a.b",
  "&amp; co",
  "&lt;tag&gt;",
  "&amp;quot;",
  "non&nbsp;breaking",
  "it&#39;s",
  "**bold**",
  "he**l**lo",
  "`inline code`",
  "[link text](http://hidden.example)",
  "car\rriage",
  "line\r\nfeed",
  "🧪 flask",
  "x",
  "ab",
  "abc",
  "needle123",
  "<!-- comment -->",
  "> quoted alpha",
  "# heading beta",
  "- item gamma",
  "```\nfenced alpha\n```",
  "",
];

const QUERIES = [
  ...FRAGMENTS.filter((fragment) => fragment.trim()),
  "ALPHA",
  "alpha beta",
  "ray kelvin",
  "a",
  "al",
  "lph",
  "amp",
  "quot",
  "hello",
  "bold",
  "hidden",
  "carriage",
  "flask",
  "zebraword",
  "splitneedle",
  "ebraw",
  "absentword",
  "filler",
  "truncated",
  "kib",
  "tailneedle",
  "  spaced  ",
  "   ",
  "\ud83e",
];

function createBackends() {
  const statements: string[] = [];
  const database = openTestTimelineDatabase(":memory:");
  const count =
    (sql: ReadSql, method: "get" | "all" | "iterate") =>
    (query: string, ...params: never[]) => {
      statements.push(query);
      return (sql[method] as (query: string, ...params: never[]) => never)(query, ...params);
    };
  const sqlite = new SqliteTimelineBackend({
    write: (fn) => database.write(fn),
    read: (fn) =>
      database.read((sql) =>
        fn({ get: count(sql, "get"), all: count(sql, "all"), iterate: count(sql, "iterate") }),
      ),
    close: () => database.close(),
  });
  const memory = new MemoryTimelineBackend();
  const masks = () =>
    database.read(
      (sql) => sql.get<{ n: number }>("SELECT count(*) AS n FROM timeline_search_pages")!.n,
    );
  return { sqlite, memory, statements, masks };
}

/** Streamed and merged replies, hidden items, rewinds, and enough rows to index pages. */
function writer(backends: AgentTimelineBackend[], seed: number) {
  const random = seededRandom(seed);
  let step = 0;
  const text = () =>
    Array.from({ length: 1 + random(4) }, () => FRAGMENTS[random(FRAGMENTS.length)]).join(
      [" ", "\n", "\n\n", "  \t"][random(4)],
    );
  const entry = (item: AgentTimelineItem): TimelineEntry => ({
    item,
    timestamp: "2026-11-25T10:00:00.000Z",
    turnId: String(step),
  });
  function group(): TimelineEntry[] {
    step++;
    const id = `m-${step}`;
    const reply = (chunk: string) =>
      entry({ type: "assistant_message", text: chunk, messageId: id });
    const roll = random(12);
    if (roll === 0) return [entry({ type: "user_message", text: text(), messageId: id })];
    if (roll === 1) return [reply(text()), reply(text()), reply(text())];
    if (roll === 2) return [reply("split"), reply("nee"), reply("dle and \ud83e"), reply("\uddea")];
    if (roll === 3) {
      const interrupt = entry({
        type: "plugin",
        id,
        pluginId: "test",
        kind: "state",
        version: 1,
        data: { text: "alpha" },
      });
      return [reply("alpha split"), interrupt, reply("needle"), reply(text())];
    }
    if (roll === 4) return [entry({ type: "reasoning", text: text() })];
    if (roll === 5) {
      const call = (status: "running" | "completed") =>
        entry({
          type: "tool_call",
          callId: `c-${step >> 3}`,
          name: "shell",
          status,
          error: null,
          detail: { type: "plain_text", label: "alpha beta zebraword" },
        });
      return [call("running"), call("completed")];
    }
    if (step % 400 === 7) {
      return [entry({ type: "user_message", text: "Zebraword &amp; more", messageId: id })];
    }
    return [entry({ type: "user_message", text: `filler ${step}`, messageId: id })];
  }
  return {
    append(groups: number) {
      const entries = Array.from({ length: groups }, group).flat();
      for (const backend of backends) void backend.append(scope, entries);
    },
    rewind(rows: number) {
      const memory = backends.find((backend) => backend instanceof MemoryTimelineBackend)!;
      const prompts = memory.promptRows(scope);
      const retireFromSeq = prompts[prompts.length - rows]!.seqStart;
      for (const backend of backends) {
        void backend.retire(scope, { retireFromSeq, selectChildren: () => [] });
      }
    },
  };
}

async function expectSameSearches(
  timeline: AgentTimeline,
  memory: MemoryTimelineBackend,
  queries: readonly string[],
  cursors: readonly number[] = [],
) {
  for (const query of queries) {
    let cursor: number | null | undefined;
    do {
      const expected = await walkSearch(memory, query, cursor ?? 0);
      const { locations, nextCursor } = await timeline.search(scope, {
        query,
        cursor: cursor ?? undefined,
      });
      expect({ query, cursor, locations, nextCursor }).toEqual({ query, cursor, ...expected });
      cursor = nextCursor;
    } while (cursor !== null);
  }
  for (const cursor of cursors) {
    for (const query of ["alpha", "splitneedle", "zebraword", "he"]) {
      const { locations, nextCursor } = await timeline.search(scope, { query, cursor });
      expect({ query, cursor, locations, nextCursor }).toEqual({
        query,
        cursor,
        ...(await walkSearch(memory, query, cursor)),
      });
    }
  }
}

describe("indexed timeline search", () => {
  it.each([1, 2])(
    "returns what walking every row returns on seeded timeline %i",
    async (seed) => {
      const { sqlite, memory, masks } = createBackends();
      const backends = [memory, sqlite];
      for (const backend of backends) backend.create(scope, { epoch: "e" });
      const write = writer(backends, seed);
      const timeline = new AgentTimeline(sqlite);
      write.append(2600);
      write.rewind(20);
      write.append(100);
      const head = memory.head(scope)!;
      const inside = memory
        .readRows(scope)
        .filter((row) => row.seqEnd > row.seqStart)
        .slice(0, 4)
        .map((row) => row.seqStart);
      await expectSameSearches(timeline, memory, QUERIES, [1, ...inside, head.seq, head.seq + 9]);
      expect(masks()).toBeGreaterThan(3);
      // Masks are built now; the answers must not change once pages can be skipped.
      await expectSameSearches(timeline, memory, QUERIES);
      // Appends extend the tail reply and add rows; a rewind retires indexed ones.
      write.append(700);
      await expectSameSearches(timeline, memory, QUERIES, [head.seq]);
      write.rewind(900);
      write.append(50);
      await expectSameSearches(timeline, memory, QUERIES, [head.seq]);
    },
    120_000,
  );

  it("bounds oversized stored rows as a walk does", async () => {
    const { sqlite, memory } = createBackends();
    const huge = `${"filler ".repeat(60_000)}tailneedle`;
    const items: AgentTimelineItem[] = [
      ...Array.from({ length: 2100 }, (_, index) => ({
        type: "user_message" as const,
        text: `plain ${index}`,
      })),
      { type: "user_message", text: huge, messageId: "huge-prompt" },
      { type: "assistant_message", text: huge, messageId: "huge-reply" },
      ...Array.from({ length: 600 }, (_, index) => ({
        type: "user_message" as const,
        text: `later ${index}`,
      })),
    ];
    for (const backend of [memory, sqlite]) {
      backend.create(scope, {
        epoch: "e",
        entries: items.map((item) => ({ item, timestamp: "2026-11-25T10:00:00.000Z" })),
      });
    }
    const timeline = new AgentTimeline(sqlite);
    const queries = ["tailneedle", "truncated", "kib", "filler"];
    await expectSameSearches(timeline, memory, queries);
    await expectSameSearches(timeline, memory, queries);
  });

  it("repeats no row when the tail reply grows while pages are read", async () => {
    const { sqlite, memory } = createBackends();
    const reply = (text: string): TimelineEntry => ({
      item: { type: "assistant_message", text, messageId: "tail" },
    });
    const prompts: TimelineEntry[] = Array.from({ length: 600 }, (_, index) => ({
      item: { type: "user_message", text: index % 100 === 0 ? "needle" : `plain ${index}` },
    }));
    // The reply ends the first page of 512 source ranges and grows once that page is read.
    const entries = [...prompts.slice(0, 511), reply("needle"), ...prompts.slice(511)];
    sqlite.create(scope, { epoch: "e", entries: entries.slice(0, 512) });
    memory.create(scope, { epoch: "e", entries: entries.slice(0, 512) });
    class GrowingBackend extends DeferredTimelineBackend {
      private grown = false;
      override async searchRows(...args: Parameters<DeferredTimelineBackend["searchRows"]>) {
        const page = await super.searchRows(...args);
        if (!this.grown) {
          this.grown = true;
          const later = [reply(" again"), ...entries.slice(512)];
          later.push({ item: { type: "user_message", text: "needle" } });
          sqlite.append(scope, later);
          memory.append(scope, later);
        }
        return page;
      }
    }
    const timeline = new AgentTimeline(new GrowingBackend(sqlite));
    const { locations } = await timeline.search(scope, { query: "needle" });
    const seqs = locations.map((location) => location.seq);
    expect(seqs).toEqual([1, 101, 201, 301, 401, 501, 512, 603]);
  });

  it("searches a long indexed history with a handful of statements", async () => {
    const { sqlite, memory, statements } = createBackends();
    for (const backend of [memory, sqlite]) backend.create(scope, { epoch: "e" });
    const write = writer([memory, sqlite], 3);
    write.append(2600);
    const timeline = new AgentTimeline(sqlite);
    await timeline.search(scope, { query: "absentword" });
    statements.length = 0;
    await timeline.search(scope, { query: "absentword" });
    expect(statements.length).toBeLessThan(20);
  });

  it("drops the masks earlier versions built", () => {
    const path = nextTestDatabasePath();
    const open = (schema: typeof timelineSchema) =>
      openDaemonDatabase({ path, modules: [schema], logger: createTestLogger() });
    // The migration that clears them is the ninth.
    const before = open({ ...timelineSchema, migrations: timelineSchema.migrations.slice(0, 8) });
    new SqliteTimelineBackend(before).create(scope, { epoch: "e" });
    before.write((sql) =>
      sql.run(
        "INSERT INTO timeline_search_pages (scope_id, end_seq, after_seq, bits) " +
          "SELECT id, 512, 0, zeroblob(4096) FROM timeline_scopes",
      ),
    );
    before.close();
    const after = open(timelineSchema);
    onTestFinished(() => after.close());
    expect(after.read((sql) => sql.all("SELECT 1 FROM timeline_search_pages"))).toEqual([]);
  });

  it("spreads mask building over searches, so the first stays cheap", async () => {
    const { sqlite, masks } = createBackends();
    sqlite.create(scope, {
      epoch: "e",
      entries: Array.from({ length: 70 * 512 }, (_, index) => ({
        item: { type: "user_message" as const, text: `plain ${index}` },
      })),
    });
    const timeline = new AgentTimeline(sqlite);
    await timeline.search(scope, { query: "absentword" });
    expect(masks()).toBe(64);
    await timeline.search(scope, { query: "absentword" });
    expect(masks()).toBe(70);
  }, 60_000);

  it("stops when the caller gives up", async () => {
    const { sqlite } = createBackends();
    sqlite.create(scope, {
      epoch: "e",
      entries: [{ item: { type: "user_message", text: "alpha" } }],
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      new AgentTimeline(sqlite).search(scope, { query: "alpha", signal: controller.signal }),
    ).rejects.toThrow(/abort/i);
  });
});

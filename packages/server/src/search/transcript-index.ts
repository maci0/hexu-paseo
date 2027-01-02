import { setImmediate } from "node:timers/promises";
import type { Logger } from "pino";
import type {
  TranscriptSearchHit,
  TranscriptSearchPage,
  TranscriptSearchRequest,
} from "@getpaseo/protocol/search";
import type { DaemonDatabase, WriteSql } from "../server/database/index.js";

const SEARCHABLE_ROWS =
  "'user_message', 'assistant_message', 'reasoning', 'tool_call', " +
  "'turn_started', 'turn_completed', 'turn_failed', 'turn_canceled'";

// Derived data is connection-local. Closing the database drops the index and the triggers,
// so changing runtimes or downgrading never adds an FTS dependency to the main database.
const INDEX_SQL = `
  CREATE VIRTUAL TABLE temp.transcript_fts USING fts5(body, original UNINDEXED, tokenize = 'trigram case_sensitive 1');
  CREATE TEMP TABLE transcript_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    agent_id TEXT,
    scope_id INTEGER,
    seq INTEGER
  );
  CREATE TEMP TABLE transcript_dirty (
    key TEXT PRIMARY KEY,
    agent_id TEXT,
    scope_id INTEGER,
    seq INTEGER
  );
`;

function trackingSql(): string {
  const triggers: string[] = [];
  const enqueueTitle = (row: string) =>
    `INSERT OR IGNORE INTO transcript_dirty (key, agent_id)
       VALUES ('title:' || ${row}.id, ${row}.id);`;
  const enqueueRow = (row: string) =>
    `INSERT OR IGNORE INTO transcript_dirty (key, scope_id, seq)
       SELECT 'row:' || ${row}.scope_id || ':' || ${row}.seq_start, ${row}.scope_id, ${row}.seq_start
       WHERE ${row}.item_type IN (${SEARCHABLE_ROWS});`;
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const values = event === "INSERT" ? ["new"] : event === "DELETE" ? ["old"] : ["old", "new"];
    triggers.push(
      `CREATE TEMP TRIGGER transcript_title_${event} AFTER ${event === "UPDATE" ? "UPDATE OF id, title" : event}
       ON main.agents BEGIN ${values.map(enqueueTitle).join("\n")} END;`,
      `CREATE TEMP TRIGGER transcript_row_${event} AFTER ${event}
       ON main.timeline_rows BEGIN ${values.map(enqueueRow).join("\n")} END;`,
    );
  }
  return triggers.join("\n");
}

interface DirtyDocument {
  key: string;
  agent_id: string | null;
  scope_id: number | null;
  seq: number | null;
}

type IndexedRow = {
  item_type: string;
  row: string;
  turn_id: string | null;
};

function normalize(text: string): string {
  return text.normalize("NFC").toLowerCase().replaceAll("\0", " ");
}

function readDocument(
  sql: WriteSql,
  dirty: DirtyDocument,
): { kind: TranscriptSearchHit["kind"]; body: string } | undefined {
  if (dirty.agent_id !== null) {
    const title = sql.get<{ title: string | null }>(
      "SELECT title FROM agents WHERE id = ?",
      dirty.agent_id,
    )?.title;
    return title ? { kind: "title", body: title } : undefined;
  }
  const row = sql.get<IndexedRow>(
    "SELECT item_type, row, turn_id FROM timeline_rows WHERE scope_id = ? AND seq_start = ? AND retired_by IS NULL",
    dirty.scope_id,
    dirty.seq,
  );
  if (!row) return undefined;
  const { item } = JSON.parse(row.row) as { item: Record<string, unknown> };
  switch (row.item_type) {
    case "user_message":
      return { kind: row.item_type, body: typeof item.text === "string" ? item.text : "" };
    case "assistant_message":
    case "reasoning": {
      // A projected streamed row stores text separately, in source sequence order.
      const chunks = sql.all<{ text_json: string }>(
        "SELECT text_json FROM timeline_text WHERE scope_id = ? AND seq_start = ? ORDER BY seq",
        dirty.scope_id,
        dirty.seq,
      );
      return {
        kind: row.item_type,
        body:
          chunks.map((chunk) => JSON.parse(chunk.text_json) as string).join("") ||
          (typeof item.text === "string" ? item.text : ""),
      };
    }
    case "tool_call":
      return { kind: "tool_call", body: [item.name, JSON.stringify(item.detail)].join(" ") };
    case "turn_started":
    case "turn_completed":
    case "turn_failed":
    case "turn_canceled":
      return {
        kind: "turn",
        body: [row.item_type.replaceAll("_", " "), row.turn_id ?? item.turnId, item.message].join(
          " ",
        ),
      };
    default:
      return undefined;
  }
}

interface HitRow {
  id: number;
  agent_id: string;
  title: string | null;
  kind: TranscriptSearchHit["kind"];
  snippet: string;
  seq: number | null;
  epoch: string | null;
  subagent_id: string | null;
  turn_id: string | null;
  call_id: string | null;
}

export class TranscriptIndex {
  static open(database: DaemonDatabase, logger: Logger): TranscriptIndex | undefined {
    try {
      database.write((sql) => sql.exec(INDEX_SQL));
      return new TranscriptIndex(database);
    } catch (error) {
      logger.debug({ err: error }, "Transcript search index unavailable");
      return undefined;
    }
  }

  private readonly database: DaemonDatabase;

  private constructor(database: DaemonDatabase) {
    this.database = database;
  }

  private initialized = false;
  private refreshing: Promise<void> | undefined;

  private async refresh(): Promise<void> {
    if (!this.initialized) {
      this.database.write((sql) => {
        sql.exec(trackingSql());
        sql.exec(`
          INSERT INTO transcript_dirty (key, agent_id)
            SELECT 'title:' || id, id FROM agents WHERE title IS NOT NULL;
          INSERT INTO transcript_dirty (key, scope_id, seq)
            SELECT 'row:' || scope_id || ':' || seq_start, scope_id, seq_start FROM timeline_rows
            WHERE retired_by IS NULL AND item_type IN (${SEARCHABLE_ROWS});
        `);
      });
      this.initialized = true;
    }
    for (;;) {
      const more = this.database.write((sql) => {
        const batch = sql.all<DirtyDocument>(
          "SELECT * FROM transcript_dirty ORDER BY rowid LIMIT 128",
        );
        for (const dirty of batch) {
          const document = readDocument(sql, dirty);
          const existing = sql.get<{ id: number }>(
            "SELECT id FROM transcript_docs WHERE key = ?",
            dirty.key,
          );
          if (existing) sql.run("DELETE FROM transcript_fts WHERE rowid = ?", existing.id);
          if (document?.body) {
            sql.run(
              "INSERT INTO transcript_docs (key, kind, agent_id, scope_id, seq) VALUES (?, ?, ?, ?, ?) " +
                "ON CONFLICT(key) DO UPDATE SET kind = excluded.kind",
              dirty.key,
              document.kind,
              dirty.agent_id,
              dirty.scope_id,
              dirty.seq,
            );
            sql.run(
              "INSERT INTO transcript_fts (rowid, body, original) SELECT id, ?, ? FROM transcript_docs WHERE key = ?",
              normalize(document.body),
              document.body.replaceAll("\0", " "),
              dirty.key,
            );
          } else {
            sql.run("DELETE FROM transcript_docs WHERE key = ?", dirty.key);
          }
          sql.run("DELETE FROM transcript_dirty WHERE key = ?", dirty.key);
        }
        return batch.length === 128;
      });
      if (!more) return;
      await setImmediate();
    }
  }

  async query(
    request: TranscriptSearchRequest,
    allowsAgent: (id: string) => boolean,
  ): Promise<TranscriptSearchPage> {
    const query = normalize(request.query).trim();
    if (!query) return { hits: [], nextCursor: null };
    this.refreshing ??= this.refresh().finally(() => {
      this.refreshing = undefined;
    });
    await this.refreshing;
    const limit = request.limit ?? 30;
    // FTS trigrams need three code points. Short text still uses literal substring
    // matching over the same documents, including one- and two-character CJK queries.
    const indexed = [...query].length >= 3;
    const phrase = '"' + query.replaceAll('"', '""') + '"';
    return this.database.read((sql) => {
      const rows = sql.iterate<HitRow>(
        `
        SELECT d.id, a.id AS agent_id, a.title, d.kind, s.epoch, s.subagent_id,
          r.seq_start AS seq, coalesce(r.turn_id, json_extract(r.row, '$.item.turnId')) AS turn_id,
          CASE WHEN d.kind = 'tool_call' THEN json_extract(r.row, '$.item.callId') END AS call_id,
          substr(f.original, max(1, instr(f.body, ?) - 48), 256) AS snippet
        FROM transcript_fts f
        JOIN transcript_docs d ON d.id = f.rowid
        LEFT JOIN timeline_rows r ON r.scope_id = d.scope_id AND r.seq_start = d.seq
        LEFT JOIN timeline_scopes s ON s.id = r.scope_id
        JOIN agents a ON a.id = coalesce(d.agent_id, s.agent_id)
        WHERE ${indexed ? "transcript_fts MATCH ?" : "instr(f.body, ?) > 0"}
          AND f.rowid > ? AND a.internal = 0 AND a.owner_execution_id IS NULL
          AND (d.kind = 'title' OR (s.child_retired = 0 AND r.retired_by IS NULL))
        ORDER BY f.rowid
      `,
        query,
        indexed ? phrase : query,
        request.cursor ?? 0,
      );
      const hits: TranscriptSearchHit[] = [];
      let lastId: number | null = null;
      for (const row of rows) {
        if (!allowsAgent(row.agent_id)) continue;
        if (hits.length === limit) return { hits, nextCursor: lastId };
        hits.push({
          agentId: row.agent_id,
          title: row.title,
          kind: row.kind,
          snippet: row.snippet,
          ...(row.call_id !== null ? { callId: row.call_id } : {}),
          anchor:
            row.seq === null || row.epoch === null
              ? null
              : {
                  epoch: row.epoch,
                  seq: row.seq,
                  turnId: row.turn_id,
                  subagentId: row.subagent_id,
                },
        });
        lastId = row.id;
      }
      return { hits, nextCursor: null };
    });
  }
}

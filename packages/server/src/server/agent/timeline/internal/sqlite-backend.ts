import { randomUUID } from "node:crypto";
import { timelineItemIdentity } from "@getpaseo/protocol/timeline-identity";
import {
  findTimelineTurnFooter,
  continuesMetricTurn,
  isTimelineTurnTrigger,
} from "@getpaseo/protocol/timeline-turn";
import type { AgentMetric, AgentTimelineItem } from "../../agent-sdk-types.js";
import {
  STREAMED_TEXT_TRUNCATED,
  appendStreamedTextState,
  extractStreamedText,
} from "../../agent-timeline-content.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
  TimelinePromptWindow,
} from "../../agent-timeline-store-types.js";
import {
  continuesAssistantMessage,
  isAssistantStreamInterruption,
  readLastAssistantMessage,
} from "../../assistant-message.js";
import { buildSearchPageFilter, type SearchPageFilter } from "./page-filter.js";
import {
  SEARCH_SOURCE_PAGE_SIZE,
  TimelineProjection,
  type TimelineSearchPage,
  type TimelineSearchRow,
  foldTimelineRow,
  toTimelineSearchRow,
  mergeAssistantEntries,
  type ProjectedTimelineRow,
  type TimelineRetirement,
  type TimelineSeqRange,
} from "../../timeline-projection.js";
import type { ProviderSubagentDescriptor } from "../../provider-subagents/store.js";
import type { DaemonDatabase, ReadSql, SchemaModule, WriteSql } from "../../../database/index.js";
import type {
  AgentTimelineBackend,
  ChildUpdatePlan,
  CommittedTimelineEntry,
  DeliveryEvidence,
  DeliveryKeys,
  RetiredChildSelector,
  RetiredToolCall,
  TimelineBackendAppendResult,
  TimelineBackendCommitProviderSwitchResult,
  TimelineBackendRetireResult,
  TimelineChild,
  TimelineEntry,
  TimelineHead,
  TimelineProviderSwitchIntent,
  TimelineRewindIntent,
  TimelineScope,
  TimelineSeed,
} from "./backend.js";
import { isPromptRow, UnknownTimelineError, type PromptTimelineRow } from "./backend.js";
import { fetchTimelinePage } from "./fetch-page.js";
import type { TimelinePageRowShape, TimelinePageSource } from "./page-selector.js";
import { buildSourceRow } from "./source-row.js";

/**
 * Tables of the timeline store. `timeline_rows` holds projected rows: `row` is the row's JSON,
 * with the text of streamed assistant and reasoning rows kept in `timeline_text` instead, one
 * chunk per source row, so a streamed chunk never rewrites the message. A chunk is stored as a JSON
 * string: node:sqlite reads a TEXT value only up to its first NUL, and a chunk can end inside a
 * surrogate pair, which UTF-8 cannot hold. `retired_by` is the seq of
 * the retirement that took the row out of the conversation. `span_start` marks rows that start a
 * source-coverage span (no earlier active row's `seq_end` reaches them). `identity_live` marks the
 * row an item identity's next update merges into. `timeline_source_ranges` maps every source seq
 * to its active row, or to none for retired rows and retirements. `timeline_retired_keys` holds the
 * turn ids and tool call ids late output is dropped for.
 */
const SCHEMA_V1 = `
CREATE TABLE timeline_scopes (
  id INTEGER PRIMARY KEY,
  agent_id TEXT NOT NULL,
  subagent_id TEXT,
  epoch TEXT NOT NULL,
  next_seq INTEGER NOT NULL,
  min_seq INTEGER NOT NULL,
  active_count INTEGER NOT NULL,
  active_max_seq_end INTEGER NOT NULL,
  retirement_count INTEGER NOT NULL,
  rewind TEXT,
  descriptor TEXT,
  child_retired INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX timeline_scopes_root ON timeline_scopes (agent_id) WHERE subagent_id IS NULL;
CREATE UNIQUE INDEX timeline_scopes_child ON timeline_scopes (agent_id, subagent_id)
  WHERE subagent_id IS NOT NULL;

CREATE TABLE timeline_rows (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  seq_start INTEGER NOT NULL,
  seq_end INTEGER NOT NULL,
  retired_by INTEGER,
  span_start INTEGER NOT NULL,
  identity TEXT,
  identity_live INTEGER NOT NULL,
  turn_id TEXT,
  turn_trigger INTEGER NOT NULL,
  item_type TEXT NOT NULL,
  client_message_id TEXT,
  row TEXT NOT NULL,
  PRIMARY KEY (scope_id, seq_start)
);
CREATE INDEX timeline_rows_active ON timeline_rows (scope_id, seq_start) WHERE retired_by IS NULL;
CREATE INDEX timeline_rows_span ON timeline_rows (scope_id, seq_start)
  WHERE retired_by IS NULL AND span_start = 1;
CREATE INDEX timeline_rows_identity ON timeline_rows (scope_id, identity) WHERE identity_live = 1;
CREATE INDEX timeline_rows_turn ON timeline_rows (scope_id, turn_id, seq_start)
  WHERE retired_by IS NULL AND turn_id IS NOT NULL;
CREATE INDEX timeline_rows_type ON timeline_rows (scope_id, item_type, seq_start)
  WHERE retired_by IS NULL;
CREATE INDEX timeline_rows_client_message ON timeline_rows (scope_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
CREATE INDEX timeline_rows_retired ON timeline_rows (scope_id, retired_by, seq_start)
  WHERE retired_by IS NOT NULL;

CREATE TABLE timeline_text (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  seq_start INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  text_json TEXT NOT NULL,
  PRIMARY KEY (scope_id, seq_start, seq)
) WITHOUT ROWID;

CREATE TABLE timeline_source_ranges (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  start_seq INTEGER NOT NULL,
  end_seq INTEGER NOT NULL,
  row_seq_start INTEGER,
  PRIMARY KEY (scope_id, start_seq)
) WITHOUT ROWID;

CREATE TABLE timeline_retirements (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  retire_from_seq INTEGER NOT NULL,
  PRIMARY KEY (scope_id, seq)
);

CREATE TABLE timeline_retired_keys (
  scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (scope_id, kind, key)
);
`;

const SCHEMA_V2 = `
ALTER TABLE timeline_scopes ADD COLUMN provider_switch TEXT;
ALTER TABLE timeline_scopes ADD COLUMN active_segment_start_seq INTEGER NOT NULL DEFAULT 0;
`;

const PROMPT_MESSAGE_ID = "json_extract(row, '$.item.messageId')";
const RETAINED_PROMPT_ID = `coalesce(json_extract(row, '$.providerMessageId'), ${PROMPT_MESSAGE_ID})`;
const ACTIVE_PROMPT = "retired_by IS NULL AND item_type = 'user_message'";

/** The timeline store's schema in the daemon database. */
export const timelineSchema: SchemaModule = {
  name: "timeline",
  migrations: [
    { up: (sql) => sql.exec(SCHEMA_V1) },
    { breaking: true, up: (sql) => sql.exec(SCHEMA_V2) },
    {
      up: (sql) =>
        sql.exec(
          `CREATE INDEX timeline_rows_prompt_message ON timeline_rows
           (scope_id, ${PROMPT_MESSAGE_ID}, seq_start) WHERE ${ACTIVE_PROMPT}`,
        ),
    },
    {
      up: (sql) =>
        sql.exec(
          `CREATE INDEX timeline_rows_retained_prompt ON timeline_rows
           (scope_id, ${RETAINED_PROMPT_ID}, seq_start) WHERE ${ACTIVE_PROMPT}`,
        ),
    },
    // Workspace storage raises the timeline minimum reader once it imports the JSON snapshot.
    { up: () => undefined },
    // Agent catalog migration raises the minimum reader after committing its import.
    { up: () => undefined },
    {
      // Clear the masks in a migration if the filter format or normalization changes.
      up: (sql) =>
        sql.exec(
          `CREATE TABLE timeline_search_pages (
          scope_id INTEGER NOT NULL REFERENCES timeline_scopes (id) ON DELETE CASCADE,
          end_seq INTEGER NOT NULL,
          after_seq INTEGER NOT NULL,
          bits BLOB NOT NULL,
          PRIMARY KEY (scope_id, end_seq)
        ) WITHOUT ROWID`,
        ),
    },
    {
      up: (sql) =>
        sql.exec(
          `CREATE INDEX IF NOT EXISTS timeline_rows_search_cover ON timeline_rows
           (scope_id, seq_start, seq_end, item_type) WHERE retired_by IS NULL`,
        ),
    },
    // Earlier masks describe unbounded text, and some a different entity decoding.
    { up: (sql) => sql.exec("DELETE FROM timeline_search_pages") },
  ],
};

interface ScopeRecord {
  id: number;
  epoch: string;
  next_seq: number;
  min_seq: number;
  active_count: number;
  active_max_seq_end: number;
  retirement_count: number;
  rewind: string | null;
  provider_switch: string | null;
  active_segment_start_seq: number;
  descriptor: string | null;
  child_retired: number;
}

interface RowRecord {
  seq_start: number;
  item_type: string;
  row: string;
}

/** The columns turn and message boundaries are decided on, without the row's payload. */
interface RowShape {
  seq_start: number;
  turn_id: string | null;
  turn_trigger: number;
  item_type: string;
}

interface SourceRangeRecord {
  start_seq: number;
  end_seq: number;
  row_seq_start: number | null;
}

interface RetirementRecord {
  seq: number;
  retire_from_seq: number;
}

const SCOPE_COLUMNS =
  "id, epoch, next_seq, min_seq, active_count, active_max_seq_end, retirement_count, rewind, " +
  "provider_switch, active_segment_start_seq, descriptor, child_retired";
const SHAPE_COLUMNS = "seq_start, turn_id, turn_trigger, item_type";
const ACTIVE = "scope_id = ? AND retired_by IS NULL";

export const ROWS_BEFORE_UNBOUNDED_SQL =
  `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
  "ORDER BY seq_start DESC LIMIT ?";
export const ROWS_BEFORE_SQL =
  "SELECT seq_start, item_type, row FROM timeline_rows WHERE rowid IN (" +
  `SELECT rowid FROM timeline_rows WHERE ${ACTIVE} AND seq_start < ? ORDER BY seq_start DESC LIMIT ?` +
  ") ORDER BY rowid ASC";
export const ROWS_AFTER_UNBOUNDED_SQL =
  `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
  "ORDER BY seq_start ASC LIMIT ?";
export const ROWS_AFTER_SQL =
  `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
  "AND seq_start > ? ORDER BY seq_start ASC LIMIT ?";

const TRUNCATED_TEXT_MARKER_SEQ = Number.MAX_SAFE_INTEGER;

type TextItemType = "assistant_message" | "reasoning";

function isTextItemType(type: string): type is TextItemType {
  return type === "assistant_message" || type === "reasoning";
}

interface SearchPageMask {
  after_seq: number;
  end_seq: number;
  bits: Uint8Array;
}

interface SearchPageWindow {
  scopeId: number;
  epoch: string;
  afterSeq: number;
  endSeq: number;
  pages: SearchPageMask[];
}

/** Ends every child still stored as running. `updatedAt` keeps the time of its last report. */
export function cancelRunningChildren(database: DaemonDatabase): void {
  database.write((sql) =>
    sql.run(
      "UPDATE timeline_scopes SET descriptor = json_set(descriptor, '$.status', 'canceled') " +
        "WHERE subagent_id IS NOT NULL AND json_extract(descriptor, '$.status') = 'running'",
    ),
  );
}

/** Durable backend: history lives in the daemon database and survives restarts. */
export class SqliteTimelineBackend implements AgentTimelineBackend {
  // Per-scope retained JSON content bytes per streamed text row (-1 = truncated marker recorded).
  // Updated only after a write transaction succeeds so rollbacks never drift.
  private readonly textContentBytes = new Map<number, Map<number, number>>();

  constructor(private readonly database: DaemonDatabase) {}

  private searchIndexWritable = true;
  private readonly searchPageWindows: SearchPageWindow[] = [];
  private readonly activeTextHints = new Map<number, TextCompactHint>();

  private rememberSearchPageWindow(window: SearchPageWindow): void {
    this.searchPageWindows.push(window);
    if (this.searchPageWindows.length > 8) this.searchPageWindows.shift();
  }

  private applyPendingTextBytes(scopeId: number, pending: Map<number, number>): void {
    if (pending.size === 0) return;
    let scopeBytes = this.textContentBytes.get(scopeId);
    if (!scopeBytes) {
      scopeBytes = new Map();
      this.textContentBytes.set(scopeId, scopeBytes);
    }
    for (const [seqStart, bytes] of pending) scopeBytes.set(seqStart, bytes);
  }

  private writeWithTextBudget<T>(
    scope: TimelineScope,
    fn: (sql: WriteSql, record: ScopeRecord, textBudgetState: TextBudgetState) => T,
  ): T {
    const pendingTextBytes = new Map<number, number>();
    const outcome = this.database.write((sql) => {
      const record = requireScope(sql, scope);
      const textBudgetState: TextBudgetState = {
        cached: this.textContentBytes.get(record.id),
        pending: pendingTextBytes,
      };
      return { scopeId: record.id, result: fn(sql, record, textBudgetState) };
    });
    this.applyPendingTextBytes(outcome.scopeId, pendingTextBytes);
    return outcome.result;
  }

  create(scope: TimelineScope, seed: TimelineSeed): TimelineHead {
    this.searchPageWindows.length = 0;
    this.activeTextHints.clear();
    const { replacedId, head } = this.database.write((sql) => {
      const existing = findScope(sql, scope);
      return { replacedId: existing?.id ?? null, head: describe(createScope(sql, scope, seed)) };
    });
    if (replacedId !== null) this.textContentBytes.delete(replacedId);
    return head;
  }

  delete(scope: TimelineScope): void {
    this.searchPageWindows.length = 0;
    this.activeTextHints.clear();
    const deletedIds = this.database.write((sql) => {
      if (scope.subagentId === undefined) {
        const ids = sql
          .all<{ id: number }>("SELECT id FROM timeline_scopes WHERE agent_id = ?", scope.agentId)
          .map((row) => row.id);
        sql.run("DELETE FROM timeline_scopes WHERE agent_id = ?", scope.agentId);
        return ids;
      }
      const existing = findScope(sql, scope);
      sql.run(
        "DELETE FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?",
        scope.agentId,
        scope.subagentId,
      );
      return existing ? [existing.id] : [];
    });
    for (const id of deletedIds) this.textContentBytes.delete(id);
  }

  head(scope: TimelineScope): TimelineHead | null {
    return this.database.read((sql) => {
      const record = findScope(sql, scope);
      return record ? describe(record) : null;
    });
  }

  append(scope: TimelineScope, entries: readonly TimelineEntry[]): TimelineBackendAppendResult {
    let scopeId = 0;
    let nextHint: TextCompactHint | undefined;
    const result = this.writeWithTextBudget(scope, (sql, record, textBudgetState) => {
      scopeId = record.id;
      const timestamp = new Date().toISOString();
      const prevHint = this.activeTextHints.get(record.id);
      // Only this transaction changes source coverage and tail rows while the batch is folded.
      const state: BatchFoldState = {
        lastRange: entries.length ? lastSourceRange(sql, record.id) : undefined,
        lastRangeDirty: false,
        lastActiveText: undefined,
        pendingRow: undefined,
        textHint: prevHint ? { ...prevHint } : undefined,
      };
      const committed = entries.map((entry) => {
        const row = buildSourceRow(entry, record.next_seq, timestamp);
        const seqStart = foldSourceRow(sql, record, row, state, textBudgetState);
        record.next_seq = row.seq + 1;
        if (record.min_seq === 0) record.min_seq = row.seq;
        return { row, seqStart };
      });
      flushBatchFoldState(sql, record.id, state);
      saveScopeCounters(sql, record);
      nextHint = state.textHint;
      // The rows are built for this call, so the caller can own them.
      return { committed, head: describe(record) };
    });
    if (nextHint) this.activeTextHints.set(scopeId, nextHint);
    else this.activeTextHints.delete(scopeId);
    return result;
  }

  isRetired(scope: TimelineScope, entry: TimelineEntry): boolean {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      if (entry.turnId !== undefined && hasRetiredKey(sql, id, "turn", entry.turnId)) return true;
      const identity = timelineItemIdentity(entry.item);
      if (identity === null || findIdentityRow(sql, id, identity)) return false;
      return hasRetiredKey(sql, id, "identity", identity);
    });
  }

  findPromptSeq(scope: TimelineScope, messageId: string): number | undefined {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      return sql.get<{ seq_start: number }>(
        `SELECT seq_start FROM timeline_rows WHERE scope_id = ? AND ${ACTIVE_PROMPT}
         AND ${PROMPT_MESSAGE_ID} = ? ORDER BY seq_start LIMIT 1`,
        id,
        messageId,
      )?.seq_start;
    });
  }

  findRetainedPromptSeq(
    scope: TimelineScope,
    retainedId: string,
    segmentStartSeq: number,
  ): number | undefined {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      return sql.get<{ seq_start: number }>(
        `SELECT seq_start FROM timeline_rows WHERE scope_id = ? AND ${ACTIVE_PROMPT}
         AND ${RETAINED_PROMPT_ID} = ? AND seq_start > ? ORDER BY seq_start DESC LIMIT 1`,
        id,
        retainedId,
        segmentStartSeq,
      )?.seq_start;
    });
  }

  promptRows(scope: TimelineScope, window?: TimelinePromptWindow): PromptTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      // A prompt's text is in its row; only streamed text rows keep chunks beside it.
      const prompts = `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} AND item_type = 'user_message'`;
      if (!window) {
        return sql
          .all<RowRecord>(prompts + " ORDER BY seq_start", id)
          .map(parseRow)
          .filter(isPromptRow);
      }
      const before = window.direction === "before";
      const rows = sql.all<RowRecord>(
        prompts +
          (before
            ? " AND seq_start < ? ORDER BY seq_start DESC LIMIT ?"
            : " AND seq_start > ? ORDER BY seq_start LIMIT ?"),
        id,
        window.cursorSeq ?? (before ? Number.MAX_SAFE_INTEGER : 0),
        window.limit,
      );
      if (before) rows.reverse();
      return rows.map(parseRow).filter(isPromptRow);
    });
  }

  setRewind(scope: TimelineScope, rewind: TimelineRewindIntent | null): TimelineHead {
    return this.database.write((sql) => {
      const record = requireScope(sql, scope);
      record.rewind = rewind ? JSON.stringify(rewind) : null;
      sql.run("UPDATE timeline_scopes SET rewind = ? WHERE id = ?", record.rewind, record.id);
      return describe(record);
    });
  }

  setProviderSwitch(
    scope: TimelineScope,
    providerSwitch: TimelineProviderSwitchIntent | null,
  ): TimelineHead {
    return this.database.write((sql) => {
      const record = requireScope(sql, scope);
      record.provider_switch = providerSwitch ? JSON.stringify(providerSwitch) : null;
      sql.run(
        "UPDATE timeline_scopes SET provider_switch = ? WHERE id = ?",
        record.provider_switch,
        record.id,
      );
      return describe(record);
    });
  }

  commitProviderSwitch(
    scope: TimelineScope,
    input: {
      markerEntry: TimelineEntry;
      nextIntent: TimelineProviderSwitchIntent | null;
    },
  ): TimelineBackendCommitProviderSwitchResult {
    let scopeId = 0;
    let nextHint: TextCompactHint | undefined;
    const result = this.writeWithTextBudget(scope, (sql, record, textBudgetState) => {
      scopeId = record.id;
      const timestamp = new Date().toISOString();
      const row = buildSourceRow(input.markerEntry, record.next_seq, timestamp);
      const prevHint = this.activeTextHints.get(record.id);
      const state: BatchFoldState = {
        lastRange: lastSourceRange(sql, record.id),
        lastRangeDirty: false,
        lastActiveText: undefined,
        pendingRow: undefined,
        textHint: prevHint ? { ...prevHint } : undefined,
      };
      foldSourceRow(sql, record, row, state, textBudgetState);
      flushBatchFoldState(sql, record.id, state);
      record.next_seq = row.seq + 1;
      if (record.min_seq === 0) record.min_seq = row.seq;
      record.provider_switch = input.nextIntent
        ? JSON.stringify({ ...input.nextIntent, markerSeq: row.seq })
        : null;
      saveScopeCounters(sql, record);
      sql.run(
        "UPDATE timeline_scopes SET provider_switch = ? WHERE id = ?",
        record.provider_switch,
        record.id,
      );
      nextHint = state.textHint;
      return { row, head: describe(record) };
    });
    if (nextHint) this.activeTextHints.set(scopeId, nextHint);
    else this.activeTextHints.delete(scopeId);
    return result;
  }

  retire(
    scope: TimelineScope,
    input: { retireFromSeq: number; selectChildren: RetiredChildSelector },
  ): TimelineBackendRetireResult {
    const outcome = this.database.write((sql) => {
      const record = requireScope(sql, scope);
      const retirement: TimelineRetirement = {
        seq: record.next_seq,
        retireFromSeq: input.retireFromSeq,
      };
      const retiredToolCalls: RetiredToolCall[] = sql
        .all<{ call_id: string; provider: string | null }>(
          "SELECT row -> '$.item.callId' AS call_id, row -> '$.provider' AS provider " +
            `FROM timeline_rows WHERE ${ACTIVE} AND item_type = 'tool_call' AND seq_start >= ? ORDER BY seq_start`,
          record.id,
          input.retireFromSeq,
        )
        .map(({ call_id, provider }) => ({
          callId: JSON.parse(call_id) as string,
          provider:
            provider === null ? undefined : (JSON.parse(provider) as RetiredToolCall["provider"]),
        }));
      const { changes: retiredCount } = sql.run(
        "UPDATE timeline_rows SET retired_by = ?, identity_live = 0 " +
          `WHERE ${ACTIVE} AND seq_start >= ?`,
        retirement.seq,
        record.id,
        input.retireFromSeq,
      );
      if (retiredToolCalls.length > 0) {
        sql.run(
          "INSERT OR IGNORE INTO timeline_retired_keys (scope_id, kind, key) " +
            "SELECT scope_id, 'identity', identity FROM timeline_rows WHERE scope_id = ? " +
            "AND retired_by = ? AND item_type = 'tool_call' AND identity IS NOT NULL",
          record.id,
          retirement.seq,
        );
      }
      sql.run(
        "INSERT OR IGNORE INTO timeline_retired_keys (scope_id, kind, key) " +
          "SELECT ?, 'turn', retired.turn_id FROM (" +
          "SELECT DISTINCT turn_id FROM timeline_rows WHERE scope_id = ? AND retired_by = ? " +
          "AND turn_id IS NOT NULL) AS retired WHERE NOT EXISTS (" +
          "SELECT 1 FROM timeline_rows AS active WHERE active.scope_id = ? " +
          "AND active.retired_by IS NULL AND active.turn_id = retired.turn_id AND active.seq_start > ?)",
        record.id,
        record.id,
        retirement.seq,
        record.id,
        record.active_segment_start_seq,
      );
      // Ranges of the retired rows stay covered, without a row. They start at or after their row.
      sql.run(
        "UPDATE timeline_source_ranges SET row_seq_start = NULL " +
          "WHERE scope_id = ? AND start_seq >= ? AND row_seq_start >= ?",
        record.id,
        input.retireFromSeq,
        input.retireFromSeq,
      );
      sql.run(
        "INSERT INTO timeline_source_ranges (scope_id, start_seq, end_seq, row_seq_start) " +
          "VALUES (?, ?, ?, NULL)",
        record.id,
        retirement.seq,
        retirement.seq,
      );
      sql.run(
        "INSERT INTO timeline_retirements (scope_id, seq, retire_from_seq) VALUES (?, ?, ?)",
        record.id,
        retirement.seq,
        retirement.retireFromSeq,
      );
      const retiredChildIds = [
        ...input.selectChildren(retiredToolCalls, listChildren(sql, scope.agentId)),
      ];
      if (retiredChildIds.length > 0) {
        sql.run(
          "UPDATE timeline_scopes SET child_retired = 1 WHERE agent_id = ? " +
            "AND subagent_id IN (SELECT value FROM json_each(?))",
          scope.agentId,
          JSON.stringify(retiredChildIds),
        );
      }
      record.next_seq = retirement.seq + 1;
      if (record.min_seq === 0) record.min_seq = retirement.seq;
      record.retirement_count += 1;
      record.active_count -= retiredCount;
      record.active_max_seq_end = activeMaxSeqEnd(sql, record.id);
      record.rewind = null;
      saveScopeCounters(sql, record);
      sql.run("UPDATE timeline_scopes SET rewind = NULL WHERE id = ?", record.id);
      return {
        scopeId: record.id,
        result: { retirement, retiredChildIds, head: describe(record) },
      };
    });
    this.activeTextHints.delete(outcome.scopeId);
    const scopeBytes = this.textContentBytes.get(outcome.scopeId);
    if (scopeBytes) {
      for (const seqStart of scopeBytes.keys()) {
        if (seqStart >= input.retireFromSeq) scopeBytes.delete(seqStart);
      }
    }
    return outcome.result;
  }

  children(agentId: string, ids?: ReadonlySet<string>): TimelineChild[] {
    return this.database.read((sql) => listChildren(sql, agentId, ids));
  }

  child(scope: TimelineScope): TimelineChild | null {
    if (scope.subagentId === undefined) return null;
    const subagentId = scope.subagentId;
    return this.database.read((sql) => {
      const record = findScope(sql, scope);
      return record ? toChild(subagentId, record) : null;
    });
  }

  setChild(scope: TimelineScope, descriptor: ProviderSubagentDescriptor): void {
    this.database.write((sql) => {
      const record = findScope(sql, scope) ?? createScope(sql, scope, {});
      sql.run(
        "UPDATE timeline_scopes SET descriptor = ? WHERE id = ?",
        JSON.stringify(descriptor),
        record.id,
      );
    });
  }

  updateChildren<T>(
    agentId: string,
    update: (children: readonly TimelineChild[]) => ChildUpdatePlan<T>,
  ): T {
    return this.database.write((sql) => {
      const { updates, result } = update(
        listChildren(sql, agentId).filter((child) => !child.retired),
      );
      for (const entry of updates) {
        sql.run(
          "UPDATE timeline_scopes SET descriptor = ? WHERE agent_id = ? AND subagent_id = ? AND child_retired = 0",
          JSON.stringify(entry.descriptor),
          agentId,
          entry.subagentId,
        );
      }
      return result;
    });
  }

  attachProviderMessageId(
    scope: TimelineScope,
    clientMessageId: string,
    providerMessageId: string,
    options?: { providerPromptText?: string },
  ): AgentTimelineRow | null {
    return this.database.write((sql) => {
      const { id } = requireScope(sql, scope);
      const record = findSubmittedPromptRecord(sql, id, clientMessageId);
      if (!record) return null;
      const row = {
        ...parseRow(record),
        providerMessageId,
        ...(options?.providerPromptText !== undefined
          ? { providerPromptText: options.providerPromptText }
          : {}),
      };
      saveRow(sql, id, row);
      return row;
    });
  }

  markTurnPromptsRejected(scope: TimelineScope, turnId: string): number {
    return this.database.write((sql) => {
      const { id, active_segment_start_seq } = requireScope(sql, scope);
      if (active_segment_start_seq <= 0) return 0;
      const records = sql.all<RowRecord>(
        "SELECT seq_start, item_type, row FROM timeline_rows WHERE scope_id = ? AND seq_start > ? AND item_type = 'user_message'",
        id,
        active_segment_start_seq,
      );
      let updated = 0;
      for (const record of records) {
        const row = parseRow(record);
        if (row.turnId !== turnId || row.rejected || row.providerMessageId !== undefined) continue;
        saveRow(sql, id, { ...row, rejected: true });
        updated += 1;
      }
      return updated;
    });
  }

  stampTurnMetrics(
    scope: TimelineScope,
    metrics: AgentMetric[],
    options?: { turnId?: string },
  ): ProjectedTimelineRow | null {
    return this.database.write((sql) => {
      const { id, active_segment_start_seq } = requireScope(sql, scope);
      const footer = turnFooterSeq(sql, id, options?.turnId, active_segment_start_seq);
      if (footer === null) return null;
      const record = sql.get<RowRecord>(
        "SELECT seq_start, item_type, row FROM timeline_rows WHERE scope_id = ? AND seq_start = ?",
        id,
        footer,
      )!;
      const row = { ...parseRow(record), turnMetrics: metrics };
      saveRow(sql, id, row);
      const hint = this.activeTextHints.get(id);
      if (hint && (hint.count > 1 || hint.compacted)) {
        compactTextRow(sql, id, hint.seqStart);
      }
      this.activeTextHints.delete(id);
      return withText(sql, id, row);
    });
  }

  findSubmittedPrompt(scope: TimelineScope, clientMessageId: string): AgentTimelineRow | null {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const record = findSubmittedPromptRecord(sql, id, clientMessageId);
      return record ? parseRow(record) : null;
    });
  }

  findDeliveryEvidence(scope: TimelineScope, keys: DeliveryKeys): DeliveryEvidence {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const messageIds = JSON.stringify(keys.messageIds);
      const prompts = sql.all<DeliveryRecord>(
        FIND_DELIVERED_PROMPTS_SQL,
        id,
        messageIds,
        messageIds,
      );
      const calls = sql.all<DeliveryRecord>(
        FIND_DELIVERED_TOOL_CALLS_SQL,
        id,
        JSON.stringify(keys.callIds),
      );
      const last = sql.get<DeliveryRecord>(FIND_LAST_PROMPT_SQL, id);
      return {
        matches: [...prompts, ...calls]
          .sort((a, b) => a.seq_start - b.seq_start)
          .map((record) => parseRow(record).item),
        lastPrompt: last ? (parseRow(last).item as DeliveryEvidence["lastPrompt"]) : null,
      };
    });
  }

  fetch(scope: TimelineScope, options: AgentTimelineFetchOptions): AgentTimelineFetchResult {
    return this.database.read((sql) => {
      const record = requireScope(sql, scope);
      return fetchTimelinePage({
        history: {
          epoch: record.epoch,
          minSeq: record.min_seq,
          nextSeq: record.next_seq,
          size: record.active_count,
          retirementCount: record.retirement_count,
          activeSegmentStartSeq: record.active_segment_start_seq,
        },
        options,
        source: createSqlitePageSource(sql, record),
      });
    });
  }

  searchRows(
    scope: TimelineScope,
    afterSeq: number,
    throughSeq: number,
    filter?: SearchPageFilter,
    mayMask = true,
  ): TimelineSearchPage {
    const result = this.database.read((sql) => {
      const record = requireScope(sql, scope);
      const indexed = filter && record.active_count >= SEARCH_SOURCE_PAGE_SIZE * 4;
      if (indexed) {
        // Appends only move a changed message to a later sequence. Retirements
        // remove matches, and a new scope cascades deletion of its old masks.
        const window = this.searchPageWindows.findLast(
          (candidate) =>
            candidate.scopeId === record.id &&
            candidate.epoch === record.epoch &&
            candidate.afterSeq <= afterSeq &&
            candidate.endSeq > afterSeq,
        );
        const cachedPages =
          window?.pages ??
          sql.iterate<SearchPageMask>(
            "SELECT after_seq, end_seq, bits FROM timeline_search_pages WHERE scope_id = ? " +
              "AND end_seq > ? ORDER BY end_seq LIMIT 64",
            record.id,
            afterSeq,
          );
        const readMasks: SearchPageMask[] | undefined = window ? undefined : [];
        let progress = afterSeq;
        for (const cached of cachedPages) {
          if (cached.end_seq <= progress) continue;
          if (cached.after_seq > progress) break;
          const endSeq = Math.min(throughSeq, cached.end_seq);
          if (filter(cached.bits)) {
            return { page: readSearchPage(sql, record.id, progress, endSeq) };
          }
          readMasks?.push(cached);
          progress = endSeq;
          if (progress === throughSeq) break;
        }
        if (readMasks?.length) {
          // Overlapping searches can reuse these immutable masks without moving BLOBs again.
          this.rememberSearchPageWindow({
            scopeId: record.id,
            epoch: record.epoch,
            afterSeq,
            endSeq: progress,
            pages: readMasks,
          });
        }
        if (progress > afterSeq) return { page: { rows: [], endSeq: progress } };
      }
      const page = readSearchPage(sql, record.id, afterSeq, throughSeq);
      // Only extend the canonical prefix, so arbitrary search cursors cannot create overlapping pages.
      const aligned =
        indexed &&
        this.searchIndexWritable &&
        page.full &&
        (afterSeq === 0 ||
          sql.get(
            "SELECT 1 FROM timeline_search_pages WHERE scope_id = ? AND end_seq = ?",
            record.id,
            afterSeq,
          ));
      return { page, cache: aligned ? record : undefined };
    });
    let masked = false;
    if (result.cache && mayMask) {
      const { id, epoch } = result.cache;
      const { rows, endSeq } = result.page;
      const bits = buildSearchPageFilter(rows);
      try {
        this.database.write((sql) => {
          sql.run(
            "INSERT OR IGNORE INTO timeline_search_pages (scope_id, end_seq, after_seq, bits) " +
              "SELECT id, ?, ?, ? FROM timeline_scopes WHERE id = ? AND epoch = ?",
            endSeq,
            afterSeq,
            bits,
            id,
            epoch,
          );
        });
        masked = true;
      } catch {
        // A read can still succeed when SQLite cannot write the optional index.
        this.searchIndexWritable = false;
      }
    }
    const { rows, endSeq } = result.page;
    return masked ? { rows, endSeq, masked } : { rows, endSeq };
  }

  listRunningToolCalls(
    scope: TimelineScope,
    options?: { turnId?: string },
  ): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const record = findScope(sql, scope);
      if (!record) return [];
      const records =
        options?.turnId === undefined
          ? sql.all<RowRecord>(
              `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
                "AND item_type = 'tool_call' AND json_extract(row, '$.item.status') = 'running' " +
                "ORDER BY seq_start",
              record.id,
            )
          : sql.all<RowRecord>(
              `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
                "AND turn_id = ? AND item_type = 'tool_call' " +
                "AND json_extract(row, '$.item.status') = 'running' " +
                "ORDER BY seq_start",
              record.id,
              options.turnId,
            );
      return withTexts(sql, record.id, records.map(parseRow));
    });
  }

  readRows(scope: TimelineScope): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const record = requireScope(sql, scope);
      return readActiveRows(sql, record.id, {}, record.retirement_count === 0);
    });
  }

  rowsBefore(
    scope: TimelineScope,
    options: { beforeSeq?: number; limit: number },
  ): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id, retirement_count } = requireScope(sql, scope);
      const limit = Math.max(0, Math.floor(options.limit));
      if (limit === 0) return [];
      if (options.beforeSeq === undefined) {
        const records = sql.all<RowRecord>(ROWS_BEFORE_UNBOUNDED_SQL, id, limit);
        return withTexts(sql, id, records.map(parseRow), retirement_count === 0);
      }
      const records = sql.all<RowRecord>(ROWS_BEFORE_SQL, id, options.beforeSeq, limit);
      let monotonic = true;
      for (let i = 1; i < records.length; i += 1) {
        if (records[i]!.seq_start < records[i - 1]!.seq_start) {
          monotonic = false;
          break;
        }
      }
      if (monotonic) {
        records.reverse();
      } else {
        records.sort((a, b) => b.seq_start - a.seq_start);
      }
      return withTexts(sql, id, records.map(parseRow), retirement_count === 0);
    });
  }

  rowsAfter(
    scope: TimelineScope,
    options: { afterSeq?: number; limit: number },
  ): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id, retirement_count } = requireScope(sql, scope);
      const limit = Math.max(0, Math.floor(options.limit));
      if (limit === 0) return [];
      const records =
        options.afterSeq === undefined
          ? sql.all<RowRecord>(ROWS_AFTER_UNBOUNDED_SQL, id, limit)
          : sql.all<RowRecord>(ROWS_AFTER_SQL, id, options.afterSeq, limit);
      return withTexts(sql, id, records.map(parseRow), retirement_count === 0);
    });
  }

  lastItem(scope: TimelineScope): AgentTimelineItem | null {
    return this.database.read((sql) => {
      const record = requireScope(sql, scope);
      const last = lastSourceRange(sql, record.id);
      if (!last || last.end_seq !== record.next_seq - 1 || last.row_seq_start === null) return null;
      return readRow(sql, record.id, last.row_seq_start).item;
    });
  }

  walkActiveCommitsBack(
    scope: TimelineScope,
    visit: (entry: CommittedTimelineEntry) => boolean,
  ): void {
    this.database.read((sql) => {
      const scopeRecord = requireScope(sql, scope);
      if (scopeRecord.active_max_seq_end <= 0) return;
      const records = sql.iterate<RowRecord & { seq_end: number }>(
        "SELECT r.seq_start, r.seq_end, r.item_type, r.row " +
          "FROM timeline_source_ranges sr " +
          "JOIN timeline_rows r " +
          "  ON r.scope_id = sr.scope_id " +
          " AND r.seq_start = sr.row_seq_start " +
          " AND r.retired_by IS NULL " +
          "WHERE sr.scope_id = ? AND sr.start_seq <= ? " +
          "ORDER BY sr.start_seq DESC",
        scopeRecord.id,
        scopeRecord.active_max_seq_end,
      );
      const visitedRows = new Set<number>();
      for (const record of records) {
        if (visitedRows.has(record.seq_start)) continue;
        visitedRows.add(record.seq_start);
        const item = withText(sql, scopeRecord.id, parseRow(record)).item;
        if (visit({ seq: record.seq_end, item }) === false) break;
      }
    });
  }

  lastAssistantMessage(scope: TimelineScope, turnId?: string): string | null {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      const last = sql.get<{ seq_start: number }>(
        `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} ` +
          "AND item_type = 'assistant_message' " +
          (turnId === undefined ? "" : "AND turn_id = ? ") +
          "ORDER BY seq_start DESC LIMIT 1",
        ...(turnId === undefined ? [id] : [id, turnId]),
      );
      if (!last) return null;
      const records = sql.iterate<Pick<RowRecord, "item_type" | "row">>(
        `SELECT item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
          "AND seq_start <= ? ORDER BY seq_start DESC",
        id,
        last.seq_start,
      );
      function* newestFirst() {
        for (const record of records) {
          if (
            record.item_type !== "assistant_message" &&
            record.item_type !== "notification" &&
            record.item_type !== "plugin" &&
            record.item_type !== "tool_call"
          ) {
            break;
          }
          const parsed = parseRow(record);
          if (
            parsed.item.type !== "assistant_message" &&
            !isAssistantStreamInterruption(parsed.item)
          ) {
            break;
          }
          yield parsed;
        }
      }
      return readLastAssistantMessage(newestFirst(), (row) =>
        extractStreamedText(withText(sql, id, row).item),
      );
    });
  }

  /** Retired rows, oldest retirement first. Not part of the backend contract; tests read it. */
  retiredRows(scope: TimelineScope): ProjectedTimelineRow[] {
    return this.database.read((sql) => {
      const { id } = requireScope(sql, scope);
      return sql
        .all<RowRecord>(
          "SELECT seq_start, item_type, row FROM timeline_rows " +
            "WHERE scope_id = ? AND retired_by IS NOT NULL ORDER BY retired_by, seq_start",
          id,
        )
        .map((record) => withText(sql, id, parseRow(record)));
    });
  }
}

function describe(record: ScopeRecord): TimelineHead {
  return {
    epoch: record.epoch,
    seq: record.next_seq - 1,
    size: record.active_count,
    retirementCount: record.retirement_count,
    activeSegmentStartSeq: record.active_segment_start_seq,
    rewind: record.rewind ? (JSON.parse(record.rewind) as TimelineRewindIntent) : null,
    providerSwitch: record.provider_switch
      ? (JSON.parse(record.provider_switch) as TimelineProviderSwitchIntent)
      : null,
  };
}

type ChildScopeRecord = Pick<ScopeRecord, "descriptor" | "child_retired">;

function toChild(subagentId: string, record: ChildScopeRecord): TimelineChild {
  return {
    subagentId,
    descriptor: record.descriptor
      ? (JSON.parse(record.descriptor) as ProviderSubagentDescriptor)
      : null,
    retired: record.child_retired === 1,
  };
}

function findScope(sql: ReadSql, scope: TimelineScope): ScopeRecord | undefined {
  return scope.subagentId === undefined
    ? sql.get<ScopeRecord>(
        `SELECT ${SCOPE_COLUMNS} FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL`,
        scope.agentId,
      )
    : sql.get<ScopeRecord>(
        `SELECT ${SCOPE_COLUMNS} FROM timeline_scopes WHERE agent_id = ? AND subagent_id = ?`,
        scope.agentId,
        scope.subagentId,
      );
}

function requireScope(sql: ReadSql, scope: TimelineScope): ScopeRecord {
  const record = findScope(sql, scope);
  if (!record) throw new UnknownTimelineError(scope);
  return record;
}

function listChildren(sql: ReadSql, agentId: string, ids?: ReadonlySet<string>): TimelineChild[] {
  if (ids?.size === 0) return [];
  const query =
    "SELECT descriptor, child_retired, subagent_id FROM timeline_scopes " +
    "WHERE agent_id = ? AND subagent_id IS NOT NULL";
  if (ids?.size === 1) {
    const subagentId = ids.values().next().value!;
    const record = sql.get<ChildScopeRecord>(query + " AND subagent_id = ?", agentId, subagentId);
    return record ? [toChild(subagentId, record)] : [];
  }
  return sql
    .all<ChildScopeRecord & { subagent_id: string }>(
      ids ? query + " AND subagent_id IN (SELECT value FROM json_each(?))" : query,
      agentId,
      ...(ids ? [JSON.stringify([...ids])] : []),
    )
    .map((record) => toChild(record.subagent_id, record));
}

/** Replaces the scope's history, leaving a root's children as they are. */
function readSearchPage(
  sql: ReadSql,
  id: number,
  afterSeq: number,
  throughSeq: number,
): TimelineSearchPage & { full: boolean } {
  // Seek to the range that can straddle the cursor. Only the final source range
  // owns a hit for a merged message, even when its chunks span multiple pages.
  // Keep chunks JSON-encoded until JavaScript can join split surrogate pairs.
  const ranges = sql.all<{
    end_seq: number;
    seq_start: number | null;
    item_type: TimelineSearchRow["item"]["type"] | null;
    item_json: string | null;
  }>(
    "SELECT ranges.end_seq, rows.seq_start, rows.item_type, " +
      "rows.row -> '$.item' AS item_json " +
      "FROM timeline_source_ranges AS ranges " +
      "LEFT JOIN timeline_rows AS rows INDEXED BY timeline_rows_search_cover " +
      "ON rows.scope_id = ranges.scope_id " +
      "AND rows.seq_start = ranges.row_seq_start AND rows.seq_end = ranges.end_seq " +
      "AND rows.retired_by IS NULL AND rows.item_type IN ('user_message', 'assistant_message') " +
      "WHERE ranges.scope_id = ? AND ranges.start_seq >= COALESCE(" +
      "(SELECT max(start_seq) FROM timeline_source_ranges WHERE scope_id = ? AND start_seq <= ?), ?) " +
      "AND ranges.start_seq <= ? AND ranges.end_seq > ? ORDER BY ranges.start_seq LIMIT ?",
    id,
    id,
    afterSeq,
    afterSeq,
    throughSeq,
    afterSeq,
    SEARCH_SOURCE_PAGE_SIZE,
  );
  const assistantKeys: number[] = [];
  let minAssistantSeq = Number.POSITIVE_INFINITY;
  let maxAssistantSeq = Number.NEGATIVE_INFINITY;
  for (const { end_seq, seq_start, item_type } of ranges) {
    if (end_seq <= throughSeq && item_type === "assistant_message" && seq_start !== null) {
      assistantKeys.push(seq_start);
      if (seq_start < minAssistantSeq) minAssistantSeq = seq_start;
      if (seq_start > maxAssistantSeq) maxAssistantSeq = seq_start;
    }
  }
  const assistantText =
    assistantKeys.length > 0
      ? readTextBySeq(sql, id, assistantKeys, minAssistantSeq, maxAssistantSeq)
      : undefined;
  const rows: TimelineSearchRow[] = [];
  for (const { end_seq, seq_start, item_type, item_json } of ranges) {
    if (end_seq > throughSeq || item_type === null) continue;
    const item = JSON.parse(item_json!) as Parameters<typeof toTimelineSearchRow>[2];
    if (item.type === "assistant_message") item.text = assistantText?.get(seq_start!) ?? "";
    rows.push(toTimelineSearchRow(seq_start!, end_seq, item));
  }
  return {
    rows,
    full: ranges.length === SEARCH_SOURCE_PAGE_SIZE,
    endSeq:
      ranges.length === SEARCH_SOURCE_PAGE_SIZE
        ? Math.min(throughSeq, ranges[ranges.length - 1].end_seq)
        : throughSeq,
  };
}

const TEXT_CHUNKS = "SELECT seq_start, text_json FROM timeline_text WHERE scope_id = ?";
const TEXT_CHUNK_ORDER = " ORDER BY seq_start, seq";
const TEXT_RANGE = TEXT_CHUNKS + " AND seq_start >= ? AND seq_start <= ?";
const TEXT_KEYS = "IN (SELECT value FROM json_each(?))";
export const TEXT_EXACT_SQL = TEXT_CHUNKS + " AND seq_start " + TEXT_KEYS + TEXT_CHUNK_ORDER;
// Scan nearby primary-key entries, applying membership before loading text_json.
export const TEXT_FILTERED_SQL = TEXT_RANGE + " AND +seq_start " + TEXT_KEYS + TEXT_CHUNK_ORDER;

function textChunkQuery(
  scopeId: number,
  keys: number[],
  minSeq: number,
  maxSeq: number,
  completeRange: boolean,
): [statement: string, ...parameters: (number | string)[]] {
  if (completeRange || minSeq === maxSeq) {
    return [TEXT_RANGE + TEXT_CHUNK_ORDER, scopeId, minSeq, maxSeq];
  }
  const packedKeys = JSON.stringify(keys);
  // Nearby keys share leaf pages. Wider windows are cheaper as exact primary-key seeks.
  return maxSeq - minSeq <= keys.length * 64
    ? [TEXT_FILTERED_SQL, scopeId, minSeq, maxSeq, packedKeys]
    : [TEXT_EXACT_SQL, scopeId, packedKeys];
}

function readTextBySeq(
  sql: ReadSql,
  scopeId: number,
  keys: number[],
  minSeq: number,
  maxSeq: number,
  completeRange = false,
): Map<number, string> {
  const chunks = sql.all<TextChunk>(
    ...textChunkQuery(scopeId, keys, minSeq, maxSeq, completeRange),
  );
  const texts = new Map<number, string>();
  let currentSeq = -1;
  let first = "";
  let parts: string[] | undefined;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const parsed = JSON.parse(chunk.text_json) as string;
    if (chunk.seq_start !== currentSeq) {
      if (currentSeq !== -1) {
        texts.set(currentSeq, parts ? parts.join("") : first);
      }
      currentSeq = chunk.seq_start;
      first = parsed;
      parts = undefined;
    } else if (parts === undefined) {
      parts = [first, parsed];
    } else {
      parts.push(parsed);
    }
  }
  if (currentSeq !== -1) {
    texts.set(currentSeq, parts ? parts.join("") : first);
  }
  return texts;
}

function createScope(sql: WriteSql, scope: TimelineScope, seed: TimelineSeed): ScopeRecord {
  const existing = findScope(sql, scope);
  if (existing) sql.run("DELETE FROM timeline_scopes WHERE id = ?", existing.id);
  const timestamp = seed.timestamp ?? new Date().toISOString();
  const startSeq = seed.nextSeq ?? 1;
  const sourceRows = seed.rows?.length
    ? seed.rows.map((row) => ({ ...row }))
    : (seed.entries ?? []).map((entry, index) =>
        buildSourceRow(entry, startSeq + index, timestamp),
      );
  const nextSeq = sourceRows.reduce((next, row) => Math.max(next, row.seq + 1), startSeq);
  // A seed is already in memory; projecting it there reuses the projection's seeding rules.
  const projection = new TimelineProjection(sourceRows);
  const rows = projection.getRows();
  const activeSegmentStartSeq = projection.getActiveSegmentStartSeq();
  const record: ScopeRecord = {
    id: 0,
    epoch: seed.epoch ?? randomUUID(),
    next_seq: nextSeq,
    min_seq: rows[0]?.seqStart ?? 0,
    active_count: rows.length,
    active_max_seq_end: 0,
    retirement_count: 0,
    rewind: null,
    provider_switch: null,
    active_segment_start_seq: activeSegmentStartSeq,
    descriptor: null,
    child_retired: 0,
  };
  record.id = sql.get<{ id: number }>(
    "INSERT INTO timeline_scopes (agent_id, subagent_id, epoch, next_seq, min_seq, " +
      "active_count, active_max_seq_end, retirement_count, active_segment_start_seq) " +
      "VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?) RETURNING id",
    scope.agentId,
    scope.subagentId ?? null,
    record.epoch,
    record.next_seq,
    record.min_seq,
    record.active_count,
    record.active_segment_start_seq,
  )!.id;
  const liveIdentityAt = new Map<string, number>();
  for (const row of rows) {
    const identity = timelineItemIdentity(row.item);
    if (identity !== null) {
      if (row.item.type === "tool_call" && row.seqStart <= activeSegmentStartSeq) continue;
      liveIdentityAt.set(identity, row.seqStart);
    }
  }
  const ranges: (TimelineSeqRange & { rowSeqStart: number })[] = [];
  for (const row of rows) {
    const identity = timelineItemIdentity(row.item);
    insertRow(sql, record.id, row, {
      spanStart: record.active_max_seq_end < row.seqStart,
      identityLive: identity !== null && liveIdentityAt.get(identity) === row.seqStart,
    });
    if (isTextItemType(row.item.type)) insertText(sql, record.id, row.seqStart, row.seqStart, row);
    record.active_max_seq_end = Math.max(record.active_max_seq_end, row.seqEnd);
    for (const range of row.sourceSeqRanges) ranges.push({ ...range, rowSeqStart: row.seqStart });
  }
  ranges.sort((left, right) => left.startSeq - right.startSeq);
  for (const range of ranges) {
    insertSourceRange(sql, record.id, range.startSeq, range.endSeq, range.rowSeqStart);
  }
  saveScopeCounters(sql, record);
  return record;
}

const TEXT_COMPACT_THRESHOLD = 32;

interface TextCompactHint {
  seqStart: number;
  count: number;
  tailFromSeq: number;
  compacted: boolean;
}

interface BatchFoldState {
  lastRange: SourceRangeRecord | undefined;
  lastRangeDirty: boolean;
  /** `undefined` means unknown (read DB); `null` means known non-text row. */
  lastActiveText: ProjectedTimelineRow | null | undefined;
  /** Deferred `saveRow()` for the tail text row modified by adjacent chunk coalescing. */
  pendingRow: ProjectedTimelineRow | undefined;
  textHint: TextCompactHint | undefined;
}

function compactTextRow(sql: WriteSql, scopeId: number, seqStart: number, fromSeq?: number): void {
  // Exclude `TRUNCATED_TEXT_MARKER_SEQ` so the sentinel marker row stays distinct for cold-cache checks.
  const chunks =
    fromSeq === undefined
      ? sql.all<{ seq: number; text_json: string }>(
          "SELECT seq, text_json FROM timeline_text WHERE scope_id = ? AND seq_start = ? " +
            "AND seq < ? ORDER BY seq",
          scopeId,
          seqStart,
          TRUNCATED_TEXT_MARKER_SEQ,
        )
      : sql.all<{ seq: number; text_json: string }>(
          "SELECT seq, text_json FROM timeline_text WHERE scope_id = ? AND seq_start = ? " +
            "AND seq >= ? AND seq < ? ORDER BY seq",
          scopeId,
          seqStart,
          fromSeq,
          TRUNCATED_TEXT_MARKER_SEQ,
        );
  if (chunks.length <= 1) return;
  let combined = "";
  for (let i = 0; i < chunks.length; i++) {
    combined += JSON.parse(chunks[i]!.text_json) as string;
  }
  const keepSeq = chunks[0]!.seq;
  sql.run(
    "UPDATE timeline_text SET text_json = ? WHERE scope_id = ? AND seq_start = ? AND seq = ?",
    JSON.stringify(combined),
    scopeId,
    seqStart,
    keepSeq,
  );
  sql.run(
    "DELETE FROM timeline_text WHERE scope_id = ? AND seq_start = ? AND seq > ? AND seq < ?",
    scopeId,
    seqStart,
    keepSeq,
    TRUNCATED_TEXT_MARKER_SEQ,
  );
}

function closeActiveTextHint(sql: WriteSql, scopeId: number, state: BatchFoldState): void {
  const hint = state.textHint;
  if (!hint) return;
  if (hint.count > 1 || hint.compacted) {
    compactTextRow(sql, scopeId, hint.seqStart);
  }
  state.textHint = undefined;
}

function recordTextChunk(
  sql: WriteSql,
  scopeId: number,
  seqStart: number,
  seq: number,
  isNewRow: boolean,
  state: BatchFoldState,
): void {
  if (isNewRow) {
    closeActiveTextHint(sql, scopeId, state);
    state.textHint = { seqStart, count: 1, tailFromSeq: seq, compacted: false };
    return;
  }
  const hint = state.textHint;
  if (!hint || hint.seqStart !== seqStart) {
    closeActiveTextHint(sql, scopeId, state);
    // Cold hint (e.g. reopened DB or continuation after a notification): compact all on close.
    state.textHint = { seqStart, count: 2, tailFromSeq: seq, compacted: true };
    return;
  }
  hint.count += 1;
  if (hint.count >= TEXT_COMPACT_THRESHOLD) {
    compactTextRow(sql, scopeId, seqStart, hint.tailFromSeq);
    hint.count = 0;
    hint.tailFromSeq = seq + 1;
    hint.compacted = true;
  }
}

function flushPendingRow(sql: WriteSql, scopeId: number, state: BatchFoldState): void {
  if (!state.pendingRow) return;
  saveRow(sql, scopeId, state.pendingRow);
  state.pendingRow = undefined;
}

function flushPendingRange(sql: WriteSql, scopeId: number, state: BatchFoldState): void {
  if (!state.lastRangeDirty || !state.lastRange) return;
  sql.run(
    "UPDATE timeline_source_ranges SET end_seq = ? WHERE scope_id = ? AND start_seq = ?",
    state.lastRange.end_seq,
    scopeId,
    state.lastRange.start_seq,
  );
  state.lastRangeDirty = false;
}

function flushBatchFoldState(sql: WriteSql, scopeId: number, state: BatchFoldState): void {
  flushPendingRow(sql, scopeId, state);
  flushPendingRange(sql, scopeId, state);
}

function withoutText(row: ProjectedTimelineRow): ProjectedTimelineRow {
  if (row.item.type !== "assistant_message" && row.item.type !== "reasoning") return row;
  return { ...row, item: { ...row.item, text: "" } };
}

/** The open text row new text may join, read from storage once per batch. */
function readLastActiveText(
  sql: WriteSql,
  scopeId: number,
  state: BatchFoldState,
): ProjectedTimelineRow | undefined {
  if (state.lastActiveText === undefined) {
    state.lastActiveText = lastActiveTextRow(sql, scopeId) ?? null;
  }
  return state.lastActiveText ?? undefined;
}

/**
 * Folds one source row into the stored projection, mirroring `TimelineProjection.append`.
 * Returns the canonical stored row anchor (`seq_start`) that absorbed `row`.
 */
function foldSourceRow(
  sql: WriteSql,
  record: ScopeRecord,
  row: AgentTimelineRow,
  state: BatchFoldState,
  textBudgetState: TextBudgetState,
): number {
  const identity = timelineItemIdentity(row.item);
  if (identity !== null) {
    flushPendingRow(sql, record.id, state);
  }
  const identityRecord = identity === null ? undefined : findIdentityRow(sql, record.id, identity);
  if (identityRecord) {
    const fold = foldTimelineRow({
      row,
      identityRow: parseRow(identityRecord),
      lastRow: undefined,
    });
    if (fold.kind === "identity") {
      saveRow(sql, record.id, fold.row);
      // Rows the longer coverage now reaches no longer start a span.
      sql.run(
        `UPDATE timeline_rows SET span_start = 0 WHERE ${ACTIVE} AND span_start = 1 ` +
          "AND seq_start > ? AND seq_start <= ?",
        record.id,
        fold.row.seqStart,
        fold.row.seqEnd,
      );
      if (state.lastActiveText && state.lastActiveText.seqStart === fold.row.seqStart) {
        state.lastActiveText = isTextItemType(fold.row.item.type) ? withoutText(fold.row) : null;
      }
      coverSourceSeq(sql, record, row.seq, fold.row, state);
      return fold.row.seqStart;
    }
  }
  const isText = isTextItemType(row.item.type);
  const lastRow = isText ? readLastActiveText(sql, record.id, state) : undefined;
  const fold = foldTimelineRow({ row, identityRow: undefined, lastRow });
  if (fold.kind === "adjacent") {
    // `lastRow` has no text, so the merged text is this chunk alone.
    if (
      appendBoundedText(
        sql,
        record.id,
        fold.row,
        row.seq,
        extractStreamedText(fold.row.item),
        false,
        textBudgetState,
      )
    ) {
      recordTextChunk(sql, record.id, fold.row.seqStart, row.seq, false, state);
    }
    state.lastActiveText = withoutText(fold.row);
    state.pendingRow = state.lastActiveText;
    coverSourceSeq(sql, record, row.seq, fold.row, state);
    return fold.row.seqStart;
  }
  flushPendingRow(sql, record.id, state);
  const continuingAssistant =
    fold.row.item.type === "assistant_message" && fold.row.item.messageId !== undefined
      ? findContinuingAssistantRow(sql, record.id, fold.row)
      : undefined;
  if (continuingAssistant) {
    const merged = mergeAssistantEntries(continuingAssistant, fold.row);
    const updated: ProjectedTimelineRow = { ...merged, seq: merged.seqEnd };
    // `continuingAssistant` has no text, so `updated` carries only the new chunk.
    if (
      appendBoundedText(
        sql,
        record.id,
        updated,
        row.seq,
        extractStreamedText(updated.item),
        false,
        textBudgetState,
      )
    ) {
      recordTextChunk(sql, record.id, updated.seqStart, row.seq, false, state);
    }
    saveRow(sql, record.id, updated);
    sql.run(
      `UPDATE timeline_rows SET span_start = 0 WHERE ${ACTIVE} AND span_start = 1 ` +
        "AND seq_start > ? AND seq_start <= ?",
      record.id,
      updated.seqStart,
      updated.seqEnd,
    );
    state.lastActiveText = undefined;
    coverSourceSeq(sql, record, row.seq, updated, state);
    return updated.seqStart;
  }
  closeActiveTextHint(sql, record.id, state);
  if (fold.row.item.type === "provider_switch") {
    record.active_segment_start_seq = fold.row.seqStart;
    sql.run(
      "UPDATE timeline_rows SET identity_live = 0 " +
        "WHERE scope_id = ? AND identity_live = 1 AND item_type = 'tool_call'",
      record.id,
    );
    sql.run("DELETE FROM timeline_retired_keys WHERE scope_id = ?", record.id);
  }
  if (identity !== null) {
    sql.run(
      "UPDATE timeline_rows SET identity_live = 0 " +
        "WHERE scope_id = ? AND identity = ? AND identity_live = 1",
      record.id,
      identity,
    );
  }
  insertRow(sql, record.id, fold.row, {
    spanStart: record.active_max_seq_end < fold.row.seqStart,
    identityLive: identity !== null,
  });
  if (isTextItemType(fold.row.item.type)) {
    if (
      appendBoundedText(
        sql,
        record.id,
        fold.row,
        row.seq,
        extractStreamedText(fold.row.item),
        true,
        textBudgetState,
      )
    ) {
      recordTextChunk(sql, record.id, fold.row.seqStart, row.seq, true, state);
    }
    state.lastActiveText = withoutText(fold.row);
  } else {
    state.lastActiveText = null;
  }
  record.active_count += 1;
  coverSourceSeq(sql, record, row.seq, fold.row, state);
  return fold.row.seqStart;
}

/** Records that `seq` is covered by `row`, extending the last source range when contiguous. */
function coverSourceSeq(
  sql: WriteSql,
  record: ScopeRecord,
  seq: number,
  row: ProjectedTimelineRow,
  state: BatchFoldState,
): void {
  record.active_max_seq_end = Math.max(record.active_max_seq_end, row.seqEnd);
  const last = state.lastRange;
  if (last && last.row_seq_start === row.seqStart && last.end_seq + 1 === seq) {
    last.end_seq = seq;
    state.lastRangeDirty = true;
    return;
  }
  flushPendingRange(sql, record.id, state);
  insertSourceRange(sql, record.id, seq, seq, row.seqStart);
  state.lastRange = { start_seq: seq, end_seq: seq, row_seq_start: row.seqStart };
  state.lastRangeDirty = false;
}

function lastSourceRange(sql: ReadSql, scopeId: number): SourceRangeRecord | undefined {
  return sql.get<SourceRangeRecord>(
    "SELECT start_seq, end_seq, row_seq_start FROM timeline_source_ranges " +
      "WHERE scope_id = ? ORDER BY start_seq DESC LIMIT 1",
    scopeId,
  );
}

function insertSourceRange(
  sql: WriteSql,
  scopeId: number,
  startSeq: number,
  endSeq: number,
  rowSeqStart: number | null,
): void {
  sql.run(
    "INSERT INTO timeline_source_ranges (scope_id, start_seq, end_seq, row_seq_start) " +
      "VALUES (?, ?, ?, ?)",
    scopeId,
    startSeq,
    endSeq,
    rowSeqStart,
  );
}

function saveScopeCounters(sql: WriteSql, record: ScopeRecord): void {
  sql.run(
    "UPDATE timeline_scopes SET next_seq = ?, min_seq = ?, active_count = ?, " +
      "active_max_seq_end = ?, retirement_count = ?, active_segment_start_seq = ? WHERE id = ?",
    record.next_seq,
    record.min_seq,
    record.active_count,
    record.active_max_seq_end,
    record.retirement_count,
    record.active_segment_start_seq,
    record.id,
  );
}

/** The highest `seq_end` of the active rows: the end of the last span. */
function activeMaxSeqEnd(sql: ReadSql, scopeId: number): number {
  const lastSpan = sql.get<{ seq_start: number }>(
    `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} AND span_start = 1 ` +
      "ORDER BY seq_start DESC LIMIT 1",
    scopeId,
  );
  if (!lastSpan) return 0;
  return sql.get<{ max: number }>(
    `SELECT MAX(seq_end) AS max FROM timeline_rows WHERE ${ACTIVE} AND seq_start >= ?`,
    scopeId,
    lastSpan.seq_start,
  )!.max;
}

/** The row JSON, with a streamed text row's text left out; the text lives in `timeline_text`. */
function encodeRow(row: ProjectedTimelineRow): string {
  if (!isTextItemType(row.item.type)) return JSON.stringify(row);
  return JSON.stringify({ ...row, item: { ...row.item, text: "" } });
}

function insertRow(
  sql: WriteSql,
  scopeId: number,
  row: ProjectedTimelineRow,
  flags: { spanStart: boolean; identityLive: boolean },
): void {
  sql.run(
    "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, span_start, identity, " +
      "identity_live, turn_id, turn_trigger, item_type, client_message_id, row) " +
      "VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)",
    scopeId,
    row.seqStart,
    row.seqEnd,
    flags.spanStart ? 1 : 0,
    timelineItemIdentity(row.item),
    flags.identityLive ? 1 : 0,
    row.turnId ?? null,
    isTimelineTurnTrigger(row.item) ? 1 : 0,
    row.item.type,
    row.item.type === "user_message" ? (row.item.clientMessageId ?? null) : null,
    encodeRow(row),
  );
}

/** Rewrites an existing row's payload and the columns an update can change. */
function saveRow(sql: WriteSql, scopeId: number, row: ProjectedTimelineRow): void {
  sql.run(
    "UPDATE timeline_rows SET seq_end = ?, turn_id = ?, turn_trigger = ?, row = ? " +
      "WHERE scope_id = ? AND seq_start = ?",
    row.seqEnd,
    row.turnId ?? null,
    isTimelineTurnTrigger(row.item) ? 1 : 0,
    encodeRow(row),
    scopeId,
    row.seqStart,
  );
}

function insertText(
  sql: WriteSql,
  scopeId: number,
  seqStart: number,
  seq: number,
  row: ProjectedTimelineRow,
): void {
  insertTextValue(sql, scopeId, seqStart, seq, extractStreamedText(row.item));
}

function insertTextValue(
  sql: WriteSql,
  scopeId: number,
  seqStart: number,
  seq: number,
  text: string,
): void {
  sql.run(
    "INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)",
    scopeId,
    seqStart,
    seq,
    JSON.stringify(text),
  );
}

function hasTextTruncationMarker(sql: ReadSql, scopeId: number, seqStart: number): boolean {
  return (
    sql.get(
      "SELECT 1 FROM timeline_text WHERE scope_id = ? AND seq_start = ? AND seq = ?",
      scopeId,
      seqStart,
      TRUNCATED_TEXT_MARKER_SEQ,
    ) !== undefined
  );
}

interface TextBudgetState {
  cached: Map<number, number> | undefined;
  pending: Map<number, number>;
}

function loadTextUsedBytes(
  sql: ReadSql,
  scopeId: number,
  seqStart: number,
  textBudgetState: TextBudgetState,
): number {
  const pending = textBudgetState.pending.get(seqStart);
  if (pending !== undefined) return pending;
  const cached = textBudgetState.cached?.get(seqStart);
  if (cached !== undefined) return cached;
  if (hasTextTruncationMarker(sql, scopeId, seqStart)) {
    textBudgetState.pending.set(seqStart, STREAMED_TEXT_TRUNCATED);
    return STREAMED_TEXT_TRUNCATED;
  }
  return sql.get<{ used: number }>(
    "SELECT COALESCE(SUM(octet_length(text_json) - 2), 0) AS used " +
      "FROM timeline_text WHERE scope_id = ? AND seq_start = ?",
    scopeId,
    seqStart,
  )!.used;
}

function appendBoundedText(
  sql: WriteSql,
  scopeId: number,
  row: ProjectedTimelineRow,
  seq: number,
  chunk: string,
  isNew: boolean,
  textBudgetState: TextBudgetState,
): boolean {
  if (row.item.type !== "assistant_message" && row.item.type !== "reasoning") return false;
  const previousBytes = isNew ? 0 : loadTextUsedBytes(sql, scopeId, row.seqStart, textBudgetState);
  if (previousBytes === STREAMED_TEXT_TRUNCATED) return false;
  const state = appendStreamedTextState({
    item: row.item,
    chunk,
    previousBytes,
  });
  let insertedChunk = false;
  if (state.text.length > 0 || !state.truncated) {
    insertTextValue(sql, scopeId, row.seqStart, seq, state.text);
    insertedChunk = true;
  }
  if (state.truncated) {
    insertTextValue(sql, scopeId, row.seqStart, TRUNCATED_TEXT_MARKER_SEQ, state.marker);
  }
  textBudgetState.pending.set(row.seqStart, state.nextBytes);
  return insertedChunk;
}

function parseRow(record: Pick<RowRecord, "row">): ProjectedTimelineRow {
  return JSON.parse(record.row) as ProjectedTimelineRow;
}

/** Fills a parsed text row's text from its chunks. */
function withText(sql: ReadSql, scopeId: number, row: ProjectedTimelineRow): ProjectedTimelineRow {
  if (row.item.type !== "assistant_message" && row.item.type !== "reasoning") return row;
  const text = sql
    .all<{ text_json: string }>(
      "SELECT text_json FROM timeline_text WHERE scope_id = ? AND seq_start = ? ORDER BY seq",
      scopeId,
      row.seqStart,
    )
    .map((chunk) => JSON.parse(chunk.text_json) as string)
    .join("");
  return { ...row, item: { ...row.item, text } };
}

/** `withText` for many rows with one text query. Rows may be in any order. */
function withTexts(
  sql: ReadSql,
  scopeId: number,
  rows: ProjectedTimelineRow[],
  completeRange = false,
): ProjectedTimelineRow[] {
  const keys: number[] = [];
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const { item, seqStart } of rows) {
    if (!isTextItemType(item.type)) continue;
    keys.push(seqStart);
    if (seqStart < min) min = seqStart;
    if (seqStart > max) max = seqStart;
  }
  if (keys.length === 0) return rows;
  const texts = readTextBySeq(sql, scopeId, keys, min, max, completeRange);
  return rows.map((row) =>
    row.item.type === "assistant_message" || row.item.type === "reasoning"
      ? { ...row, item: { ...row.item, text: texts.get(row.seqStart) ?? "" } }
      : row,
  );
}

function readRow(sql: ReadSql, scopeId: number, seqStart: number): ProjectedTimelineRow {
  const record = sql.get<RowRecord>(
    "SELECT seq_start, item_type, row FROM timeline_rows WHERE scope_id = ? AND seq_start = ?",
    scopeId,
    seqStart,
  )!;
  return withText(sql, scopeId, parseRow(record));
}

/** Active rows anchored in `[fromSeq, beforeSeq)`, in display order. */
function readActiveRows(
  sql: ReadSql,
  scopeId: number,
  range: { fromSeq?: number; beforeSeq?: number },
  completeRange: boolean,
): ProjectedTimelineRow[] {
  const fromSeq = range.fromSeq ?? Number.MIN_SAFE_INTEGER;
  const beforeSeq = range.beforeSeq ?? Number.MAX_SAFE_INTEGER;
  const records = sql.all<RowRecord>(
    `SELECT seq_start, item_type, row FROM timeline_rows WHERE ${ACTIVE} ` +
      "AND seq_start >= ? AND seq_start < ? ORDER BY seq_start",
    scopeId,
    fromSeq,
    beforeSeq,
  );
  const keys: number[] = [];
  let firstTextSeq: number | undefined;
  let lastTextSeq: number | undefined;
  for (const record of records) {
    if (!isTextItemType(record.item_type)) continue;
    if (!completeRange) keys.push(record.seq_start);
    if (firstTextSeq === undefined) firstTextSeq = record.seq_start;
    lastTextSeq = record.seq_start;
  }
  if (firstTextSeq === undefined || lastTextSeq === undefined) {
    return records.map(parseRow);
  }
  return hydrateTextRows(records, () =>
    sql.iterate<TextChunk>(
      ...textChunkQuery(scopeId, keys, firstTextSeq, lastTextSeq, completeRange),
    ),
  );
}

interface TextChunk {
  seq_start: number;
  text_json: string;
}

function hydrateTextRows(
  records: RowRecord[],
  readChunks: () => Iterable<TextChunk>,
): ProjectedTimelineRow[] {
  if (!records.some(({ item_type }) => isTextItemType(item_type))) {
    return records.map(parseRow);
  }
  const chunks = readChunks()[Symbol.iterator]();
  try {
    let chunk = chunks.next();
    return records.map((record) => {
      const row = parseRow(record);
      if (row.item.type !== "assistant_message" && row.item.type !== "reasoning") return row;
      while (!chunk.done && chunk.value.seq_start < row.seqStart) {
        chunk = chunks.next();
      }
      if (chunk.done || chunk.value.seq_start !== row.seqStart) {
        row.item.text = "";
        return row;
      }
      const first = JSON.parse(chunk.value.text_json) as string;
      chunk = chunks.next();
      if (chunk.done || chunk.value.seq_start !== row.seqStart) {
        row.item.text = first;
        return row;
      }
      const text: string[] = [first];
      while (!chunk.done && chunk.value.seq_start === row.seqStart) {
        text.push(JSON.parse(chunk.value.text_json) as string);
        chunk = chunks.next();
      }
      row.item.text = text.join("");
      return row;
    });
  } finally {
    chunks.return?.();
  }
}

/** The last active row when it is a streamed text row, without its text. */
function lastActiveTextRow(sql: ReadSql, scopeId: number): ProjectedTimelineRow | undefined {
  // The payload of any other row type is not read.
  const last = sql.get<{ row: string | null }>(
    "SELECT CASE WHEN item_type IN ('assistant_message', 'reasoning') THEN row END AS row " +
      `FROM timeline_rows WHERE ${ACTIVE} ORDER BY seq_start DESC LIMIT 1`,
    scopeId,
  );
  return last?.row ? parseRow({ row: last.row }) : undefined;
}

/**
 * Finds an active assistant message immediately preceding a trailing run of out-of-band
 * interruption rows (`notification`, `plugin`, or daemon-delivered prompt `tool_call` rows)
 * recorded mid-stream (never crossing a `user_message` or model `tool_call`), mirroring
 * `assistantContinuationIndex` in `TimelineProjection`.
 */
function findContinuingAssistantRow(
  sql: ReadSql,
  scopeId: number,
  entry: ProjectedTimelineRow,
): ProjectedTimelineRow | undefined {
  if (entry.item.type !== "assistant_message" || entry.item.messageId === undefined) {
    return undefined;
  }
  const candidate = sql.get<{
    seq_start: number;
    item_type: string;
    message_id: string | null;
    row: string | null;
  }>(
    "SELECT seq_start, item_type, " +
      "CASE WHEN item_type = 'assistant_message' THEN json_extract(row, '$.item.messageId') END AS message_id, " +
      "CASE WHEN item_type = 'assistant_message' AND json_extract(row, '$.item.messageId') = ? THEN row END AS row " +
      `FROM timeline_rows WHERE ${ACTIVE} AND item_type NOT IN ('notification', 'plugin') ` +
      "AND NOT (item_type = 'tool_call' AND (" +
      "identity GLOB 'paseo-agent-message:*' " +
      "OR identity GLOB 'paseo-change-request:*' " +
      "OR identity GLOB 'paseo-system:*')) " +
      "ORDER BY seq_start DESC LIMIT 1",
    entry.item.messageId,
    scopeId,
  );
  if (
    !candidate ||
    candidate.item_type !== "assistant_message" ||
    candidate.message_id !== entry.item.messageId ||
    !candidate.row
  ) {
    return undefined;
  }
  const coverage = sql.get<{ max_end: number }>(
    `SELECT MAX(seq_end) AS max_end FROM timeline_rows WHERE ${ACTIVE} AND seq_start >= ?`,
    scopeId,
    candidate.seq_start,
  );
  if (!coverage || coverage.max_end + 1 !== entry.seqStart) return undefined;
  const previous = parseRow({ row: candidate.row });
  if (!continuesAssistantMessage(previous, entry)) return undefined;
  if (
    previous.item.type !== "assistant_message" ||
    previous.item.messageId !== entry.item.messageId
  ) {
    return undefined;
  }
  return previous;
}

function findIdentityRow(sql: ReadSql, scopeId: number, identity: string): RowRecord | undefined {
  return sql.get<RowRecord>(
    "SELECT seq_start, item_type, row FROM timeline_rows " +
      "WHERE scope_id = ? AND identity = ? AND identity_live = 1",
    scopeId,
    identity,
  );
}

export const FIND_SUBMITTED_PROMPT_RECORD_SQL =
  "SELECT seq_start, item_type, row FROM timeline_rows INDEXED BY timeline_rows_client_message " +
  "WHERE scope_id = ? AND client_message_id = ? AND retired_by IS NULL " +
  "ORDER BY seq_start LIMIT 1";

function findSubmittedPromptRecord(
  sql: ReadSql,
  scopeId: number,
  clientMessageId: string,
): RowRecord | undefined {
  return sql.get<RowRecord>(FIND_SUBMITTED_PROMPT_RECORD_SQL, scopeId, clientMessageId);
}

type DeliveryRecord = Pick<RowRecord, "seq_start" | "row">;

// Delivery recovery reads across provider switches, which end live identities, so it looks rows up
// by type. Prompts and tool calls keep their text in `row`.
const DELIVERY_ROWS =
  "SELECT seq_start, row FROM timeline_rows INDEXED BY timeline_rows_type " +
  "WHERE scope_id = ? AND retired_by IS NULL ";

export const FIND_DELIVERED_PROMPTS_SQL =
  DELIVERY_ROWS +
  "AND item_type = 'user_message' " +
  "AND (client_message_id IN (SELECT value FROM json_each(?)) " +
  "OR json_extract(row, '$.item.messageId') IN (SELECT value FROM json_each(?)))";

// A tool call's identity is its call id, so matching it leaves unmatched payloads unread.
export const FIND_DELIVERED_TOOL_CALLS_SQL =
  DELIVERY_ROWS + "AND item_type = 'tool_call' AND identity IN (SELECT value FROM json_each(?))";

export const FIND_LAST_PROMPT_SQL =
  DELIVERY_ROWS + "AND item_type = 'user_message' ORDER BY seq_start DESC LIMIT 1";

function hasRetiredKey(sql: ReadSql, scopeId: number, kind: string, key: string): boolean {
  return (
    sql.get(
      "SELECT 1 FROM timeline_retired_keys WHERE scope_id = ? AND kind = ? AND key = ?",
      scopeId,
      kind,
      key,
    ) !== undefined
  );
}

function turnFooterSeq(
  sql: ReadSql,
  scopeId: number,
  turnId: string | undefined,
  activeSegmentStartSeq: number,
): number | null {
  const tail = sql.get<RowShape>(
    `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} ORDER BY seq_start DESC LIMIT 1`,
    scopeId,
  );
  if (!tail) return null;
  let last: RowShape | undefined = tail;
  if (turnId !== undefined) {
    last =
      sql.get<RowShape>(
        `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? AND turn_id = ? ` +
          "ORDER BY seq_start DESC LIMIT 1",
        scopeId,
        activeSegmentStartSeq,
        turnId,
      ) ?? (tail.seq_start > activeSegmentStartSeq && tail.turn_id === null ? tail : undefined);
  }
  if (!last) return null;
  // A plugin append has no turn ID. Follow the same run to its actual end.
  if (last.seq_start < tail.seq_start) {
    const origin = last.turn_id ?? undefined;
    for (const row of sql.iterate<RowShape>(
      `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start > ? ORDER BY seq_start`,
      scopeId,
      last.seq_start,
    )) {
      if (!continuesMetricTurn(origin, row.turn_id ?? undefined, row.turn_trigger === 1)) break;
      last = row;
    }
  }
  return findTimelineTurnFooter(rowsEndingAt(sql, scopeId, last.seq_start));
}

function* rowsEndingAt(sql: ReadSql, scopeId: number, last: number) {
  for (const row of sql.iterate<RowShape>(
    `SELECT ${SHAPE_COLUMNS} FROM timeline_rows WHERE ${ACTIVE} AND seq_start <= ? ` +
      "ORDER BY seq_start DESC",
    scopeId,
    last,
  )) {
    yield {
      position: row.seq_start,
      type: row.item_type,
      turnId: row.turn_id ?? undefined,
      isTrigger: row.turn_trigger === 1,
    };
  }
}

interface PageShapeRecord {
  seq_start: number;
  turn_id: string | null;
  turn_trigger: number;
  bytes: number;
}

// `octet_length` reads UTF-8 byte lengths from SQLite's record headers without hydrating row JSON
// or `timeline_text` payloads into JavaScript. Streamed text rows store `text: ""` in `row` and
// each chunk as a JSON string in `timeline_text`, so subtracting the 2 quote bytes per chunk yields
// the serialized JSON UTF-8 byte length of the full projected row.
const ROW_BYTES_EXPR =
  "octet_length(r.row) + CASE WHEN r.item_type IN ('assistant_message', 'reasoning') " +
  "THEN COALESCE((SELECT SUM(octet_length(t.text_json) - 2) FROM timeline_text t " +
  "WHERE t.scope_id = r.scope_id AND t.seq_start = r.seq_start), 0) ELSE 0 END";
const PAGE_SHAPE_COLUMNS = `r.seq_start, r.turn_id, r.turn_trigger, ${ROW_BYTES_EXPR} AS bytes`;

function toPageRowShape(record: PageShapeRecord): TimelinePageRowShape {
  return {
    seqStart: record.seq_start,
    turnId: record.turn_id ?? undefined,
    turnTrigger: record.turn_trigger === 1,
    bytes: record.bytes,
  };
}

/**
 * Lightweight index-walk adapter over the SQLite timeline tables for the shared page selector.
 * Scans only shape columns (`seq_start`, `turn_id`, `turn_trigger`), record byte lengths, and
 * source ranges during selection, hydrating full row payloads and streamed text chunks only for
 * selected rows.
 */
function createSqlitePageSource(sql: ReadSql, record: ScopeRecord): TimelinePageSource {
  const scopeId = record.id;
  return {
    hasActiveRows: record.active_count > 0,
    hasSourceRanges: () => lastSourceRange(sql, scopeId) !== undefined,
    *shapesAtOrBefore(atOrBefore: number) {
      for (const row of sql.iterate<PageShapeRecord>(
        `SELECT ${PAGE_SHAPE_COLUMNS} FROM timeline_rows r WHERE r.scope_id = ? AND r.retired_by IS NULL ` +
          "AND r.seq_start <= ? ORDER BY r.seq_start DESC",
        scopeId,
        atOrBefore,
      )) {
        yield toPageRowShape(row);
      }
    },
    *shapesAfter(afterSeq: number) {
      for (const row of sql.iterate<PageShapeRecord>(
        `SELECT ${PAGE_SHAPE_COLUMNS} FROM timeline_rows r WHERE r.scope_id = ? AND r.retired_by IS NULL ` +
          "AND r.seq_start > ? ORDER BY r.seq_start",
        scopeId,
        afterSeq,
      )) {
        yield toPageRowShape(row);
      }
    },
    *sourceRangesFrom(startSeq: number) {
      // Ranges are disjoint and ordered: start from the one that may contain `startSeq`.
      const first =
        sql.get<{ start_seq: number }>(
          "SELECT start_seq FROM timeline_source_ranges WHERE scope_id = ? AND start_seq <= ? " +
            "ORDER BY start_seq DESC LIMIT 1",
          scopeId,
          startSeq,
        )?.start_seq ?? Number.MIN_SAFE_INTEGER;
      for (const range of sql.iterate<SourceRangeRecord>(
        "SELECT start_seq, end_seq, row_seq_start FROM timeline_source_ranges " +
          "WHERE scope_id = ? AND start_seq >= ? ORDER BY start_seq",
        scopeId,
        first,
      )) {
        if (range.end_seq < startSeq) continue;
        yield {
          startSeq: range.start_seq,
          endSeq: range.end_seq,
          rowSeqStart: range.row_seq_start,
        };
      }
    },
    rowBytesAt: (seqStart: number) =>
      sql.get<{ bytes: number }>(
        `SELECT ${ROW_BYTES_EXPR} AS bytes FROM timeline_rows r WHERE r.scope_id = ? AND r.seq_start = ?`,
        scopeId,
        seqStart,
      )!.bytes,
    spanStartAtOrBefore: (seqStart: number) =>
      sql.get<{ seq_start: number }>(
        `SELECT seq_start FROM timeline_rows WHERE ${ACTIVE} AND span_start = 1 ` +
          "AND seq_start <= ? ORDER BY seq_start DESC LIMIT 1",
        scopeId,
        seqStart,
      )!.seq_start,
    hasActiveAnchorIn: (startSeq: number, endSeq: number) =>
      sql.get(
        `SELECT 1 FROM timeline_rows WHERE ${ACTIVE} AND seq_start >= ? AND seq_start < ? LIMIT 1`,
        scopeId,
        startSeq,
        endSeq,
      ) !== undefined,
    retirementAt: (seq: number) => {
      const retirement = sql.get<RetirementRecord>(
        "SELECT seq, retire_from_seq FROM timeline_retirements WHERE scope_id = ? AND seq = ?",
        scopeId,
        seq,
      );
      return retirement
        ? { seq: retirement.seq, retireFromSeq: retirement.retire_from_seq }
        : undefined;
    },
    retirementsInRange: (startSeq: number, endSeq: number) =>
      sql
        .all<RetirementRecord>(
          "SELECT seq, retire_from_seq FROM timeline_retirements " +
            "WHERE scope_id = ? AND seq >= ? AND seq <= ? ORDER BY seq",
          scopeId,
          startSeq,
          endSeq,
        )
        .map((retirement) => ({
          seq: retirement.seq,
          retireFromSeq: retirement.retire_from_seq,
        })),
    readActiveRows: (range) => readActiveRows(sql, scopeId, range, record.retirement_count === 0),
    readRowsAt: (seqStarts) =>
      withTexts(
        sql,
        scopeId,
        sql
          .all<RowRecord>(
            "SELECT seq_start, item_type, row FROM timeline_rows WHERE scope_id = ? " +
              "AND seq_start IN (SELECT value FROM json_each(?)) ORDER BY seq_start",
            scopeId,
            JSON.stringify(seqStarts),
          )
          .map(parseRow),
      ),
  };
}

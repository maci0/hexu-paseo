import {
  findTimelineTurnFooter,
  continuesMetricTurn,
  continuesTimelineTurn,
  isTimelineTurnTrigger,
} from "@getpaseo/protocol/timeline-turn";
import type {
  AgentMetric,
  AgentProvider,
  AgentTimelineItem,
  ToolCallDetail,
} from "./agent-sdk-types.js";
import { timelineItemIdentity } from "@getpaseo/protocol/timeline-identity";

import type { AgentTimelineRow, TimelinePromptWindow } from "./agent-timeline-store-types.js";
import {
  STREAMED_TEXT_TRUNCATED,
  appendStreamedTextState,
  extractStreamedText,
  jsonStringContentBytes,
  limitAgentTimelineItemContent,
} from "./agent-timeline-content.js";
import {
  continuesAssistantMessage,
  isAssistantStreamInterruption,
  lastAssistantMessageText,
} from "./assistant-message.js";
export { isAssistantStreamInterruption };

export type TimelineProjectionMode = "canonical" | "projected";

export const SEARCH_SOURCE_PAGE_SIZE = 512;

export interface TimelineSearchRow {
  seqStart: number;
  seqEnd: number;
  item: { type: "user_message" | "assistant_message"; text: string };
}

/** A message's text, bounded as every read of its item is. */
export function toTimelineSearchRow(
  seqStart: number,
  seqEnd: number,
  item: Extract<AgentTimelineItem, { type: "user_message" | "assistant_message" }>,
): TimelineSearchRow {
  const bounded = limitAgentTimelineItemContent(item) as typeof item;
  return { seqStart, seqEnd, item: { type: item.type, text: bounded.text } };
}

export interface TimelineSearchPage {
  rows: TimelineSearchRow[];
  endSeq: number;
  /** Set when this read built and stored the page's mask. */
  masked?: boolean;
}

export interface TimelineSeqRange {
  startSeq: number;
  endSeq: number;
}

export type TimelineProjectionKind =
  | "assistant_merge"
  | "reasoning_merge"
  | "tool_lifecycle"
  | "identity";
export type TimelineLimitDirection = "tail" | "before" | "after";

export interface TimelineProjectionEntry {
  item: AgentTimelineItem;
  provider?: AgentProvider;
  turnId?: string;
  providerMessageId?: string;
  providerPromptText?: string;
  rejected?: boolean;
  turnMetrics?: AgentMetric[];
  timestamp: string;
  seqStart: number;
  seqEnd: number;
  sourceSeqRanges: TimelineSeqRange[];
  collapsed: TimelineProjectionKind[];
}

type WorkingEntry = TimelineProjectionEntry;

export interface CommittedTimelineEntry {
  seq: number;
  item: AgentTimelineItem;
}

/**
 * A rewind's record: the rows anchored in `[retireFromSeq, seq)` left the active conversation.
 * `seq` is the retirement's own position in the change sequence.
 */
export interface TimelineRetirement {
  seq: number;
  retireFromSeq: number;
}

function appendRangeToRanges(
  ranges: TimelineSeqRange[],
  startSeq: number,
  endSeq: number,
): TimelineSeqRange[] {
  // An inverted range expands to no seqs, so it appends nothing.
  if (startSeq > endSeq) {
    return ranges;
  }
  if (ranges.length === 0) {
    return [{ startSeq, endSeq }];
  }

  const next = [...ranges];
  const last = next[next.length - 1];
  if (!last) {
    return [{ startSeq, endSeq }];
  }

  if (startSeq <= last.endSeq + 1) {
    next[next.length - 1] = { startSeq: last.startSeq, endSeq: Math.max(last.endSeq, endSeq) };
    return next;
  }

  next.push({ startSeq, endSeq });
  return next;
}

function mergeSeqRanges(
  existing: TimelineSeqRange[],
  incoming: TimelineSeqRange[],
): TimelineSeqRange[] {
  let merged = [...existing];
  for (const range of incoming) {
    merged = appendRangeToRanges(merged, range.startSeq, range.endSeq);
  }
  return merged;
}

function mergeToolCallDetail(existing: ToolCallDetail, incoming: ToolCallDetail): ToolCallDetail {
  if (existing.type === "unknown" && incoming.type !== "unknown") {
    return incoming;
  }
  if (incoming.type === "unknown" && existing.type !== "unknown") {
    return existing;
  }
  return incoming;
}

/** Fold a later update for the same tool call into the one it follows. */
export function mergeToolCallItems(
  existing: Extract<AgentTimelineItem, { type: "tool_call" }>,
  incoming: Extract<AgentTimelineItem, { type: "tool_call" }>,
): Extract<AgentTimelineItem, { type: "tool_call" }> {
  const mergedDetail = mergeToolCallDetail(existing.detail, incoming.detail);
  const mergedMetadata =
    existing.metadata || incoming.metadata
      ? { ...existing.metadata, ...incoming.metadata }
      : undefined;

  const merged: Extract<AgentTimelineItem, { type: "tool_call" }> = {
    ...existing,
    ...incoming,
    detail: mergedDetail,
    metadata: mergedMetadata,
  };

  if (incoming.status === "failed") {
    merged.error = incoming.error;
  } else if (incoming.status === "completed" || incoming.status === "canceled") {
    merged.error = null;
  } else if (incoming.error !== undefined) {
    merged.error = incoming.error;
  }

  return merged;
}

function makeCanonicalEntries(rows: readonly AgentTimelineRow[]): WorkingEntry[] {
  return rows.map((row) => {
    if ("seqStart" in row) return { ...(row as ProjectedTimelineRow) };
    return {
      item: row.item,
      timestamp: row.timestamp,
      ...(row.provider ? { provider: row.provider } : {}),
      ...(row.turnId ? { turnId: row.turnId } : {}),
      ...(row.providerMessageId ? { providerMessageId: row.providerMessageId } : {}),
      ...(row.providerPromptText !== undefined
        ? { providerPromptText: row.providerPromptText }
        : {}),
      ...(row.rejected ? { rejected: true } : {}),
      ...(row.turnMetrics ? { turnMetrics: row.turnMetrics } : {}),
      seqStart: row.seq,
      seqEnd: row.seq,
      sourceSeqRanges: [{ startSeq: row.seq, endSeq: row.seq }],
      collapsed: [],
    };
  });
}

function mergeIdentityMetadata(
  existing: WorkingEntry,
  entry: WorkingEntry,
  collapseKind: TimelineProjectionKind,
): Pick<WorkingEntry, "sourceSeqRanges" | "collapsed"> {
  return {
    sourceSeqRanges: mergeSeqRanges(existing.sourceSeqRanges, entry.sourceSeqRanges),
    collapsed: existing.collapsed.includes(collapseKind)
      ? existing.collapsed
      : [...existing.collapsed, collapseKind],
  };
}

function mergeIdentityEntries(existing: WorkingEntry, entry: WorkingEntry): WorkingEntry | null {
  switch (entry.item.type) {
    case "tool_call":
      if (existing.item.type !== "tool_call" || existing.turnId !== entry.turnId) return null;
      return {
        ...existing,
        item: mergeToolCallItems(existing.item, entry.item),
        timestamp: entry.timestamp,
        seqEnd: Math.max(existing.seqEnd, entry.seqEnd),
        ...(entry.turnMetrics ? { turnMetrics: entry.turnMetrics } : {}),
        ...mergeIdentityMetadata(existing, entry, "tool_lifecycle"),
      };
    case "plugin":
      if (existing.item.type !== "plugin") return null;
      return {
        ...(existing.turnId === entry.turnId && existing.turnMetrics
          ? { turnMetrics: existing.turnMetrics }
          : {}),
        ...entry,
        seqStart: existing.seqStart,
        ...mergeIdentityMetadata(existing, entry, "identity"),
      };
    default:
      return null;
  }
}

function collapseByIdentity(entries: readonly WorkingEntry[]): WorkingEntry[] {
  const output: WorkingEntry[] = [];
  const indexByIdentity = new Map<string, number>();

  for (const entry of entries) {
    const identity = timelineItemIdentity(entry.item);
    if (identity === null) {
      output.push(entry);
      continue;
    }

    const existingIndex = indexByIdentity.get(identity);
    if (existingIndex === undefined) {
      indexByIdentity.set(identity, output.length);
      output.push(entry);
      continue;
    }

    const existing = output[existingIndex];
    const merged = existing ? mergeIdentityEntries(existing, entry) : null;
    if (!merged) {
      indexByIdentity.set(identity, output.length);
      output.push(entry);
      continue;
    }
    output[existingIndex] = merged;
  }

  return output;
}

function mergeReasoningChunks(entries: readonly WorkingEntry[]): WorkingEntry[] {
  const output: WorkingEntry[] = [];

  for (const entry of entries) {
    const previous = output[output.length - 1];
    const shouldMerge =
      previous &&
      previous.item.type === "reasoning" &&
      entry.item.type === "reasoning" &&
      previous.seqEnd + 1 === entry.seqStart &&
      previous.turnId === entry.turnId;

    if (!shouldMerge || !previous) {
      output.push(entry);
      continue;
    }
    const previousReasoning = previous.item as Extract<AgentTimelineItem, { type: "reasoning" }>;
    const entryReasoning = entry.item as Extract<AgentTimelineItem, { type: "reasoning" }>;

    const collapsedKinds = new Set<TimelineProjectionKind>([
      ...previous.collapsed,
      ...entry.collapsed,
      "reasoning_merge",
    ]);

    output[output.length - 1] = {
      ...previous,
      item: {
        type: "reasoning",
        text: `${previousReasoning.text}${entryReasoning.text}`,
      },
      timestamp: entry.timestamp,
      seqEnd: entry.seqEnd,
      ...(entry.turnMetrics ? { turnMetrics: entry.turnMetrics } : {}),
      sourceSeqRanges: mergeSeqRanges(previous.sourceSeqRanges, entry.sourceSeqRanges),
      collapsed: Array.from(collapsedKinds),
    };
  }

  return output;
}

/**
 * The index of the row in `rows` that `entry` continues, or null when `entry` starts a new
 * row. A chunk continues the assistant message right before it. A chunk that carries a
 * provider message id also continues its message across out-of-band interruption rows
 * (notices, plugin markers, and daemon-delivered agent/system message tool calls) that land
 * between chunks, but never crosses a user_message or model tool_call boundary.
 */
function assistantContinuationIndex(
  rows: readonly WorkingEntry[],
  entry: WorkingEntry,
): number | null {
  if (entry.item.type !== "assistant_message") return null;
  let index = rows.length - 1;
  let coveredThrough = rows[index]?.seqEnd ?? Number.NEGATIVE_INFINITY;
  while (index >= 0 && isAssistantStreamInterruption(rows[index].item)) {
    index -= 1;
    coveredThrough = Math.max(coveredThrough, rows[index]?.seqEnd ?? coveredThrough);
  }
  const previous = rows[index];
  if (!previous || !continuesAssistantMessage(previous, entry)) return null;
  const skipsRow = index < rows.length - 1;
  // An out-of-band row can interrupt a stream, but only the same provider message can join across it.
  if (
    skipsRow &&
    (entry.item.messageId === undefined ||
      previous.item.type !== "assistant_message" ||
      previous.item.messageId !== entry.item.messageId)
  ) {
    return null;
  }
  return coveredThrough + 1 === entry.seqStart ? index : null;
}

export function mergeAssistantEntries(
  previous: ProjectedTimelineRow,
  entry: ProjectedTimelineRow,
): ProjectedTimelineRow;
export function mergeAssistantEntries(previous: WorkingEntry, entry: WorkingEntry): WorkingEntry;
export function mergeAssistantEntries(previous: WorkingEntry, entry: WorkingEntry): WorkingEntry {
  const previousAssistant = previous.item as Extract<
    AgentTimelineItem,
    { type: "assistant_message" }
  >;
  const entryAssistant = entry.item as Extract<AgentTimelineItem, { type: "assistant_message" }>;

  const collapsedKinds = new Set<TimelineProjectionKind>([
    ...previous.collapsed,
    ...entry.collapsed,
    "assistant_merge",
  ]);

  return {
    ...previous,
    item: {
      type: "assistant_message",
      text: `${previousAssistant.text}${entryAssistant.text}`,
      ...(previousAssistant.messageId ? { messageId: previousAssistant.messageId } : {}),
    },
    timestamp: entry.timestamp,
    seqEnd: Math.max(previous.seqEnd, entry.seqEnd),
    sourceSeqRanges: mergeSeqRanges(previous.sourceSeqRanges, entry.sourceSeqRanges),
    collapsed: Array.from(collapsedKinds),
    // The turn's stats ride on its last row, which is the later chunk of a merged message.
    ...(entry.turnMetrics ? { turnMetrics: entry.turnMetrics } : {}),
  };
}

function mergeAssistantChunks(entries: readonly WorkingEntry[]): WorkingEntry[] {
  const output: WorkingEntry[] = [];

  for (const entry of entries) {
    const index = assistantContinuationIndex(output, entry);
    if (index === null) {
      output.push(entry);
      continue;
    }
    output[index] = mergeAssistantEntries(output[index], entry);
  }

  return output;
}

/** A retained item. `seq` is its latest source event, not its display anchor. */
export type ProjectedTimelineRow = AgentTimelineRow & TimelineProjectionEntry;

/**
 * How a new source row lands in a projection:
 * - `identity`: it updates `identityRow`, the active row with the same item identity;
 * - `adjacent`: it continues `lastRow`, the last active row (streamed assistant or reasoning text);
 * - `new`: it becomes a new last row.
 * The result is the whole projected row. For `adjacent`, a merged text is `lastRow`'s text followed
 * by the new chunk, so a `lastRow` passed with empty text yields the chunk alone.
 */
export type TimelineRowFold =
  | { kind: "identity"; row: ProjectedTimelineRow }
  | { kind: "adjacent"; row: ProjectedTimelineRow }
  | { kind: "new"; row: ProjectedTimelineRow };

export function foldTimelineRow(input: {
  row: AgentTimelineRow;
  /** The row the projection holds for `timelineItemIdentity(row.item)`, if any. */
  identityRow: ProjectedTimelineRow | undefined;
  lastRow: ProjectedTimelineRow | undefined;
}): TimelineRowFold {
  const entry = makeCanonicalEntries([input.row])[0];
  const merged = input.identityRow ? mergeIdentityEntries(input.identityRow, entry) : null;
  if (merged) {
    return {
      kind: "identity",
      row: { ...merged, item: limitAgentTimelineItemContent(merged.item), seq: merged.seqEnd },
    };
  }
  const previous = input.lastRow;
  const adjacent = previous
    ? mergeReasoningChunks(mergeAssistantChunks([previous, entry]))
    : [entry];
  if (previous && adjacent.length === 1) {
    return { kind: "adjacent", row: { ...adjacent[0], seq: adjacent[0].seqEnd } };
  }
  return { kind: "new", row: { ...entry, seq: entry.seqEnd } };
}

/**
 * Merges neighbouring retirements that no active row separates. Merging keeps the meaning (drop
 * rows anchored in `[retireFromSeq, seq)`) and bounds the count by the active rows in the span.
 */
export function coalesceTimelineRetirements(
  retirements: readonly TimelineRetirement[],
  hasActiveAnchorIn: (startSeq: number, endSeq: number) => boolean,
): TimelineRetirement[] {
  const coalesced: TimelineRetirement[] = [];
  for (const retirement of retirements) {
    const previous = coalesced.at(-1);
    if (previous && !hasActiveAnchorIn(previous.seq, retirement.retireFromSeq)) {
      coalesced[coalesced.length - 1] = {
        seq: retirement.seq,
        retireFromSeq: Math.min(previous.retireFromSeq, retirement.retireFromSeq),
      };
      continue;
    }
    coalesced.push({ ...retirement });
  }
  return coalesced;
}

const projectedRowByteLengthCache = new WeakMap<ProjectedTimelineRow, number>();

function projectedRowJsonBytes(row: ProjectedTimelineRow): number {
  const cached = projectedRowByteLengthCache.get(row);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(JSON.stringify(row), "utf8");
  projectedRowByteLengthCache.set(row, bytes);
  return bytes;
}

/** Owns projected state; source events are consumed, never retained. */
export class TimelineProjection {
  private readonly rows: ProjectedTimelineRow[] = [];
  private readonly identities = new Map<string, number>();

  // Every source seq in order. `rowIndex` -1 marks seqs covered without an active row: the rows a
  // rewind retired, and each retirement's own seq. Forward pages advance through them.
  private readonly sourceRanges: { startSeq: number; endSeq: number; rowIndex: number }[] = [];
  private readonly retirements: TimelineRetirement[] = [];
  private readonly retiredIdentities = new Set<string>();
  private readonly retiredTurnIds = new Set<string>();
  // Tracks retained JSON content bytes per chunk (matching SQLite; STREAMED_TEXT_TRUNCATED when
  // truncated) so streaming is O(1) per chunk and split surrogate pairs truncate identically.
  private readonly textContentBytes = new Map<number, number>();
  private activeSegmentStartSeq = 0;

  constructor(rows: readonly AgentTimelineRow[] = []) {
    for (const row of rows) this.appendProjected(row);
    let prevStartSeq = Number.NEGATIVE_INFINITY;
    let needsSort = false;
    for (let rowIndex = 0; rowIndex < this.rows.length; rowIndex++) {
      const ranges = this.rows[rowIndex].sourceSeqRanges;
      for (let j = 0; j < ranges.length; j++) {
        const range = ranges[j];
        if (range.startSeq < prevStartSeq) needsSort = true;
        prevStartSeq = range.startSeq;
        this.sourceRanges.push({
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          rowIndex,
        });
      }
    }
    if (needsSort) {
      this.sourceRanges.sort((a, b) => a.startSeq - b.startSeq);
    }
  }

  append(row: AgentTimelineRow): ProjectedTimelineRow {
    const rowIndex = this.appendProjected(row);
    const last = this.sourceRanges.at(-1);
    if (last && last.rowIndex === rowIndex && last.endSeq + 1 === row.seq) {
      last.endSeq = row.seq;
    } else {
      this.sourceRanges.push({ startSeq: row.seq, endSeq: row.seq, rowIndex });
    }
    return { ...this.rows[rowIndex] };
  }

  private appendProjected(row: AgentTimelineRow): number {
    const identity = timelineItemIdentity(row.item);
    const index = identity === null ? undefined : this.identities.get(identity);
    const last = this.rows.at(-1);
    const isTextRow = row.item.type === "assistant_message" || row.item.type === "reasoning";
    // Pass an empty-text placeholder when folding text rows so already-truncated or large
    // accumulated text is never re-concatenated before checking the byte budget.
    const lastForFold =
      isTextRow &&
      last &&
      (last.item.type === "assistant_message" || last.item.type === "reasoning")
        ? { ...last, item: { ...last.item, text: "" } }
        : last;
    const fold = foldTimelineRow({
      row,
      identityRow: index === undefined ? undefined : this.rows[index],
      lastRow: lastForFold,
    });
    if (fold.kind === "identity" && index !== undefined) {
      this.rows[index] = fold.row;
      return index;
    }
    if (fold.kind === "adjacent" && last) {
      this.rows[this.rows.length - 1] = this.boundMergedText(
        last,
        fold.row,
        extractStreamedText(row.item),
      );
      return this.rows.length - 1;
    }
    const entry = fold.row;
    const continued = assistantContinuationIndex(this.rows, entry);
    if (continued !== null) {
      const previous = this.rows[continued];
      const mergedText = mergeAssistantEntries(
        previous.item.type === "assistant_message"
          ? { ...previous, item: { ...previous.item, text: "" } }
          : previous,
        entry,
      );
      this.rows[continued] = this.boundMergedText(
        previous,
        { ...mergedText, seq: mergedText.seqEnd },
        extractStreamedText(entry.item),
      );
      return continued;
    }
    if (entry.item.type === "provider_switch") {
      this.resetProviderSegment(entry.seqStart);
    }
    const boundedEntry = this.boundNewTextRow(entry);
    if (identity !== null) this.identities.set(identity, this.rows.length);
    this.rows.push(boundedEntry);
    return this.rows.length - 1;
  }

  private boundNewTextRow(entry: ProjectedTimelineRow): ProjectedTimelineRow {
    if (entry.item.type !== "assistant_message" && entry.item.type !== "reasoning") {
      return entry;
    }
    const state = appendStreamedTextState({
      item: entry.item,
      chunk: entry.item.text,
      previousBytes: 0,
    });
    this.textContentBytes.set(entry.seqStart, state.nextBytes);
    if (!state.truncated) return entry;
    return {
      ...entry,
      item: { ...entry.item, text: `${state.text}${state.marker}` },
    };
  }

  private boundMergedText(
    previous: ProjectedTimelineRow,
    merged: ProjectedTimelineRow,
    incomingText: string,
  ): ProjectedTimelineRow {
    if (
      (previous.item.type !== "assistant_message" && previous.item.type !== "reasoning") ||
      (merged.item.type !== "assistant_message" && merged.item.type !== "reasoning")
    ) {
      return merged;
    }
    const previousBytes =
      this.textContentBytes.get(previous.seqStart) ?? jsonStringContentBytes(previous.item.text);
    const state = appendStreamedTextState({
      item: merged.item,
      chunk: incomingText,
      previousBytes,
    });
    this.textContentBytes.set(previous.seqStart, state.nextBytes);
    if (previousBytes === STREAMED_TEXT_TRUNCATED) {
      return { ...merged, item: { ...previous.item } };
    }
    return {
      ...merged,
      item: {
        ...merged.item,
        text: `${previous.item.text}${state.text}${state.marker}`,
      },
    };
  }

  getRows(): ProjectedTimelineRow[] {
    return this.rows.map((row) => ({ ...row }));
  }

  getPromptRows(window?: TimelinePromptWindow): ProjectedTimelineRow[] {
    if (!window) return this.rows.filter((row) => row.item.type === "user_message");
    const before = window.direction === "before";
    const cursor = window.cursorSeq ?? (before ? Number.MAX_SAFE_INTEGER : 0);
    const rows: ProjectedTimelineRow[] = [];
    if (before) {
      for (
        let i = this.firstRowAnchoredAtOrAfter(cursor) - 1;
        i >= 0 && rows.length < window.limit;
        i--
      ) {
        if (this.rows[i].item.type === "user_message") rows.push(this.rows[i]);
      }
      return rows.toReversed();
    }
    for (
      let i = this.firstRowAnchoredAtOrAfter(cursor + 1);
      i < this.rows.length && rows.length < window.limit;
      i++
    ) {
      if (this.rows[i].item.type === "user_message") rows.push(this.rows[i]);
    }
    return rows;
  }

  /**
   * Active projected rows anchored strictly before `beforeSeq` (or from the newest row when
   * omitted), newest first, without copying the full history.
   */
  rowsBefore(options: { beforeSeq?: number; limit: number }): ProjectedTimelineRow[] {
    return sliceProjectedRowsBefore(this.rows, options);
  }

  /**
   * Active projected rows anchored strictly after `afterSeq` (or from the oldest row when omitted),
   * oldest first, without copying the full history.
   */
  rowsAfter(options: { afterSeq?: number; limit: number }): ProjectedTimelineRow[] {
    return sliceProjectedRowsAfter(this.rows, options);
  }

  /**
   * Whether a new source row belongs to retired history: late output of a turn with no active
   * rows left, or a late update to a retired tool call. An update to an active item is never
   * retired, and plugin rows may reuse stable ids in later turns.
   */
  isRetired(row: Pick<AgentTimelineRow, "item" | "turnId">): boolean {
    if (row.turnId !== undefined && this.retiredTurnIds.has(row.turnId)) return true;
    const identity = timelineItemIdentity(row.item);
    if (identity === null || this.identities.has(identity)) return false;
    return this.retiredIdentities.has(identity);
  }

  /**
   * Starts a fresh provider segment at `markerSeq`. Tool-call live identities and retired keys from
   * the closed previous provider session are cleared so IDs in the new session cannot collide.
   */
  private resetProviderSegment(markerSeq: number): void {
    this.activeSegmentStartSeq = markerSeq;
    for (const [identity, rowIndex] of this.identities) {
      if (this.rows[rowIndex]?.item.type === "tool_call") {
        this.identities.delete(identity);
      }
    }
    this.retiredIdentities.clear();
    this.retiredTurnIds.clear();
  }

  getActiveSegmentStartSeq(): number {
    return this.activeSegmentStartSeq;
  }

  /**
   * Retires the active rows anchored at or after `retireFromSeq`. Rows are in anchor order, so they
   * form the display suffix. Their source seqs and the retirement's own seq stay covered.
   */
  retire(retirement: TimelineRetirement): ProjectedTimelineRow[] {
    const cut = this.firstRowAnchoredAtOrAfter(retirement.retireFromSeq);
    const retired = this.rows.splice(cut);
    const activeTurnIds = new Set(
      this.rows.filter((row) => row.seqStart > this.activeSegmentStartSeq).map((row) => row.turnId),
    );
    for (const row of retired) {
      this.textContentBytes.delete(row.seqStart);
      if (row.item.type === "tool_call") {
        const identity = timelineItemIdentity(row.item);
        if (identity !== null) this.retiredIdentities.add(identity);
      }
      if (row.turnId !== undefined && !activeTurnIds.has(row.turnId)) {
        this.retiredTurnIds.add(row.turnId);
      }
    }
    for (const [identity, index] of this.identities) {
      if (index >= cut) this.identities.delete(identity);
    }
    for (const range of this.sourceRanges) {
      if (range.rowIndex >= cut) range.rowIndex = -1;
    }
    this.sourceRanges.push({ startSeq: retirement.seq, endSeq: retirement.seq, rowIndex: -1 });
    this.retirements.push({ ...retirement });
    return retired;
  }

  private firstRowAnchoredAtOrAfter(seq: number): number {
    return firstRowAnchoredAtOrAfter(this.rows, seq);
  }

  private hasActiveAnchorIn(startSeq: number, endSeq: number): boolean {
    const index = this.firstRowAnchoredAtOrAfter(startSeq);
    return index < this.rows.length && this.rows[index].seqStart < endSeq;
  }

  get size(): number {
    return this.rows.length;
  }

  private firstSourceRangeEndingAtOrAfter(startSeq: number): number {
    let low = 0;
    let high = this.sourceRanges.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.sourceRanges[middle].endSeq < startSeq) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  searchRows(afterSeq: number, throughSeq: number): TimelineSearchPage {
    const start = this.firstSourceRangeEndingAtOrAfter(afterSeq + 1);
    const rows: TimelineSearchRow[] = [];
    let index = start;
    for (; index < Math.min(start + SEARCH_SOURCE_PAGE_SIZE, this.sourceRanges.length); index++) {
      const range = this.sourceRanges[index];
      if (range.endSeq > throughSeq) break;
      const row = this.rows[range.rowIndex];
      if (
        row?.seqEnd === range.endSeq &&
        (row.item.type === "user_message" || row.item.type === "assistant_message")
      )
        rows.push(toTimelineSearchRow(row.seqStart, row.seqEnd, row.item));
    }
    const endSeq =
      index - start === SEARCH_SOURCE_PAGE_SIZE ? this.sourceRanges[index - 1].endSeq : throughSeq;
    return { rows, endSeq };
  }

  /** Lightweight index-walk view over this projection for the shared timeline page selector. */
  pageSource() {
    const rows = this.rows;
    const sourceRanges = this.sourceRanges;
    const retirements = this.retirements;
    const hasActiveAnchorIn = (startSeq: number, endSeq: number) =>
      this.hasActiveAnchorIn(startSeq, endSeq);
    const toShape = (row: ProjectedTimelineRow) => ({
      seqStart: row.seqStart,
      turnId: row.turnId,
      turnTrigger: isTimelineTurnTrigger(row.item),
      bytes: projectedRowJsonBytes(row),
    });

    return {
      get hasActiveRows() {
        return rows.length > 0;
      },
      hasSourceRanges: () => sourceRanges.length > 0,
      *shapesAtOrBefore(atOrBefore: number) {
        for (let i = firstRowAnchoredAfter(rows, atOrBefore) - 1; i >= 0; i -= 1) {
          yield toShape(rows[i]);
        }
      },
      *shapesAfter(afterSeq: number) {
        for (let i = firstRowAnchoredAfter(rows, afterSeq); i < rows.length; i += 1) {
          yield toShape(rows[i]);
        }
      },
      *sourceRangesFrom(startSeq: number) {
        const start = lowerBound(sourceRanges, (range) => range.endSeq, startSeq);
        for (let i = start; i < sourceRanges.length; i += 1) {
          const range = sourceRanges[i];
          yield {
            startSeq: range.startSeq,
            endSeq: range.endSeq,
            rowSeqStart: range.rowIndex >= 0 ? rows[range.rowIndex].seqStart : null,
          };
        }
      },
      rowBytesAt: (seqStart: number): number =>
        projectedRowJsonBytes(rows[firstRowAnchoredAtOrAfter(rows, seqStart)]),
      spanStartAtOrBefore: (seqStart: number): number => {
        let start = rows[0].seqStart;
        let coveredEnd = rows[0].seqEnd;
        for (const row of rows) {
          if (row.seqStart > seqStart) break;
          if (row.seqStart > coveredEnd) start = row.seqStart;
          coveredEnd = Math.max(coveredEnd, row.seqEnd);
        }
        return start;
      },
      hasActiveAnchorIn,
      retirementAt: (seq: number): TimelineRetirement | undefined => {
        const match = retirements[lowerBound(retirements, (item) => item.seq, seq)];
        return match && match.seq === seq ? match : undefined;
      },
      retirementsInRange: (startSeq: number, endSeq: number): TimelineRetirement[] => {
        const inSpan: TimelineRetirement[] = [];
        const start = lowerBound(retirements, (item) => item.seq, startSeq);
        for (let i = start; i < retirements.length && retirements[i].seq <= endSeq; i += 1) {
          inSpan.push(retirements[i]);
        }
        return inSpan;
      },
      readActiveRows: (range: { fromSeq: number; beforeSeq?: number }): ProjectedTimelineRow[] => {
        const start = firstRowAnchoredAtOrAfter(rows, range.fromSeq);
        const end =
          range.beforeSeq === undefined
            ? rows.length
            : firstRowAnchoredAtOrAfter(rows, range.beforeSeq);
        return rows.slice(start, end);
      },
      readRowsAt: (seqStarts: readonly number[]): ProjectedTimelineRow[] =>
        seqStarts.map((seqStart) => rows[firstRowAnchoredAtOrAfter(rows, seqStart)]),
    };
  }

  getLastItem(seq: number): AgentTimelineItem | null {
    const last = this.sourceRanges.at(-1);
    return last?.endSeq === seq && last.rowIndex >= 0 ? this.rows[last.rowIndex].item : null;
  }

  walkActiveCommitsBack(visit: (entry: CommittedTimelineEntry) => boolean): void {
    const visitedRows = new Set<number>();
    for (let i = this.sourceRanges.length - 1; i >= 0; i -= 1) {
      const range = this.sourceRanges[i]!;
      if (range.rowIndex < 0 || visitedRows.has(range.rowIndex)) continue;
      visitedRows.add(range.rowIndex);
      const row = this.rows[range.rowIndex];
      if (!row) continue;
      if (visit({ seq: row.seq, item: row.item }) === false) break;
    }
  }

  getLastAssistantMessage(turnId?: string): string | null {
    return lastAssistantMessageText(this.rows, turnId);
  }

  enrichSubmittedUserMessage(
    clientMessageId: string,
    providerMessageId: string,
    options?: { providerPromptText?: string },
  ): ProjectedTimelineRow | null {
    const index = this.rows.findIndex(
      (row) => row.item.type === "user_message" && row.item.clientMessageId === clientMessageId,
    );
    if (index < 0) return null;
    this.rows[index] = {
      ...this.rows[index],
      providerMessageId,
      ...(options?.providerPromptText !== undefined
        ? { providerPromptText: options.providerPromptText }
        : {}),
    };
    return { ...this.rows[index] };
  }

  /**
   * Marks prompts belonging to a post-switch turn that failed before the provider established a
   * session as rejected, so the next retry still attaches the pre-switch handoff transcript.
   */
  markTurnPromptsRejected(turnId: string): number {
    const activeSegmentStartSeq = this.getActiveSegmentStartSeq();
    if (activeSegmentStartSeq <= 0) return 0;
    let updated = 0;
    for (let index = 0; index < this.rows.length; index += 1) {
      const row = this.rows[index];
      if (
        row.seqStart <= activeSegmentStartSeq ||
        row.item.type !== "user_message" ||
        row.turnId !== turnId ||
        row.rejected ||
        row.providerMessageId !== undefined
      ) {
        continue;
      }
      this.rows[index] = { ...row, rejected: true };
      updated += 1;
    }
    return updated;
  }

  /**
   * Puts a completed turn's metrics on the row the app hangs that turn's footer on.
   * Returns null when the turn has no such row.
   */
  stampTurnMetrics(metrics: AgentMetric[], turnId?: string): ProjectedTimelineRow | null {
    let last = this.lastRowIndexOfTurn(turnId);
    if (last === null) return null;
    const origin = this.rows[last];
    while (last + 1 < this.rows.length) {
      const row = this.rows[last + 1];
      if (!continuesMetricTurn(origin.turnId, row.turnId, isTimelineTurnTrigger(row.item))) break;
      last++;
    }
    const index = findTimelineTurnFooter(this.rowsEndingAt(last));
    if (index === null) return null;
    this.rows[index] = { ...this.rows[index], turnMetrics: metrics };
    return { ...this.rows[index] };
  }

  private *rowsEndingAt(last: number) {
    for (let position = last; position >= 0; position--) {
      const { item, turnId } = this.rows[position];
      yield { position, type: item.type, turnId, isTrigger: isTimelineTurnTrigger(item) };
    }
  }

  private lastRowIndexOfTurn(turnId: string | undefined): number | null {
    const tail = this.rows.length - 1;
    if (tail < 0) return null;
    if (turnId === undefined) return tail;
    const index = this.rows.findLastIndex(
      (row) => row.seqStart > this.activeSegmentStartSeq && row.turnId === turnId,
    );
    if (index >= 0) return index;
    // Rows replayed from provider history carry no turn id, so the turn is the
    // trailing one. A tail owned by another turn means this turn wrote no rows.
    return this.rows[tail].seqStart > this.activeSegmentStartSeq &&
      this.rows[tail].turnId === undefined
      ? tail
      : null;
  }
}

function lowerBound<T>(list: readonly T[], key: (item: T) => number, target: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (key(list[middle]) < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function firstRowAnchoredAtOrAfter(
  rows: readonly Pick<ProjectedTimelineRow, "seqStart">[],
  seq: number,
): number {
  return lowerBound(rows, (row) => row.seqStart, seq);
}

export function firstRowAnchoredAfter(
  rows: readonly Pick<ProjectedTimelineRow, "seqStart">[],
  seq: number,
): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (rows[middle].seqStart <= seq) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Slices active projected rows strictly before `beforeSeq` (or from the end when omitted), newest
 * first, touching only O(log N + limit) entries of `rows`.
 */
export function sliceProjectedRowsBefore(
  rows: readonly ProjectedTimelineRow[],
  options: { beforeSeq?: number; limit: number },
): ProjectedTimelineRow[] {
  const limit = Math.max(0, Math.floor(options.limit));
  if (limit === 0 || rows.length === 0) return [];
  const end =
    options.beforeSeq === undefined
      ? rows.length
      : firstRowAnchoredAtOrAfter(rows, options.beforeSeq);
  const start = Math.max(0, end - limit);
  const result: ProjectedTimelineRow[] = [];
  for (let index = end - 1; index >= start; index -= 1) {
    result.push({ ...rows[index] });
  }
  return result;
}

/**
 * Slices active projected rows strictly after `afterSeq` (or from the start when omitted), oldest
 * first, touching only O(log N + limit) entries of `rows`.
 */
export function sliceProjectedRowsAfter(
  rows: readonly ProjectedTimelineRow[],
  options: { afterSeq?: number; limit: number },
): ProjectedTimelineRow[] {
  const limit = Math.max(0, Math.floor(options.limit));
  if (limit === 0 || rows.length === 0) return [];
  const start = options.afterSeq === undefined ? 0 : firstRowAnchoredAfter(rows, options.afterSeq);
  const end = Math.min(rows.length, start + limit);
  const result: ProjectedTimelineRow[] = [];
  for (let index = start; index < end; index += 1) {
    result.push({ ...rows[index] });
  }
  return result;
}

export function projectTimelineRows(input: {
  rows: readonly AgentTimelineRow[];
  mode: TimelineProjectionMode;
}): TimelineProjectionEntry[] {
  const canonical = makeCanonicalEntries(input.rows);
  if (input.mode === "canonical") {
    return canonical;
  }

  const toolCollapsed = collapseByIdentity(canonical);
  const assistantMerged = mergeAssistantChunks(toolCollapsed);
  return mergeReasoningChunks(assistantMerged);
}
/**
 * Select a timeline window based on projected-entry count, then map it back to
 * contiguous canonical rows. This avoids cutting through merged assistant
 * chunks when callers request canonical rows with a bounded limit.
 */
export function selectTimelineWindowByProjectedLimit(input: {
  rows: readonly AgentTimelineRow[];
  direction: TimelineLimitDirection;
  limit: number;
}): ProjectedWindowSelection {
  const { rows, direction } = input;
  const limit = Math.max(0, Math.floor(input.limit));
  const canonical = makeCanonicalEntries(rows);
  const projectedAll = mergeReasoningChunks(mergeAssistantChunks(collapseByIdentity(canonical)));

  if (projectedAll.length === 0) {
    return {
      projectedEntries: [],
      selectedRows: [],
      minSeq: null,
      maxSeq: null,
    };
  }

  let projectedEntries: typeof projectedAll;
  if (limit === 0 || limit >= projectedAll.length) {
    projectedEntries = projectedAll;
  } else if (direction === "after") {
    projectedEntries = projectedAll.slice(0, limit);
  } else {
    projectedEntries = projectedAll.slice(projectedAll.length - limit);
  }

  if (projectedEntries.length === 0) {
    return {
      projectedEntries: [],
      selectedRows: [],
      minSeq: null,
      maxSeq: null,
    };
  }

  const computeWindowBounds = (entries: readonly TimelineProjectionEntry[]) => {
    let minSeq = Number.POSITIVE_INFINITY;
    let maxSeq = Number.NEGATIVE_INFINITY;
    for (const entry of entries) {
      if (entry.seqStart < minSeq) {
        minSeq = entry.seqStart;
      }
      if (entry.seqEnd > maxSeq) {
        maxSeq = entry.seqEnd;
      }
    }
    return { minSeq, maxSeq };
  };

  let { minSeq, maxSeq } = computeWindowBounds(projectedEntries);
  let expandedEntries: typeof projectedAll;

  // Expand to include any projected entries that overlap the selected canonical
  // range. Tool lifecycle collapse can produce non-monotonic seqEnd values,
  // which would otherwise create cursor gaps.
  // Because projectedAll is ordered by seqStart, maximal overlapping intervals
  // form contiguous components that can be merged in a single O(N) pass.
  let sorted = true;
  for (let i = 1; i < projectedAll.length; i += 1) {
    if (projectedAll[i].seqStart < projectedAll[i - 1].seqStart) {
      sorted = false;
      break;
    }
  }

  if (sorted) {
    let rangeStart = -1;
    let rangeEnd = -1;
    let compStart = 0;
    let compMin = projectedAll[0].seqStart;
    let compMax = projectedAll[0].seqEnd;

    const flushComponent = (compEnd: number) => {
      if (compMin <= maxSeq && compMax >= minSeq) {
        if (rangeStart === -1) {
          rangeStart = compStart;
          minSeq = compMin;
        }
        rangeEnd = compEnd;
        if (compMax > maxSeq) {
          maxSeq = compMax;
        }
      }
    };

    for (let i = 1; i < projectedAll.length; i += 1) {
      const entry = projectedAll[i];
      if (entry.seqStart <= compMax) {
        if (entry.seqEnd > compMax) {
          compMax = entry.seqEnd;
        }
      } else {
        flushComponent(i);
        compStart = i;
        compMin = entry.seqStart;
        compMax = entry.seqEnd;
      }
    }
    flushComponent(projectedAll.length);
    expandedEntries = rangeStart === -1 ? [] : projectedAll.slice(rangeStart, rangeEnd);
  } else {
    expandedEntries = projectedEntries;
    for (let iteration = 0; iteration < projectedAll.length + 1; iteration += 1) {
      const overlapping = projectedAll.filter(
        (entry) => entry.seqStart <= maxSeq && entry.seqEnd >= minSeq,
      );
      const nextBounds = computeWindowBounds(overlapping);
      if (
        overlapping.length === expandedEntries.length &&
        nextBounds.minSeq === minSeq &&
        nextBounds.maxSeq === maxSeq
      ) {
        expandedEntries = overlapping;
        break;
      }
      expandedEntries = overlapping;
      minSeq = nextBounds.minSeq;
      maxSeq = nextBounds.maxSeq;
    }
  }

  const selectedRows = rows.filter((row) => row.seq >= minSeq && row.seq <= maxSeq);

  return {
    projectedEntries: expandedEntries,
    selectedRows,
    minSeq: Number.isFinite(minSeq) ? minSeq : null,
    maxSeq: Number.isFinite(maxSeq) ? maxSeq : null,
  };
}

function firstSourceSeqInRange(
  entry: TimelineProjectionEntry,
  startSeq: number,
  endSeq: number,
): number | null {
  const ranges = entry.sourceSeqRanges;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    const firstSeq = range.startSeq > startSeq ? range.startSeq : startSeq;
    const lastSeq = range.endSeq < endSeq ? range.endSeq : endSeq;
    if (firstSeq <= lastSeq) return firstSeq;
  }
  return null;
}

function siftDownMaxHeap(
  entries: TimelineProjectionEntry[],
  indices: number[],
  seqs: number[],
  size: number,
  start: number,
): void {
  let pos = start;
  const entry = entries[pos];
  const index = indices[pos];
  const seq = seqs[pos];

  for (;;) {
    let child = (pos << 1) + 1;
    if (child >= size) break;
    const right = child + 1;
    if (
      right < size &&
      (seqs[right] > seqs[child] ||
        (seqs[right] === seqs[child] && indices[right] > indices[child]))
    ) {
      child = right;
    }
    const childSeq = seqs[child];
    const childIdx = indices[child];
    if (seq > childSeq || (seq === childSeq && index > childIdx)) {
      break;
    }
    entries[pos] = entries[child];
    indices[pos] = childIdx;
    seqs[pos] = childSeq;
    pos = child;
  }

  entries[pos] = entry;
  indices[pos] = index;
  seqs[pos] = seq;
}

function selectAllEligibleEntries(
  entries: readonly TimelineProjectionEntry[],
  startSeq: number,
  maxSeq: number,
): TimelineProjectionEntry[] {
  const selectedEntries: TimelineProjectionEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (firstSourceSeqInRange(entry, startSeq, maxSeq) !== null) {
      selectedEntries.push(entry);
    }
  }
  return selectedEntries;
}

function selectTopKEligibleEntries(
  entries: readonly TimelineProjectionEntry[],
  startSeq: number,
  maxSeq: number,
  limit: number,
): TimelineProjectionEntry[] {
  const selectedEntries: TimelineProjectionEntry[] = [];
  const selectedIndices: number[] = [];
  const selectedSeqs: number[] = [];
  let maxFirstSeq = Number.NEGATIVE_INFINITY;
  let heapBuilt = false;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const firstSourceSeq = firstSourceSeqInRange(entry, startSeq, maxSeq);
    if (firstSourceSeq === null) continue;

    if (selectedEntries.length < limit) {
      selectedEntries.push(entry);
      selectedIndices.push(i);
      selectedSeqs.push(firstSourceSeq);
      if (firstSourceSeq > maxFirstSeq) maxFirstSeq = firstSourceSeq;
      continue;
    }

    // Since entries are scanned in strictly increasing index order, any entry with
    // firstSourceSeq >= maxFirstSeq cannot beat the current top-K (even on equal
    // firstSourceSeq, every held entry has a strictly smaller index).
    if (!heapBuilt) {
      if (firstSourceSeq >= maxFirstSeq) continue;
      for (let k = (limit >>> 1) - 1; k >= 0; k--) {
        siftDownMaxHeap(selectedEntries, selectedIndices, selectedSeqs, limit, k);
      }
      heapBuilt = true;
    } else if (firstSourceSeq >= selectedSeqs[0]) {
      continue;
    }

    selectedEntries[0] = entry;
    selectedIndices[0] = i;
    selectedSeqs[0] = firstSourceSeq;
    siftDownMaxHeap(selectedEntries, selectedIndices, selectedSeqs, limit, 0);
  }

  if (!heapBuilt) return selectedEntries;

  const order: number[] = [];
  for (let k = 0; k < limit; k++) order.push(k);
  order.sort((a, b) => selectedIndices[a] - selectedIndices[b]);
  const ordered: TimelineProjectionEntry[] = [];
  for (let k = 0; k < limit; k++) ordered.push(selectedEntries[order[k]]);
  return ordered;
}

function computeContiguousEndSeqUnsorted(
  selectedEntries: readonly TimelineProjectionEntry[],
  covered: readonly TimelineSeqRange[],
  startSeq: number,
  maxSeq: number,
): number {
  const selectedRanges: TimelineSeqRange[] = [];
  for (let i = 0; i < selectedEntries.length; i++) {
    const ranges = selectedEntries[i].sourceSeqRanges;
    for (let j = 0; j < ranges.length; j++) {
      selectedRanges.push(ranges[j]);
    }
  }
  for (let i = 0; i < covered.length; i++) {
    selectedRanges.push(covered[i]);
  }
  selectedRanges.sort(
    (left, right) => left.startSeq - right.startSeq || left.endSeq - right.endSeq,
  );

  let endSeq = startSeq - 1;
  for (let i = 0; i < selectedRanges.length; i++) {
    const range = selectedRanges[i];
    if (range.endSeq <= endSeq) continue;
    if (range.startSeq > endSeq + 1) break;
    endSeq = range.endSeq < maxSeq ? range.endSeq : maxSeq;
    if (endSeq === maxSeq) break;
  }
  return endSeq;
}

function computeContiguousEndSeq(
  selectedEntries: readonly TimelineProjectionEntry[],
  covered: readonly TimelineSeqRange[],
  startSeq: number,
  maxSeq: number,
): number {
  let endSeq = startSeq - 1;
  let prevRangeStart = Number.NEGATIVE_INFINITY;
  let gapFound = false;

  for (let i = 0; i < selectedEntries.length; i++) {
    const ranges = selectedEntries[i].sourceSeqRanges;
    for (let j = 0; j < ranges.length; j++) {
      const range = ranges[j];
      if (range.startSeq < prevRangeStart) {
        return computeContiguousEndSeqUnsorted(selectedEntries, covered, startSeq, maxSeq);
      }
      prevRangeStart = range.startSeq;
      if (gapFound || range.endSeq <= endSeq) continue;
      if (range.startSeq > endSeq + 1) {
        gapFound = true;
        continue;
      }
      endSeq = range.endSeq < maxSeq ? range.endSeq : maxSeq;
      if (endSeq === maxSeq) return maxSeq;
    }
  }

  for (let i = 0; i < covered.length; i++) {
    const range = covered[i];
    if (range.startSeq < prevRangeStart) {
      return computeContiguousEndSeqUnsorted(selectedEntries, covered, startSeq, maxSeq);
    }
    prevRangeStart = range.startSeq;
    if (gapFound || range.endSeq <= endSeq) continue;
    if (range.startSeq > endSeq + 1) {
      gapFound = true;
      continue;
    }
    endSeq = range.endSeq < maxSeq ? range.endSeq : maxSeq;
    if (endSeq === maxSeq) return maxSeq;
  }

  return endSeq;
}

export function selectProjectedEntriesAfter(input: {
  entries: readonly TimelineProjectionEntry[];
  /** Seqs covered without an active row; they advance the cursor but add no entry. */
  covered?: readonly TimelineSeqRange[];
  startSeq: number;
  maxSeq: number;
  limit: number;
}): { entries: TimelineProjectionEntry[]; endSeq: number | null } {
  const { entries, startSeq, maxSeq } = input;
  if (startSeq > maxSeq) return { entries: [], endSeq: null };

  const limit = input.limit > 0 ? Math.floor(input.limit) : 0;
  const selectedEntries =
    limit === 0
      ? selectAllEligibleEntries(entries, startSeq, maxSeq)
      : selectTopKEligibleEntries(entries, startSeq, maxSeq, limit);

  const covered = input.covered ?? [];
  if (selectedEntries.length === 0 && covered.length === 0) return { entries: [], endSeq: null };

  // Wide projected entries can include future, discontiguous source ranges. The
  // page cursor advances only through source rows covered without a gap.
  const endSeq = computeContiguousEndSeq(selectedEntries, covered, startSeq, maxSeq);
  return {
    entries: selectedEntries,
    endSeq: endSeq >= startSeq ? endSeq : null,
  };
}

export function continuesProjectedTurn(
  previous: TimelineProjectionEntry,
  next: TimelineProjectionEntry,
): boolean {
  return continuesTimelineTurn(previous.turnId, next.turnId, isTimelineTurnTrigger(next.item));
}

/**
 * Apply a projected-count limit to a flat AgentTimelineItem[] without seq metadata.
 * Used by callers that only have items in hand (e.g. MCP tools reading
 * `agentManager.getTimeline`). Index position is treated as canonical seq.
 */
export interface ProjectedItemSelection {
  items: AgentTimelineItem[];
  totalProjected: number;
  shownProjected: number;
}

export function selectItemsByProjectedLimit(input: {
  items: readonly AgentTimelineItem[];
  direction: TimelineLimitDirection;
  limit: number;
}): ProjectedItemSelection {
  const rows: AgentTimelineRow[] = input.items.map((item, index) => ({
    seq: index + 1,
    timestamp: "",
    item,
  }));
  const projectedAll = projectTimelineRows({ rows, mode: "projected" });
  const window = selectTimelineWindowByProjectedLimit({
    rows,
    direction: input.direction,
    limit: input.limit,
  });
  return {
    items: window.selectedRows.map((row) => row.item),
    totalProjected: projectedAll.length,
    shownProjected: window.projectedEntries.length,
  };
}
interface ProjectedWindowSelection {
  projectedEntries: TimelineProjectionEntry[];
  selectedRows: AgentTimelineRow[];
  minSeq: number | null;
  maxSeq: number | null;
}

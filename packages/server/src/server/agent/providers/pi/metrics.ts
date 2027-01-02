import type { AgentMetric } from "../../agent-sdk-types.js";
import {
  buildPiLikeSessionMetrics,
  createPiLikeTurnReader,
  extractReplyUsage,
  nonEmptyLabel,
  nonnegativeCount,
} from "../pi-shared/metrics.js";
import { type MeasuredStep, ReplayedTurns } from "../turn-metrics.js";
import type { PiAgentMessage, PiSessionStats } from "./rpc-types.js";

function modelName(raw: Record<string, unknown>): string | null {
  const model = nonEmptyLabel(raw.responseModel) ?? nonEmptyLabel(raw.model);
  if (!model) return null;
  const level = nonEmptyLabel(raw.thinkingLevel);
  return level && level !== "off" ? `${model} (${level})` : model;
}

/** A reply as a step. Pi does not record time to first token; live turns time it. */
export function piReplyStep(
  message: PiAgentMessage,
  ttftMs: number | null = null,
): MeasuredStep | null {
  if (message.role !== "assistant") return null;
  const raw = message as Record<string, unknown>;
  const { tokens, costUsd } = extractReplyUsage(raw);
  const timestamp = nonnegativeCount(raw.timestamp);
  const durationMs = nonnegativeCount(raw.durationMs);
  return {
    model: modelName(raw),
    tokens,
    costUsd,
    durationMs: durationMs ?? null,
    ttftMs,
    endedAt: timestamp !== undefined && durationMs !== undefined ? timestamp + durationMs : null,
  };
}

const reader = createPiLikeTurnReader<PiAgentMessage>({
  replyStep: piReplyStep,
  // A tool result is stamped when the tool finished.
  toolRun: (message) => {
    if (message.role !== "toolResult") return undefined;
    const raw = message as Record<string, unknown>;
    const timestamp = nonnegativeCount(raw.timestamp);
    const durationMs = nonnegativeCount(raw.durationMs);
    if (timestamp === undefined || durationMs === undefined || durationMs > timestamp) return null;
    return [timestamp - durationMs, timestamp];
  },
});

export function piReplayedTurns(): ReplayedTurns<PiAgentMessage> {
  return new ReplayedTurns(reader);
}

export function piSessionMetrics(
  stats: PiSessionStats,
  lastReply: MeasuredStep | null,
): AgentMetric[] {
  return buildPiLikeSessionMetrics(stats, lastReply);
}

const CONTENT_START_EVENTS = new Set(["text_start", "thinking_start", "toolcall_start"]);

/**
 * Times a live reply's first token, on the adapter's clock: from when the request went out
 * (`turn_start`) to the reply's first content. A reply's `message_start` only arrives once
 * the response headers have, so it stands in for the request only when no `turn_start` came.
 */
export class PiFirstTokenTimer {
  private startedAt: number | null = null;
  private firstTokenAt: number | null = null;

  requestSent(now: number): void {
    this.startedAt = now;
    this.firstTokenAt = null;
  }

  replyStarted(now: number): void {
    if (this.startedAt === null) this.requestSent(now);
  }

  replyUpdated(event: { type: string; delta?: unknown }, now: number): void {
    if (this.startedAt === null || this.firstTokenAt !== null) return;
    const delta = typeof event.delta === "string" && event.delta.length > 0;
    if (CONTENT_START_EVENTS.has(event.type) || delta) this.firstTokenAt = now;
  }

  /** The reply's time to first token, once it ended; null when unseen. */
  replyEnded(): number | null {
    const ttft =
      this.startedAt !== null && this.firstTokenAt !== null
        ? this.firstTokenAt - this.startedAt
        : null;
    this.startedAt = null;
    this.firstTokenAt = null;
    return ttft;
  }
}

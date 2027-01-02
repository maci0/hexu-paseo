import type { AgentMetric } from "../../agent-sdk-types.js";
import {
  buildPiLikeSessionMetrics,
  createPiLikeTurnReader,
  extractReplyUsage,
  nonEmptyLabel,
  nonnegativeCount,
} from "../pi-shared/metrics.js";
import { type MeasuredStep, ReplayedTurns } from "../turn-metrics.js";
import type { OmpAgentMessage, OmpSessionStats } from "./rpc-types.js";

export function ompReplyStep(message: OmpAgentMessage): MeasuredStep | null {
  if (message.role !== "assistant") return null;
  const raw = message as Record<string, unknown>;
  const { tokens, costUsd } = extractReplyUsage(raw);
  const timestamp = nonnegativeCount(raw.timestamp);
  const duration = nonnegativeCount(raw.duration);
  const ttft = nonnegativeCount(raw.ttft);
  const completedAt = nonnegativeCount(raw.completedAt);
  const endedAt =
    completedAt ??
    (timestamp !== undefined && duration !== undefined ? timestamp + duration : undefined);
  return {
    model: nonEmptyLabel(raw.upstreamModel) ?? nonEmptyLabel(raw.model) ?? null,
    tokens,
    costUsd,
    durationMs: duration ?? null,
    ttftMs: ttft ?? null,
    endedAt: endedAt ?? null,
  };
}

const reader = createPiLikeTurnReader<OmpAgentMessage>({
  replyStep: ompReplyStep,
});

/** Replays an OMP transcript's turns. OMP does not record how long tools ran. */
export function ompReplayedTurns(): ReplayedTurns<OmpAgentMessage> {
  return new ReplayedTurns(reader);
}

export function ompSessionMetrics(
  stats: OmpSessionStats,
  lastReply: MeasuredStep | null,
): AgentMetric[] {
  const metrics = buildPiLikeSessionMetrics(stats, lastReply);
  if (stats.premiumRequests)
    metrics.push({ label: "Premium requests", value: String(stats.premiumRequests) });
  return metrics;
}

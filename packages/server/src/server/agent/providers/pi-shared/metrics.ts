import type { AgentMetric } from "../../agent-sdk-types.js";
import {
  type MeasuredStep,
  sessionTotalsMetrics,
  type TurnMessageReader,
} from "../turn-metrics.js";
import { isRecord } from "./record.js";

export function nonnegativeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function nonEmptyLabel(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const UNFINISHED_STOP_REASONS = new Set(["toolUse", "error", "aborted"]);

export function extractReplyUsage(raw: Record<string, unknown>): {
  tokens: MeasuredStep["tokens"];
  costUsd: number | null;
} {
  let tokens: MeasuredStep["tokens"] = null;
  let costUsd: number | null = null;
  const rawUsage = raw.usage;
  if (isRecord(rawUsage)) {
    const input = nonnegativeCount(rawUsage.input);
    const output = nonnegativeCount(rawUsage.output);
    const cacheRead = nonnegativeCount(rawUsage.cacheRead);
    const cacheWrite = nonnegativeCount(rawUsage.cacheWrite);
    if (
      input !== undefined &&
      output !== undefined &&
      cacheRead !== undefined &&
      cacheWrite !== undefined
    ) {
      tokens = { input, output, cacheRead, cacheWrite };
      const rawCost = rawUsage.cost;
      if (isRecord(rawCost)) {
        costUsd = nonnegativeCount(rawCost.total) ?? null;
      }
    }
  }
  return { tokens, costUsd };
}

interface PiLikeTurnMessage {
  role: string;
  errorMessage?: unknown;
  stopReason?: string;
}

function isFinalPiLikeReply(message: PiLikeTurnMessage): boolean {
  if (message.role !== "assistant" || message.errorMessage) return false;
  return !UNFINISHED_STOP_REASONS.has(message.stopReason ?? "");
}

export function createPiLikeTurnReader<TMessage extends PiLikeTurnMessage>(options: {
  replyStep: (message: TMessage) => MeasuredStep | null;
  toolRun?: TurnMessageReader<TMessage>["toolRun"];
}): TurnMessageReader<TMessage> {
  return {
    prompt: (message) =>
      message.role === "user"
        ? { startedAt: nonnegativeCount((message as Record<string, unknown>).timestamp) ?? null }
        : null,
    reply: (message) => {
      const step = options.replyStep(message);
      return step
        ? {
            step,
            final: isFinalPiLikeReply(message),
            endedOnTools: message.role === "assistant" && message.stopReason === "toolUse",
          }
        : null;
    },
    ...(options.toolRun ? { toolRun: options.toolRun } : {}),
  };
}

export function buildPiLikeSessionMetrics(
  stats: {
    tokens?: { input?: number; output?: number };
    cost?: number;
    toolCalls?: number;
  },
  lastReply: MeasuredStep | null,
): AgentMetric[] {
  const metrics = sessionTotalsMetrics(
    {
      input: stats.tokens?.input ?? 0,
      output: stats.tokens?.output ?? 0,
      costUsd: stats.cost ?? null,
    },
    lastReply,
  );
  if (stats.toolCalls) metrics.push({ label: "Tool calls", value: String(stats.toolCalls) });
  return metrics;
}

import type { JsonValue } from "./agent-types.js";

export const AGENT_PROGRESS_METADATA_KEY = "paseo.progress";
export const MAX_AGENT_PROGRESS_STATUS_LENGTH = 240;

export interface AgentProgress {
  /** Whole-number completion percentage in `0..=100`. */
  percent: number;
  /** Short label describing what the agent is currently working on. */
  status?: string;
  /** ISO-8601 timestamp when progress was last updated. */
  updatedAt: string;
}

export function normalizeAgentProgressPercent(percent: number): number {
  if (!Number.isFinite(percent)) {
    throw new RangeError("percent must be a finite number between 0 and 100");
  }
  return Math.round(Math.min(100, Math.max(0, percent)));
}

export function normalizeAgentProgressStatus(
  status: string | null | undefined,
): string | undefined {
  if (typeof status !== "string") return undefined;
  const trimmed = status.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0) return undefined;
  return trimmed.length > MAX_AGENT_PROGRESS_STATUS_LENGTH
    ? trimmed.slice(0, MAX_AGENT_PROGRESS_STATUS_LENGTH)
    : trimmed;
}

export function parseAgentProgress(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): AgentProgress | null {
  const raw = metadata?.[AGENT_PROGRESS_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.percent !== "number" || !Number.isFinite(record.percent)) return null;
  const percent = normalizeAgentProgressPercent(record.percent);
  const status = normalizeAgentProgressStatus(
    typeof record.status === "string" ? record.status : undefined,
  );
  const updatedAt =
    typeof record.updatedAt === "string" && record.updatedAt.trim().length > 0
      ? record.updatedAt.trim()
      : "";
  return {
    percent,
    ...(status ? { status } : {}),
    updatedAt,
  };
}

export function toAgentProgressMetadataValue(progress: AgentProgress): Record<string, JsonValue> {
  return {
    percent: progress.percent,
    ...(progress.status ? { status: progress.status } : {}),
    updatedAt: progress.updatedAt,
  };
}

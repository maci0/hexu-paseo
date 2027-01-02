import {
  toneFromUsedPct,
  windowFromUsedPct,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

/** The usage source id the built-in `plugins/claude-usage-source` registers. */
export const CLAUDE_USAGE_SOURCE_ID = "claude";

/** Rate-limit statuses emitted by Claude Agent SDK `SDKRateLimitInfo`. */
export const CLAUDE_RATE_LIMIT_STATUSES = ["allowed", "allowed_warning", "rejected"] as const;
export type ClaudeRateLimitStatus = (typeof CLAUDE_RATE_LIMIT_STATUSES)[number];

/** Spend-limit scopes emitted by Claude Agent SDK `SDKRateLimitInfo.limitScope`. */
export const CLAUDE_RATE_LIMIT_SCOPES = ["service", "channel", "group_pool"] as const;
export type ClaudeRateLimitScope = (typeof CLAUDE_RATE_LIMIT_SCOPES)[number];

/** Reasons overage is disabled in Claude Agent SDK `SDKRateLimitInfo.overageDisabledReason`. */
export const CLAUDE_OVERAGE_DISABLED_REASONS = [
  "overage_not_provisioned",
  "org_level_disabled",
  "org_level_disabled_until",
  "out_of_credits",
  "seat_tier_level_disabled",
  "member_level_disabled",
  "seat_tier_zero_credit_limit",
  "group_zero_credit_limit",
  "member_zero_credit_limit",
  "org_service_level_disabled",
  "no_limits_configured",
  "fetch_error",
  "unknown",
] as const;
export type ClaudeOverageDisabledReason = (typeof CLAUDE_OVERAGE_DISABLED_REASONS)[number];

/** Explicit wire error codes emitted by Claude Agent SDK `SDKRateLimitInfo.errorCode`. */
export const CLAUDE_RATE_LIMIT_ERROR_CODES = ["credits_required"] as const;
export type ClaudeRateLimitErrorCode = (typeof CLAUDE_RATE_LIMIT_ERROR_CODES)[number];

/** Wire error code surfaced on `turn_failed.code` for rejected `rate_limit_event` frames. */
export type ClaudeRateLimitWireErrorCode = "rate_limit" | ClaudeRateLimitErrorCode;

/** Fallback failure class aligned with `hexu-provider-api` (`FailureClass`). */
export type ClaudeRateLimitFailureClass = "rate_limit_429" | "quota_exhausted";

export interface ClaudeRateLimitObservation {
  windows: UsageWindow[];
  status?: ClaudeRateLimitStatus;
  rateLimitType?: string;
  limitScope?: ClaudeRateLimitScope;
  overageStatus?: ClaudeRateLimitStatus;
  overageResetsAt?: string | null;
  overageDisabledReason?: ClaudeOverageDisabledReason;
  errorCode?: ClaudeRateLimitErrorCode;
  wireErrorCode?: ClaudeRateLimitWireErrorCode;
  failureClass?: ClaudeRateLimitFailureClass;
}

const KNOWN_STATUSES: ReadonlySet<string> = new Set(CLAUDE_RATE_LIMIT_STATUSES);
const KNOWN_SCOPES: ReadonlySet<string> = new Set(CLAUDE_RATE_LIMIT_SCOPES);
const KNOWN_OVERAGE_DISABLED_REASONS: ReadonlySet<string> = new Set(
  CLAUDE_OVERAGE_DISABLED_REASONS,
);
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set(CLAUDE_RATE_LIMIT_ERROR_CODES);

const QUOTA_EXHAUSTION_OVERAGE_REASONS: ReadonlySet<ClaudeOverageDisabledReason> = new Set([
  "overage_not_provisioned",
  "org_level_disabled",
  "org_level_disabled_until",
  "out_of_credits",
  "seat_tier_level_disabled",
  "member_level_disabled",
  "seat_tier_zero_credit_limit",
  "group_zero_credit_limit",
  "member_zero_credit_limit",
  "org_service_level_disabled",
  "no_limits_configured",
]);

// Event window names mapped to the canonical window metadata `plugins/claude-usage-source`
// gives the same limits (UNSCOPED_WINDOWS). Model-scoped weekly limits are not in the event, so
// they keep the values of the last fetch when merged into a discovered report.
const WINDOW_SPECS: Record<
  string,
  { id: string; label: string; shortLabel: string; durationSeconds: number }
> = {
  five_hour: { id: "five_hour", label: "Session", shortLabel: "5h", durationSeconds: 5 * 3600 },
  seven_day: { id: "weekly", label: "Weekly", shortLabel: "wk", durationSeconds: 7 * 86400 },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isFinite(value));
}

function readKnownLiteral<T extends string>(
  value: string | undefined,
  allowed: ReadonlySet<string>,
): T | undefined {
  return value !== undefined && allowed.has(value) ? (value as T) : undefined;
}

interface WindowSpec {
  id: string;
  label: string;
  shortLabel: string;
  durationSeconds: number;
}

function lookupWindowSpec(name: string | undefined): WindowSpec | undefined {
  return name && Object.hasOwn(WINDOW_SPECS, name) ? WINDOW_SPECS[name] : undefined;
}

function readUnifiedWindowEntry(name: string, raw: unknown): UsageWindow | null {
  const spec = lookupWindowSpec(name);
  if (!spec || !isPlainRecord(raw)) return null;
  const windowUtilization = raw.utilization;
  if (typeof windowUtilization !== "number" || !Number.isFinite(windowUtilization)) return null;
  const windowResetsAt = raw.resetsAt;
  if (!isOptionalFiniteNumber(windowResetsAt)) return null;
  return observedWindow(spec, windowUtilization, windowResetsAt);
}

function classifyWireErrorCode(
  status: ClaudeRateLimitStatus | undefined,
  errorCode: ClaudeRateLimitErrorCode | undefined,
): ClaudeRateLimitWireErrorCode | undefined {
  if (errorCode === "credits_required") return "credits_required";
  if (status === "rejected") return "rate_limit";
  return undefined;
}

function classifyFailureClass(
  status: ClaudeRateLimitStatus | undefined,
  limitScope: ClaudeRateLimitScope | undefined,
  overageDisabledReason: ClaudeOverageDisabledReason | undefined,
  errorCode: ClaudeRateLimitErrorCode | undefined,
): ClaudeRateLimitFailureClass | undefined {
  if (errorCode === "credits_required") return "quota_exhausted";
  if (status !== "rejected") return undefined;
  if (limitScope === "group_pool") return "quota_exhausted";
  if (
    overageDisabledReason !== undefined &&
    QUOTA_EXHAUSTION_OVERAGE_REASONS.has(overageDisabledReason)
  ) {
    return "quota_exhausted";
  }
  return "rate_limit_429";
}

interface ValidatedRateLimitInfo {
  status?: string;
  rateLimitType?: string;
  utilization?: number;
  resetsAt?: number;
  limitScope?: string;
  overageStatus?: string;
  overageResetsAt?: number;
  overageDisabledReason?: string;
  errorCode?: string;
  unifiedWindows?: Record<string, unknown>;
}

function validateRawRateLimitInfo(info: unknown): ValidatedRateLimitInfo | null {
  if (!isPlainRecord(info)) return null;
  if (
    !isOptionalString(info.status) ||
    !isOptionalString(info.rateLimitType) ||
    !isOptionalFiniteNumber(info.utilization) ||
    !isOptionalFiniteNumber(info.resetsAt) ||
    !isOptionalString(info.limitScope) ||
    !isOptionalString(info.overageStatus) ||
    !isOptionalFiniteNumber(info.overageResetsAt) ||
    !isOptionalString(info.overageDisabledReason) ||
    !isOptionalString(info.errorCode)
  ) {
    return null;
  }
  const unifiedWindows = info.unifiedWindows;
  if (unifiedWindows !== undefined && !isPlainRecord(unifiedWindows)) return null;
  return {
    status: info.status,
    rateLimitType: info.rateLimitType,
    utilization: info.utilization,
    resetsAt: info.resetsAt,
    limitScope: info.limitScope,
    overageStatus: info.overageStatus,
    overageResetsAt: info.overageResetsAt,
    overageDisabledReason: info.overageDisabledReason,
    errorCode: info.errorCode,
    unifiedWindows,
  };
}

function readUsageWindows(raw: ValidatedRateLimitInfo): UsageWindow[] {
  const topLevelSpec = lookupWindowSpec(raw.rateLimitType);
  if (!raw.unifiedWindows) {
    return topLevelSpec && raw.utilization !== undefined
      ? [observedWindow(topLevelSpec, raw.utilization, raw.resetsAt)]
      : [];
  }

  const windows: UsageWindow[] = [];
  for (const name in raw.unifiedWindows) {
    if (!Object.hasOwn(raw.unifiedWindows, name)) continue;
    const entry = readUnifiedWindowEntry(name, raw.unifiedWindows[name]);
    if (entry) windows.push(entry);
  }

  if (
    topLevelSpec &&
    raw.utilization !== undefined &&
    !windows.some((w) => w.id === topLevelSpec.id)
  ) {
    windows.push(observedWindow(topLevelSpec, raw.utilization, raw.resetsAt));
  }
  return windows;
}

function assignDefined<T extends object>(target: T, entries: Partial<T>): T {
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) {
      (target as Record<string, unknown>)[key] = value;
    }
  }
  return target;
}

/**
 * Parses a Claude `rate_limit_event`'s `rate_limit_info` into canonical usage windows plus
 * normalized wire metadata (`limitScope`, `overageDisabledReason`, `errorCode`, `wireErrorCode`,
 * and `failureClass`). Returns `null` when the payload does not match the expected object shape.
 */
export function readClaudeRateLimitObservation(info: unknown): ClaudeRateLimitObservation | null {
  const raw = validateRawRateLimitInfo(info);
  if (!raw) return null;

  const status = readKnownLiteral<ClaudeRateLimitStatus>(raw.status, KNOWN_STATUSES);
  const limitScope = readKnownLiteral<ClaudeRateLimitScope>(raw.limitScope, KNOWN_SCOPES);
  const overageStatus = readKnownLiteral<ClaudeRateLimitStatus>(raw.overageStatus, KNOWN_STATUSES);
  const overageDisabledReason = readKnownLiteral<ClaudeOverageDisabledReason>(
    raw.overageDisabledReason,
    KNOWN_OVERAGE_DISABLED_REASONS,
  );
  const errorCode = readKnownLiteral<ClaudeRateLimitErrorCode>(raw.errorCode, KNOWN_ERROR_CODES);

  return assignDefined<ClaudeRateLimitObservation>(
    { windows: readUsageWindows(raw) },
    {
      status,
      rateLimitType: raw.rateLimitType,
      limitScope,
      overageStatus,
      overageResetsAt:
        raw.overageResetsAt !== undefined ? epochSecondsToIso(raw.overageResetsAt) : undefined,
      overageDisabledReason,
      errorCode,
      wireErrorCode: classifyWireErrorCode(status, errorCode),
      failureClass: classifyFailureClass(status, limitScope, overageDisabledReason, errorCode),
    },
  );
}

/**
 * The wire error code a `rate_limit_event`'s `rate_limit_info` carries when it rejects a turn
 * (`"credits_required"` when credits are exhausted, otherwise `"rate_limit"`), or `undefined`
 * when the event did not reject the request.
 */
export function readClaudeRateLimitErrorCode(
  info: unknown,
): ClaudeRateLimitWireErrorCode | undefined {
  return readClaudeRateLimitObservation(info)?.wireErrorCode;
}

/**
 * The usage windows a `rate_limit_event`'s `rate_limit_info` carries, in the Claude usage source's
 * canonical window format. Empty when the event names no utilization; null when it is not an object
 * of the expected shape at all.
 */
export function readClaudeRateLimitUsage(info: unknown): UsageWindow[] | null {
  return readClaudeRateLimitObservation(info)?.windows ?? null;
}

// The event reports utilization as a 0-1 fraction and resets in epoch seconds; the usage
// endpoint, and so the report, uses percent and ISO timestamps.
function epochSecondsToIso(seconds: number | null | undefined): string | null {
  if (seconds == null) return null;
  // A finite but out-of-range epoch (e.g. 1e18) would make toISOString() throw RangeError
  // and abort the whole usage event; drop the timestamp instead.
  const ms = seconds * 1000;
  const date = new Date(ms);
  return Number.isFinite(ms) && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function observedWindow(
  spec: { id: string; label: string; shortLabel: string; durationSeconds: number },
  utilization: number,
  resetsAt: number | undefined,
): UsageWindow {
  const usedPct = Math.max(0, Math.min(100, Math.round(utilization * 10_000) / 100));
  return windowFromUsedPct({
    id: spec.id,
    label: spec.label,
    shortLabel: spec.shortLabel,
    summary: true,
    utilizationPct: usedPct,
    durationSeconds: spec.durationSeconds,
    resetsAt: epochSecondsToIso(resetsAt),
    tone: toneFromUsedPct(usedPct),
  });
}

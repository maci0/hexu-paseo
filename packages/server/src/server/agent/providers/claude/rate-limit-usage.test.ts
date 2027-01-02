import { expect, test } from "vitest";
import {
  CLAUDE_OVERAGE_DISABLED_REASONS,
  readClaudeRateLimitErrorCode,
  readClaudeRateLimitObservation,
  readClaudeRateLimitUsage,
} from "./rate-limit-usage.js";

test("reads five_hour and seven_day from unifiedWindows into canonical Claude UsageWindows", () => {
  expect(
    readClaudeRateLimitUsage({
      status: "allowed_warning",
      rateLimitType: "seven_day",
      utilization: 0.9,
      resetsAt: 1795917600,
      unifiedWindows: {
        five_hour: { utilization: 0.73, resetsAt: 1795725600, status: "allowed" },
        seven_day: { utilization: 0.9, resetsAt: 1795917600, status: "allowed_warning" },
      },
    }),
  ).toEqual([
    {
      id: "five_hour",
      label: "Session",
      shortLabel: "5h",
      summary: true,
      usedPct: 73,
      remainingPct: 27,
      durationSeconds: 18_000,
      resetsAt: "2026-11-26T20:40:00.000Z",
      tone: "ok",
    },
    {
      id: "weekly",
      label: "Weekly",
      shortLabel: "wk",
      summary: true,
      usedPct: 90,
      remainingPct: 10,
      durationSeconds: 604_800,
      resetsAt: "2026-11-29T02:00:00.000Z",
      tone: "danger",
    },
  ]);
});

test("falls back to the window the event names when unifiedWindows is missing or reshaped", () => {
  expect(
    readClaudeRateLimitUsage({
      status: "allowed",
      rateLimitType: "five_hour",
      utilization: 0.07,
      resetsAt: 1795725600,
      unifiedWindows: { five_hour: "unexpected", seven_day: { utilization: "high" } },
    }),
  ).toEqual([
    {
      id: "five_hour",
      label: "Session",
      shortLabel: "5h",
      summary: true,
      usedPct: 7,
      remainingPct: 93,
      durationSeconds: 18_000,
      resetsAt: "2026-11-26T20:40:00.000Z",
      tone: "ok",
    },
  ]);
});

test("ignores windows the usage report has no canonical mapping for", () => {
  expect(
    readClaudeRateLimitUsage({
      status: "allowed",
      rateLimitType: "seven_day_opus",
      utilization: 0.5,
      unifiedWindows: { overage: { utilization: 0.2 } },
    }),
  ).toEqual([]);
});

test("reads nothing from an event that is not an object", () => {
  expect(readClaudeRateLimitUsage(null)).toBeNull();
  expect(readClaudeRateLimitUsage({ status: "allowed" })).toEqual([]);
});

test("rejects invalid top-level shapes, non-finite numbers, and malformed unifiedWindows entries", () => {
  expect(readClaudeRateLimitUsage([])).toBeNull();
  expect(readClaudeRateLimitUsage("five_hour")).toBeNull();
  expect(readClaudeRateLimitUsage({ rateLimitType: 123 })).toBeNull();
  expect(readClaudeRateLimitUsage({ utilization: Number.NaN })).toBeNull();
  expect(readClaudeRateLimitUsage({ utilization: Number.POSITIVE_INFINITY })).toBeNull();
  expect(readClaudeRateLimitUsage({ resetsAt: Number.POSITIVE_INFINITY })).toBeNull();
  expect(readClaudeRateLimitUsage({ unifiedWindows: null })).toBeNull();
  expect(readClaudeRateLimitUsage({ unifiedWindows: [] })).toBeNull();
  expect(
    readClaudeRateLimitUsage({
      rateLimitType: "five_hour",
      utilization: 0.4,
      unifiedWindows: {
        five_hour: { utilization: 0.2, resetsAt: "invalid" },
        seven_day: { utilization: Number.NaN, resetsAt: 1795917600 },
      },
    }),
  ).toEqual([expect.objectContaining({ id: "five_hour", usedPct: 40, remainingPct: 60 })]);
});

test("reads group_pool limitScope, overageDisabledReason, and credits_required errorCode", () => {
  expect(
    readClaudeRateLimitObservation({
      status: "rejected",
      rateLimitType: "seven_day",
      utilization: 1,
      resetsAt: 1795917600,
      limitScope: "group_pool",
      overageStatus: "rejected",
      overageResetsAt: 1796004000,
      overageDisabledReason: "group_zero_credit_limit",
      errorCode: "credits_required",
    }),
  ).toEqual({
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        shortLabel: "wk",
        summary: true,
        usedPct: 100,
        remainingPct: 0,
        durationSeconds: 604_800,
        resetsAt: "2026-11-29T02:00:00.000Z",
        tone: "danger",
      },
    ],
    status: "rejected",
    rateLimitType: "seven_day",
    limitScope: "group_pool",
    overageStatus: "rejected",
    overageResetsAt: "2026-11-30T02:00:00.000Z",
    overageDisabledReason: "group_zero_credit_limit",
    errorCode: "credits_required",
    wireErrorCode: "credits_required",
    failureClass: "quota_exhausted",
  });
});

test("classifies rejected rate-limit wire codes and fallback failure classes", () => {
  expect(readClaudeRateLimitObservation({ status: "rejected" })).toEqual({
    windows: [],
    status: "rejected",
    wireErrorCode: "rate_limit",
    failureClass: "rate_limit_429",
  });

  expect(
    readClaudeRateLimitObservation({
      status: "rejected",
      limitScope: "group_pool",
    }),
  ).toEqual({
    windows: [],
    status: "rejected",
    limitScope: "group_pool",
    wireErrorCode: "rate_limit",
    failureClass: "quota_exhausted",
  });

  expect(
    readClaudeRateLimitObservation({
      status: "rejected",
      errorCode: "credits_required",
    }),
  ).toEqual({
    windows: [],
    status: "rejected",
    errorCode: "credits_required",
    wireErrorCode: "credits_required",
    failureClass: "quota_exhausted",
  });

  expect(
    readClaudeRateLimitObservation({
      status: "allowed_warning",
      limitScope: "group_pool",
      overageDisabledReason: "out_of_credits",
    }),
  ).toEqual({
    windows: [],
    status: "allowed_warning",
    limitScope: "group_pool",
    overageDisabledReason: "out_of_credits",
  });

  expect(readClaudeRateLimitErrorCode({ status: "rejected" })).toBe("rate_limit");
  expect(readClaudeRateLimitErrorCode({ status: "rejected", errorCode: "credits_required" })).toBe(
    "credits_required",
  );
  expect(readClaudeRateLimitErrorCode({ status: "allowed", errorCode: "credits_required" })).toBe(
    "credits_required",
  );
  expect(readClaudeRateLimitErrorCode({ status: "allowed_warning" })).toBeUndefined();
  expect(readClaudeRateLimitErrorCode(null)).toBeUndefined();
});

test("accepts every catalogued overageDisabledReason and degrades cleanly on unknown future strings", () => {
  for (const reason of CLAUDE_OVERAGE_DISABLED_REASONS) {
    const obs = readClaudeRateLimitObservation({
      status: "rejected",
      overageDisabledReason: reason,
    });
    expect(obs?.overageDisabledReason).toBe(reason);
    expect(obs?.wireErrorCode).toBe("rate_limit");
    expect(obs?.failureClass).toBe(
      reason === "fetch_error" || reason === "unknown" ? "rate_limit_429" : "quota_exhausted",
    );
  }

  // Forward-compatible: unknown additive string literals do not discard valid usage windows.
  const futureEvent = {
    status: "allowed",
    rateLimitType: "five_hour",
    utilization: 0.25,
    limitScope: "org_pool",
    overageDisabledReason: "future_policy_reason",
    errorCode: "future_error_code",
  };
  expect(readClaudeRateLimitUsage(futureEvent)).toEqual([
    expect.objectContaining({ id: "five_hour", usedPct: 25, remainingPct: 75 }),
  ]);
  expect(readClaudeRateLimitObservation(futureEvent)).toEqual({
    windows: [expect.objectContaining({ id: "five_hour", usedPct: 25, remainingPct: 75 })],
    status: "allowed",
    rateLimitType: "five_hour",
  });

  // Malformed non-string wire fields are still rejected.
  expect(readClaudeRateLimitObservation({ limitScope: 42 })).toBeNull();
  expect(readClaudeRateLimitObservation({ overageDisabledReason: true })).toBeNull();
  expect(readClaudeRateLimitObservation({ errorCode: ["credits_required"] })).toBeNull();
  expect(readClaudeRateLimitObservation({ overageResetsAt: Number.NaN })).toBeNull();
  expect(readClaudeRateLimitUsage({ limitScope: 42 })).toBeNull();
});

import { describe, expect, it, test } from "vitest";
import {
  balanceToneFromRemaining,
  isWrapperLaunch,
  toneFromUsedPct,
  UsageScopeSchema,
  usedPctOf,
  windowFromUsedPct,
  windowFromReportedDuration,
} from "./usage.js";

test("a session scope reaches a source with the provider instance it belongs to", () => {
  const scope = {
    kind: "session",
    provider: "codex",
    env: {},
    instance: { id: "codex-work", label: "Codex (Work)", dir: "/homes/codex-work" },
  };

  expect(UsageScopeSchema.parse(scope)).toEqual(scope);
});

test("shared usage tones preserve the app and hexu-core threshold contract", () => {
  expect([null, 72, 74.99, 75, 89.99, 90, 90.1].map(toneFromUsedPct)).toEqual([
    "default",
    "ok",
    "ok",
    "warning",
    "warning",
    "danger",
    "danger",
  ]);
  expect([null, 0, 0.01].map(balanceToneFromRemaining)).toEqual(["default", "danger", "ok"]);
});

test("shared windows retain percentage, clamp finite bounds to 0..=100, and keep reset time", () => {
  expect(windowFromUsedPct({ id: "a", label: "A", utilizationPct: 30 })).toEqual({
    id: "a",
    label: "A",
    usedPct: 30,
    remainingPct: 70,
    resetsAt: null,
  });
  expect(windowFromUsedPct({ id: "b", label: "B", utilizationPct: null })).toEqual({
    id: "b",
    label: "B",
    usedPct: null,
    remainingPct: null,
    resetsAt: null,
  });
  expect(windowFromUsedPct({ id: "hi", label: "Hi", utilizationPct: 125 })).toEqual({
    id: "hi",
    label: "Hi",
    usedPct: 100,
    remainingPct: 0,
    resetsAt: null,
  });
  expect(windowFromUsedPct({ id: "lo", label: "Lo", utilizationPct: -12 })).toEqual({
    id: "lo",
    label: "Lo",
    usedPct: 0,
    remainingPct: 100,
    resetsAt: null,
  });
  expect(windowFromUsedPct({ id: "nan", label: "NaN", utilizationPct: Number.NaN })).toEqual({
    id: "nan",
    label: "NaN",
    usedPct: null,
    remainingPct: null,
    resetsAt: null,
  });
  expect(usedPctOf(25, 100)).toBe(25);
  expect(usedPctOf(25, 0)).toBeNull();
});

describe("toneFromUsedPct", () => {
  // Thresholds must match windowTone in the app's usage/tone.ts and hexu-core provider.account v1.
  it.each([
    [-10, "ok"],
    [0, "ok"],
    [72, "ok"],
    [74.99, "ok"],
    [75, "warning"],
    [89.99, "warning"],
    [90, "danger"],
    [90.1, "danger"],
    [100, "danger"],
    [150, "danger"],
  ])("%s%% used is %s", (usedPct, expected) => {
    expect(toneFromUsedPct(usedPct)).toBe(expected);
  });

  it("is neutral when the percentage is unknown or nonfinite", () => {
    expect(toneFromUsedPct(null)).toBe("default");
    expect(toneFromUsedPct(undefined)).toBe("default");
    expect(toneFromUsedPct(Number.NaN)).toBe("default");
    expect(toneFromUsedPct(Number.POSITIVE_INFINITY)).toBe("default");
    expect(toneFromUsedPct(Number.NEGATIVE_INFINITY)).toBe("default");
  });
});

describe("usedPctOf", () => {
  it("computes a percentage of the limit", () => {
    expect(usedPctOf(15.79, 42.5)).toBeCloseTo(37.15, 2);
  });

  it("is unknown when either side is missing", () => {
    expect(usedPctOf(null, 100)).toBeNull();
    expect(usedPctOf(50, null)).toBeNull();
  });

  // A zero limit would divide to Infinity and render as a full red bar.
  it("is unknown when the limit is zero or negative", () => {
    expect(usedPctOf(50, 0)).toBeNull();
    expect(usedPctOf(50, -1)).toBeNull();
  });
});

describe("balanceToneFromRemaining", () => {
  // Kept for balances with no limit, where no percentage can be computed. It only
  // escalates at exhaustion, which is why anything with a limit should use
  // toneFromUsedPct instead.
  it("stays ok until nothing is left", () => {
    expect(balanceToneFromRemaining(0.01)).toBe("ok");
    expect(balanceToneFromRemaining(0)).toBe("danger");
    expect(balanceToneFromRemaining(null)).toBe("default");
  });
});

test.each([
  [18000, "five_hour", "5-hour", "5h"],
  [604800, "weekly", "Weekly", "wk"],
  [7200, "7200s", "2-hour", "2h"],
  [86400, "86400s", "1-day", "1d"],
  [90, "90s", "90-second", "90s"],
  [3661, "3661s", "3661-second", "3661s"],
  [null, "primary", "Primary limit", ""],
  [1.5, "primary", "Primary limit", ""],
])(
  "duration %s owns the window's identity and both names",
  (durationSeconds, id, label, shortLabel) => {
    const window = windowFromReportedDuration({
      durationSeconds: durationSeconds as number | null,
      unknown: { id: "primary", label: "Primary limit", shortLabel: "" },
      utilizationPct: 11,
    });
    expect(window).toMatchObject({ id, label, shortLabel, usedPct: 11 });
    const expectedDuration =
      durationSeconds !== null && Number.isSafeInteger(durationSeconds) && durationSeconds > 0
        ? durationSeconds
        : undefined;
    expect(window.durationSeconds).toBe(expectedDuration);
  },
);

describe("isWrapperLaunch", () => {
  const isolatingFlags = ["--settings", "--bare", "-c", "-p"];

  it("returns false for missing or empty launches and for the stock binary with harmless flags", () => {
    expect(isWrapperLaunch({ launch: undefined, expectedBinary: "claude", isolatingFlags })).toBe(
      false,
    );
    expect(
      isWrapperLaunch({
        launch: { command: "   ", args: [] },
        expectedBinary: "claude",
        isolatingFlags,
      }),
    ).toBe(false);
    expect(
      isWrapperLaunch({
        launch: { command: "claude", args: ["--chrome"] },
        expectedBinary: "claude",
        isolatingFlags,
      }),
    ).toBe(false);
    expect(
      isWrapperLaunch({
        launch: {
          command: "C:\\Users\\alice\\.local\\bin\\claude.exe",
          args: ["--chrome", "-C", "dir"],
        },
        expectedBinary: "claude",
        isolatingFlags,
      }),
    ).toBe(false);
    expect(
      isWrapperLaunch({
        launch: {
          command: "/opt/claude-nightly/claude",
          args: ["--settings-extra", "--", "--bare"],
        },
        expectedBinary: "claude",
        isolatingFlags,
      }),
    ).toBe(false);
  });

  it("returns true for renamed binaries and isolating long or short flags before --", () => {
    expect(
      isWrapperLaunch({
        launch: { command: "/opt/homebrew/bin/teamclaude", args: [] },
        expectedBinary: "claude",
      }),
    ).toBe(true);
    expect(
      isWrapperLaunch({
        launch: { command: "claude-proxy-wrapper.cmd", args: [] },
        expectedBinary: "claude",
        isolatingFlags,
      }),
    ).toBe(true);
    expect(
      isWrapperLaunch({
        launch: { command: "claude", args: ["--settings", "/tmp/alt.json"] },
        expectedBinary: "claude",
        isolatingFlags,
      }),
    ).toBe(true);
    expect(
      isWrapperLaunch({
        launch: { command: "claude", args: ["--settings=/tmp/alt.json"] },
        expectedBinary: "claude",
        isolatingFlags,
      }),
    ).toBe(true);
    expect(
      isWrapperLaunch({
        launch: { command: "claude", args: ["--chrome", "--bare"] },
        expectedBinary: "claude",
        isolatingFlags,
      }),
    ).toBe(true);
    expect(
      isWrapperLaunch({
        launch: { command: "codex", args: ["-c", "model_provider=azure"] },
        expectedBinary: "codex",
        isolatingFlags,
      }),
    ).toBe(true);
    expect(
      isWrapperLaunch({
        launch: { command: "codex", args: ["-cmodel_provider=azure"] },
        expectedBinary: "codex",
        isolatingFlags,
      }),
    ).toBe(true);
    expect(
      isWrapperLaunch({
        launch: { command: "codex", args: ["-pwork"] },
        expectedBinary: "codex",
        isolatingFlags,
      }),
    ).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { windowTone } from "./tone";

describe("windowTone", () => {
  it("preserves an explicit tone reported by the source", () => {
    expect(windowTone({ id: "w", label: "5h", usedPct: 10, tone: "warning" })).toBe("warning");
    expect(windowTone({ id: "w", label: "5h", usedPct: 95, tone: "ok" })).toBe("ok");
  });

  it.each([
    [-10, "default"],
    [0, "default"],
    [72, "default"],
    [74.99, "default"],
    [75, "warning"],
    [89.99, "warning"],
    [90, "danger"],
    [90.1, "danger"],
    [100, "danger"],
    [150, "danger"],
  ])("derives %s%% used as %s (provider.account v1 parity)", (usedPct, expected) => {
    expect(windowTone({ id: "w", label: "5h", usedPct })).toBe(expected);
  });

  it("derives tone from remainingPct when usedPct is omitted", () => {
    expect(windowTone({ id: "w", label: "5h", remainingPct: 28 })).toBe("default");
    expect(windowTone({ id: "w", label: "5h", remainingPct: 25 })).toBe("warning");
    expect(windowTone({ id: "w", label: "5h", remainingPct: 10 })).toBe("danger");
  });

  it("returns default when percentage is missing or nonfinite", () => {
    expect(windowTone({ id: "w", label: "5h" })).toBe("default");
    expect(windowTone({ id: "w", label: "5h", usedPct: null })).toBe("default");
    expect(windowTone({ id: "w", label: "5h", usedPct: Number.NaN })).toBe("default");
    expect(windowTone({ id: "w", label: "5h", usedPct: Number.POSITIVE_INFINITY })).toBe("default");
    expect(windowTone({ id: "w", label: "5h", usedPct: Number.NEGATIVE_INFINITY })).toBe("default");
  });
});

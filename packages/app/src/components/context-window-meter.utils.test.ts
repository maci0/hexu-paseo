import { describe, expect, it } from "vitest";
import { formatContextPercentage, formatTokenCount } from "./context-window-meter.utils";

describe("context window meter formatting", () => {
  it("localizes percentages without hiding context overflow", () => {
    expect(formatContextPercentage(125, "en")).toBe("125%");
    expect(formatContextPercentage(42, "fr")).toBe("42\u00a0%");
  });

  it("matches hexu-core provider.account v1 compact token label boundaries", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(999.6)).toBe("1k");
    expect(formatTokenCount(1_000)).toBe("1k");
    expect(formatTokenCount(1_050)).toBe("1k");
    expect(formatTokenCount(1_150)).toBe("1.2k");
    expect(formatTokenCount(1_250)).toBe("1.2k");
    expect(formatTokenCount(1_500)).toBe("1.5k");
    expect(formatTokenCount(99_949)).toBe("99.9k");
    expect(formatTokenCount(99_950)).toBe("100k");
    expect(formatTokenCount(999_499)).toBe("999k");
    expect(formatTokenCount(999_500)).toBe("1M");
    expect(formatTokenCount(999_999)).toBe("1M");
    expect(formatTokenCount(1_000_000)).toBe("1M");
    expect(formatTokenCount(1_050_000)).toBe("1M");
    expect(formatTokenCount(1_200_000)).toBe("1.2M");
    expect(formatTokenCount(99_950_000)).toBe("100M");
    expect(formatTokenCount(100_000_000)).toBe("100M");
    expect(formatTokenCount(Number.MAX_SAFE_INTEGER)).toBe("9007199255M");
  });

  it("renders non-finite and negative counts as zero, not NaN/Infinity", () => {
    expect(formatTokenCount(Number.NaN)).toBe("0");
    expect(formatTokenCount(Number.POSITIVE_INFINITY)).toBe("0");
    expect(formatTokenCount(Number.NEGATIVE_INFINITY)).toBe("0");
    expect(formatTokenCount(-500)).toBe("0");
    expect(formatTokenCount(0)).toBe("0");
  });
});

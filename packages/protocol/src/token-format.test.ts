import { describe, expect, it } from "vitest";
import {
  formatCompactTokenCount,
  formatCompactTokens,
  roundTiesEvenUp,
  shouldUseTenths,
  tokenLabelScale,
} from "./token-format.js";

describe("tokenLabelScale / roundTiesEvenUp / shouldUseTenths policy parity", () => {
  it("classifies scale thresholds identically to hexu-core token_policy", () => {
    expect(tokenLabelScale(0n)).toBe(0);
    expect(tokenLabelScale(999n)).toBe(0);
    expect(tokenLabelScale(1_000n)).toBe(1);
    expect(tokenLabelScale(999_499n)).toBe(1);
    expect(tokenLabelScale(999_500n)).toBe(2);
    expect(tokenLabelScale(1_000_000n)).toBe(2);
  });

  it("rounds ties to even", () => {
    expect(roundTiesEvenUp(49n, 50n, true)).toBe(false);
    expect(roundTiesEvenUp(50n, 50n, false)).toBe(false);
    expect(roundTiesEvenUp(50n, 50n, true)).toBe(true);
    expect(roundTiesEvenUp(51n, 50n, false)).toBe(true);
  });

  it("enables tenths below 100 in each scaled unit", () => {
    expect(shouldUseTenths(0, 999n)).toBe(false);
    expect(shouldUseTenths(1, 99_999n)).toBe(true);
    expect(shouldUseTenths(1, 100_000n)).toBe(false);
    expect(shouldUseTenths(2, 99_999_999n)).toBe(true);
    expect(shouldUseTenths(2, 100_000_000n)).toBe(false);
  });
});

describe("formatCompactTokens / formatCompactTokenCount golden parity", () => {
  // Exact suite #4 (`04_compact_token_labels`) from
  // hexu-core/docs/verification/golden-parity/fixtures.json.
  const goldenCases: ReadonlyArray<readonly [string, number | bigint | null, string]> = [
    ["missing_none", null, "Unknown"],
    ["zero", 0, "0"],
    ["one", 1, "1"],
    ["below_k_max", 999, "999"],
    ["k_threshold", 1_000, "1k"],
    ["k_below_half_tenth", 1_049, "1k"],
    ["k_tie_05_even_down", 1_050, "1k"],
    ["k_above_05", 1_051, "1.1k"],
    ["k_tie_15_odd_up", 1_150, "1.2k"],
    ["k_tie_25_even_down", 1_250, "1.2k"],
    ["k_tie_35_odd_up", 1_350, "1.4k"],
    ["k_tie_45_even_down", 1_450, "1.4k"],
    ["k_9_949", 9_949, "9.9k"],
    ["k_9_950_omit_trailing_zero", 9_950, "10k"],
    ["k_99_949", 99_949, "99.9k"],
    ["k_99_950_rounds_to_100k", 99_950, "100k"],
    ["k_99_999", 99_999, "100k"],
    ["k_100_000_integer_mode", 100_000, "100k"],
    ["k_100_499", 100_499, "100k"],
    ["k_100_5_tie_even_down", 100_500, "100k"],
    ["k_100_501_up", 100_501, "101k"],
    ["k_101_5_tie_odd_up", 101_500, "102k"],
    ["k_102_5_tie_even_down", 102_500, "102k"],
    ["k_max_before_M", 999_499, "999k"],
    ["M_threshold_999_500", 999_500, "1M"],
    ["M_999_999", 999_999, "1M"],
    ["M_exact_1m", 1_000_000, "1M"],
    ["M_below_half_tenth", 1_049_999, "1M"],
    ["M_tie_05_even_down", 1_050_000, "1M"],
    ["M_above_05", 1_050_001, "1.1M"],
    ["M_tie_15_odd_up", 1_150_000, "1.2M"],
    ["M_tie_25_even_down", 1_250_000, "1.2M"],
    ["M_tie_35_odd_up", 1_350_000, "1.4M"],
    ["M_99_949999", 99_949_999, "99.9M"],
    ["M_99_950000_rounds_to_100M", 99_950_000, "100M"],
    ["M_100_000_000", 100_000_000, "100M"],
    ["M_100_5_tie_even_down", 100_500_000, "100M"],
    ["M_101_5_tie_odd_up", 101_500_000, "102M"],
    ["u64_max_minus_500k", 18446744073709051615n, "18446744073709M"],
    ["u64_max", 18446744073709551615n, "18446744073710M"],
  ];

  it.each(goldenCases)("matches golden fixture %s (%s -> %s)", (_id, input, expected) => {
    expect(formatCompactTokens(input)).toBe(expected);
    expect(formatCompactTokenCount(input)).toBe(input === null ? null : expected);
  });

  it("handles large JS numbers and fractional finite numbers with ties-to-even", () => {
    expect(formatCompactTokens(Number.MAX_SAFE_INTEGER)).toBe("9007199255M");
    expect(formatCompactTokens(2_500_000_000)).toBe("2500M");
    expect(formatCompactTokens(-0)).toBe("0");
    expect(formatCompactTokens(0.4)).toBe("0");
    expect(formatCompactTokens(0.5)).toBe("0");
    expect(formatCompactTokens(1.5)).toBe("2");
    expect(formatCompactTokens(998.5)).toBe("998");
    expect(formatCompactTokens(999.5)).toBe("1k");
    expect(formatCompactTokens(999.6)).toBe("1k");
  });

  it.each([
    null,
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
    -500,
    -1n,
  ])("handles missing, non-finite, or negative input %s safely", (invalid) => {
    expect(formatCompactTokenCount(invalid)).toBeNull();
    expect(formatCompactTokens(invalid)).toBe("Unknown");
  });
});

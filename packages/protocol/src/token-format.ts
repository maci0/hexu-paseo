/**
 * Canonical compact token label formatting aligned with `hexu-core`
 * `provider.account` v1 (`token_policy.rs` + `account.rs`):
 *
 * - Exact ties-to-even (banker's) integer math using BigInt.
 * - `< 1_000`: raw integer (`"0"`, `"999"`).
 * - `>= 1_000` and `< 999_500`: lowercase `"k"`.
 * - `>= 999_500`: uppercase `"M"`.
 * - `< 100` in unit (`< 100_000` for `k`, `< 100_000_000` for `M`): nearest tenth,
 *   omitting trailing `".0"` (`"1k"`, `"1.2k"`, `"99.9k"`, `"100k"`, `"1M"`, `"1.2M"`).
 * - `>= 100` in unit: nearest integer (`"100k"`, `"999k"`, `"100M"`, `"102M"`).
 */

const K_UNIT = 1_000n;
const M_UNIT = 1_000_000n;
const M_THRESHOLD = 999_500n;
const K_TENTHS_LIMIT = 100_000n;
const M_TENTHS_LIMIT = 100_000_000n;

export type TokenLabelScale = 0 | 1 | 2;

export function tokenLabelScale(count: bigint): TokenLabelScale {
  if (count >= M_THRESHOLD) return 2;
  if (count >= K_UNIT) return 1;
  return 0;
}

export function roundTiesEvenUp(rem: bigint, half: bigint, quotientIsOdd: boolean): boolean {
  if (rem > half) return true;
  if (rem === half) return quotientIsOdd;
  return false;
}

export function shouldUseTenths(scale: TokenLabelScale, count: bigint): boolean {
  if (scale === 1) return count < K_TENTHS_LIMIT;
  if (scale === 2) return count < M_TENTHS_LIMIT;
  return false;
}

function toNonNegativeBigInt(count: number | bigint | null | undefined): bigint | null {
  if (count === null || count === undefined) {
    return null;
  }
  if (typeof count === "bigint") {
    return count < 0n ? null : count;
  }
  if (!Number.isFinite(count) || count < 0) {
    return null;
  }
  if (Number.isInteger(count)) {
    return BigInt(count);
  }
  const floored = Math.floor(count);
  const frac = count - floored;
  const rounded = frac > 0.5 || (frac === 0.5 && floored % 2 !== 0) ? floored + 1 : floored;
  return BigInt(rounded);
}

function formatNonNegativeTokenBigInt(count: bigint): string {
  const scale = tokenLabelScale(count);
  if (scale === 0) {
    return count.toString();
  }
  const unit = scale === 2 ? M_UNIT : K_UNIT;
  const suffix = scale === 2 ? "M" : "k";
  if (shouldUseTenths(scale, count)) {
    const step = unit / 10n;
    const quot = count / step;
    const rem = count % step;
    const tenths = quot + (roundTiesEvenUp(rem, step / 2n, quot % 2n === 1n) ? 1n : 0n);
    const whole = tenths / 10n;
    const frac = tenths % 10n;
    return frac === 0n ? `${whole}${suffix}` : `${whole}.${frac}${suffix}`;
  }
  const quot = count / unit;
  const rem = count % unit;
  const whole = quot + (roundTiesEvenUp(rem, unit / 2n, quot % 2n === 1n) ? 1n : 0n);
  return `${whole}${suffix}`;
}

/**
 * Format a non-negative token count as a compact label, or `null` when missing,
 * non-finite, or negative so callers can apply their own fallback contract
 * (e.g. `"Unknown"`, `"0"`, or omitting the segment).
 */
export function formatCompactTokenCount(count: number | bigint | null | undefined): string | null {
  const normalized = toNonNegativeBigInt(count);
  if (normalized === null) {
    return null;
  }
  return formatNonNegativeTokenBigInt(normalized);
}

/**
 * Format a token count matching `hexu-core` `provider.account` v1
 * `Account::format_tokens`: missing/invalid counts render as `"Unknown"`.
 */
export function formatCompactTokens(count: number | bigint | null | undefined): string {
  return formatCompactTokenCount(count) ?? "Unknown";
}

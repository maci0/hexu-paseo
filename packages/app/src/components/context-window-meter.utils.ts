import { formatCompactTokenCount } from "@getpaseo/protocol/token-format";

export function formatContextPercentage(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 0,
  }).format(value / 100);
}

export function formatTokenCount(value: number): string {
  // Token counts arrive as plain numbers over the wire; a non-finite or negative
  // value is missing data, not a count, and must not render as "NaN"/"InfinityM".
  return formatCompactTokenCount(value) ?? "0";
}

import type { Decimal } from 'decimal.js';

/** Median of a non-empty list; the mean of the two middle values for an even count. */
export function median(values: Decimal[]): Decimal {
  const s = [...values].sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : s[mid - 1]!.plus(s[mid]!).div(2);
}

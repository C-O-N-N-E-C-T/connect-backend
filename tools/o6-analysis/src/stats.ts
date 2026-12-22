// Order statistics used by AC-06. Inputs are not modified.

function sorted(xs: number[]): number[] {
  return xs.slice().sort((a, b) => a - b);
}

/** Middle value (odd n) or mean of the two middle values (even n); null for no data. */
export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = sorted(xs);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Nearest-rank 90th percentile: sorted[ceil(0.9 n) - 1]; null for no data. */
export function p90(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = sorted(xs);
  return s[Math.ceil((9 * s.length) / 10) - 1]!; // integer math avoids 0.9 * n rounding
}

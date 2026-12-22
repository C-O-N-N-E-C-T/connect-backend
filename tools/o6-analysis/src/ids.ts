// Session id normalisation: jsonl logs carry sid as an unsigned 32-bit JSON number,
// observations.csv as hex text. Both become 8-digit lowercase hex.

const HEX = /^[0-9a-fA-F]{1,8}$/;

export function sidFromJson(v: unknown): string | null {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 0xffffffff) return null;
  return v.toString(16).padStart(8, '0');
}

export function sidFromHex(s: string): string | null {
  const t = s.trim();
  return HEX.test(t) ? t.toLowerCase().padStart(8, '0') : null;
}

/** ISO 8601 date-time with an explicit zone (Z or +hh:mm); without one Date.parse uses local time. */
export const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

export function key(sid: string, seq: number, seg: number): string {
  return `${sid}:${seq}:${seg}`;
}

// AC-09: (a) at most one FIRST_RECEPTION / SEQ_UPDATE / STALE_SEQ row per instance per
// rescuer; (b) at most one relay cycle line per instance per relay.

import { key } from './ids.ts';
import type { DedupViolation, MetricRow, RunData, Status } from './types.ts';

interface Hit {
  device: string;
  sid: string;
  seq: number;
  seg: number;
  file: string;
  line: number;
}

function violations(check: DedupViolation['check'], hits: Hit[]): { groups: number; found: DedupViolation[] } {
  const groups = new Map<string, Hit[]>();
  for (const h of hits) {
    const k = `${h.device}|${key(h.sid, h.seq, h.seg)}`;
    const list = groups.get(k);
    if (list) list.push(h);
    else groups.set(k, [h]);
  }
  const found: DedupViolation[] = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const h = list[0]!;
    const where = list.map((x) => `${x.file}:${x.line}`).join(' ');
    found.push({ check, device: h.device, sid: h.sid, seq: h.seq, seg: h.seg, count: list.length, where });
  }
  return { groups: groups.size, found };
}

function row(ac: string, metric: string, threshold: string, count: number | null, n: number, status: Status): MetricRow {
  return { ac, metric, value: count === null ? 'no data' : `${count} violations`, num: count, threshold, status, n };
}

function statusOf(present: boolean, count: number): Status {
  if (!present) return 'NOT ENOUGH DATA';
  return count === 0 ? 'PASS' : 'FAIL';
}

export function compareDedup(a: DedupViolation, b: DedupViolation): number {
  const ka = [a.check, a.device, a.sid].join('|');
  const kb = [b.check, b.device, b.sid].join('|');
  return ka < kb ? -1 : ka > kb ? 1 : a.seq - b.seq || a.seg - b.seg;
}

export function ac09(data: RunData): { rows: MetricRow[]; violations: DedupViolation[] } {
  const a = violations(
    'AC-09a',
    data.rescuerRows
      .filter((r) => r.kind !== 'RSSI_SAMPLE')
      .map((r) => ({ device: r.dir, sid: r.sid, seq: r.seq, seg: r.seg, file: r.file, line: r.line })),
  );
  const relayLogs = data.relays.filter((r) => r.hasLog);
  const cycles: Hit[] = [];
  for (const r of relayLogs) {
    for (const e of r.events) {
      if (e.ev !== 'cycle' || e.sid === undefined || e.seq === undefined || e.seg === undefined) continue;
      if ((data.cliStartMs !== null && e.tMs < data.cliStartMs) || (data.cliEndMs !== null && e.tMs > data.cliEndMs)) continue;
      cycles.push({ device: r.device.dir, sid: e.sid, seq: e.seq, seg: e.seg, file: e.file, line: e.line });
    }
  }
  const b = violations('AC-09b', cycles);

  const sa = statusOf(data.hasRescuerLog, a.found.length);
  const sb = statusOf(relayLogs.length > 0, b.found.length);
  const both: Status = sa === 'FAIL' || sb === 'FAIL' ? 'FAIL' : sa === 'PASS' && sb === 'PASS' ? 'PASS' : 'NOT ENOUGH DATA';
  const total = a.found.length + b.found.length;
  return {
    rows: [
      row('AC-09a', 'rescuer FR/SU/SS rows per instance > 1', '0 violations', sa === 'NOT ENOUGH DATA' ? null : a.found.length, a.groups, sa),
      row('AC-09b', 'relay cycle lines per instance per relay > 1', '0 violations', sb === 'NOT ENOUGH DATA' ? null : b.found.length, b.groups, sb),
      row('AC-09', 'AC-09a and AC-09b', '0 violations', both === 'NOT ENOUGH DATA' ? null : total, a.groups + b.groups, both),
    ],
    violations: [...a.found, ...b.found].sort(compareDedup),
  };
}

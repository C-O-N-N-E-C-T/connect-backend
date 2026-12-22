// AC-07: rescuer instances with hop >= 2 per minute (minute 0 is warm-up, trailing partial
// minute dropped), plus the hop distribution of all rescuer instances. Minutes that end before
// data.rescuerLogFromMs may lack deleted rescuer rows: if leaving them out changes the result,
// AC-07 is low confidence.

import { buildInstances } from './delivery.ts';
import { median } from './stats.ts';
import type { HopRow, Instance, MetricRow, RunData } from './types.ts';

export const AC07_MIN_PER_MINUTE = 5;
export const AC07_MIN_HOP = 2;
const MINUTE_MS = 60_000;

function hopRows(inst: Instance[]): HopRow[] {
  const counts = new Map<number, number>();
  for (const i of inst) if (i.t1 !== null && i.hop !== null) counts.set(i.hop, (counts.get(i.hop) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([hop, instances]) => ({ hop, instances }));
}

function nedRow(value: string): MetricRow {
  return {
    ac: 'AC-07',
    metric: `rescuer instances with hop >= ${AC07_MIN_HOP} per minute`,
    value,
    num: null,
    threshold: `overall >= ${AC07_MIN_PER_MINUTE}/min`,
    status: 'NOT ENOUGH DATA',
    n: 0,
  };
}

export function ac07(data: RunData, inst: Instance[] = buildInstances(data)): { row: MetricRow; minutes: number[]; hops: HopRow[] } {
  const hops = hopRows(inst);
  if (!data.hasRescuerLog) return { row: nedRow('no rescuer log'), minutes: [], hops };
  if (data.startMs === null || data.endMs === null) return { row: nedRow('no run window'), minutes: [], hops };
  const start = data.startMs;
  const m = Math.floor((data.endMs - start) / MINUTE_MS) - 1;
  if (m < 1) return { row: nedRow('run shorter than 2 full minutes'), minutes: [], hops };

  const minutes = new Array<number>(m).fill(0);
  for (const i of inst) {
    if (i.t1 === null || i.hop === null || i.hop < AC07_MIN_HOP) continue;
    const minute = Math.floor((i.t1 - start) / MINUTE_MS);
    if (minute >= 1 && minute <= m) minutes[minute - 1]!++;
  }
  const total = minutes.reduce((a, b) => a + b, 0);
  const overall = Math.round((total * 100) / m) / 100;
  const min = minutes.reduce((a, b) => Math.min(a, b));
  const status = total >= AC07_MIN_PER_MINUTE * m ? 'PASS' : 'FAIL';
  // minutes[i] covers [start + (i + 1) min, start + (i + 2) min); it is complete only if it
  // starts at or after the first row of every rotated rescuer log.
  const from = data.rescuerLogFromMs;
  const sure = from === null ? minutes : minutes.filter((_, i) => start + (i + 1) * MINUTE_MS >= from);
  const sureStatus = sure.length === 0 ? null : sure.reduce((a, b) => a + b, 0) >= AC07_MIN_PER_MINUTE * sure.length ? 'PASS' : 'FAIL';
  const row: MetricRow = {
    ac: 'AC-07',
    metric: `rescuer instances with hop >= ${AC07_MIN_HOP} per minute`,
    value: `overall ${overall.toFixed(2)}/min, min ${min}, median ${median(minutes)}`,
    num: overall,
    threshold: `overall >= ${AC07_MIN_PER_MINUTE}/min`,
    status,
    n: m,
  };
  if (sureStatus !== status) row.lowConfidence = true;
  return { row, minutes, hops };
}

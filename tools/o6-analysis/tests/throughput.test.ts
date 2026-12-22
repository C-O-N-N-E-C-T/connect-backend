import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyze.ts';
import type { Analysis, MetricRow } from '../src/types.ts';
import { T, csv, makeRun } from './helpers/run-builder.ts';

const MIN = 60_000;
const row = (a: Analysis): MetricRow => a.rows.find((r) => r.ac === 'AC-07')!;

/** Rescuer-only run: minute 0 has 2 hop-2 instances, minutes 1..5 `perMin` hop-2 instances plus hop 0 / 1 rows. */
function throughputRun(perMin: number): string {
  const rows: { t: number; sid: string; seq: number; hop: number }[] = [];
  let seq = 0;
  const add = (t: number, hop: number): void => {
    rows.push({ t, sid: 'CAFE0001', seq: ++seq, hop });
  };
  add(T + 1000, 2);
  add(T + 2000, 3);
  for (let m = 1; m <= 5; m++) {
    for (let k = 0; k < perMin; k++) add(T + m * MIN + k * 5000, 2);
    add(T + m * MIN + 50_000, 0);
    add(T + m * MIN + 55_000, 1);
  }
  return makeRun({ devices: [{ dir: 'D', role: 'rescuer' }], files: { 'D/rescuer_logs/observations.csv': csv(rows) } });
}

describe('AC-07 throughput', () => {
  it('T-10.5: 6 hop>=2 instances/min for 5 min, warm-up minute excluded, hop < 2 not counted -> 6.00/min PASS', () => {
    const a = analyze(throughputRun(6), { startMs: T, endMs: T + 6 * MIN });
    expect(a.throughputMinutes).toEqual([6, 6, 6, 6, 6]);
    expect(row(a)).toMatchObject({ num: 6, n: 5, status: 'PASS', value: 'overall 6.00/min, min 6, median 6' });
    expect(a.hops).toEqual([
      { hop: 0, instances: 5 },
      { hop: 1, instances: 5 },
      { hop: 2, instances: 31 },
      { hop: 3, instances: 1 },
    ]);
  });

  it('T-10.5 / T-10.6: 4 instances/min -> FAIL', () => {
    const a = analyze(throughputRun(4), { startMs: T, endMs: T + 6 * MIN });
    expect(a.throughputMinutes).toEqual([4, 4, 4, 4, 4]);
    expect(row(a)).toMatchObject({ num: 4, status: 'FAIL' });
  });

  it('exactly 5/min -> PASS; trailing partial minute dropped', () => {
    const a = analyze(throughputRun(5), { startMs: T, endMs: T + 6 * MIN + 59_999 });
    expect(a.throughputMinutes).toHaveLength(5);
    expect(row(a)).toMatchObject({ num: 5, status: 'PASS' });
  });

  it('no rescuer log or run shorter than 2 minutes -> NOT ENOUGH DATA', () => {
    const none = makeRun({ devices: [{ dir: 'D', role: 'rescuer' }] });
    expect(row(analyze(none, { startMs: T, endMs: T + 6 * MIN }))).toMatchObject({ status: 'NOT ENOUGH DATA', num: null });
    expect(row(analyze(throughputRun(6), { startMs: T, endMs: T + 2 * MIN - 1 })).status).toBe('NOT ENOUGH DATA');
  });

  it('derived window: start = earliest rescuer row without t0, end = latest parsed line', () => {
    const a = analyze(throughputRun(6));
    expect(a.windowSource).toBe('derived');
    expect(a.startMs).toBe(T + 1000);
    expect(a.endMs).toBe(T + 5 * MIN + 55_000);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyze.ts';
import { renderMetricsMd, writeOutputs } from '../src/report.ts';
import { median, p90 } from '../src/stats.ts';
import type { Analysis, MetricRow } from '../src/types.ts';
import { T, csv, deliveryRun, emit, jsonl, makeRun } from './helpers/run-builder.ts';

const row = (a: Analysis, ac: string): MetricRow => a.rows.find((r) => r.ac === ac)!;
const run = (lat: (number | null)[]): Analysis => {
  const { dir, endMs } = deliveryRun(lat);
  return analyze(dir, { endMs });
};

describe('AC-05 delivery', () => {
  it('T-10.1: 17 at 5 s, 1 at 60 000 ms, 1 at 60 001 ms, 1 never -> 18/20 = 90 % PASS', () => {
    const a = run([...Array<number>(17).fill(5000), 60_000, 60_001, null]);
    const r = row(a, 'AC-05');
    expect(r.status).toBe('PASS');
    expect(r.num).toBe(90);
    expect(r.n).toBe(20);
    expect(r.value).toBe('90.0 % (18/20)');
    const bySeq = new Map(a.instances.map((i) => [i.seq, i]));
    expect(bySeq.get(18)).toMatchObject({ latencyMs: 60_000, delivered60: true });
    expect(bySeq.get(19)).toMatchObject({ latencyMs: 60_001, delivered60: false });
    expect(bySeq.get(20)).toMatchObject({ t1: null, delivered60: false, censored: false });
  });

  it('T-10.2: only 16 of 20 within 60 s (80 %) -> FAIL', () => {
    const r = row(run([...Array<number>(16).fill(5000), 70_000, 70_000, null, null]), 'AC-05');
    expect(r.num).toBe(80);
    expect(r.status).toBe('FAIL');
  });

  it('T-10.3: exactly 85.0 % (17/20) -> PASS', () => {
    const r = row(run([...Array<number>(17).fill(5000), null, null, null]), 'AC-05');
    expect(r.num).toBe(85);
    expect(r.status).toBe('PASS');
  });

  it('no eligible instance -> NOT ENOUGH DATA with num null', () => {
    const { dir } = deliveryRun([]);
    const r = row(analyze(dir, { startMs: T, endMs: T + 120_000 }), 'AC-05');
    expect(r.status).toBe('NOT ENOUGH DATA');
    expect(r.num).toBeNull();
  });
});

describe('AC-06 latency', () => {
  it('T-10.3: median of 1..9 s (odd n) and 1..10 s (even n); p90 nearest rank', () => {
    const odd = Array.from({ length: 9 }, (_, i) => (i + 1) * 1000);
    const even = Array.from({ length: 10 }, (_, i) => (i + 1) * 1000);
    expect(median(odd)).toBe(5000);
    expect(median(even)).toBe(5500);
    expect(p90(odd)).toBe(9000);
    expect(p90(even)).toBe(9000);
    expect(median([])).toBeNull();
    expect(p90([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    const r1 = row(run(odd), 'AC-06');
    expect(r1).toMatchObject({ num: 5000, n: 9, status: 'PASS', value: 'median 5000 ms, p90 9000 ms' });
    expect(row(run(even), 'AC-06')).toMatchObject({ num: 5500, n: 10, status: 'PASS' });
  });

  it('T-10.4: median exactly 15 000 ms -> PASS, 15 001 ms -> FAIL', () => {
    expect(row(run([15_000]), 'AC-06')).toMatchObject({ num: 15_000, status: 'PASS' });
    expect(row(run([15_001]), 'AC-06')).toMatchObject({ num: 15_001, status: 'FAIL' });
  });

  it('latencies over 60 s are in the AC-06 population (A3)', () => {
    expect(row(run([1000, 100_000, 100_000]), 'AC-06')).toMatchObject({ num: 100_000, n: 3, status: 'FAIL' });
  });
});

describe('censoring', () => {
  it('T-10.4 / T-10.5: emitted 30 s before run end and not delivered -> censored, excluded from AC-05, listed in instances.csv', () => {
    const sid = 0x0a0b0c0d;
    const endMs = T + 120_000;
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'D', role: 'rescuer' },
      ],
      files: {
        'A/broadcast_log.jsonl': jsonl([emit('on_air', sid, 1, T), emit('update', sid, 2, endMs - 30_000)]),
        'D/rescuer_logs/observations.csv': csv([{ t: T + 5000, sid: '0A0B0C0D', seq: 1, hop: 2 }]),
      },
    });
    const a = analyze(dir, { endMs });
    expect(a.instances.find((i) => i.seq === 2)).toMatchObject({ censored: true, t1: null });
    expect(a.instances.find((i) => i.seq === 1)).toMatchObject({ censored: false });
    expect(row(a, 'AC-05')).toMatchObject({ n: 1, num: 100, status: 'PASS' });
    expect(row(a, 'AC-06').n).toBe(1);

    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'o6-out-'));
    writeOutputs(out, a);
    const lines = fs.readFileSync(path.join(out, 'instances.csv'), 'utf8').trim().split('\n');
    expect(lines[0]).toBe('sid,seq,seg,t0,t1,latency_ms,hop,delivered60,censored,t0_may_be_late,t1_may_be_late');
    expect(lines[1]).toBe(`0a0b0c0d,1,0,${T},${T + 5000},5000,2,true,false,false,false`);
    expect(lines[2]).toBe(`0a0b0c0d,2,0,${endMs - 30_000},,,,false,true,false,false`);
    expect(renderMetricsMd(a)).toContain('- 0a0b0c0d:2:0 t0 ');
  });

  it('exactly 60 s before run end is not censored (t0 > end - 60 s)', () => {
    const { dir } = deliveryRun([null]);
    const a = analyze(dir, { endMs: T + 60_000 });
    expect(a.instances[0]!.censored).toBe(false);
    expect(analyze(dir, { endMs: T + 59_999 }).instances[0]!.censored).toBe(true);
  });
});

describe('per session', () => {
  it('T-10.15: two sessions X / Y -> per-session delivery and latency rows in metrics.md', () => {
    const X = 0x11111111;
    const Y = 0x22222222;
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'D', role: 'rescuer' },
      ],
      files: {
        'A/broadcast_log.jsonl': jsonl([emit('on_air', X, 1, T), emit('update', X, 2, T + 1000), emit('on_air', Y, 1, T + 2000), emit('update', Y, 2, T + 3000)]),
        'D/rescuer_logs/observations.csv': csv([
          { t: T + 2000, sid: '11111111', seq: 1, hop: 2 },
          { t: T + 5000, kind: 'SEQ_UPDATE', sid: '11111111', seq: 2, hop: 2 },
          { t: T + 22_000, sid: '22222222', seq: 1, hop: 2 },
        ]),
      },
    });
    const a = analyze(dir, { endMs: T + 200_000 });
    expect(a.sessions).toEqual([
      { sid: '11111111', eligible: 2, delivered60: 2, pct: 100, medianMs: 3000, p90Ms: 4000, n: 2, ac05: 'PASS', ac06: 'PASS' },
      { sid: '22222222', eligible: 2, delivered60: 1, pct: 50, medianMs: 20_000, p90Ms: 20_000, n: 1, ac05: 'FAIL', ac06: 'FAIL' },
    ]);
    const md = renderMetricsMd(a);
    expect(md).toContain('| 11111111 | 2 | 2 | 100.0 | PASS | 3000 | 4000 | 2 | PASS |');
    expect(md).toContain('| 22222222 | 2 | 1 | 50.0 | FAIL | 20000 | 20000 | 1 | FAIL |');
  });
});

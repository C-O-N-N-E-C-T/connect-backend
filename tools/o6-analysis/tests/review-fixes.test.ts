// Window restriction, negative latency, run end, low-battery episodes, ts zone, run.json v, seg != 0.

import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyze.ts';
import { activeIntervals } from '../src/battery.ts';
import { main, parseTime } from '../src/main.ts';
import { RunJsonError } from '../src/run-json.ts';
import type { Analysis, MetricRow, RelayEvent } from '../src/types.ts';
import { T, csv, deliveryRun, emit, jsonl, makeRun, relay } from './helpers/run-builder.ts';

const H = 3_600_000;
const M = 60_000;
const row = (a: Analysis, ac: string): MetricRow => a.rows.find((r) => r.ac === ac)!;
const silentIo = { out: (): void => {}, err: (): void => {} };

describe('--start / --end restrict the data', () => {
  it('instances with t0 before --start are not eligible; t1 after --end keeps its t1 but is not delivered', () => {
    // t0 = T, T+1 s, T+2 s, T+3 s; latencies 1 s, 1 s, 1 s, 90 s
    const { dir } = deliveryRun([1000, 1000, 1000, 90_000]);
    const a = analyze(dir, { startMs: T + 1000, endMs: T + 3000 + 70_000 });
    expect(a.instances.map((i) => i.seq)).toEqual([2, 3, 4]);
    // t1 after --end is kept so AC-06 sees the 90 s latency instead of dropping it
    expect(a.instances.find((i) => i.seq === 4)).toMatchObject({ t1: T + 3000 + 90_000, latencyMs: 90_000, delivered60: false });
    expect(row(a, 'AC-05')).toMatchObject({ n: 3, value: '66.7 % (2/3)' });
    expect(row(a, 'AC-06')).toMatchObject({ n: 3, value: 'median 1000 ms, p90 90000 ms' });
    expect(a.windowSource).toBe('cli');
    expect(a.notes).toContain('1 instance(s) with t0 outside --start / --end excluded');
  });

  it('only --start or only --end gives a mixed window source', () => {
    const { dir, endMs } = deliveryRun([1000, 1000]);
    expect(analyze(dir, { startMs: T }).windowSource).toBe('cli-start');
    expect(analyze(dir, { endMs }).windowSource).toBe('cli-end');
    expect(analyze(dir).windowSource).toBe('derived');
  });

  it('relay cycle lines outside the window are not checked for AC-09b', () => {
    const cyc = (t: number): object => relay('cycle', t, { sid: 1, seq: 1, seg: 0 });
    const dir = makeRun({ devices: [{ dir: 'B', role: 'relay' }], files: { 'B/relay_log.jsonl': jsonl([cyc(T), cyc(T + 10 * M)]) } });
    expect(row(analyze(dir), 'AC-09b').status).toBe('FAIL');
    expect(row(analyze(dir, { startMs: T + M, endMs: T + 20 * M }), 'AC-09b')).toMatchObject({ status: 'PASS', num: 0 });
  });

  it('relay active time is clipped to the window, with a note', () => {
    const dir = makeRun({
      devices: [{ dir: 'B', role: 'relay', battery: { start: 80, end: 76 } }],
      files: { 'B/relay_log.jsonl': jsonl([relay('relay_on', T, { bat: 80 }), relay('relay_off', T + 3 * H, { why: 'user' })]) },
    });
    const a = analyze(dir, { startMs: T + H, endMs: T + 2 * H });
    expect(a.battery[0]).toMatchObject({ activeHours: 1, pctPerHour: 4 });
    expect(a.battery[0]!.notes).toContain('active time clipped to --start / --end; battery levels cover the whole collection');
  });

  it('activeIntervals clips to [startMs, endMs] and drops intervals outside', () => {
    const ev = (ev: string, tMs: number): RelayEvent => ({ ev, tMs, file: 'B/relay_log.jsonl', line: 1 });
    const events = [ev('relay_on', 0), ev('suspend', 100), ev('resume', 200), ev('relay_off', 400), ev('relay_on', 600)];
    expect(activeIntervals(events, 300, 50)).toEqual([
      [50, 100],
      [200, 300],
    ]);
  });
});

describe('negative latency', () => {
  it('t1 < t0 is not delivered for AC-05 but stays in AC-06', () => {
    const { dir, endMs } = deliveryRun([-500, 1000]);
    const a = analyze(dir, { endMs });
    expect(a.instances[0]).toMatchObject({ latencyMs: -500, delivered60: false });
    expect(row(a, 'AC-05').value).toBe('50.0 % (1/2)');
    expect(row(a, 'AC-06').n).toBe(2);
    expect(a.notes.some((n) => n.includes('negative latency') && n.includes('not delivered for AC-05'))).toBe(true);
  });
});

describe('derived run end', () => {
  it('a relay log that runs on does not move the end or add AC-07 minutes', () => {
    const lat = Array<number>(10).fill(1000);
    const withRelay = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'B', role: 'relay' },
        { dir: 'D', role: 'rescuer' },
      ],
      files: {
        'A/broadcast_log.jsonl': jsonl([...lat.map((_, i) => emit('update', 1, i + 1, T + i * 1000)), emit('stop', 1, 10, T + 5 * M)]),
        'B/relay_log.jsonl': jsonl([relay('relay_on', T), relay('relay_off', T + 2 * H, { why: 'user' })]),
        'D/rescuer_logs/observations.csv': csv(lat.map((l, i) => ({ t: T + i * 1000 + l, sid: '00000001', seq: i + 1, hop: 2 }))),
      },
    });
    const a = analyze(withRelay);
    expect(a.endMs).toBe(T + 5 * M);
    expect(a.throughputMinutes).toHaveLength(4);
    expect(a.battery[0]!.activeHours).toBe(2); // relay data still uses its whole log
  });

  it('a run with only relay logs falls back to them for the end', () => {
    const dir = makeRun({ devices: [{ dir: 'B', role: 'relay' }], files: { 'B/relay_log.jsonl': jsonl([relay('relay_on', T), relay('relay_off', T + H)]) } });
    expect(analyze(dir).endMs).toBe(T + H);
  });
});

describe('AC-08 low battery episode', () => {
  const tx = (t: number): object => relay('tx', t, { sid: 1, seq: 1, seg: 0, n: 1, air: true });
  const runWith = (samples: [number, number][]): Analysis =>
    analyze(
      makeRun({
        devices: [{ dir: 'B', role: 'relay', battery: { start: 80, end: 79 } }],
        files: {
          'B/relay_log.jsonl': jsonl([relay('relay_on', T, { bat: 80 }), tx(T + 30 * M), relay('relay_off', T + 2 * H, { why: 'user' })]),
          'B/broadcast_log.jsonl': jsonl(samples.map(([t, bat]) => emit('update', 1, 1, t, { bat }))),
        },
      }),
    );

  it('a later sample >= 15 (charging) ends the low episode', () => {
    expect(runWith([[T + 10 * M, 14], [T + 20 * M, 16]]).battery[0]!.violations).toEqual([]);
  });

  it('without the recovery sample the tx is still a violation', () => {
    expect(runWith([[T + 10 * M, 14]]).battery[0]!.violations).toMatchObject([{ kind: 'tx_after_low', bat: 14 }]);
  });

  it('short active time gives a coarse-resolution note', () => {
    const dir = makeRun({
      devices: [{ dir: 'B', role: 'relay', battery: { start: 80, end: 80 } }],
      files: { 'B/relay_log.jsonl': jsonl([relay('relay_on', T), relay('relay_off', T + 10 * M)]) },
    });
    expect(analyze(dir).battery[0]!.notes).toContain('active time < 0.4 h: a 1 % level step alone exceeds 2.5 %/h');
  });
});

describe('time zones and run.json version', () => {
  it('a jsonl ts without a zone is a parse problem', () => {
    const dir = makeRun({
      devices: [{ dir: 'A', role: 'victim' }],
      files: { 'A/broadcast_log.jsonl': '{"v":1,"ts":"2027-01-11T09:00:00.000","ev":"on_air","sid":1,"seq":1}\n' },
    });
    const a = analyze(dir);
    expect(a.instances).toEqual([]);
    expect(a.problems).toEqual([{ file: 'A/broadcast_log.jsonl', line: 1, problem: '"ts" has no time zone (Z or +hh:mm)' }]);
  });

  it('--start / --end need a zone; offsets are accepted', () => {
    expect(parseTime('--start', '2027-01-11T09:00:00Z')).toBe(T);
    expect(parseTime('--start', '2027-01-11T12:00:00+03:00')).toBe(T);
    expect(main(['x', '--start', '2027-01-11T09:00:00'], silentIo)).toBe(2);
  });

  it('run.json without v is rejected', () => {
    const dir = makeRun({ devices: [], runJson: { runId: 'x', devices: [] } });
    expect(() => analyze(dir)).toThrow(RunJsonError);
  });
});

describe('rescuer rows with seg != 0', () => {
  it('do not create instances or AC-07 counts, but still count for AC-09a', () => {
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'D', role: 'rescuer' },
      ],
      files: {
        'A/broadcast_log.jsonl': jsonl([emit('on_air', 1, 1, T)]),
        'D/rescuer_logs/observations.csv': csv([
          { t: T + 1000, sid: '00000001', seq: 1, seg: 1, hop: 2 },
          { t: T + 2000, sid: '00000001', seq: 1, seg: 1, hop: 2, kind: 'SEQ_UPDATE' },
        ]),
      },
    });
    const a = analyze(dir, { endMs: T + 2 * M });
    expect(a.instances).toMatchObject([{ seq: 1, seg: 0, t1: null }]);
    expect(a.hops).toEqual([]);
    expect(row(a, 'AC-09a').status).toBe('FAIL');
  });
});

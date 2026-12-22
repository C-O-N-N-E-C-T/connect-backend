import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyze.ts';
import { activeIntervals } from '../src/battery.ts';
import { writeOutputs } from '../src/report.ts';
import type { Analysis, MetricRow, RelayEvent } from '../src/types.ts';
import { T, emit, jsonl, makeRun, relay } from './helpers/run-builder.ts';

const H = 3_600_000;
const row = (a: Analysis): MetricRow => a.rows.find((r) => r.ac === 'AC-08')!;

function batteryRun(lines: object[], battery: { start?: number; end?: number } | undefined, extra: Record<string, string> = {}): string {
  return makeRun({
    devices: [{ dir: 'B', role: 'relay', ...(battery ? { battery } : {}) }],
    files: { 'B/relay_log.jsonl': jsonl(lines), ...extra },
  });
}
const onOff = [relay('relay_on', T, { bat: 80 }), relay('relay_off', T + 2 * H, { why: 'user' })];

describe('AC-08 battery', () => {
  it('T-10.7: relay_on bat 80, relay_off after 2 h, 80 -> 76 -> 2.0 %/h PASS', () => {
    const a = analyze(batteryRun(onOff, { start: 80, end: 76 }), { endMs: T + 2 * H });
    expect(a.battery[0]).toMatchObject({ device: 'B', activeHours: 2, pctPerHour: 2, status: 'PASS', violations: [] });
    expect(row(a)).toMatchObject({ status: 'PASS', num: 2, value: 'max 2.0 %/h, 0 violations', n: 1 });
  });

  it('T-10.7: 80 -> 74 over 2 h -> 3.0 %/h FAIL', () => {
    const a = analyze(batteryRun(onOff, { start: 80, end: 74 }), { endMs: T + 2 * H });
    expect(row(a)).toMatchObject({ status: 'FAIL', num: 3 });
    expect(a.battery[0]!.status).toBe('FAIL');
  });

  it('exactly 2.5 %/h -> PASS', () => {
    const a = analyze(batteryRun(onOff, { start: 80, end: 75 }), { endMs: T + 2 * H });
    expect(row(a)).toMatchObject({ status: 'PASS', num: 2.5 });
  });

  it('T-10.7: relay_on with bat 19 -> violation; resume with bat 19 -> violation', () => {
    const a = analyze(
      batteryRun(
        [relay('relay_on', T, { bat: 19 }), relay('suspend', T + H, { why: 'bt_off' }), relay('resume', T + 2 * H, { bat: 19 }), relay('relay_off', T + 3 * H, { why: 'user' })],
        { start: 19, end: 19 },
      ),
      { endMs: T + 3 * H },
    );
    expect(a.battery[0]!.violations.map((v) => [v.kind, v.bat])).toEqual([
      ['relay_on_low', 19],
      ['resume_low', 19],
    ]);
    expect(row(a)).toMatchObject({ status: 'FAIL', value: 'max 0.0 %/h, 2 violations' });
  });

  it('T-10.7: tx after a battery sample of 14 without suspend -> one violation per low episode', () => {
    const tx = (t: number): object => relay('tx', t, { sid: 1, seq: 1, seg: 0, n: 1, air: true });
    const a = analyze(
      batteryRun([...onOff.slice(0, 1), tx(T + 20 * 60_000), tx(T + 30 * 60_000), onOff[1]!], { start: 80, end: 77 }, {
        'B/broadcast_log.jsonl': jsonl([emit('update', 1, 1, T + 10 * 60_000, { bat: 14 })]),
      }),
      { endMs: T + 2 * H },
    );
    expect(a.battery[0]!.violations).toMatchObject([{ kind: 'tx_after_low', bat: 14, txCount: 2, tMs: T + 20 * 60_000 }]);
    expect(row(a).status).toBe('FAIL');

    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'o6-out-'));
    writeOutputs(out, a);
    expect(fs.readFileSync(path.join(out, 'battery.csv'), 'utf8')).toContain('tx_after_low 14@2027-01-11T09:20:00.000Z(2)');
  });

  it('T-10.7: suspend between the low sample and tx -> no violation', () => {
    const a = analyze(
      batteryRun(
        [relay('relay_on', T, { bat: 80 }), relay('suspend', T + 15 * 60_000, { why: 'battery_low', bat: 14 }), relay('tx', T + 20 * 60_000, { sid: 1, seq: 1, seg: 0, n: 1, air: true }), relay('relay_off', T + 2 * H, { why: 'user' })],
        { start: 80, end: 78 },
        { 'B/broadcast_log.jsonl': jsonl([emit('update', 1, 1, T + 10 * 60_000, { bat: 14 })]) },
      ),
      { endMs: T + 2 * H },
    );
    expect(a.battery[0]!.violations).toEqual([]);
  });

  it('T-10.7: relay_on t, relay_off {why: sos} t+1h, resume t+1h30, relay_off t+2h30 -> 2 active hours', () => {
    const a = analyze(
      batteryRun(
        [relay('relay_on', T, { bat: 80 }), relay('relay_off', T + H, { why: 'sos' }), relay('resume', T + 1.5 * H, { bat: 79 }), relay('relay_off', T + 2.5 * H, { why: 'user' })],
        { start: 80, end: 76 },
      ),
      { endMs: T + 3 * H },
    );
    expect(a.battery[0]).toMatchObject({ activeHours: 2, pctPerHour: 2, status: 'PASS' });
  });

  it('battery_start.txt / battery_end.txt fallback when run.json has no level', () => {
    const dump = (lvl: number): string => `Current Battery Service state:\n  AC powered: false\n  USB powered: false\n  level: ${lvl}\n  scale: 100\n`;
    const a = analyze(batteryRun(onOff, undefined, { 'B/battery_start.txt': dump(80), 'B/battery_end.txt': dump(76) }), { endMs: T + 2 * H });
    expect(a.battery[0]).toMatchObject({ startLevel: 80, endLevel: 76, pctPerHour: 2 });
  });

  it('missing battery levels -> NOT ENOUGH DATA', () => {
    const a = analyze(batteryRun(onOff, undefined), { endMs: T + 2 * H });
    expect(row(a)).toMatchObject({ status: 'NOT ENOUGH DATA', num: null });
  });

  it('activeIntervals: repeats ignored, open interval closed at endMs', () => {
    const ev = (ev: string, tMs: number): RelayEvent => ({ ev, tMs, file: 'B/relay_log.jsonl', line: 1 });
    expect(activeIntervals([ev('relay_on', 0), ev('resume', 10), ev('suspend', 100), ev('relay_off', 150), ev('resume', 200)], 500)).toEqual([
      [0, 100],
      [200, 500],
    ]);
    expect(activeIntervals([ev('relay_off', 5)], 100)).toEqual([]);
  });
});

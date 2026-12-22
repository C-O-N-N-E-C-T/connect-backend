// AC-05 without a rescuer log, log gaps from rotated files (AC-05..AC-08), relay logs that start
// inside an active interval, relay battery sample note, CSV first-line header detection and
// battery_*.txt that is not a regular file.

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyze.ts';
import { activeIntervals } from '../src/battery.ts';
import { OBS_HEADER } from '../src/read.ts';
import type { Analysis, MetricRow, RelayEvent } from '../src/types.ts';
import { T, csv, emit, jsonl, makeRun, relay } from './helpers/run-builder.ts';

const SID = 0x0a0b0c0d;
const HEX = '0A0B0C0D';
const M = 60_000;
const H = 3_600_000;
const row = (a: Analysis, ac: string): MetricRow => a.rows.find((r) => r.ac === ac)!;
const victimAndRescuer = (files: Record<string, string>): string =>
  makeRun({
    devices: [
      { dir: 'A', role: 'victim' },
      { dir: 'D', role: 'rescuer' },
    ],
    files,
  });

describe('AC-05 without a rescuer log', () => {
  it('is NOT ENOUGH DATA, not 0 % FAIL, overall and per session', () => {
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'D', role: 'rescuer' },
      ],
      files: { 'A/broadcast_log.jsonl': jsonl([emit('on_air', SID, 1, T), emit('update', SID, 2, T + 1000)]) },
    });
    const a = analyze(dir, { endMs: T + 5 * M });
    expect(row(a, 'AC-05')).toMatchObject({ status: 'NOT ENOUGH DATA', num: null, value: 'no rescuer log', n: 2 });
    expect(a.sessions[0]).toMatchObject({ eligible: 2, ac05: 'NOT ENOUGH DATA' });
  });

  it('with a rescuer log and no reception it is still a FAIL', () => {
    const dir = victimAndRescuer({
      'A/broadcast_log.jsonl': jsonl([emit('on_air', SID, 1, T)]),
      'D/rescuer_logs/observations.csv': `${OBS_HEADER}\n${T + 100},1,REJECTED,,,,,,TOO_SHORT,0xFFFF,3\n`,
    });
    expect(row(analyze(dir, { endMs: T + 5 * M }), 'AC-05')).toMatchObject({ status: 'FAIL', num: 0 });
  });
});

describe('log gaps: rotated rescuer log', () => {
  // 10 instances, t0 = T + i s; the rotated .prev holds one row at T + 1.5 s (older than every
  // main-file row, as after a real rotation), so seq 1..2 have t0 before its first row.
  const run = (delivered: number[]): Analysis => {
    const emits = Array.from({ length: 10 }, (_, i) => emit(i === 0 ? 'on_air' : 'update', SID, i + 1, T + i * 1000));
    const rows = delivered.map((i) => ({ t: T + i * 1000 + 2000, kind: 'SEQ_UPDATE', sid: HEX, seq: i + 1, hop: 2 }));
    const dir = victimAndRescuer({
      'A/broadcast_log.jsonl': jsonl(emits),
      'D/rescuer_logs/observations.csv.prev': csv([{ t: T + 1500, kind: 'RSSI_SAMPLE', sid: 'FFFFFFFF', seq: 1 }]),
      'D/rescuer_logs/observations.csv': csv(rows),
    });
    return analyze(dir, { endMs: T + 5 * M });
  };

  it('flags instances with t0 before the first rotated row; a gap that cannot change AC-05 / AC-06 keeps full confidence', () => {
    const a = run([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(a.instances.filter((i) => i.sid === '0a0b0c0d' && i.t1MayBeLate).map((i) => i.seq)).toEqual([1, 2]);
    expect(a.instances.some((i) => i.t0MayBeLate)).toBe(false);
    expect(row(a, 'AC-05')).toMatchObject({ status: 'PASS' });
    expect(row(a, 'AC-05').lowConfidence).toBeUndefined();
    expect(row(a, 'AC-06')).toMatchObject({ status: 'PASS', lowConfidence: false });
    expect(a.notes).toContain(
      'D/rescuer_logs/observations.csv: rotated file present; lines before 2027-01-11T09:00:01.500Z may have been deleted by an earlier rotation (receptions of earlier instances may be missing)',
    );
  });

  it('undelivered gap instances that alone could turn FAIL into PASS make AC-05 low confidence', () => {
    // 7/10 delivered = FAIL; seq 1..2 (gap) undelivered could make it 9/10.
    const a = run([3, 4, 5, 6, 7, 8, 9]);
    expect(row(a, 'AC-05')).toMatchObject({ status: 'FAIL', lowConfidence: true });
    expect(a.notes.some((n) => n.startsWith('2 eligible instance(s) with a possible log gap'))).toBe(true);
  });

  it('a FAIL that the gap instances cannot change keeps full confidence', () => {
    // 2/10 delivered: even with seq 1..2 delivered it is 4/10.
    const a = run([8, 9]);
    expect(row(a, 'AC-05')).toMatchObject({ status: 'FAIL' });
    expect(row(a, 'AC-05').lowConfidence).toBeUndefined();
  });

  it('without a rotated file nothing is flagged', () => {
    const emits = [emit('on_air', SID, 1, T)];
    const dir = victimAndRescuer({
      'A/broadcast_log.jsonl': jsonl(emits),
      'D/rescuer_logs/observations.csv': csv([{ t: T + 5000, sid: HEX, seq: 1, hop: 2 }]),
    });
    const a = analyze(dir, { endMs: T + 5 * M });
    expect(a.instances[0]).toMatchObject({ t0MayBeLate: false, t1MayBeLate: false });
    expect(a.notes.some((n) => n.includes('rotated file present'))).toBe(false);
  });
});

describe('log gaps: rotated victim log', () => {
  const run = (firstEv: 'on_air' | 'update', lat: number): Analysis => {
    const dir = victimAndRescuer({
      'A/broadcast_log.jsonl.1': jsonl([emit(firstEv, SID, 5, T)]),
      'A/broadcast_log.jsonl': jsonl([emit('update', SID, 6, T + 1000)]),
      'D/rescuer_logs/observations.csv': csv([
        { t: T + lat, sid: HEX, seq: 5, hop: 2 },
        { t: T + 1000 + lat, kind: 'SEQ_UPDATE', sid: HEX, seq: 6, hop: 2 },
      ]),
    });
    return analyze(dir, { endMs: T + 5 * M });
  };

  it('the first instance of a session may have a late t0 when its first line is not on_air', () => {
    const a = run('update', 59_000);
    expect(a.instances.map((i) => [i.seq, i.t0MayBeLate])).toEqual([
      [5, true],
      [6, false],
    ]);
    // 2/2 delivered, but seq 5 could be over 60 s -> 1/2: the result could change.
    expect(row(a, 'AC-05')).toMatchObject({ status: 'PASS', lowConfidence: true });
    expect(a.notes.some((n) => n.startsWith('A/broadcast_log.jsonl: rotated file present; lines before 2027-01-11T09:00:00.000Z'))).toBe(true);
  });

  it('is decided per log file: a rotated synthetic_log does not flag broadcast_log sessions', () => {
    const dir = victimAndRescuer({
      'A/broadcast_log.jsonl': jsonl([emit('update', SID, 5, T)]),
      'A/synthetic_log.jsonl.1': jsonl([emit('update', 0xdeadbeef, 1, T)]),
      'D/rescuer_logs/observations.csv': csv([{ t: T + 1000, sid: HEX, seq: 5, hop: 2 }]),
    });
    const a = analyze(dir, { endMs: T + 5 * M });
    expect(a.instances.map((i) => [i.sid, i.t0MayBeLate])).toEqual([
      ['0a0b0c0d', false],
      ['deadbeef', true],
    ]);
  });

  it('on_air as the first line means the session started inside the log', () => {
    const a = run('on_air', 2000);
    expect(a.instances.every((i) => !i.t0MayBeLate)).toBe(true);
    expect(row(a, 'AC-05').lowConfidence).toBeUndefined();
  });

  it('AC-06 is low confidence only if the late t0 could change its result', () => {
    // Median of (late seq 5, 14 s) is 14 000 <= 15 000; seq 5 late -> worst median Infinity.
    expect(row(run('update', 14_000), 'AC-06')).toMatchObject({ status: 'PASS', lowConfidence: true });
  });
});

describe('log gaps: AC-07', () => {
  it('is low confidence when the minutes before the first rotated row alone make it a FAIL', () => {
    // 6 minutes; minutes 1..2 have no rows (before .prev starts at T + 3 min); minutes 3..6 have 6/min.
    const emits = [emit('on_air', SID, 1, T)];
    const rows: { t: number; kind: string; sid: string; seq: number; hop: number }[] = [];
    for (let m = 3; m <= 6; m++) for (let k = 0; k < 6; k++) rows.push({ t: T + m * M + k * 1000, kind: 'FIRST_RECEPTION', sid: (0x100 + m * 10 + k).toString(16), seq: 1, hop: 2 });
    const dir = victimAndRescuer({
      'A/broadcast_log.jsonl': jsonl(emits),
      'D/rescuer_logs/observations.csv.prev': csv(rows.slice(0, 6)),
      'D/rescuer_logs/observations.csv': csv(rows.slice(6)),
    });
    const a = analyze(dir, { endMs: T + 8 * M - 1 });
    expect(a.throughputMinutes).toEqual([0, 0, 6, 6, 6, 6]);
    expect(row(a, 'AC-07')).toMatchObject({ status: 'FAIL', lowConfidence: true });
  });

  it('keeps full confidence without a rotated rescuer log', () => {
    const rows = Array.from({ length: 12 }, (_, k) => ({ t: T + M + k * 5000, sid: (0x200 + k).toString(16), seq: 1, hop: 2 }));
    const dir = victimAndRescuer({ 'A/broadcast_log.jsonl': jsonl([emit('on_air', SID, 1, T)]), 'D/rescuer_logs/observations.csv': csv(rows) });
    expect(row(analyze(dir, { endMs: T + 3 * M }), 'AC-07').lowConfidence).toBeUndefined();
  });
});

describe('AC-08: relay log gaps', () => {
  const relayRun = (files: Record<string, string>, battery = { start: 80, end: 70 }): Analysis =>
    analyze(makeRun({ devices: [{ dir: 'B', role: 'relay', battery }], files }));

  it('activeIntervals: a first relay_off / suspend opens at logStartMs; later unmatched ends are still ignored', () => {
    const ev = (ev: string, tMs: number): RelayEvent => ({ ev, tMs, file: 'B/relay_log.jsonl', line: 1 });
    expect(activeIntervals([ev('suspend', 100), ev('relay_off', 150), ev('resume', 200)], 500, -Infinity, 20)).toEqual([
      [20, 100],
      [200, 500],
    ]);
    expect(activeIntervals([ev('suspend', 100)], 500)).toEqual([]);
    expect(activeIntervals([ev('relay_on', 50), ev('suspend', 100)], 500, -Infinity, 20)).toEqual([[50, 100]]);
  });

  it('a log that starts inside an active interval counts from its first line, with a note', () => {
    const a = relayRun({ 'B/relay_log.jsonl': jsonl([relay('tx', T, { sid: SID, seq: 1, seg: 0, n: 1, air: true }), relay('relay_off', T + 4 * H, { why: 'user' })]) });
    expect(a.battery[0]).toMatchObject({ activeHours: 4, pctPerHour: 2.5, status: 'PASS' });
    expect(a.battery[0]!.notes[0]).toMatch(/^log starts inside an active interval/);
  });

  it('a FAIL resting only on the rate of a rotated relay log is low confidence', () => {
    const a = relayRun({
      'B/relay_log.jsonl.1': jsonl([relay('relay_on', T, { bat: 80 })]),
      'B/relay_log.jsonl': jsonl([relay('relay_off', T + H, { why: 'user' })]),
    });
    expect(row(a, 'AC-08')).toMatchObject({ status: 'FAIL', lowConfidence: true });
    expect(a.battery[0]!.notes).toContain('relay_log rotated: older lines may be deleted, active time may be understated');
  });

  it('a violation keeps the FAIL certain on a rotated relay log', () => {
    const a = relayRun({
      'B/relay_log.jsonl.1': jsonl([relay('relay_on', T, { bat: 10 })]),
      'B/relay_log.jsonl': jsonl([relay('relay_off', T + H, { why: 'user' })]),
    });
    expect(row(a, 'AC-08').status).toBe('FAIL');
    expect(row(a, 'AC-08').lowConfidence).toBeUndefined();
  });

  it('another relay over the limit with a complete log keeps the FAIL certain', () => {
    const dir = makeRun({
      devices: [
        { dir: 'B', role: 'relay', battery: { start: 80, end: 70 } },
        { dir: 'C', role: 'relay', battery: { start: 80, end: 70 } },
      ],
      files: {
        'B/relay_log.jsonl.1': jsonl([relay('relay_on', T, { bat: 80 })]),
        'B/relay_log.jsonl': jsonl([relay('relay_off', T + H, { why: 'user' })]),
        'C/relay_log.jsonl': jsonl([relay('relay_on', T, { bat: 80 }), relay('relay_off', T + H, { why: 'user' })]),
      },
    });
    const a = analyze(dir);
    expect(row(a, 'AC-08').status).toBe('FAIL');
    expect(row(a, 'AC-08').lowConfidence).toBeUndefined();
  });

  it('a relay without broadcast_log battery samples gets a note; with samples it does not', () => {
    const log = jsonl([relay('relay_on', T, { bat: 80 }), relay('relay_off', T + H, { why: 'user' })]);
    const note = 'no broadcast_log battery samples: tx after low battery is checked only against relay_on / resume levels';
    expect(relayRun({ 'B/relay_log.jsonl': log }).battery[0]!.notes).toContain(note);
    const withSamples = relayRun({ 'B/relay_log.jsonl': log, 'B/broadcast_log.jsonl': jsonl([{ t: T + 10, ev: 'update', sid: SID, seq: 1, bat: 79 }]) });
    expect(withSamples.battery[0]!.notes).not.toContain(note);
  });
});

describe('observations.csv first line', () => {
  it('a header-less file whose first row has a bad wall time loses only that row', () => {
    const good = `${T + 3000},1,FIRST_RECEPTION,${HEX},1,0,-60,2,,,`;
    const dir = victimAndRescuer({
      'A/broadcast_log.jsonl': jsonl([emit('on_air', SID, 1, T)]),
      'D/rescuer_logs/observations.csv': `x${T + 2000},1,FIRST_RECEPTION,${HEX},1,0,-60,2,,,\n${good}\n`,
    });
    const a = analyze(dir, { endMs: T + 5 * M });
    expect(a.instances[0]).toMatchObject({ t1: T + 3000 });
    expect(a.problems.map((p) => p.problem)).toEqual(['missing CSV header (canonical columns assumed)', 'invalid wall_time_ms']);
  });
});

describe('battery_*.txt that is not a file', () => {
  it('a folder named battery_start.txt is ignored instead of crashing', () => {
    const dir = makeRun({ devices: [{ dir: 'B', role: 'relay' }], files: { 'B/relay_log.jsonl': jsonl([relay('relay_on', T, { bat: 80 })]) } });
    fs.mkdirSync(path.join(dir, 'B', 'battery_start.txt'));
    const a = analyze(dir);
    expect(a.battery[0]).toMatchObject({ startLevel: null, status: 'NOT ENOUGH DATA' });
  });
});

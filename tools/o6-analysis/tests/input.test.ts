import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyze.ts';
import { sidFromHex, sidFromJson } from '../src/ids.ts';
import { main } from '../src/main.ts';
import { csv as toCsv } from '../src/report.ts';
import { T, csv, emit, jsonl, makeRun, relay } from './helpers/run-builder.ts';

function runMain(argv: string[]): { code: number; out: string; err: string } {
  let out = '';
  let err = '';
  const code = main(argv, { out: (s) => void (out += s + '\n'), err: (s) => void (err += s + '\n') });
  return { code, out, err };
}
const tmpOut = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'o6-out-'));
const SID = 0x0a0b0c0d;

describe('input handling', () => {
  it('T-10.10: rotated .1 / .prev read before main file; t0 and t1 from the rotated file, no duplicates', () => {
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'D', role: 'rescuer' },
      ],
      files: {
        'A/broadcast_log.jsonl.1': jsonl([emit('on_air', SID, 5, T)]),
        'A/broadcast_log.jsonl': jsonl([emit('update', SID, 5, T + 1000), emit('update', SID, 6, T + 2000)]),
        'D/rescuer_logs/observations.csv.prev': csv([{ t: T + 3000, sid: '0A0B0C0D', seq: 5, hop: 2 }]),
        'D/rescuer_logs/observations.csv': csv([
          { t: T + 4000, kind: 'RSSI_SAMPLE', sid: '0A0B0C0D', seq: 5, hop: 2 },
          { t: T + 5000, kind: 'SEQ_UPDATE', sid: '0A0B0C0D', seq: 6, hop: 2 },
        ]),
      },
    });
    const a = analyze(dir, { endMs: T + 120_000 });
    expect(a.instances).toHaveLength(2);
    expect(a.instances[0]).toMatchObject({ seq: 5, t0: T, t1: T + 3000, latencyMs: 3000 });
    expect(a.instances[1]).toMatchObject({ seq: 6, t0: T + 2000, t1: T + 5000 });
    expect(a.problems).toEqual([]);
    expect(a.dedup).toEqual([]);
  });

  it('T-10.11: sid 3735928559 in jsonl and DEADBEEF / deadbeef in CSV -> one instance', () => {
    expect(sidFromJson(3735928559)).toBe('deadbeef');
    expect(sidFromHex('DEADBEEF')).toBe('deadbeef');
    expect(sidFromHex('a0b')).toBe('00000a0b');
    expect(sidFromJson(-1)).toBeNull();
    expect(sidFromJson(0x100000000)).toBeNull();
    expect(sidFromHex('xyz')).toBeNull();
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'D', role: 'rescuer' },
      ],
      files: {
        'A/broadcast_log.jsonl': jsonl([emit('on_air', 3735928559, 1, T)]),
        'D/rescuer_logs/observations.csv': csv([
          { t: T + 2000, sid: 'DEADBEEF', seq: 1, hop: 2 },
          { t: T + 3000, kind: 'RSSI_SAMPLE', sid: 'deadbeef', seq: 1, hop: 2 },
        ]),
      },
    });
    const a = analyze(dir, { endMs: T + 120_000 });
    expect(a.instances).toEqual([
      { sid: 'deadbeef', seq: 1, seg: 0, t0: T, t1: T + 2000, latencyMs: 2000, hop: 2, delivered60: true, censored: false, t0MayBeLate: false, t1MayBeLate: false },
    ]);
  });

  it('T-10.12: 3 malformed JSON lines, a 10-column CSV row, missing relay folder -> exit 0, 4 problems, AC-08 / AC-09b NOT ENOUGH DATA', () => {
    const good = jsonl([emit('on_air', SID, 1, T), emit('update', SID, 2, T + 1000)]).trim().split('\n');
    const victimLog = [good[0], '{"v":1,"ts":', 'not json', good[1], '{"ev":"update",,}'].join('\n') + '\n';
    const obs = csv([{ t: T + 2000, sid: '0A0B0C0D', seq: 1, hop: 2 }]) + `${T + 3000},1,FIRST_RECEPTION,0A0B0C0D,2,0,-60,2,,\n`;
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'B', role: 'relay', battery: { start: 80, end: 79 } },
        { dir: 'D', role: 'rescuer' },
      ],
      files: { 'A/broadcast_log.jsonl': victimLog, 'D/rescuer_logs/observations.csv': obs },
    });
    const out = tmpOut();
    const r = runMain([dir, '--out', out, '--end', String(T + 120_000)]);
    expect(r.code).toBe(0);
    const report = fs.readFileSync(path.join(out, 'parse_report.csv'), 'utf8').trim().split('\n');
    expect(report[0]).toBe('file,line,problem');
    expect(report.slice(1).map((l) => l.split(',').slice(0, 2).join(','))).toEqual([
      'A/broadcast_log.jsonl,2',
      'A/broadcast_log.jsonl,3',
      'A/broadcast_log.jsonl,5',
      'D/rescuer_logs/observations.csv,3',
    ]);
    const a = analyze(dir, { endMs: T + 120_000 });
    expect(a.problems).toHaveLength(4);
    const status = (ac: string): string => a.rows.find((x) => x.ac === ac)!.status;
    expect(status('AC-08')).toBe('NOT ENOUGH DATA');
    expect(status('AC-09b')).toBe('NOT ENOUGH DATA');
    expect(status('AC-09a')).toBe('PASS');
    expect(status('AC-09')).toBe('NOT ENOUGH DATA');
    expect(a.rows.find((x) => x.ac === 'AC-05')!.n).toBe(2);
    expect(a.notes.some((n) => n.includes('B (relay)'))).toBe(true);
  });

  it('T-10.12: aggregated rx drop lines (exp_filter with n, internal_error / parse:<reason> with act, why, n) are valid', () => {
    const dir = makeRun({
      devices: [{ dir: 'C', role: 'relay', battery: { start: 80, end: 79 } }],
      files: {
        'C/relay_log.jsonl': jsonl([
          relay('relay_on', T, { bat: 80 }),
          relay('rx', T + 1000, { sid: SID, seq: 1, seg: 0, hop: 1, act: 'drop', why: 'exp_filter', n: 12 }),
          relay('rx', T + 2000, { act: 'drop', why: 'internal_error', n: 3 }),
          relay('rx', T + 3000, { act: 'drop', why: 'parse:short', n: 2 }),
          relay('rx', T + 4000, { sid: SID, seq: 1, seg: 0, hop: 1, ttl: 3, rssi: -70, act: 'fwd' }),
          relay('relay_off', T + 3_600_000, { why: 'user' }),
        ]),
      },
    });
    const a = analyze(dir);
    expect(a.problems).toEqual([]);
    expect(a.rows.find((x) => x.ac === 'AC-08')!.status).toBe('PASS');
  });

  it('T-10.13: run.json without "devices" -> exit 2 with a clear message; bad JSON and usage errors -> 2', () => {
    const noDevices = makeRun({ devices: [], runJson: { v: 1, runId: 'x' } });
    const r = runMain([noDevices, '--out', tmpOut()]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/invalid run\.json.*devices/);
    expect(runMain([makeRun({ devices: [], runJson: '{oops' }), '--out', tmpOut()]).code).toBe(2);
    expect(runMain([]).code).toBe(2);
    expect(runMain(['x', '--bogus']).code).toBe(2);
    expect(runMain(['x', '--end', 'not-a-time']).code).toBe(2);
  });

  it('missing run folder files do not crash: every metric NOT ENOUGH DATA', () => {
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'B', role: 'relay' },
        { dir: 'D', role: 'rescuer' },
      ],
    });
    const r = runMain([dir, '--out', tmpOut()]);
    expect(r.code).toBe(0);
    expect(analyze(dir).rows.every((x) => x.status === 'NOT ENOUGH DATA' && x.num === null)).toBe(true);
  });

  it('CSV quoting: commas, quotes and newlines; null cells empty', () => {
    expect(toCsv([['a', 'b,c', 'say "hi"', 'x\ny', null, true, 3]])).toBe('a,"b,c","say ""hi""","x\ny",,true,3\n');
  });
});

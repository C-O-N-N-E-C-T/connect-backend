import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyze.ts';
import { writeOutputs } from '../src/report.ts';
import type { Analysis, MetricRow } from '../src/types.ts';
import { T, csv, emit, jsonl, makeRun, relay } from './helpers/run-builder.ts';

const SID = 0x0a0b0c0d;
const row = (a: Analysis, ac: string): MetricRow => a.rows.find((r) => r.ac === ac)!;

function dedupRun(dirty: boolean): string {
  const cyc = (t: number, seq: number): object => relay('cycle', t, { sid: SID, seq, seg: 0, hop: 1, ttl: 3 });
  return makeRun({
    devices: [
      { dir: 'A', role: 'victim' },
      { dir: 'B', role: 'relay' },
      { dir: 'D', role: 'rescuer' },
    ],
    files: {
      'A/broadcast_log.jsonl': jsonl([emit('on_air', SID, 1, T), emit('update', SID, 2, T + 1000)]),
      'B/relay_log.jsonl': jsonl([relay('relay_on', T, { bat: 80 }), cyc(T + 100, 1), cyc(T + 1100, 2), ...(dirty ? [cyc(T + 2100, 1)] : [])]),
      'D/rescuer_logs/observations.csv': csv([
        { t: T + 500, sid: '0A0B0C0D', seq: 1, hop: 2 },
        { t: T + 600, kind: dirty ? 'SEQ_UPDATE' : 'RSSI_SAMPLE', sid: '0A0B0C0D', seq: 1, hop: 2 },
        { t: T + 1500, kind: 'SEQ_UPDATE', sid: '0A0B0C0D', seq: 2, hop: 2 },
      ]),
    },
  });
}

describe('AC-09 dedup', () => {
  it('T-10.6: FIRST_RECEPTION + SEQ_UPDATE for one instance and 2 relay cycle lines -> 2 violations, AC-09 FAIL', () => {
    const a = analyze(dedupRun(true), { endMs: T + 120_000 });
    expect(a.dedup).toHaveLength(2);
    expect(a.dedup).toMatchObject([
      { check: 'AC-09a', device: 'D', sid: '0a0b0c0d', seq: 1, seg: 0, count: 2 },
      { check: 'AC-09b', device: 'B', sid: '0a0b0c0d', seq: 1, seg: 0, count: 2 },
    ]);
    expect(row(a, 'AC-09a')).toMatchObject({ status: 'FAIL', num: 1 });
    expect(row(a, 'AC-09b')).toMatchObject({ status: 'FAIL', num: 1 });
    expect(row(a, 'AC-09')).toMatchObject({ status: 'FAIL', num: 2 });

    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'o6-out-'));
    writeOutputs(out, a);
    const lines = fs.readFileSync(path.join(out, 'dedup_violations.csv'), 'utf8').trim().split('\n');
    expect(lines).toEqual([
      'check,device,sid,seq,seg,count,where',
      'AC-09a,D,0a0b0c0d,1,0,2,D/rescuer_logs/observations.csv:2 D/rescuer_logs/observations.csv:3',
      'AC-09b,B,0a0b0c0d,1,0,2,B/relay_log.jsonl:2 B/relay_log.jsonl:4',
    ]);
  });

  it('T-10.6: clean run (later copies are RSSI_SAMPLE, one cycle per instance) -> PASS', () => {
    const a = analyze(dedupRun(false), { endMs: T + 120_000 });
    expect(a.dedup).toEqual([]);
    for (const ac of ['AC-09a', 'AC-09b', 'AC-09']) expect(row(a, ac)).toMatchObject({ status: 'PASS', num: 0 });
    expect(row(a, 'AC-09a').n).toBe(2);
    expect(row(a, 'AC-09b').n).toBe(2);
    expect(row(a, 'AC-09').n).toBe(4);
  });

  it('same instance at two different rescuers is not a violation', () => {
    const dir = makeRun({
      devices: [
        { dir: 'D', role: 'rescuer' },
        { dir: 'E', role: 'rescuer' },
      ],
      files: {
        'D/rescuer_logs/observations.csv': csv([{ t: T, sid: '0A0B0C0D', seq: 1 }]),
        'E/rescuer_logs/observations.csv': csv([{ t: T, sid: '0A0B0C0D', seq: 1 }]),
      },
    });
    expect(row(analyze(dir, { endMs: T + 1000 }), 'AC-09a')).toMatchObject({ status: 'PASS', num: 0 });
  });
});

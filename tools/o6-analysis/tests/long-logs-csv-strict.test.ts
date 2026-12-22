// Long relay logs, CSV header mapping, BOM, repeated rows across rotated files, relay clock
// offsets, --strict, late deliveries with --end.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyze.ts';
import { EXIT_FAIL, main } from '../src/main.ts';
import { OBS_HEADER } from '../src/read.ts';
import type { Analysis, MetricRow } from '../src/types.ts';
import { T, csv, deliveryRun, emit, jsonl, makeRun, relay } from './helpers/run-builder.ts';

const H = 3_600_000;
const SID = 0x0a0b0c0d;
const row = (a: Analysis, ac: string): MetricRow => a.rows.find((r) => r.ac === ac)!;
const silentIo = { out: (): void => {}, err: (): void => {} };
const tmpOut = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'o6-out-'));

/** Victim A with one emit, rescuer D with the given observations.csv text. */
function rescuerRun(obs: string, extra: Record<string, string> = {}): string {
  return makeRun({
    devices: [
      { dir: 'A', role: 'victim' },
      { dir: 'D', role: 'rescuer' },
    ],
    files: { 'A/broadcast_log.jsonl': jsonl([emit('on_air', SID, 1, T)]), 'D/rescuer_logs/observations.csv': obs, ...extra },
  });
}

describe('AC-08 with a long relay log', () => {
  it('200 000 tx lines with --start / --end do not overflow the call stack', () => {
    const lines = [relay('relay_on', T, { bat: 80 })];
    for (let i = 1; i <= 200_000; i++) lines.push(relay('tx', T + i * 10));
    lines.push(relay('relay_off', T + 3 * H, { why: 'user' }));
    const dir = makeRun({ devices: [{ dir: 'B', role: 'relay', battery: { start: 80, end: 76 } }], files: { 'B/relay_log.jsonl': jsonl(lines) } });
    const a = analyze(dir, { startMs: T + H, endMs: T + 2 * H });
    expect(a.battery[0]).toMatchObject({ activeHours: 1, pctPerHour: 4 });
    expect(a.battery[0]!.notes).toContain('active time clipped to --start / --end; battery levels cover the whole collection');
  });
});

describe('observations.csv header', () => {
  it('columns in another order are mapped by name', () => {
    const names = OBS_HEADER.split(',');
    const order = [...names].reverse();
    const values: Record<string, string> = {
      wall_time_ms: String(T + 2000),
      elapsed_time_ms: '1',
      event_kind: 'FIRST_RECEPTION',
      session_id_hex: '0A0B0C0D',
      seq_num: '1',
      seg_idx: '0',
      rssi: '-60',
      hop_count: '3',
      reject_reason: '',
      company_id_hex: '',
      payload_size: '',
    };
    const dir = rescuerRun([order.join(','), order.map((n) => values[n]).join(',')].join('\n') + '\n');
    const a = analyze(dir, { endMs: T + 120_000 });
    expect(a.instances[0]).toMatchObject({ t1: T + 2000, latencyMs: 2000, hop: 3 });
    expect(a.problems.map((p) => p.problem)).toEqual(['CSV header differs from the canonical one: columns mapped by name']);
  });

  it('a header without a canonical column skips the whole file', () => {
    const header = OBS_HEADER.replace('hop_count', 'hops');
    const dir = rescuerRun([header, `${T + 2000},1,FIRST_RECEPTION,0A0B0C0D,1,0,-60,3,,,`].join('\n') + '\n');
    const a = analyze(dir, { endMs: T + 120_000 });
    expect(a.instances[0]).toMatchObject({ t1: null });
    expect(a.problems).toEqual([{ file: 'D/rescuer_logs/observations.csv', line: 1, problem: 'CSV header lacks hop_count: file skipped' }]);
  });

  it('a file without a header is still read in canonical order', () => {
    const dir = rescuerRun(`${T + 2000},1,FIRST_RECEPTION,0A0B0C0D,1,0,-60,3,,,\n`);
    const a = analyze(dir, { endMs: T + 120_000 });
    expect(a.instances[0]).toMatchObject({ t1: T + 2000, hop: 3 });
    expect(a.problems.map((p) => p.problem)).toEqual(['missing CSV header (canonical columns assumed)']);
  });

  it('a UTF-8 BOM before the header or the first JSON line is ignored', () => {
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'D', role: 'rescuer' },
      ],
      files: {
        'A/broadcast_log.jsonl': '\uFEFF' + jsonl([emit('on_air', SID, 1, T)]),
        'D/rescuer_logs/observations.csv': '\uFEFF' + csv([{ t: T + 2000, sid: '0A0B0C0D', seq: 1, hop: 2 }]),
      },
    });
    const a = analyze(dir, { endMs: T + 120_000 });
    expect(a.problems).toEqual([]);
    expect(a.instances[0]).toMatchObject({ t0: T, t1: T + 2000 });
  });
});

describe('rotated files', () => {
  it('the app rotates by rename, so a row repeated in .prev and the main file is a real AC-09a duplicate', () => {
    const r1 = { t: T + 2000, sid: '0A0B0C0D', seq: 1, hop: 2 };
    const r2 = { t: T + 3000, kind: 'SEQ_UPDATE', sid: '0A0B0C0D', seq: 2, hop: 2 };
    const dir = rescuerRun(csv([r1, r2]), { 'D/rescuer_logs/observations.csv.prev': csv([r1]) });
    const a = analyze(dir, { endMs: T + 120_000 });
    expect(row(a, 'AC-09a')).toMatchObject({ status: 'FAIL', num: 1 });
    expect(a.dedup[0]).toMatchObject({ count: 2, where: 'D/rescuer_logs/observations.csv.prev:2 D/rescuer_logs/observations.csv:2' });
    expect(a.problems).toEqual([]);
  });

  it('a real second reception (other wall time) is still a violation', () => {
    const dir = rescuerRun(csv([{ t: T + 2500, sid: '0A0B0C0D', seq: 1, hop: 2 }]), {
      'D/rescuer_logs/observations.csv.prev': csv([{ t: T + 2000, sid: '0A0B0C0D', seq: 1, hop: 2 }]),
    });
    expect(row(analyze(dir, { endMs: T + 120_000 }), 'AC-09a')).toMatchObject({ status: 'FAIL', num: 1 });
  });
});

describe('AC-06 confidence', () => {
  it('a relay without clockOffsetMs or with a large uncertainty does not lower AC-06 confidence', () => {
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'B', role: 'relay', clockOffsetMs: null },
        { dir: 'C', role: 'relay', offsetUncertaintyMs: 5000 },
        { dir: 'D', role: 'rescuer' },
      ],
      files: {
        'A/broadcast_log.jsonl': jsonl([emit('on_air', SID, 1, T)]),
        'D/rescuer_logs/observations.csv': csv([{ t: T + 2000, sid: '0A0B0C0D', seq: 1, hop: 2 }]),
      },
    });
    const a = analyze(dir, { endMs: T + 120_000 });
    expect(a.lowConfidence).toBe(false);
    expect(row(a, 'AC-06').lowConfidence).toBe(false);
    expect(a.notes).toContain('B: clockOffsetMs missing, 0 used (relay times uncorrected)');
  });
});

describe('--strict', () => {
  it('exits 3 on a FAIL only with --strict; outputs are written either way', () => {
    const { dir, endMs } = deliveryRun([1000, null, null, null]); // AC-05 25 %: FAIL
    const plain = tmpOut();
    expect(main([dir, '--out', plain, '--end', String(endMs)], silentIo)).toBe(0);
    const strict = tmpOut();
    expect(main([dir, '--out', strict, '--end', String(endMs), '--strict'], silentIo)).toBe(EXIT_FAIL);
    expect(fs.readdirSync(strict)).toContain('metrics.md');
  });

  it('exits 0 with --strict when nothing is FAIL', () => {
    const { dir, endMs } = deliveryRun([1000, 1000]);
    expect(main([dir, '--out', tmpOut(), '--end', String(endMs), '--strict'], silentIo)).toBe(0);
  });
});

describe('--end and late deliveries', () => {
  it('a delivery after --end stays in AC-06; an orphan row after --end is dropped', () => {
    const dir = rescuerRun(
      csv([
        { t: T + 80_000, sid: '0A0B0C0D', seq: 1, hop: 2 },
        { t: T + 80_000, sid: '0BADF00D', seq: 1, hop: 2 },
      ]),
    );
    const a = analyze(dir, { endMs: T + 70_000 });
    expect(a.instances.map((i) => `${i.sid}:${i.t1}`)).toEqual([`0a0b0c0d:${T + 80_000}`]);
    expect(row(a, 'AC-06')).toMatchObject({ n: 1, num: 80_000 });
    expect(row(a, 'AC-05')).toMatchObject({ value: '0.0 % (0/1)' });
  });
});

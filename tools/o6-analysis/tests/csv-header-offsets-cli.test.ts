// Non-canonical CSV header in both rotated files, missing offsetUncertaintyMs,
// too small epoch ms on --start / --end, no repeated notes for a missing device folder.

import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyze.ts';
import { main, parseTime } from '../src/main.ts';
import { OBS_HEADER } from '../src/read.ts';
import { T, emit, jsonl, makeRun } from './helpers/run-builder.ts';

const SID = 0x0a0b0c0d;
const silentIo = { out: (): void => {}, err: (): void => {} };

describe('rotated observations.csv with the same non-canonical header', () => {
  it('the main file header is mapped again and its rows are read', () => {
    const names = OBS_HEADER.split(',');
    const order = [names[2]!, names[0]!, ...names.filter((_, i) => i !== 0 && i !== 2)].join(',');
    const r = (kind: string, wall: number, seq: number): string => `${kind},${wall},1,0A0B0C0D,${seq},0,-60,2,,,`;
    const dir = makeRun({
      devices: [
        { dir: 'A', role: 'victim' },
        { dir: 'D', role: 'rescuer' },
      ],
      files: {
        'A/broadcast_log.jsonl': jsonl([emit('on_air', SID, 1, T), emit('update', SID, 2, T + 1000)]),
        'D/rescuer_logs/observations.csv.prev': `${order}\n${r('FIRST_RECEPTION', T + 500, 1)}\n`,
        'D/rescuer_logs/observations.csv': `${order}\n${r('SEQ_UPDATE', T + 1500, 2)}\n`,
      },
    });
    const a = analyze(dir);
    expect(a.instances.filter((i) => i.t1 !== null).map((i) => i.seq)).toEqual([1, 2]);
    expect(a.problems.some((p) => p.problem.includes('file skipped'))).toBe(false);
    expect(a.problems.filter((p) => p.problem.includes('mapped by name')).map((p) => p.file)).toEqual([
      'D/rescuer_logs/observations.csv.prev',
      'D/rescuer_logs/observations.csv',
    ]);
  });
});

describe('missing offsetUncertaintyMs', () => {
  const run = (role: 'victim' | 'relay'): string =>
    makeRun({
      devices: [],
      runJson: { v: 1, devices: [{ dir: 'A', role, clockOffsetMs: 0 }] },
      files: { 'A/broadcast_log.jsonl': jsonl([emit('on_air', SID, 1, T)]) },
    });

  it('on a victim -> AC-06 low confidence with a data note', () => {
    const a = analyze(run('victim'));
    expect(a.lowConfidence).toBe(true);
    expect(a.notes).toContain('A: offsetUncertaintyMs missing (AC-06 low confidence)');
  });

  it('on a relay -> no effect on AC-06', () => {
    expect(analyze(run('relay')).lowConfidence).toBe(false);
  });
});

describe('--start / --end epoch ms', () => {
  it('rejects integers below 10^12 (seconds or typos)', () => {
    expect(() => parseTime('--start', '2027')).toThrow(/too small/);
    expect(() => parseTime('--start', String(Math.floor(T / 1000)))).toThrow(/too small/);
    expect(main(['x', '--start', '2027'], silentIo)).toBe(2);
  });

  it('accepts real epoch ms', () => {
    expect(parseTime('--start', String(T))).toBe(T);
  });
});

describe('missing device folder', () => {
  it('gives one note, not one per missing file', () => {
    const a = analyze(makeRun({ devices: [{ dir: 'A', role: 'victim' }, { dir: 'B', role: 'relay' }, { dir: 'D', role: 'rescuer' }] }));
    for (const d of ['A', 'B', 'D']) expect(a.notes.filter((n) => n.startsWith(`${d} `))).toHaveLength(1);
    expect(a.notes).toContain('A (victim): device folder missing');
  });
});

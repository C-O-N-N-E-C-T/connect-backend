import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyze.ts';
import { renderMetricsMd } from '../src/report.ts';
import type { MetricRow } from '../src/types.ts';
import { T, csv, emit, jsonl, makeRun, type DevSpec } from './helpers/run-builder.ts';

const SID = 0x0a0b0c0d;

/** Victim A emits at device time vT, rescuer D sees it at device wall rT. */
function clockRun(victim: Partial<DevSpec>, rescuer: Partial<DevSpec>, vT: number, rT: number): string {
  return makeRun({
    devices: [
      { dir: 'A', role: 'victim', ...victim },
      { dir: 'D', role: 'rescuer', ...rescuer },
    ],
    files: {
      'A/broadcast_log.jsonl': jsonl([emit('on_air', SID, 1, vT)]),
      'D/rescuer_logs/observations.csv': csv([{ t: rT, sid: '0A0B0C0D', seq: 1, hop: 2 }]),
    },
  });
}
const ac06 = (dir: string): MetricRow => analyze(dir, { endMs: T + 120_000 }).rows.find((r) => r.ac === 'AC-06')!;
const ac06Line = (md: string): string => md.split('\n').find((l) => l.startsWith('| AC-06 |'))!;

describe('clock offsets', () => {
  it('T-10.8: victim offset +3 000, rescuer -2 000, true latency 4 000 -> 4 000; offsets omitted -> different', () => {
    // device = host + offset: host t0 = T, host t1 = T + 4000
    const vT = T + 3000;
    const rT = T + 4000 - 2000;
    const a = analyze(clockRun({ clockOffsetMs: 3000 }, { clockOffsetMs: -2000 }, vT, rT), { endMs: T + 120_000 });
    expect(a.instances[0]).toMatchObject({ t0: T, t1: T + 4000, latencyMs: 4000 });
    expect(a.rows.find((r) => r.ac === 'AC-06')!.num).toBe(4000);

    const b = analyze(clockRun({ clockOffsetMs: null }, { clockOffsetMs: null }, vT, rT), { endMs: T + 120_000 });
    expect(b.instances[0]!.latencyMs).toBe(-1000);
    expect(b.lowConfidence).toBe(true);
    expect(b.notes.some((n) => n.includes('clockOffsetMs missing'))).toBe(true);
  });

  it('T-10.9: offsetUncertaintyMs 1 000 on one device -> AC-06 low confidence', () => {
    const dir = clockRun({}, { offsetUncertaintyMs: 1000 }, T, T + 4000);
    expect(ac06(dir)).toMatchObject({ lowConfidence: true, status: 'PASS' });
    const a = analyze(dir, { endMs: T + 120_000 });
    expect(ac06Line(renderMetricsMd(a))).toContain('PASS (low confidence)');
  });

  it('exactly 500 ms uncertainty is not low confidence', () => {
    const dir = clockRun({ offsetUncertaintyMs: 500 }, { offsetUncertaintyMs: 500 }, T, T + 4000);
    expect(ac06(dir).lowConfidence).toBe(false);
    const md = renderMetricsMd(analyze(dir, { endMs: T + 120_000 }));
    expect(ac06Line(md)).not.toContain('low confidence');
    // lowConfidence flag is only carried by AC-06
    expect(analyze(dir, { endMs: T + 120_000 }).rows.filter((r) => r.lowConfidence !== undefined).map((r) => r.ac)).toEqual(['AC-06']);
  });
});

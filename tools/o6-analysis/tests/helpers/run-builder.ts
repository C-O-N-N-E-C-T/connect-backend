// Builds throw-away run folders (section 6.7 layout) for the tests.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Role } from '../../src/types.ts';
import { OBS_HEADER } from '../../src/read.ts';

/** Base time of every fixture: 2027-01-11T09:00:00.000Z. */
export const T = Date.UTC(2027, 0, 11, 9, 0, 0);
export const iso = (ms: number): string => new Date(ms).toISOString();

export interface DevSpec {
  dir: string;
  role: Role;
  serial?: string;
  clockOffsetMs?: number | null;
  offsetUncertaintyMs?: number;
  battery?: { start?: number; end?: number };
}

function batteryEntry(file: string, level: number | undefined): object | null {
  return level === undefined ? null : { file, level, usbPowered: false, collectedAt: iso(T) };
}

/**
 * Creates a run folder in the OS temp dir. `files` maps run-relative paths
 * (e.g. "A/broadcast_log.jsonl") to content; device folders exist only if a file is in them.
 * `runJson` replaces the generated run.json (a string is written as is).
 */
export function makeRun(spec: { devices: DevSpec[]; files?: Record<string, string>; runJson?: unknown }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'o6-run-'));
  const runJson =
    spec.runJson !== undefined
      ? spec.runJson
      : {
          v: 1,
          runId: 'test-run',
          env: 'test',
          runType: 'fixture',
          hopMode: 'multi',
          notes: [],
          devices: spec.devices.map((d) => ({
            dir: d.dir,
            role: d.role,
            serial: d.serial ?? `SERIAL-${d.dir}`,
            clockOffsetMs: d.clockOffsetMs === undefined ? 0 : d.clockOffsetMs,
            offsetUncertaintyMs: d.offsetUncertaintyMs ?? 10,
            battery: {
              start: batteryEntry('battery_start.txt', d.battery?.start),
              end: batteryEntry('battery_end.txt', d.battery?.end),
            },
          })),
        };
  fs.writeFileSync(path.join(dir, 'run.json'), typeof runJson === 'string' ? runJson : JSON.stringify(runJson, null, 2));
  for (const [rel, content] of Object.entries(spec.files ?? {})) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

/** JSONL text; each object's `t` (device ms) becomes `ts` (ISO) and `el`; `v: 1` is added. */
export function jsonl(objs: object[]): string {
  return (
    objs
      .map((o) => {
        const { t, ...rest } = o as { t: number } & Record<string, unknown>;
        return JSON.stringify({ v: 1, ts: iso(t), el: t - T + 1_000_000, ...rest });
      })
      .join('\n') + '\n'
  );
}

/** Victim broadcast_log / synthetic_log line (device time t). */
export function emit(ev: 'on_air' | 'update' | 'resumed' | 'start' | 'stop', sid: number, seq: number, t: number, extra?: object): object {
  return { t, ev, sid, seq, ph: 'LOW_LATENCY', iv: 100, ...extra };
}

/** relay_log line (device time t). */
export function relay(ev: string, t: number, extra?: object): object {
  return { t, ev, ...extra };
}

/** observations.csv text with header; `t` is the device wall time, `sid` the hex text as written. */
export function csv(rows: { t: number; kind?: string; sid: string; seq: number; seg?: number; hop?: number }[]): string {
  const body = rows.map((r) => `${r.t},${r.t - T + 1_000_000},${r.kind ?? 'FIRST_RECEPTION'},${r.sid},${r.seq},${r.seg ?? 0},-60,${r.hop ?? 0},,,`);
  return [OBS_HEADER, ...body].join('\n') + '\n';
}

/**
 * Victim A + rescuer D, offsets 0. Instance i (seq i + 1) has t0 = T + i * 1000 and, unless
 * lat[i] is null, a rescuer row at t0 + lat[i]. endMs keeps every instance uncensored unless
 * given. Call analyze(dir, { endMs }).
 */
export function deliveryRun(lat: (number | null)[], o: { sid?: number; hop?: number; endMs?: number } = {}): { dir: string; endMs: number } {
  const sid = o.sid ?? 0x0a0b0c0d;
  const hex = sid.toString(16).toUpperCase().padStart(8, '0');
  const emits = lat.map((_, i) => emit(i === 0 ? 'on_air' : 'update', sid, i + 1, T + i * 1000));
  const rows = lat.flatMap((l, i) =>
    l === null ? [] : [{ t: T + i * 1000 + l, kind: i === 0 ? 'FIRST_RECEPTION' : 'SEQ_UPDATE', sid: hex, seq: i + 1, hop: o.hop ?? 2 }],
  );
  const maxT1 = rows.reduce((m, r) => Math.max(m, r.t), T);
  const endMs = o.endMs ?? Math.max(T + (lat.length - 1) * 1000 + 60_000, maxT1) + 1000;
  const dir = makeRun({
    devices: [
      { dir: 'A', role: 'victim' },
      { dir: 'D', role: 'rescuer' },
    ],
    files: {
      'A/broadcast_log.jsonl': jsonl(emits),
      'D/rescuer_logs/observations.csv': csv(rows),
    },
  });
  return { dir, endMs };
}

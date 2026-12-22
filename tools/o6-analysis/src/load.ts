// Loads every device folder of a run, routes files by role, applies clock correction
// (corrected = device time - clockOffsetMs), derives the analysis window and restricts the
// data to --start / --end when given.

import fs from 'node:fs';
import path from 'node:path';
import { key, sidFromJson } from './ids.ts';
import { isFile, parseBatteryLevel, parseJsonl, parseObservations, readRotated } from './read.ts';
import type { BatSample, Device, Emit, JsonlLine, Problem, RelayData, RelayEvent, RescuerRow, RunData, RunInfo, WindowSource } from './types.ts';

export interface WindowOptions {
  startMs?: number;
  endMs?: number;
}

const EMIT_EVENTS = new Set(['on_air', 'update', 'resumed']);
const RELAY_EVENTS = new Set(['relay_on', 'relay_off', 'suspend', 'resume', 'cycle', 'tx']);

class Acc {
  problems: Problem[] = [];
  notes: string[] = [];
  /** Latest timestamp of any parsed line. */
  maxT: number | null = null;
  /** Latest timestamp of a victim log line or rescuer row: the derived run end. */
  maxCore: number | null = null;

  /** Set while loading a device whose folder is missing: its file notes would repeat that note. */
  folderMissing = false;

  fileMissing(note: string): void {
    if (!this.folderMissing) this.notes.push(note);
  }

  seen(t: number, core: boolean): void {
    this.maxT = this.maxT === null ? t : Math.max(this.maxT, t);
    if (core) this.maxCore = this.maxCore === null ? t : Math.max(this.maxCore, t);
  }
}

function seqOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
}

function numOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function rotatedNote(dir: string, rel: string, fromMs: number | null, effect: string): string {
  const from = fromMs === null ? '' : ` before ${iso(fromMs)}`;
  return `${dir}/${rel}: rotated file present; lines${from} may have been deleted by an earlier rotation (${effect})`;
}

/** Reads a jsonl log (rotated `.1` first) and returns its lines with corrected ts. */
function readJsonl(
  runDir: string,
  dev: Device,
  rel: string,
  acc: Acc,
  core: boolean,
): { present: boolean; rotated: boolean; lines: JsonlLine[] } {
  const { present, rotated, lines } = readRotated(runDir, dev.dir, rel, '.1');
  const offset = dev.clockOffsetMs ?? 0;
  const parsed = parseJsonl(lines, acc.problems).map((l) => ({ ...l, tsMs: l.tsMs - offset }));
  for (const l of parsed) acc.seen(l.tsMs, core);
  return { present, rotated, lines: parsed };
}

function minOfLines(lines: JsonlLine[]): number | null {
  return lines.reduce<number | null>((m, l) => (m === null ? l.tsMs : Math.min(m, l.tsMs)), null);
}

/**
 * On a victim whose log was rotated, the first visible instance of each session may have
 * started in a deleted file: its t0 may be late unless its first line is on_air.
 */
function lateT0(logEmits: Emit[], out: Set<string>): void {
  const first = new Map<string, Emit>();
  for (const e of logEmits) {
    const f = first.get(e.sid);
    if (f === undefined || e.tMs < f.tMs) first.set(e.sid, e);
  }
  for (const e of first.values()) if (e.ev !== 'on_air') out.add(key(e.sid, e.seq, 0));
}

function loadVictim(runDir: string, dev: Device, acc: Acc, emits: Emit[], lateT0Keys: Set<string>): boolean {
  let present = false;
  for (const rel of ['broadcast_log.jsonl', 'synthetic_log.jsonl']) {
    const log = readJsonl(runDir, dev, rel, acc, true);
    present ||= log.present;
    const logEmits: Emit[] = [];
    for (const l of log.lines) {
      if (!EMIT_EVENTS.has(l.ev)) continue;
      const sid = sidFromJson(l.obj.sid);
      const seq = seqOf(l.obj.seq);
      if (sid === null || seq === null) {
        acc.problems.push({ file: l.file, line: l.line, problem: `missing or invalid sid/seq on ${l.ev}` });
        continue;
      }
      logEmits.push({ dir: dev.dir, sid, seq, tMs: l.tsMs, ev: l.ev, file: l.file, line: l.line });
    }
    if (log.rotated) {
      acc.notes.push(rotatedNote(dev.dir, rel, minOfLines(log.lines), 't0 of the first instance of a session may be late'));
      lateT0(logEmits, lateT0Keys);
    }
    for (const e of logEmits) emits.push(e); // no spread: long logs overflow the stack
  }
  if (!present) acc.fileMissing(`${dev.dir} (victim): no broadcast_log.jsonl or synthetic_log.jsonl`);
  return present;
}

function toRelayEvent(l: JsonlLine, acc: Acc): RelayEvent | null {
  const e: RelayEvent = { tMs: l.tsMs, ev: l.ev, file: l.file, line: l.line };
  if (typeof l.obj.why === 'string') e.why = l.obj.why;
  const bat = numOf(l.obj.bat);
  if (bat !== undefined) e.bat = bat;
  const sid = sidFromJson(l.obj.sid);
  const seq = seqOf(l.obj.seq);
  const seg = seqOf(l.obj.seg);
  if (l.ev === 'cycle' && (sid === null || seq === null || seg === null)) {
    acc.problems.push({ file: l.file, line: l.line, problem: 'missing or invalid sid/seq/seg on cycle' });
    return null;
  }
  if (sid !== null) e.sid = sid;
  if (seq !== null) e.seq = seq;
  if (seg !== null) e.seg = seg;
  return e;
}

function loadRelay(runDir: string, dev: Device, acc: Acc): RelayData {
  const log = readJsonl(runDir, dev, 'relay_log.jsonl', acc, false);
  const events: RelayEvent[] = [];
  for (const l of log.lines) {
    if (!RELAY_EVENTS.has(l.ev)) continue;
    const e = toRelayEvent(l, acc);
    if (e) events.push(e);
  }
  if (!log.present) acc.fileMissing(`${dev.dir} (relay): no relay_log.jsonl`);
  const logStartMs = minOfLines(log.lines);
  if (log.rotated) acc.notes.push(rotatedNote(dev.dir, 'relay_log.jsonl', logStartMs, 'AC-08 active time may be understated, AC-09b may miss repeats'));
  const batSamples: BatSample[] = [];
  for (const l of readJsonl(runDir, dev, 'broadcast_log.jsonl', acc, false).lines) {
    const bat = numOf(l.obj.bat);
    if (bat !== undefined) batSamples.push({ tMs: l.tsMs, bat, file: l.file, line: l.line });
  }
  return { device: dev, hasLog: log.present, rotated: log.rotated, logStartMs, events, batSamples };
}

/** Returns whether the log exists and, if it was rotated, its first row time (else null). */
function loadRescuer(runDir: string, dev: Device, acc: Acc, out: RescuerRow[]): { present: boolean; rotatedFromMs: number | null } {
  const rel = 'rescuer_logs/observations.csv';
  const { present, rotated, lines } = readRotated(runDir, dev.dir, rel, '.prev');
  const offset = dev.clockOffsetMs ?? 0;
  const { rows, minWallMs, maxWallMs } = parseObservations(lines, acc.problems);
  if (maxWallMs !== null) acc.seen(maxWallMs - offset, true);
  const fromMs = minWallMs === null ? null : minWallMs - offset;
  if (rotated) acc.notes.push(rotatedNote(dev.dir, rel, fromMs, 'receptions of earlier instances may be missing'));
  let segRows = 0;
  for (const r of rows) {
    if (r.seg !== 0) segRows++;
    out.push({ ...r, dir: dev.dir, tMs: r.tMs - offset });
  }
  if (!present) acc.fileMissing(`${dev.dir} (rescuer): no rescuer_logs/observations.csv`);
  if (segRows > 0) {
    acc.notes.push(`${dev.dir} (rescuer): ${segRows} row(s) with seg_idx != 0 (baseline segTotal = 1): excluded from AC-05/AC-06/AC-07, kept for AC-09a`);
  }
  return { present, rotatedFromMs: rotated ? fromMs : null };
}

/** run.json battery level first, battery_start.txt / battery_end.txt as fallback. */
function withBatteryFallback(runDir: string, dev: Device): Device {
  const read = (name: string): { level: number | null; usbPowered: boolean | null } => {
    const abs = path.join(runDir, dev.dir, name);
    return isFile(abs) ? parseBatteryLevel(fs.readFileSync(abs, 'utf8')) : { level: null, usbPowered: null };
  };
  const out = { ...dev };
  if (out.batteryStart === null) {
    const b = read('battery_start.txt');
    out.batteryStart = b.level;
    out.usbPowered ||= b.usbPowered === true;
  }
  if (out.batteryEnd === null) {
    const b = read('battery_end.txt');
    out.batteryEnd = b.level;
    out.usbPowered ||= b.usbPowered === true;
  }
  return out;
}

function minOf(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => Math.min(a, b));
}

export function loadRunData(runDir: string, info: RunInfo, opts: WindowOptions = {}): RunData {
  const acc = new Acc();
  const emits: Emit[] = [];
  const rescuerRows: RescuerRow[] = [];
  const relays: RelayData[] = [];
  let hasVictimLog = false;
  let hasRescuerLog = false;
  let rescuerLogFromMs: number | null = null;
  const lateT0Keys = new Set<string>();
  const devices = info.devices.map((d) => withBatteryFallback(runDir, d));

  for (const dev of devices) {
    acc.folderMissing = !fs.existsSync(path.join(runDir, dev.dir));
    if (acc.folderMissing) acc.notes.push(`${dev.dir} (${dev.role}): device folder missing`);
    if (dev.clockOffsetMs === null) {
      acc.notes.push(
        dev.role === 'relay'
          ? `${dev.dir}: clockOffsetMs missing, 0 used (relay times uncorrected)`
          : `${dev.dir}: clockOffsetMs missing, 0 used (AC-06 low confidence)`,
      );
    } else if (dev.offsetUncertaintyMs === null && dev.role !== 'relay') {
      acc.notes.push(`${dev.dir}: offsetUncertaintyMs missing (AC-06 low confidence)`);
    }
    if (dev.role === 'victim') hasVictimLog = loadVictim(runDir, dev, acc, emits, lateT0Keys) || hasVictimLog;
    else if (dev.role === 'rescuer') {
      const r = loadRescuer(runDir, dev, acc, rescuerRows);
      hasRescuerLog ||= r.present;
      if (r.rotatedFromMs !== null) rescuerLogFromMs = Math.max(rescuerLogFromMs ?? -Infinity, r.rotatedFromMs);
    }
    else {
      relays.push(loadRelay(runDir, dev, acc));
      if (dev.usbPowered) acc.notes.push(`${dev.dir} (relay): USB powered at a battery reading; AC-08 drain may be understated`);
    }
  }

  const kept = restrictToWindow(emits, rescuerRows, opts, acc.notes);
  const derivedStart = minOf(kept.emits.map((e) => e.tMs)) ?? minOf(kept.rescuerRows.map((r) => r.tMs));
  const hasStart = opts.startMs !== undefined;
  const hasEnd = opts.endMs !== undefined;
  const windowSource: WindowSource = hasStart && hasEnd ? 'cli' : hasStart ? 'cli-start' : hasEnd ? 'cli-end' : 'derived';
  return {
    info: { ...info, devices },
    problems: acc.problems,
    notes: acc.notes,
    emits: kept.emits,
    hasVictimLog,
    rescuerRows: kept.rescuerRows,
    hasRescuerLog,
    relays,
    startMs: opts.startMs ?? derivedStart,
    // Relay logs do not move the derived end (A1); a run with only relay logs falls back to them.
    endMs: opts.endMs ?? acc.maxCore ?? acc.maxT,
    windowSource,
    cliStartMs: opts.startMs ?? null,
    cliEndMs: opts.endMs ?? null,
    lastLineMs: acc.maxT,
    rescuerLogFromMs,
    lateT0Keys,
  };
}

/**
 * --start / --end: instances whose t0 (first emit) lies outside the window are dropped with
 * their rescuer rows. Rows of instances with t0 inside the window are kept whatever their
 * time, so a delivery after --end still gives a t1 (AC-06 is not biased low); other rescuer
 * rows (no victim t0) outside the window are dropped.
 * Without --start / --end nothing is removed.
 */
function restrictToWindow(
  emits: Emit[],
  rescuerRows: RescuerRow[],
  opts: WindowOptions,
  notes: string[],
): { emits: Emit[]; rescuerRows: RescuerRow[] } {
  const lo = opts.startMs ?? -Infinity;
  const hi = opts.endMs ?? Infinity;
  if (opts.startMs === undefined && opts.endMs === undefined) return { emits, rescuerRows };
  const t0 = new Map<string, number>();
  for (const e of emits) {
    const k = key(e.sid, e.seq, 0);
    const prev = t0.get(k);
    if (prev === undefined || e.tMs < prev) t0.set(k, e.tMs);
  }
  const outside = new Set([...t0].filter(([, t]) => t < lo || t > hi).map(([k]) => k));
  const keptRows = rescuerRows.filter((r) => {
    const k = key(r.sid, r.seq, 0);
    if (outside.has(k)) return false;
    return t0.has(k) || (r.tMs >= lo && r.tMs <= hi);
  });
  if (outside.size > 0) notes.push(`${outside.size} instance(s) with t0 outside --start / --end excluded`);
  const droppedRows = rescuerRows.length - keptRows.length;
  if (droppedRows > 0) notes.push(`${droppedRows} rescuer row(s) of excluded instances or without a victim t0 outside --start / --end ignored`);
  return { emits: emits.filter((e) => !outside.has(key(e.sid, e.seq, 0))), rescuerRows: keptRows };
}

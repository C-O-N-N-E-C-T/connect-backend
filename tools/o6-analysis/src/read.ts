// File readers and line parsers. Problems are appended to the given list; nothing throws
// on bad input lines.

import fs from 'node:fs';
import path from 'node:path';
import { ISO_WITH_ZONE, sidFromHex } from './ids.ts';
import type { AcceptedKind, JsonlLine, Line, Problem, RescuerRow } from './types.ts';

export const OBS_HEADER =
  'wall_time_ms,elapsed_time_ms,event_kind,session_id_hex,seq_num,seg_idx,rssi,hop_count,reject_reason,company_id_hex,payload_size';
const OBS_COLUMNS = 11;
const ACCEPTED: readonly AcceptedKind[] = ['FIRST_RECEPTION', 'SEQ_UPDATE', 'STALE_SEQ', 'RSSI_SAMPLE'];
const INT_RE = /^-?\d+$/;

function readLines(absPath: string, label: string): Line[] {
  const out: Line[] = [];
  fs.readFileSync(absPath, 'utf8')
    .split('\n')
    .forEach((raw, i) => {
      let text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (i === 0 && text.startsWith('\uFEFF')) text = text.slice(1); // UTF-8 BOM
      if (text.trim() !== '') out.push({ file: label, line: i + 1, text });
    });
  return out;
}

/**
 * Reads `<runDir>/<dir>/<rel><rotSuffix>` (older, rotated) and then `<runDir>/<dir>/<rel>`.
 * Blank lines are dropped; line numbers are 1-based per physical file. A line of the main file
 * identical to a line of the rotated file (rotation overlap) is skipped and counted in
 * `overlap`; a CSV header line (canonical or not) is never treated as overlap.
 */
export function readRotated(
  runDir: string,
  dir: string,
  rel: string,
  rotSuffix: string,
): { present: boolean; lines: Line[]; overlap: number } {
  let present = false;
  const lines: Line[] = [];
  let rotated = new Set<string>();
  let overlap = 0;
  for (const name of [rel + rotSuffix, rel]) {
    const abs = path.join(runDir, dir, name);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    present = true;
    const own = readLines(abs, `${dir}/${name}`);
    if (name === rel) {
      own.forEach((l, i) => {
        // The first line of a CSV file is its header when it does not start with a number;
        // every physical file has one, so it is never rotation overlap.
        const csvHeader = rel.endsWith('.csv') && i === 0 && !INT_RE.test(l.text.split(',')[0] ?? '');
        if (!csvHeader && l.text !== OBS_HEADER && rotated.has(l.text)) overlap++;
        else lines.push(l);
      });
    } else {
      rotated = new Set(own.map((l) => l.text));
      lines.push(...own);
    }
  }
  return { present, lines, overlap };
}

export function parseJsonl(lines: Line[], problems: Problem[]): JsonlLine[] {
  const out: JsonlLine[] = [];
  for (const l of lines) {
    let obj: unknown;
    try {
      obj = JSON.parse(l.text);
    } catch {
      problems.push({ file: l.file, line: l.line, problem: 'invalid JSON' });
      continue;
    }
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
      problems.push({ file: l.file, line: l.line, problem: 'not a JSON object' });
      continue;
    }
    const rec = obj as Record<string, unknown>;
    if (typeof rec.ev !== 'string') {
      problems.push({ file: l.file, line: l.line, problem: 'missing "ev"' });
      continue;
    }
    const tsMs = typeof rec.ts === 'string' ? Date.parse(rec.ts) : NaN;
    if (Number.isNaN(tsMs)) {
      problems.push({ file: l.file, line: l.line, problem: 'missing or invalid "ts"' });
      continue;
    }
    if (!ISO_WITH_ZONE.test(rec.ts as string)) {
      problems.push({ file: l.file, line: l.line, problem: '"ts" has no time zone (Z or +hh:mm)' });
      continue;
    }
    out.push({ file: l.file, line: l.line, tsMs, ev: rec.ev, obj: rec });
  }
  return out;
}

function nonNegInt(s: string | undefined): number | null {
  return s !== undefined && /^\d+$/.test(s) ? Number(s) : null;
}

function dirOf(label: string): string {
  const i = label.indexOf('/');
  return i < 0 ? '' : label.slice(0, i);
}

const OBS_NAMES = OBS_HEADER.split(',');
const IDENTITY = OBS_NAMES.map((_, i) => i);
const col = (name: string): number => OBS_NAMES.indexOf(name);
const C = {
  wall: col('wall_time_ms'),
  kind: col('event_kind'),
  sid: col('session_id_hex'),
  seq: col('seq_num'),
  seg: col('seg_idx'),
  hop: col('hop_count'),
};

/**
 * Column layout of one file from a non-canonical header line, looked up by column name;
 * `missing` lists canonical columns the header lacks.
 */
function layoutOf(header: string): { idx: number[]; count: number } | { missing: string[] } {
  const names = header.split(',').map((n) => n.trim());
  const idx = OBS_NAMES.map((n) => names.indexOf(n));
  const missing = OBS_NAMES.filter((_, i) => idx[i]! < 0);
  return missing.length > 0 ? { missing } : { idx, count: names.length };
}

/**
 * Parses observations.csv lines. Each physical file starts with the header. A header in
 * another order is mapped by column name; a header without every canonical column makes the
 * whole file unusable (reported, file skipped); a file without a header is read in the
 * canonical order. REJECTED and unknown kinds are skipped but their wall time still counts
 * for maxWallMs (device clock).
 */
export function parseObservations(
  lines: Line[],
  problems: Problem[],
): { rows: RescuerRow[]; maxWallMs: number | null } {
  const rows: RescuerRow[] = [];
  let maxWallMs: number | null = null;
  let lastFile = '';
  let idx = IDENTITY;
  let count = OBS_COLUMNS;
  let skipFile = false;
  for (const l of lines) {
    const firstOfFile = l.file !== lastFile;
    lastFile = l.file;
    if (firstOfFile) {
      idx = IDENTITY;
      count = OBS_COLUMNS;
      skipFile = false;
    }
    if (skipFile) continue;
    if (l.text === OBS_HEADER) continue;
    const cols = l.text.split(',');
    if (firstOfFile && !INT_RE.test(cols[0] ?? '')) {
      const layout = layoutOf(l.text);
      if ('missing' in layout) {
        problems.push({ file: l.file, line: l.line, problem: `CSV header lacks ${layout.missing.join(', ')}: file skipped` });
        skipFile = true;
      } else {
        problems.push({ file: l.file, line: l.line, problem: 'CSV header differs from the canonical one: columns mapped by name' });
        idx = layout.idx;
        count = layout.count;
      }
      continue;
    }
    if (firstOfFile) {
      problems.push({ file: l.file, line: l.line, problem: 'missing CSV header (canonical columns assumed)' });
    }
    if (cols.length !== count) {
      problems.push({ file: l.file, line: l.line, problem: `expected ${count} columns, got ${cols.length}` });
      continue;
    }
    const at = (c: number): string => cols[idx[c]!]!;
    const wallText = at(C.wall);
    const wall = INT_RE.test(wallText) ? Number(wallText) : null;
    const kind = at(C.kind);
    if (!ACCEPTED.includes(kind as AcceptedKind)) {
      if (wall !== null) maxWallMs = maxWallMs === null ? wall : Math.max(maxWallMs, wall);
      continue;
    }
    const sid = sidFromHex(at(C.sid));
    const seq = nonNegInt(at(C.seq));
    const seg = nonNegInt(at(C.seg));
    const hop = nonNegInt(at(C.hop));
    const bad = [
      wall === null ? 'wall_time_ms' : '',
      sid === null ? 'session_id_hex' : '',
      seq === null ? 'seq_num' : '',
      seg === null ? 'seg_idx' : '',
      hop === null ? 'hop_count' : '',
    ].filter((s) => s !== '');
    if (bad.length > 0 || wall === null || sid === null || seq === null || seg === null || hop === null) {
      problems.push({ file: l.file, line: l.line, problem: `invalid ${bad.join(', ')}` });
      continue;
    }
    maxWallMs = maxWallMs === null ? wall : Math.max(maxWallMs, wall);
    rows.push({ dir: dirOf(l.file), tMs: wall, kind: kind as AcceptedKind, sid, seq, seg, hop, file: l.file, line: l.line });
  }
  return { rows, maxWallMs };
}

/** Parses `dumpsys battery` output. */
export function parseBatteryLevel(text: string): { level: number | null; usbPowered: boolean | null } {
  const level = /^\s*level:\s*(\d+)\s*$/m.exec(text);
  const usb = /^\s*USB powered:\s*(true|false)\s*$/m.exec(text);
  return {
    level: level ? Number(level[1]) : null,
    usbPowered: usb ? usb[1] === 'true' : null,
  };
}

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
      const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (text.trim() !== '') out.push({ file: label, line: i + 1, text });
    });
  return out;
}

/**
 * Reads `<runDir>/<dir>/<rel><rotSuffix>` (older, rotated) and then `<runDir>/<dir>/<rel>`.
 * Blank lines are dropped; line numbers are 1-based per physical file.
 */
export function readRotated(
  runDir: string,
  dir: string,
  rel: string,
  rotSuffix: string,
): { present: boolean; lines: Line[] } {
  let present = false;
  const lines: Line[] = [];
  for (const name of [rel + rotSuffix, rel]) {
    const abs = path.join(runDir, dir, name);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    present = true;
    lines.push(...readLines(abs, `${dir}/${name}`));
  }
  return { present, lines };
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

/**
 * Parses observations.csv lines. Each physical file starts with the header; a different
 * first line is reported and the canonical column order is assumed. REJECTED and unknown
 * kinds are skipped but their wall time still counts for maxWallMs (device clock).
 */
export function parseObservations(
  lines: Line[],
  problems: Problem[],
): { rows: RescuerRow[]; maxWallMs: number | null } {
  const rows: RescuerRow[] = [];
  let maxWallMs: number | null = null;
  let lastFile = '';
  for (const l of lines) {
    const firstOfFile = l.file !== lastFile;
    lastFile = l.file;
    if (l.text === OBS_HEADER) continue;
    const cols = l.text.split(',');
    if (firstOfFile && !INT_RE.test(cols[0] ?? '')) {
      problems.push({ file: l.file, line: l.line, problem: 'unexpected CSV header (canonical columns assumed)' });
      continue;
    }
    if (firstOfFile) {
      problems.push({ file: l.file, line: l.line, problem: 'missing CSV header (canonical columns assumed)' });
    }
    if (cols.length !== OBS_COLUMNS) {
      problems.push({ file: l.file, line: l.line, problem: `expected ${OBS_COLUMNS} columns, got ${cols.length}` });
      continue;
    }
    const wall = INT_RE.test(cols[0]!) ? Number(cols[0]) : null;
    const kind = cols[2]!;
    if (!ACCEPTED.includes(kind as AcceptedKind)) {
      if (wall !== null) maxWallMs = maxWallMs === null ? wall : Math.max(maxWallMs, wall);
      continue;
    }
    const sid = sidFromHex(cols[3]!);
    const seq = nonNegInt(cols[4]);
    const seg = nonNegInt(cols[5]);
    const hop = nonNegInt(cols[7]);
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

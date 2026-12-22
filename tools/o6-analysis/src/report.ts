// Output files. Content is deterministic: sorted rows, run-relative paths, no generation time.

import fs from 'node:fs';
import path from 'node:path';
import { LOW_CONFIDENCE_UNCERTAINTY_MS } from './analyze.ts';
import type { Analysis, BatteryRow, BatteryViolation, MetricRow } from './types.ts';

type Cell = string | number | boolean | null | undefined;

const iso = (ms: number): string => new Date(ms).toISOString();
const opt = (v: number | null, f: (x: number) => string = String): string => (v === null ? '-' : f(v));

function csvCell(v: Cell): string {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** RFC 4180 style CSV; first row is the header. */
export function csv(rows: Cell[][]): string {
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

function mdCell(v: Cell): string {
  return (v === null || v === undefined ? '-' : String(v)).replace(/\|/g, '\\|');
}

function table(header: string[], rows: Cell[][]): string[] {
  return [
    `| ${header.join(' | ')} |`,
    `|${header.map(() => '---').join('|')}|`,
    ...rows.map((r) => `| ${r.map(mdCell).join(' | ')} |`),
  ];
}

function resultText(r: MetricRow): string {
  return r.lowConfidence ? `${r.status} (low confidence)` : r.status;
}

function violationText(v: BatteryViolation): string {
  return `${v.kind} ${v.bat}@${iso(v.tMs)}${v.txCount !== undefined ? `(${v.txCount})` : ''}`;
}

export const DEFINITIONS: string[] = [
  'All times are host time: corrected = device time - clockOffsetMs (clockOffsetMs = device clock - host clock).',
  'Instance = (sid, seq, seg); sid as 8-digit lowercase hex; victim and synthetic logs have no seg, so seg = 0.',
  't0 = first victim on_air / update / resumed line for (sid, seq) in broadcast_log or synthetic_log (role victim only).',
  't1 = first rescuer observations.csv row for the instance with event_kind FIRST_RECEPTION, SEQ_UPDATE, STALE_SEQ or RSSI_SAMPLE; hop = hop_count of that row.',
  'Run window: start = earliest t0 (no t0: earliest rescuer row), end = latest victim log line or rescuer row (relay logs only if there is neither); --start / --end override and drop instances with t0 outside the window, rescuer rows without a victim t0 and relay cycle lines outside it, and clip relay active time to it; rows of instances with t0 inside the window are kept.',
  'Censored = t0 later than end - 60 s; censored instances are excluded from AC-05 and AC-06 and listed below.',
  'AC-05 = instances with 0 <= t1 - t0 <= 60 000 ms / eligible (t0 present, not censored); PASS if >= 85 %; NOT ENOUGH DATA without any rescuer log. Rescuer rows with seg != 0 are not used for AC-05 / AC-06 / AC-07.',
  'Log gap: the app keeps one rotated file per log, so lines older than it may be deleted. t0 may be late for the first visible instance of a session on a victim with a rotated log when that line is not on_air; t1 may be late (or a delivery unseen) for an instance with t0 before the first row of a rotated rescuer log. ' +
    'AC-05, AC-06 and AC-07 are low confidence if such instances or minutes alone could change the result; AC-08 if its FAIL rests only on the rate of a relay with a rotated log or a log that starts inside an active interval (active time is then a lower bound).',
  'AC-06 = median and p90 (nearest rank) of t1 - t0 over eligible instances with t1 (also > 60 s); PASS if median <= 15 000 ms. ' +
    `If a victim or rescuer device has offsetUncertaintyMs > ${LOW_CONFIDENCE_UNCERTAINTY_MS}, or no clockOffsetMs or offsetUncertaintyMs, AC-06 is marked low confidence.`,
  'AC-07 = rescuer instances with hop >= 2 per minute since start; minute 0 is warm-up and the trailing partial minute is dropped; PASS if overall >= 5/min.',
  'AC-08 = per relay (start level - end level) / active hours; active from relay_on or resume to the next relay_off (any why) or suspend; a log that starts with relay_off or suspend is active from its first line. ' +
    'Violations: relay_on or resume with bat < 20; tx line (on air or not) after a battery level < 15 (broadcast_log sample, relay_on or resume) with no suspend, relay_off or level >= 15 in between (one per low episode). PASS if every relay <= 2.5 %/h and no violations.',
  'AC-09a = more than one FIRST_RECEPTION / SEQ_UPDATE / STALE_SEQ row per instance per rescuer; AC-09b = more than one relay cycle line per instance per relay. PASS if no violations.',
];

const WINDOW_SOURCE: Record<Analysis['windowSource'], string> = {
  derived: 'derived from the logs',
  cli: 'command line (--start / --end)',
  'cli-start': 'start from --start, end derived from the logs',
  'cli-end': 'start derived from the logs, end from --end',
};

function batteryTable(rows: BatteryRow[]): string[] {
  return table(
    ['Device', 'Serial', 'Start %', 'End %', 'Active h', '%/h', 'Result', 'Notes'],
    rows.map((b) => [
      b.device,
      b.serial,
      b.startLevel,
      b.endLevel,
      opt(b.activeHours, (x) => x.toFixed(3)),
      opt(b.pctPerHour, (x) => x.toFixed(1)),
      b.status,
      b.notes.join('; ') || '-',
    ]),
  );
}

export function renderMetricsMd(a: Analysis): string {
  const censored = a.instances.filter((i) => i.censored);
  const violations = a.battery.flatMap((b) => b.violations);
  const lines: string[] = [
    `# O6 analysis: ${a.runId}`,
    '',
    '## Definitions',
    '',
    ...DEFINITIONS.map((d) => `- ${d}`),
    '',
    '## Run window',
    '',
    `- start: ${opt(a.startMs, (x) => `${iso(x)} (${x})`)}`,
    `- end: ${opt(a.endMs, (x) => `${iso(x)} (${x})`)}`,
    `- source: ${WINDOW_SOURCE[a.windowSource]}`,
    '',
    '## Results',
    '',
    ...table(
      ['AC', 'Metric', 'Value', 'Threshold', 'Result', 'n'],
      a.rows.map((r) => [r.ac, r.metric, r.value, r.threshold, resultText(r), r.n]),
    ),
    '',
    `AC-07 per minute (minutes 1..${a.throughputMinutes.length}): ${a.throughputMinutes.join(', ') || '-'}`,
    '',
    '## Clock offsets',
    '',
    ...table(
      ['Device', 'Role', 'Serial', 'clockOffsetMs', 'offsetUncertaintyMs'],
      a.devices.map((d) => [d.dir, d.role, d.serial, d.clockOffsetMs, d.offsetUncertaintyMs]),
    ),
    '',
    a.lowConfidence
      ? `AC-06 is low confidence: a victim or rescuer device has offsetUncertaintyMs > ${LOW_CONFIDENCE_UNCERTAINTY_MS}, or no clockOffsetMs or offsetUncertaintyMs.`
      : `All victim and rescuer devices have clockOffsetMs and offsetUncertaintyMs <= ${LOW_CONFIDENCE_UNCERTAINTY_MS} (relay offsets do not affect AC-06).`,
    '',
    '## Per session',
    '',
    ...table(
      ['Session', 'Eligible', 'Delivered <= 60 s', '%', 'AC-05', 'Median ms', 'p90 ms', 'n', 'AC-06'],
      a.sessions.map((s) => [s.sid, s.eligible, s.delivered60, opt(s.pct, (x) => x.toFixed(1)), s.ac05, s.medianMs, s.p90Ms, s.n, s.ac06]),
    ),
    '',
    '## Censored instances',
    '',
    ...(censored.length === 0
      ? ['None.']
      : censored.map((i) => `- ${i.sid}:${i.seq}:${i.seg} t0 ${iso(i.t0!)}${i.t1 === null ? ', not delivered' : `, delivered after ${i.latencyMs} ms`}`)),
    '',
    '## Relay battery',
    '',
    ...(a.battery.length === 0 ? ['No relay devices.'] : batteryTable(a.battery)),
    '',
    ...(violations.length === 0 ? ['No battery policy violations.'] : violations.map((v) => `- ${v.device}: ${violationText(v)} at ${v.where}`)),
    '',
    '## Data notes',
    '',
    ...(a.notes.length === 0 ? ['None.'] : a.notes.map((n) => `- ${n}`)),
    '',
    '## Parse problems',
    '',
    `${a.problems.length} problem(s); see parse_report.csv.`,
    '',
  ];
  return lines.join('\n');
}

export const OUTPUT_FILES = ['metrics.md', 'instances.csv', 'dedup_violations.csv', 'battery.csv', 'hops.csv', 'parse_report.csv'] as const;

function files(a: Analysis): Record<(typeof OUTPUT_FILES)[number], string> {
  return {
    'metrics.md': renderMetricsMd(a),
    'instances.csv': csv([
      ['sid', 'seq', 'seg', 't0', 't1', 'latency_ms', 'hop', 'delivered60', 'censored', 't0_may_be_late', 't1_may_be_late'],
      ...a.instances.map((i) => [i.sid, i.seq, i.seg, i.t0, i.t1, i.latencyMs, i.hop, i.delivered60, i.censored, i.t0MayBeLate, i.t1MayBeLate]),
    ]),
    'dedup_violations.csv': csv([
      ['check', 'device', 'sid', 'seq', 'seg', 'count', 'where'],
      ...a.dedup.map((v) => [v.check, v.device, v.sid, v.seq, v.seg, v.count, v.where]),
    ]),
    'battery.csv': csv([
      ['device', 'serial', 'start_level', 'end_level', 'active_hours', 'pct_per_hour', 'status', 'violations', 'notes'],
      ...a.battery.map((b) => [
        b.device,
        b.serial,
        b.startLevel,
        b.endLevel,
        b.activeHours === null ? null : b.activeHours.toFixed(4),
        b.pctPerHour === null ? null : b.pctPerHour.toFixed(2),
        b.status,
        b.violations.map(violationText).join('; '),
        b.notes.join('; '),
      ]),
    ]),
    'hops.csv': csv([['hop', 'instances'], ...a.hops.map((h) => [h.hop, h.instances])]),
    'parse_report.csv': csv([['file', 'line', 'problem'], ...a.problems.map((p) => [p.file, p.line, p.problem])]),
  };
}

/** Writes all output files into outDir (created if missing); returns their paths. */
export function writeOutputs(outDir: string, a: Analysis): string[] {
  fs.mkdirSync(outDir, { recursive: true });
  const content = files(a);
  return OUTPUT_FILES.map((name) => {
    const p = path.join(outDir, name);
    fs.writeFileSync(p, content[name]);
    return p;
  });
}

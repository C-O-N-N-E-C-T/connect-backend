// AC-08: per relay device battery drain over relay-active time, and battery-policy violations.

import type { BatSample, BatteryRow, BatteryViolation, MetricRow, RelayData, RelayEvent, RunData, Status } from './types.ts';

export const AC08_MAX_PCT_PER_HOUR = 2.5;
export const ENTRY_MIN_BAT = 20;
export const LOW_BAT = 15;
const HOUR_MS = 3_600_000;

const STARTS = new Set(['relay_on', 'resume']);
const ENDS = new Set(['relay_off', 'suspend']);

/**
 * Active intervals: relay_on / resume start one while inactive, relay_off (any why) /
 * suspend end it while active; repeats are ignored. An interval still open at the end of
 * the log is closed at endMs. With logStartMs, a first boundary event that ends an interval
 * (its start is not in the log) closes one opened at logStartMs. Intervals are clipped to
 * [startMs, endMs]; empty ones are dropped. Events must be in timeline order.
 */
export function activeIntervals(events: RelayEvent[], endMs: number, startMs = -Infinity, logStartMs?: number): [number, number][] {
  const raw: [number, number][] = [];
  let open: number | null = null;
  let first = true;
  for (const e of events) {
    const isStart = STARTS.has(e.ev);
    const isEnd = ENDS.has(e.ev);
    if (isEnd && first && logStartMs !== undefined) open = Math.min(logStartMs, e.tMs);
    if (isStart || isEnd) first = false;
    if (isStart && open === null) open = e.tMs;
    else if (isEnd && open !== null) {
      raw.push([open, e.tMs]);
      open = null;
    }
  }
  if (open !== null) raw.push([open, Math.max(open, endMs)]);
  const out: [number, number][] = [];
  for (const [a, b] of raw) {
    const s = Math.max(a, startMs);
    const t = Math.min(b, endMs);
    if (t > s || (t === s && a === b)) out.push([s, t]);
  }
  return out;
}

/** Active time below which a single 1 % level step already exceeds the AC-08 limit. */
const COARSE_HOURS = 1 / AC08_MAX_PCT_PER_HOUR;

type Item = { sample: BatSample; event?: undefined } | { event: RelayEvent; sample?: undefined };

/** relay_log events (file order) merged by time with broadcast_log samples; samples first on ties. */
function timeline(r: RelayData): Item[] {
  const items = [
    ...r.batSamples.map((sample, i) => ({ t: sample.tMs, rank: 0, i, item: { sample } as Item })),
    ...r.events.map((event, i) => ({ t: event.tMs, rank: 1, i, item: { event } as Item })),
  ];
  items.sort((a, b) => a.t - b.t || a.rank - b.rank || a.i - b.i);
  return items.map((x) => x.item);
}

/**
 * A battery sample >= 15 (charging) ends a low episode like suspend / relay_off does.
 * Only events inside [lo, hi] produce violations; earlier samples still set the state.
 */
function findViolations(dir: string, items: Item[], lo = -Infinity, hi = Infinity): BatteryViolation[] {
  const out: BatteryViolation[] = [];
  let lowBat: number | null = null;
  let open: BatteryViolation | null = null;
  const setLevel = (bat: number): void => {
    if (bat < LOW_BAT) lowBat = bat;
    else {
      lowBat = null;
      open = null;
    }
  };
  for (const it of items) {
    if (it.sample) {
      setLevel(it.sample.bat);
      continue;
    }
    const e = it.event;
    const where = `${e.file}:${e.line}`;
    const inWindow = e.tMs >= lo && e.tMs <= hi;
    if (STARTS.has(e.ev) && e.bat !== undefined) {
      if (inWindow && e.bat < ENTRY_MIN_BAT) {
        out.push({ device: dir, kind: e.ev === 'resume' ? 'resume_low' : 'relay_on_low', tMs: e.tMs, bat: e.bat, where });
      }
      setLevel(e.bat);
    } else if (ENDS.has(e.ev)) {
      lowBat = null;
      open = null;
    } else if (e.ev === 'tx' && lowBat !== null && inWindow) {
      if (open) open.txCount = (open.txCount ?? 1) + 1;
      else {
        open = { device: dir, kind: 'tx_after_low', tMs: e.tMs, bat: lowBat, txCount: 1, where };
        out.push(open);
      }
    }
  }
  return out;
}

/** The first relay_on / resume / relay_off / suspend line ends an interval: its start is not in the log. */
function startsInsideInterval(events: RelayEvent[]): boolean {
  const first = events.find((e) => STARTS.has(e.ev) || ENDS.has(e.ev));
  return first !== undefined && ENDS.has(first.ev);
}

/**
 * Relay data uses its own window: without --start / --end every relay line counts and open
 * intervals close at the last line of the run (battery levels cover the whole collection).
 */
function deviceRow(r: RelayData, endMs: number | null, startMs: number | null, clipped: boolean): BatteryRow & { activeLowerBound: boolean } {
  const d = r.device;
  const notes: string[] = [];
  const items = timeline(r);
  const events = items.flatMap((it) => (it.event ? [it.event] : []));
  const lo = startMs ?? -Infinity;
  const violations = findViolations(d.dir, items, lo, endMs ?? Infinity);
  let activeHours: number | null = null;
  const leadingEnd = r.hasLog && startsInsideInterval(events);
  const logStart = r.logStartMs ?? undefined;
  if (r.hasLog && endMs !== null) {
    const intervals = activeIntervals(events, endMs, lo, logStart);
    if (leadingEnd) notes.push('log starts inside an active interval (relay_off / suspend before any relay_on / resume): counted from the first log line');
    if (r.rotated) notes.push('relay_log rotated: older lines may be deleted, active time may be understated');
    if (clipped && intervals.length > 0) {
      // reduce, not Math.max(...spread): a long relay log overflows the call stack.
      const full = activeIntervals(events, events.reduce((m, e) => Math.max(m, e.tMs), endMs), -Infinity, logStart);
      const sum = (xs: [number, number][]): number => xs.reduce((s, [a, b]) => s + (b - a), 0);
      if (sum(full) > sum(intervals)) notes.push('active time clipped to --start / --end; battery levels cover the whole collection');
    }
    const last = [...events].reverse().find((e) => STARTS.has(e.ev) || ENDS.has(e.ev));
    if (last && STARTS.has(last.ev)) notes.push('interval open at end of log, closed at run end');
    for (const e of events) {
      if (e.ev === 'relay_off' && e.why === 'service_killed') {
        notes.push(`relay_off service_killed at ${new Date(e.tMs).toISOString()}: interval end is an upper bound`);
      }
    }
    activeHours = intervals.reduce((s, [a, b]) => s + (b - a), 0) / HOUR_MS;
  }
  if (!r.hasLog) notes.push('no relay_log.jsonl');
  else if (r.batSamples.length === 0) {
    notes.push('no broadcast_log battery samples: tx after low battery is checked only against relay_on / resume levels');
  }
  if (d.batteryStart === null || d.batteryEnd === null) notes.push('battery start/end level missing');
  if (activeHours === 0) notes.push('no active relay time');
  if (activeHours !== null && activeHours > 0 && activeHours < COARSE_HOURS) {
    notes.push(`active time < ${COARSE_HOURS} h: a 1 % level step alone exceeds ${AC08_MAX_PCT_PER_HOUR} %/h`);
  }
  const pctPerHour =
    d.batteryStart !== null && d.batteryEnd !== null && activeHours !== null && activeHours > 0
      ? (d.batteryStart - d.batteryEnd) / activeHours
      : null;
  let status: Status;
  if (violations.length > 0 || (pctPerHour !== null && pctPerHour > AC08_MAX_PCT_PER_HOUR)) status = 'FAIL';
  else if (pctPerHour === null) status = 'NOT ENOUGH DATA';
  else status = 'PASS';
  return {
    device: d.dir,
    serial: d.serial,
    startLevel: d.batteryStart,
    endLevel: d.batteryEnd,
    activeHours,
    pctPerHour,
    status,
    violations,
    notes,
    activeLowerBound: r.rotated || leadingEnd,
  };
}

export function ac08(data: RunData): { row: MetricRow; devices: BatteryRow[] } {
  const clipped = data.cliStartMs !== null || data.cliEndMs !== null;
  const relayEnd = data.cliEndMs ?? data.lastLineMs;
  const rowsWithBound = data.relays.map((r) => deviceRow(r, relayEnd, data.cliStartMs, clipped));
  // Active time is only a lower bound on a relay whose log may have lost lines, so its rate is
  // an upper bound there: a FAIL is certain only from a violation or another relay's rate.
  const certainFail = rowsWithBound.some(
    (d) => d.violations.length > 0 || (!d.activeLowerBound && d.pctPerHour !== null && d.pctPerHour > AC08_MAX_PCT_PER_HOUR),
  );
  const devices: BatteryRow[] = rowsWithBound
    .map(({ activeLowerBound: _, ...row }) => row)
    .sort((a, b) => (a.device < b.device ? -1 : a.device > b.device ? 1 : 0));
  const rates = devices.map((d) => d.pctPerHour).filter((p): p is number => p !== null);
  const nViol = devices.reduce((s, d) => s + d.violations.length, 0);
  const max = rates.length === 0 ? null : Math.round(Math.max(...rates) * 10) / 10;
  let status: Status;
  if (nViol > 0 || rates.some((p) => p > AC08_MAX_PCT_PER_HOUR)) status = 'FAIL';
  else if (devices.length === 0 || devices.some((d) => d.status === 'NOT ENOUGH DATA')) status = 'NOT ENOUGH DATA';
  else status = 'PASS';
  const row: MetricRow = {
    ac: 'AC-08',
    metric: 'relay battery drain per active hour; policy violations',
    value: devices.length === 0 ? 'no relay devices' : `max ${max === null ? 'n/a' : max.toFixed(1)} %/h, ${nViol} violations`,
    num: status === 'NOT ENOUGH DATA' ? null : max,
    threshold: `<= ${AC08_MAX_PCT_PER_HOUR} %/h, 0 violations`,
    status,
    n: devices.length,
  };
  if (status === 'FAIL' && !certainFail) row.lowConfidence = true;
  return { row, devices };
}

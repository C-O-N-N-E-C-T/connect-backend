// Instances (sid, seq, seg) with t0/t1, AC-05 delivery ratio, AC-06 latency, per-session view.

import { key } from './ids.ts';
import { median, p90 } from './stats.ts';
import type { Instance, MetricRow, RunData, SessionRow, Status } from './types.ts';

export const DELIVERY_WINDOW_MS = 60_000;
export const AC05_MIN_PCT = 85;
export const AC06_MAX_MEDIAN_MS = 15_000;

export function compareInstances(a: Instance, b: Instance): number {
  return a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : a.seq - b.seq || a.seg - b.seg;
}

export function buildInstances(data: RunData): Instance[] {
  const map = new Map<string, Instance>();
  const get = (sid: string, seq: number, seg: number): Instance => {
    const k = key(sid, seq, seg);
    let inst = map.get(k);
    if (!inst) {
      inst = { sid, seq, seg, t0: null, t1: null, latencyMs: null, hop: null, delivered60: false, censored: false, t0MayBeLate: false, t1MayBeLate: false };
      map.set(k, inst);
    }
    return inst;
  };
  for (const e of data.emits) {
    const inst = get(e.sid, e.seq, 0);
    if (inst.t0 === null || e.tMs < inst.t0) inst.t0 = e.tMs;
  }
  for (const r of data.rescuerRows) {
    // Baseline segTotal = 1: seg != 0 rows cannot match a victim t0 (data note in load.ts).
    if (r.seg !== 0) continue;
    const inst = get(r.sid, r.seq, r.seg);
    if (inst.t1 === null || r.tMs < inst.t1) {
      inst.t1 = r.tMs;
      inst.hop = r.hop;
    }
  }
  const cutoff = data.endMs === null ? null : data.endMs - DELIVERY_WINDOW_MS;
  const out = [...map.values()];
  for (const inst of out) {
    inst.latencyMs = inst.t0 !== null && inst.t1 !== null ? inst.t1 - inst.t0 : null;
    // A negative latency (t1 < t0) points at a clock offset error, not a delivery.
    inst.delivered60 = inst.latencyMs !== null && inst.latencyMs >= 0 && inst.latencyMs <= DELIVERY_WINDOW_MS;
    inst.censored = inst.t0 !== null && cutoff !== null && inst.t0 > cutoff;
    // Deleted older lines: a late t0 (victim) or a lost earlier reception (rescuer).
    inst.t0MayBeLate = inst.t0 !== null && data.lateT0Keys.has(key(inst.sid, inst.seq, inst.seg));
    inst.t1MayBeLate = inst.t0 !== null && data.rescuerLogFromMs !== null && inst.t0 < data.rescuerLogFromMs;
  }
  return out.sort(compareInstances);
}

const round1 = (x: number): number => Math.round(x * 10) / 10;

export function hasLogGap(i: Instance): boolean {
  return i.t0MayBeLate || i.t1MayBeLate;
}

/** A delivered instance may not be one: an earlier true t0 can push its latency over 60 s. */
function mayBeUndelivered(i: Instance): boolean {
  return i.delivered60 && i.t0MayBeLate;
}

/** An undelivered instance may be one: a lost earlier reception, or an earlier t0 fixing t1 < t0. */
function mayBeDelivered(i: Instance): boolean {
  return !i.delivered60 && (i.t1MayBeLate || (i.t0MayBeLate && i.latencyMs !== null && i.latencyMs < 0));
}

function eligibleOf(inst: Instance[]): Instance[] {
  return inst.filter((i) => i.t0 !== null && !i.censored);
}

/** Latency population for AC-06: non-censored instances with t0 and t1 (also > 60 s). */
export function latencies(inst: Instance[]): number[] {
  return eligibleOf(inst)
    .map((i) => i.latencyMs)
    .filter((l): l is number => l !== null);
}

function ac05Status(delivered: number, eligible: number, hasRescuerLog = true): Status {
  if (!hasRescuerLog || eligible === 0) return 'NOT ENOUGH DATA';
  return delivered * 100 >= AC05_MIN_PCT * eligible ? 'PASS' : 'FAIL';
}

function ac06Status(med: number | null): Status {
  if (med === null) return 'NOT ENOUGH DATA';
  return med <= AC06_MAX_MEDIAN_MS ? 'PASS' : 'FAIL';
}

/**
 * Without any rescuer log nothing can be delivered, so AC-05 is NOT ENOUGH DATA rather than
 * 0 % FAIL. AC-05 is low confidence when log-gap instances alone could change the result:
 * the best case (every one that may be delivered is) and the worst case differ.
 */
export function ac05(inst: Instance[], hasRescuerLog = true): MetricRow {
  const eligible = eligibleOf(inst);
  const delivered = eligible.filter((i) => i.delivered60).length;
  const n = eligible.length;
  const pct = n === 0 ? null : round1((delivered * 100) / n);
  const status = ac05Status(delivered, n, hasRescuerLog);
  const best = ac05Status(delivered + eligible.filter(mayBeDelivered).length, n, hasRescuerLog);
  const worst = ac05Status(delivered - eligible.filter(mayBeUndelivered).length, n, hasRescuerLog);
  const row: MetricRow = {
    ac: 'AC-05',
    metric: 'delivered within 60 s / eligible',
    value: !hasRescuerLog ? 'no rescuer log' : pct === null ? 'no eligible instances' : `${pct.toFixed(1)} % (${delivered}/${n})`,
    num: status === 'NOT ENOUGH DATA' ? null : pct,
    threshold: `>= ${AC05_MIN_PCT} %`,
    status,
    n,
  };
  if (best !== worst) row.lowConfidence = true;
  return row;
}

/**
 * AC-06 status in the best and worst case for log-gap instances: a lost reception can only
 * lower a latency (to 0 at best) or add one (an unseen delivery), a late t0 can only raise it.
 */
function ac06Bounds(inst: Instance[]): { best: Status; worst: Status } {
  const best: number[] = [];
  const worst: number[] = [];
  for (const i of eligibleOf(inst)) {
    if (i.t1MayBeLate) best.push(0);
    else if (i.latencyMs !== null) best.push(i.latencyMs);
    if (i.latencyMs !== null) worst.push(i.t0MayBeLate ? Infinity : i.latencyMs);
  }
  return { best: ac06Status(median(best)), worst: ac06Status(median(worst)) };
}

/** Low confidence: unreliable clock offsets, or log-gap instances that alone could change the result. */
export function ac06(inst: Instance[], lowConfidence: boolean): MetricRow {
  const lat = latencies(inst);
  const bounds = ac06Bounds(inst);
  const gap = bounds.best !== bounds.worst;
  const med = median(lat);
  const p = p90(lat);
  return {
    ac: 'AC-06',
    metric: 'latency t1 - t0 (median, p90)',
    value: med === null ? 'no latencies' : `median ${med} ms, p90 ${p} ms`,
    num: med,
    threshold: `median <= ${AC06_MAX_MEDIAN_MS} ms`,
    status: ac06Status(med),
    lowConfidence: lowConfidence || gap,
    n: lat.length,
  };
}

/** One row per victim session (sid with at least one t0), sorted by sid. */
export function perSession(inst: Instance[], hasRescuerLog = true): SessionRow[] {
  const sids = [...new Set(inst.filter((i) => i.t0 !== null).map((i) => i.sid))].sort();
  return sids.map((sid) => {
    const mine = inst.filter((i) => i.sid === sid);
    const eligible = eligibleOf(mine);
    const delivered = eligible.filter((i) => i.delivered60).length;
    const lat = latencies(mine);
    const med = median(lat);
    return {
      sid,
      eligible: eligible.length,
      delivered60: delivered,
      pct: eligible.length === 0 ? null : round1((delivered * 100) / eligible.length),
      medianMs: med,
      p90Ms: p90(lat),
      n: lat.length,
      ac05: ac05Status(delivered, eligible.length, hasRescuerLog),
      ac06: ac06Status(med),
    };
  });
}

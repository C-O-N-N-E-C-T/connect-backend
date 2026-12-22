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
      inst = { sid, seq, seg, t0: null, t1: null, latencyMs: null, hop: null, delivered60: false, censored: false };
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
  }
  return out.sort(compareInstances);
}

const round1 = (x: number): number => Math.round(x * 10) / 10;

function eligibleOf(inst: Instance[]): Instance[] {
  return inst.filter((i) => i.t0 !== null && !i.censored);
}

/** Latency population for AC-06: non-censored instances with t0 and t1 (also > 60 s). */
export function latencies(inst: Instance[]): number[] {
  return eligibleOf(inst)
    .map((i) => i.latencyMs)
    .filter((l): l is number => l !== null);
}

function ac05Status(delivered: number, eligible: number): Status {
  if (eligible === 0) return 'NOT ENOUGH DATA';
  return delivered * 100 >= AC05_MIN_PCT * eligible ? 'PASS' : 'FAIL';
}

function ac06Status(med: number | null): Status {
  if (med === null) return 'NOT ENOUGH DATA';
  return med <= AC06_MAX_MEDIAN_MS ? 'PASS' : 'FAIL';
}

export function ac05(inst: Instance[]): MetricRow {
  const eligible = eligibleOf(inst);
  const delivered = eligible.filter((i) => i.delivered60).length;
  const n = eligible.length;
  const pct = n === 0 ? null : round1((delivered * 100) / n);
  return {
    ac: 'AC-05',
    metric: 'delivered within 60 s / eligible',
    value: pct === null ? 'no eligible instances' : `${pct.toFixed(1)} % (${delivered}/${n})`,
    num: pct,
    threshold: `>= ${AC05_MIN_PCT} %`,
    status: ac05Status(delivered, n),
    n,
  };
}

export function ac06(inst: Instance[], lowConfidence: boolean): MetricRow {
  const lat = latencies(inst);
  const med = median(lat);
  const p = p90(lat);
  return {
    ac: 'AC-06',
    metric: 'latency t1 - t0 (median, p90)',
    value: med === null ? 'no latencies' : `median ${med} ms, p90 ${p} ms`,
    num: med,
    threshold: `median <= ${AC06_MAX_MEDIAN_MS} ms`,
    status: ac06Status(med),
    lowConfidence,
    n: lat.length,
  };
}

/** One row per victim session (sid with at least one t0), sorted by sid. */
export function perSession(inst: Instance[]): SessionRow[] {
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
      ac05: ac05Status(delivered, eligible.length),
      ac06: ac06Status(med),
    };
  });
}

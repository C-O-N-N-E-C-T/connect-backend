// Runs the whole pipeline for one run folder. Pure apart from reading the run folder.

import { ac08 } from './battery.ts';
import { ac09 } from './dedup.ts';
import { ac05, ac06, buildInstances, hasLogGap, perSession } from './delivery.ts';
import { loadRunData, type WindowOptions } from './load.ts';
import { loadRunJson } from './run-json.ts';
import { ac07 } from './throughput.ts';
import type { Analysis, Device, Instance } from './types.ts';

export const LOW_CONFIDENCE_UNCERTAINTY_MS = 500;

/**
 * Only victim and rescuer clocks enter t1 - t0; relay offsets do not affect AC-06. A missing
 * offsetUncertaintyMs is treated like a missing clockOffsetMs: the offset quality is unknown.
 */
export function isLowConfidence(devices: Device[]): boolean {
  return devices.some(
    (d) =>
      d.role !== 'relay' &&
      (d.clockOffsetMs === null || d.offsetUncertaintyMs === null || d.offsetUncertaintyMs > LOW_CONFIDENCE_UNCERTAINTY_MS),
  );
}

function instanceNotes(inst: Instance[]): string[] {
  const notes: string[] = [];
  const orphans = inst.filter((i) => i.t0 === null).length;
  const negative = inst.filter((i) => !i.censored && i.latencyMs !== null && i.latencyMs < 0).length;
  const late = inst.filter((i) => !i.censored && i.latencyMs !== null && i.latencyMs > 60_000).length;
  if (orphans > 0) notes.push(`${orphans} rescuer instance(s) without a victim t0 (orphans): listed in instances.csv, not eligible for AC-05/AC-06`);
  if (negative > 0) notes.push(`${negative} instance(s) with negative latency (t1 < t0): kept in AC-06, not delivered for AC-05; check clock offsets`);
  if (late > 0) notes.push(`${late} instance(s) delivered after more than 60 s: not delivered for AC-05, included in AC-06`);
  const gap = inst.filter((i) => i.t0 !== null && !i.censored && hasLogGap(i)).length;
  if (gap > 0) {
    notes.push(
      `${gap} eligible instance(s) with a possible log gap (rotated logs; t0_may_be_late / t1_may_be_late in instances.csv): AC-05 / AC-06 low confidence where they alone could change the result`,
    );
  }
  return notes;
}

export function analyze(runDir: string, opts: WindowOptions = {}): Analysis {
  const info = loadRunJson(runDir);
  const data = loadRunData(runDir, info, opts);
  const devices = data.info.devices;
  const lowConfidence = isLowConfidence(devices);
  const instances = buildInstances(data);
  const throughput = ac07(data, instances);
  const battery = ac08(data);
  const dedup = ac09(data);
  return {
    runId: info.runId,
    startMs: data.startMs,
    endMs: data.endMs,
    windowSource: data.windowSource,
    rows: [ac05(instances, data.hasRescuerLog), ac06(instances, lowConfidence), throughput.row, battery.row, ...dedup.rows],
    lowConfidence,
    instances,
    sessions: perSession(instances, data.hasRescuerLog),
    throughputMinutes: throughput.minutes,
    hops: throughput.hops,
    dedup: dedup.violations,
    battery: battery.devices,
    problems: data.problems,
    notes: [...info.notes.map((n) => `run.json note: ${n}`), ...data.notes, ...instanceNotes(instances)],
    devices,
  };
}

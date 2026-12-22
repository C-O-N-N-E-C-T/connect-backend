// Shared types for the O6 log analysis tool (OSP-109). All times are host milliseconds
// (device time corrected by the device's clockOffsetMs) unless a name says otherwise.

export type Role = 'victim' | 'relay' | 'rescuer';
export type Status = 'PASS' | 'FAIL' | 'NOT ENOUGH DATA';

export interface Device {
  dir: string;
  role: Role;
  serial: string;
  clockOffsetMs: number | null;
  offsetUncertaintyMs: number | null;
  batteryStart: number | null;
  batteryEnd: number | null;
  usbPowered: boolean;
}

export interface RunInfo {
  runId: string;
  devices: Device[];
  notes: string[];
}

export interface Problem {
  file: string;
  line: number | null;
  problem: string;
}

export interface Line {
  file: string;
  line: number;
  text: string;
}

export interface JsonlLine {
  file: string;
  line: number;
  tsMs: number;
  ev: string;
  obj: Record<string, unknown>;
}

export interface Emit {
  dir: string;
  sid: string;
  seq: number;
  tMs: number;
  ev: string;
  file: string;
  line: number;
}

export type AcceptedKind = 'FIRST_RECEPTION' | 'SEQ_UPDATE' | 'STALE_SEQ' | 'RSSI_SAMPLE';

export interface RescuerRow {
  dir: string;
  tMs: number;
  kind: AcceptedKind;
  sid: string;
  seq: number;
  seg: number;
  hop: number;
  file: string;
  line: number;
}

export interface RelayEvent {
  tMs: number;
  ev: string;
  why?: string;
  bat?: number;
  sid?: string;
  seq?: number;
  seg?: number;
  file: string;
  line: number;
}

export interface BatSample {
  tMs: number;
  bat: number;
  file: string;
  line: number;
}

export interface RelayData {
  device: Device;
  hasLog: boolean;
  /** relay_log.jsonl.1 exists: lines older than it may have been deleted by a later rotation. */
  rotated: boolean;
  /** Time of the first parsed relay_log line (rotated file first); null without lines. */
  logStartMs: number | null;
  events: RelayEvent[];
  batSamples: BatSample[];
}

export interface RunData {
  info: RunInfo;
  problems: Problem[];
  notes: string[];
  emits: Emit[];
  hasVictimLog: boolean;
  rescuerRows: RescuerRow[];
  hasRescuerLog: boolean;
  relays: RelayData[];
  startMs: number | null;
  endMs: number | null;
  windowSource: WindowSource;
  /** --start / --end as given (null = not given); used to clip relay data. */
  cliStartMs: number | null;
  cliEndMs: number | null;
  /** Latest timestamp of any parsed line on any device (relay logs included). */
  lastLineMs: number | null;
  /**
   * Latest first-row time over rescuers whose observations.csv was rotated (.prev present);
   * rows before it may have been deleted on that rescuer. Null if no rescuer log was rotated.
   */
  rescuerLogFromMs: number | null;
  /**
   * key(sid, seq, 0) of instances whose t0 may be late: on a victim with a rotated log, the
   * earliest instance of each session when its first line is not on_air.
   */
  lateT0Keys: Set<string>;
}

/** Which bounds of the run window came from the command line. */
export type WindowSource = 'derived' | 'cli' | 'cli-start' | 'cli-end';

export interface Instance {
  sid: string;
  seq: number;
  seg: number;
  t0: number | null;
  t1: number | null;
  latencyMs: number | null;
  hop: number | null;
  delivered60: boolean;
  censored: boolean;
  /**
   * Older log lines may have been deleted (the app keeps one rotated file per log):
   * t0MayBeLate = the first victim line of the instance may be lost (true t0 earlier);
   * t1MayBeLate = a rescuer reception may be lost (true t1 earlier, or a delivery not seen).
   */
  t0MayBeLate: boolean;
  t1MayBeLate: boolean;
}

/**
 * One result line. `num` is the machine-readable value (null when NOT ENOUGH DATA):
 * AC-05 percent (1 dp), AC-06 median ms, AC-07 overall per minute (2 dp),
 * AC-08 max %/h (1 dp), AC-09* violation count.
 * `n` is the sample size: AC-05 eligible instances, AC-06 latencies, AC-07 minutes,
 * AC-08 relay devices, AC-09a/b instance groups checked (AC-09: sum of both).
 */
export interface MetricRow {
  ac: string;
  metric: string;
  value: string;
  num: number | null;
  threshold: string;
  status: Status;
  lowConfidence?: boolean;
  n: number;
}

export interface SessionRow {
  sid: string;
  eligible: number;
  delivered60: number;
  pct: number | null;
  medianMs: number | null;
  p90Ms: number | null;
  n: number;
  ac05: Status;
  ac06: Status;
}

export interface DedupViolation {
  check: 'AC-09a' | 'AC-09b';
  device: string;
  sid: string;
  seq: number;
  seg: number;
  count: number;
  where: string;
}

export interface BatteryViolation {
  device: string;
  kind: 'relay_on_low' | 'resume_low' | 'tx_after_low';
  tMs: number;
  bat: number;
  txCount?: number;
  where: string;
}

export interface BatteryRow {
  device: string;
  serial: string;
  startLevel: number | null;
  endLevel: number | null;
  activeHours: number | null;
  pctPerHour: number | null;
  status: Status;
  violations: BatteryViolation[];
  notes: string[];
}

export interface HopRow {
  hop: number;
  instances: number;
}

export interface Analysis {
  runId: string;
  startMs: number | null;
  endMs: number | null;
  windowSource: WindowSource;
  /** Order: AC-05, AC-06, AC-07, AC-08, AC-09a, AC-09b, AC-09. */
  rows: MetricRow[];
  lowConfidence: boolean;
  instances: Instance[];
  sessions: SessionRow[];
  throughputMinutes: number[];
  hops: HopRow[];
  dedup: DedupViolation[];
  battery: BatteryRow[];
  problems: Problem[];
  notes: string[];
  devices: Device[];
}

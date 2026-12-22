// Reads and validates <run>/run.json (v1, written by the OSP-110 collector).

import fs from 'node:fs';
import path from 'node:path';
import type { Device, Role, RunInfo } from './types.ts';

export class RunJsonError extends Error {
  override name = 'RunJsonError';
}

const ROLES: readonly Role[] = ['victim', 'relay', 'rescuer'];
const DIR_RE = /^[A-Za-z0-9_-]+$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function batteryField(v: unknown): { level: number | null; usb: boolean } {
  if (!isObject(v)) return { level: null, usb: false };
  return { level: numOrNull(v.level), usb: v.usbPowered === true };
}

function parseDevice(v: unknown, i: number): Device {
  const where = `run.json devices[${i}]`;
  if (!isObject(v)) throw new RunJsonError(`${where} is not an object`);
  if (typeof v.dir !== 'string' || !DIR_RE.test(v.dir)) {
    throw new RunJsonError(`${where}.dir must be a folder name matching ${DIR_RE}`);
  }
  if (typeof v.role !== 'string' || !ROLES.includes(v.role as Role)) {
    throw new RunJsonError(`${where}.role must be one of ${ROLES.join(', ')}`);
  }
  const battery = isObject(v.battery) ? v.battery : {};
  const start = batteryField(battery.start);
  const end = batteryField(battery.end);
  return {
    dir: v.dir,
    role: v.role as Role,
    serial: typeof v.serial === 'string' ? v.serial : '',
    clockOffsetMs: numOrNull(v.clockOffsetMs),
    offsetUncertaintyMs: numOrNull(v.offsetUncertaintyMs),
    batteryStart: start.level,
    batteryEnd: end.level,
    usbPowered: start.usb || end.usb,
  };
}

export function loadRunJson(runDir: string): RunInfo {
  const file = path.join(runDir, 'run.json');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new RunJsonError(`cannot read ${file}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new RunJsonError(`run.json is not valid JSON: ${(e as Error).message}`);
  }
  if (!isObject(raw)) throw new RunJsonError('run.json must be a JSON object');
  if (raw.v === undefined) throw new RunJsonError('run.json has no "v" field (expected 1)');
  if (raw.v !== 1) {
    throw new RunJsonError(`run.json v=${JSON.stringify(raw.v)} is not supported (expected 1)`);
  }
  if (!Array.isArray(raw.devices)) {
    throw new RunJsonError('run.json has no "devices" array');
  }
  const devices = raw.devices.map(parseDevice);
  const seen = new Set<string>();
  for (const d of devices) {
    if (seen.has(d.dir)) throw new RunJsonError(`run.json lists device dir "${d.dir}" twice`);
    seen.add(d.dir);
  }
  const notes = Array.isArray(raw.notes) ? raw.notes.filter((n): n is string => typeof n === 'string') : [];
  const runId = typeof raw.runId === 'string' && raw.runId !== '' ? raw.runId : path.basename(path.resolve(runDir));
  return { runId, devices, notes };
}

#!/usr/bin/env node
// OSP-110 (S6-11): JSON helper for prepare-devices.sh and collect-logs.sh. Node built-ins only (Node >= 18).
//
// The shell scripts do every adb call; this helper does what bash 3.2 cannot do portably: millisecond host
// time, JSON validation, the clock offset (shortest round trip), and the atomic read-merge-write of run.json
// ("section 6.7 contract v1", documented in ../README.md).
//
// Subcommands (exit 0 ok, 1 runtime error, 2 usage / conflict):
//   now-ms                                   print Date.now()
//   validate-config <file>                   check experiment_config.json like the app's parser does
//   same-json --expected <file>              compare JSON on stdin with <file> (deep equal)
//   assign --run-json <p> --env <e> --roles <s=r,...> [--run-type <t>] [--hop-mode <m>]
//                                            print "<serial> <dir>" per device; exit 2 on conflicts
//   merge-device --run-json <p> ...          add / update one device in run.json
//   prior-files --run-json <p> --serial <s> print the file names an earlier collect copied
//   run-note --run-json <p> ... --text <t>   add a run-level note (device that could not be collected)

import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const SCHEMA_VERSION = 1;
const TOOL = 'collect-logs.sh (OSP-110)';
const PKG = 'com.connect.mobile';
const MAX_HOPS = 5;

class UsageError extends Error {}
class RuntimeError extends Error {}

function main(argv) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'now-ms':
      process.stdout.write(String(Date.now()));
      return 0;
    case 'validate-config':
      return validateConfigCmd(rest);
    case 'same-json':
      return sameJsonCmd(rest);
    case 'assign':
      return assignCmd(parseFlags(rest));
    case 'merge-device':
      return mergeDeviceCmd(parseFlags(rest));
    case 'prior-files':
      return priorFilesCmd(parseFlags(rest));
    case 'run-note':
      return runNoteCmd(parseFlags(rest));
    default:
      throw new UsageError(`unknown subcommand: ${cmd ?? '(none)'}`);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Flags: --name value; repeated flags collect into arrays (sample, file, missing, note); --failed is boolean.

const REPEATED = new Set(['sample', 'file', 'missing', 'note']);

function parseFlags(args) {
  const flags = { sample: [], file: [], missing: [], note: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument: ${arg}`);
    const name = arg.slice(2);
    const value = args[i + 1];
    if (value === undefined) throw new UsageError(`missing value for ${arg}`);
    i += 1;
    if (REPEATED.has(name)) flags[name].push(value);
    else flags[name] = value;
  }
  return flags;
}

function required(flags, name) {
  const value = flags[name];
  if (typeof value !== 'string' || value === '') throw new UsageError(`missing --${name}`);
  return value;
}

// ---------------------------------------------------------------------------------------------------------
// validate-config: mirrors the cheap checks of ExperimentConfigParser (connect-mobile, debug build). The app
// ignores the WHOLE file on any error and silently falls back to defaults, so errors here stop the push.

const TOP_KEYS = new Set(['v', 'relayAcceptHop', 'rescuerAcceptHop', 'relayConfig', 'synthetic']);

function validateConfigCmd(args) {
  const file = args[0];
  if (!file) throw new UsageError('validate-config needs a file');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    process.stderr.write(`error: config file not readable: ${file}\n`);
    return 2;
  }
  const { errors, warnings } = validateConfig(text);
  for (const w of warnings) process.stderr.write(`warning: ${file}: ${w}\n`);
  for (const e of errors) process.stderr.write(`error: ${file}: ${e}\n`);
  return errors.length === 0 ? 0 : 2;
}

/**
 * Number literals of a JSON text that are not plain integers (`-?\d+`), e.g. `3.0`, `1e1`, `-0.5`.
 * JSON.parse turns `3.0` and `1e1` into integers, but the app's parser (kotlinx `intOrNull`) does not accept
 * them, so every number in the config must be written as a plain integer (all config numbers are integers).
 * Strings are skipped; the text is already known to be valid JSON.
 */
function nonIntegerLiterals(text) {
  const found = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i += 1;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
      const literal = m ? m[0] : c;
      if (!/^-?\d+$/.test(literal)) found.push(literal);
      i += literal.length;
    } else {
      i += 1;
    }
  }
  return found;
}

function validateConfig(text) {
  const errors = [];
  const warnings = [];
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return { errors: ['not valid JSON'], warnings };
  }
  for (const literal of nonIntegerLiterals(text)) {
    errors.push(`number ${literal} must be written as a plain integer (the app rejects it and uses defaults)`);
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    return { errors: ['top level must be a JSON object'], warnings };
  }
  for (const key of Object.keys(root)) {
    if (!TOP_KEYS.has(key)) warnings.push(`unknown key "${key}" (the app ignores it)`);
  }
  if (root.v !== SCHEMA_VERSION) {
    errors.push(`experiment_config.json must contain "v":${SCHEMA_VERSION} (the app ignores it otherwise)`);
  }
  for (const key of ['relayAcceptHop', 'rescuerAcceptHop']) {
    const hops = root[key];
    if (hops === undefined || hops === null) continue;
    if (!Array.isArray(hops) || !hops.every((h) => Number.isInteger(h) && h >= 0 && h <= MAX_HOPS)) {
      errors.push(`"${key}" must be null or an array of integers 0..${MAX_HOPS}`);
    }
  }
  const rc = root.relayConfig;
  if (rc !== undefined && rc !== null) {
    if (!isObject(rc)) errors.push('"relayConfig" must be an object');
    else validateRelayConfig(rc, errors, warnings);
  }
  const syn = root.synthetic;
  if (syn !== undefined && syn !== null) {
    if (!isObject(syn)) errors.push('"synthetic" must be an object');
    else validateSynthetic(syn, errors, warnings);
  }
  return { errors, warnings };
}

// The rules below mirror the app (connect-mobile ExperimentConfigParser, RelayConfig, SosProtocol):
// a file the app would reject is rejected here, so a phone never silently falls back to defaults.
const NIBBLE_MAX = 0x0f;
const HEADCOUNT_MAX = 0xff;
const BATTERY_MAX = 100;
const RELAY_KEYS = ['hopLimit', 'retransmissions', 'txWindowMs', 'jitterMinMs', 'jitterMaxMs', 'scanMode'];
const SYNTHETIC_KEYS = ['ratePerMin', 'durationMin', 'sessions', 'ttl', 'hop', 'bodies'];
const BODY_KEYS = ['headcount', 'healthAll', 'battery'];
const SCAN_MODES = ['LOW_POWER', 'BALANCED', 'LOW_LATENCY'];
// RelayConfig.DEFAULT: missing relayConfig fields keep these values before the ranges are checked.
const RELAY_DEFAULTS = { hopLimit: MAX_HOPS, retransmissions: 3, txWindowMs: 2000, jitterMinMs: 100, jitterMaxMs: 1000 };
const SYNTHETIC_DEFAULTS = { ratePerMin: 6, durationMin: 10, sessions: 1, ttl: MAX_HOPS, hop: 0 };

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unknownKeys(obj, known, prefix, warnings) {
  for (const key of Object.keys(obj)) {
    if (!known.includes(key)) warnings.push(`unknown key "${prefix}${key}" (the app ignores it)`);
  }
}

/** Integer field or its default; a present non-integer value is an error (returns undefined). */
function intField(obj, key, fallback, name, errors) {
  if (!(key in obj)) return fallback;
  const value = obj[key];
  if (!Number.isInteger(value)) {
    errors.push(`${name} must be an integer`);
    return undefined;
  }
  return value;
}

function checkRange(errors, value, min, max, name) {
  if (value === undefined) return;
  if (value < min || value > max) errors.push(`${name} must be ${min}..${max} (was ${value})`);
}

function validateRelayConfig(rc, errors, warnings) {
  unknownKeys(rc, RELAY_KEYS, 'relayConfig.', warnings);
  if ('scanMode' in rc && !SCAN_MODES.includes(rc.scanMode)) {
    errors.push(`relayConfig.scanMode must be one of ${SCAN_MODES.join(', ')}`);
  }
  const v = {};
  for (const key of Object.keys(RELAY_DEFAULTS)) {
    v[key] = intField(rc, key, RELAY_DEFAULTS[key], `relayConfig.${key}`, errors);
  }
  if (Object.values(v).some((x) => x === undefined)) return;
  // Same order as the RelayConfig constructor: the app reports only the first failing rule.
  const rule = [
    [v.hopLimit >= 3 && v.hopLimit <= MAX_HOPS, `hopLimit must be 3..${MAX_HOPS} (was ${v.hopLimit})`],
    [v.retransmissions >= 1 && v.retransmissions <= 5, `retransmissions must be 1..5 (was ${v.retransmissions})`],
    [v.txWindowMs >= 500 && v.txWindowMs <= 5000, `txWindowMs must be 500..5000 (was ${v.txWindowMs})`],
    [v.jitterMinMs >= 0, `jitterMinMs must not be negative (was ${v.jitterMinMs})`],
    [v.jitterMinMs <= v.jitterMaxMs, `jitterMinMs (${v.jitterMinMs}) must not exceed jitterMaxMs (${v.jitterMaxMs})`],
    [v.jitterMaxMs <= 5000, `jitterMaxMs must be at most 5000 (was ${v.jitterMaxMs})`],
  ].find(([ok]) => !ok);
  if (rule) errors.push(`relayConfig out of range: ${rule[1]}`);
}

function validateSynthetic(syn, errors, warnings) {
  unknownKeys(syn, SYNTHETIC_KEYS, 'synthetic.', warnings);
  const d = SYNTHETIC_DEFAULTS;
  const rate = intField(syn, 'ratePerMin', d.ratePerMin, 'synthetic.ratePerMin', errors);
  const duration = intField(syn, 'durationMin', d.durationMin, 'synthetic.durationMin', errors);
  const sessions = intField(syn, 'sessions', d.sessions, 'synthetic.sessions', errors);
  const ttl = intField(syn, 'ttl', d.ttl, 'synthetic.ttl', errors);
  const hop = intField(syn, 'hop', d.hop, 'synthetic.hop', errors);
  checkRange(errors, rate, 1, 60, 'synthetic.ratePerMin');
  checkRange(errors, duration, 1, 120, 'synthetic.durationMin');
  checkRange(errors, sessions, 1, 8, 'synthetic.sessions');
  checkRange(errors, ttl, 0, NIBBLE_MAX, 'synthetic.ttl');
  checkRange(errors, hop, 0, MAX_HOPS, 'synthetic.hop');
  if (ttl === 0 && hop === 0) errors.push('synthetic.ttl and synthetic.hop cannot both be 0');
  // Each seq needs one 1 s broadcast slot per session: 60000 / rate (integer division) >= sessions * 1000.
  if (rate >= 1 && rate <= 60 && sessions >= 1 && sessions <= 8 && Math.floor(60000 / rate) < sessions * 1000) {
    errors.push(`synthetic.ratePerMin ${rate} is too fast for ${sessions} sessions (each seq needs one 1 s slot per session)`);
  }
  if ('bodies' in syn && syn.bodies !== null) validateBodies(syn.bodies, errors, warnings);
}

function validateBodies(bodies, errors, warnings) {
  if (!Array.isArray(bodies)) {
    errors.push('synthetic.bodies must be an array');
    return;
  }
  if (bodies.length < 1 || bodies.length > 8) {
    errors.push('synthetic.bodies must have 1..8 entries');
    return;
  }
  bodies.forEach((body, i) => {
    const p = `synthetic.bodies[${i}]`;
    if (!isObject(body)) {
      errors.push(`${p} must be an object`);
      return;
    }
    unknownKeys(body, BODY_KEYS, `${p}.`, warnings);
    checkRange(errors, intField(body, 'headcount', 1, `${p}.headcount`, errors), 1, HEADCOUNT_MAX, `${p}.headcount`);
    checkRange(errors, intField(body, 'battery', BATTERY_MAX, `${p}.battery`, errors), 0, BATTERY_MAX, `${p}.battery`);
    if ('healthAll' in body && typeof body.healthAll !== 'boolean') errors.push(`${p}.healthAll must be true or false`);
  });
}

// ---------------------------------------------------------------------------------------------------------
// same-json: read-back check after the config push (EOL-proof; also catches run-as error text).

function sameJsonCmd(args) {
  if (args[0] !== '--expected' || !args[1]) throw new UsageError('same-json needs --expected <file>');
  const expected = JSON.parse(fs.readFileSync(args[1], 'utf8'));
  const actualText = fs.readFileSync(0, 'utf8');
  let actual;
  try {
    actual = JSON.parse(actualText);
  } catch {
    const first = actualText.trim().split('\n')[0] ?? '';
    process.stderr.write(`read-back is not the pushed JSON: ${first.slice(0, 200)}\n`);
    return 1;
  }
  if (!isDeepStrictEqual(actual, expected)) {
    process.stderr.write('read-back JSON differs from the local config\n');
    return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------------------
// run.json helpers

const ROLES = new Set(['victim', 'relay', 'rescuer']);
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function loadRun(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw new RuntimeError(`cannot read ${file}: ${e.message}`);
  }
  let run;
  try {
    run = JSON.parse(text);
  } catch {
    throw new UsageError(`${file} is not valid JSON; fix or move it (it was not changed)`);
  }
  if (run === null || typeof run !== 'object' || Array.isArray(run) || !Array.isArray(run.devices)) {
    throw new UsageError(`${file} is not a run.json (no "devices" array); it was not changed`);
  }
  if (run.v !== SCHEMA_VERSION) {
    throw new UsageError(`${file} has "v":${JSON.stringify(run.v)}, expected ${SCHEMA_VERSION}; it was not changed`);
  }
  return run;
}

function parseRoles(csv) {
  return csv.split(',').map((item) => {
    const eq = item.indexOf('=');
    if (eq <= 0) throw new UsageError(`bad --roles item: ${item}`);
    const serial = item.slice(0, eq);
    const role = item.slice(eq + 1);
    if (!ROLES.has(role)) throw new UsageError(`bad role in --roles: ${role}`);
    return { serial, role };
  });
}

// Checks the existing run.json against this invocation; returns a Map serial -> dir letter.
function assignDirs(run, flags) {
  const env = required(flags, 'env');
  const roles = parseRoles(required(flags, 'roles'));
  const where = required(flags, 'run-json');
  if (run) {
    if (run.env !== env) {
      throw new UsageError(`${where} is for env "${run.env}", not "${env}"; use a new run folder (it was not changed)`);
    }
    for (const key of ['run-type', 'hop-mode']) {
      const field = key === 'run-type' ? 'runType' : 'hopMode';
      const given = flags[key];
      if (given && run[field] && run[field] !== given) {
        throw new UsageError(`${where} has ${field} "${run[field]}", not "${given}" (it was not changed)`);
      }
    }
  }
  const devices = run ? run.devices : [];
  const used = new Set(devices.map((d) => d.dir));
  const result = new Map();
  for (const { serial, role } of roles) {
    const existing = devices.find((d) => d.serial === serial);
    if (existing) {
      if (existing.role !== role) {
        throw new UsageError(
          `${serial} is "${existing.role}" in ${where}, not "${role}"; roles cannot change within a run (it was not changed)`,
        );
      }
      result.set(serial, existing.dir);
      continue;
    }
    const letter = [...LETTERS].find((l) => !used.has(l));
    if (!letter) throw new UsageError('more than 26 devices in one run');
    used.add(letter);
    result.set(serial, letter);
  }
  return result;
}

function assignCmd(flags) {
  const run = loadRun(required(flags, 'run-json'));
  const dirs = assignDirs(run, flags);
  for (const [serial, dir] of dirs) process.stdout.write(`${serial} ${dir}\n`);
  return 0;
}

function newRun(flags, now) {
  const runDir = required(flags, 'run-dir');
  return {
    v: SCHEMA_VERSION,
    runId: path.basename(path.resolve(runDir)),
    env: required(flags, 'env'),
    runType: flags['run-type'] || null,
    hopMode: flags['hop-mode'] || null,
    package: PKG,
    tool: TOOL,
    createdAt: now,
    updatedAt: now,
    notes: [],
    devices: [],
  };
}

function openRun(flags, now) {
  const file = required(flags, 'run-json');
  const existing = loadRun(file);
  assignDirs(existing, flags);
  const run = existing ?? newRun(flags, now);
  if (!run.runType && flags['run-type']) run.runType = flags['run-type'];
  if (!run.hopMode && flags['hop-mode']) run.hopMode = flags['hop-mode'];
  if (!Array.isArray(run.notes)) run.notes = [];
  run.updatedAt = now;
  return { file, run };
}

function writeRun(file, run) {
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(run, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function toInt(text, what) {
  if (!/^-?\d+$/.test(text)) throw new UsageError(`bad ${what}: ${text}`);
  return Number(text);
}

// Clock offset (OSP-109 convention): clockOffsetMs = deviceClock - hostClock; corrected = device - offset.
// Per sample: offset = device - (hostBefore + hostAfter) / 2, error bound = (hostAfter - hostBefore) / 2.
// The sample with the shortest round trip (smallest error bound; the earliest on a tie) is used, as in NTP:
// each adb call adds an asymmetric process start delay, and the shortest round trip bounds it most tightly.
// uncertainty = ceil(its half round trip) + device resolution.
function clockFromSamples(samples, resolutionMs) {
  const rows = samples.map((s) => ({
    ...s,
    offset: s.deviceMs - (s.hostBeforeMs + s.hostAfterMs) / 2,
    half: (s.hostAfterMs - s.hostBeforeMs) / 2,
  }));
  const best = rows.reduce((a, b) => (b.half < a.half ? b : a));
  return {
    clockOffsetMs: Math.round(best.offset),
    offsetUncertaintyMs: Math.ceil(best.half) + resolutionMs,
    measuredAt: new Date(Math.round((best.hostBeforeMs + best.hostAfterMs) / 2)).toISOString(),
  };
}

function parseSample(text) {
  const parts = text.split(':');
  if (parts.length !== 3) throw new UsageError(`bad --sample: ${text}`);
  const [hostBeforeMs, deviceMs, hostAfterMs] = parts.map((p) => toInt(p, '--sample'));
  if (hostAfterMs < hostBeforeMs) throw new UsageError(`bad --sample (host clock went back): ${text}`);
  return { hostBeforeMs, hostAfterMs, deviceMs };
}

function parseFileArg(text) {
  const colon = text.lastIndexOf(':');
  if (colon <= 0) throw new UsageError(`bad --file: ${text}`);
  return { name: text.slice(0, colon), bytes: toInt(text.slice(colon + 1), '--file bytes') };
}

function parseBattery(text) {
  const level = /^\s*level:\s*(\d+)\s*$/m.exec(text);
  const usb = /^\s*USB powered:\s*(true|false)\s*$/m.exec(text);
  return {
    level: level ? Number(level[1]) : null,
    usbPowered: usb ? usb[1] === 'true' : null,
  };
}

function mergeDeviceCmd(flags) {
  const now = new Date().toISOString();
  const { file, run } = openRun(flags, now);
  const serial = required(flags, 'serial');
  const dir = required(flags, 'dir');
  const role = required(flags, 'role');
  const resolutionMs = toInt(required(flags, 'resolution'), '--resolution');
  const samples = flags.sample.map(parseSample);
  if (samples.length === 0) throw new UsageError('merge-device needs at least one --sample');
  const notes = [...flags.note];

  const sdkText = flags.sdk ?? '';
  const sdk = /^\d+$/.test(sdkText) ? Number(sdkText) : null;
  if (sdk === null) notes.push(`ro.build.version.sdk not numeric: "${sdkText}"`);
  else if (sdk < 29) notes.push(`Android < 10 (sdk ${sdk}); outside NFR-COMP-01`);

  const { clockOffsetMs, offsetUncertaintyMs, measuredAt } = clockFromSamples(samples, resolutionMs);
  const clock = { method: required(flags, 'method'), resolutionMs, measuredAt, samples, notes };

  let device = run.devices.find((d) => d.serial === serial);
  if (!device) {
    device = { dir, role, serial };
    run.devices.push(device);
  }
  const battery = device.battery ?? { start: null, end: null };
  const which = flags.battery;
  if (which) {
    if (which !== 'start' && which !== 'end') throw new UsageError(`bad --battery: ${which}`);
    const batteryFile = required(flags, 'battery-file');
    const parsed = parseBattery(fs.readFileSync(batteryFile, 'utf8'));
    if (parsed.level === null) notes.push(`battery_${which}.txt has no "level:" line`);
    battery[which] = { file: path.basename(batteryFile), ...parsed, collectedAt: now };
  }

  Object.assign(device, {
    dir: device.dir,
    role,
    serial,
    brand: flags.brand ?? '',
    model: flags.model ?? '',
    androidRelease: flags.release ?? '',
    sdk,
    clockOffsetMs,
    offsetUncertaintyMs,
    clock,
    clockHistory: [...(Array.isArray(device.clockHistory) ? device.clockHistory : []), clock],
    files: flags.file.map(parseFileArg),
    missing: [...flags.missing],
    battery,
    // Notes of every collection of this run are kept (e.g. battery start and end); each clockHistory entry
    // also holds the notes of its own collection.
    notes: [...new Set([...(Array.isArray(device.notes) ? device.notes : []), ...notes])],
  });
  run.devices.sort((a, b) => String(a.dir).localeCompare(String(b.dir)));
  writeRun(file, run);

  const where = `${device.dir} (${serial}, ${role})`;
  process.stdout.write(
    `${where}: ${device.brand} ${device.model}, Android ${device.androidRelease} (sdk ${sdk ?? '?'}); ` +
      `clock offset ${clockOffsetMs} ms +/- ${offsetUncertaintyMs} ms (${clock.method}); ` +
      `${device.files.length} file(s) copied, ${device.missing.length} not on device\n`,
  );
  if (offsetUncertaintyMs > 500) {
    process.stdout.write(`${where}: warning: offsetUncertaintyMs > 500, S6-10 marks AC-06 as low confidence\n`);
  }
  return 0;
}

// Names of the files an earlier collection of this run copied for <serial> (one per line).
function priorFilesCmd(flags) {
  const run = loadRun(required(flags, 'run-json'));
  const device = run?.devices.find((d) => d.serial === required(flags, 'serial'));
  const files = Array.isArray(device?.files) ? device.files : [];
  process.stdout.write(files.map((f) => `${f.name}\n`).join(''));
  return 0;
}

function runNoteCmd(flags) {
  const now = new Date().toISOString();
  const { file, run } = openRun(flags, now);
  run.notes.push(`${now} ${required(flags, 'text')}`);
  writeRun(file, run);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = e instanceof UsageError ? 2 : 1;
}

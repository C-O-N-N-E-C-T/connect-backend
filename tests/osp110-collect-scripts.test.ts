import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// OSP-110 (S6-11): prepare-devices.sh and collect-logs.sh run against a fake adb
// (tests/fixtures/osp110/fake-adb.sh) that answers from a fixture tree and records every call.
// T-11.2 ... T-11.6 and the --dry-run part of T-11.7. Real phones are first used in S7 (PROTOCOL.md).
const root = path.resolve(import.meta.dirname, '..');
const COLLECT_DIR = path.join(root, 'tools/o6-analysis/collect');
const PREPARE = path.join(COLLECT_DIR, 'prepare-devices.sh');
const COLLECT = path.join(COLLECT_DIR, 'collect-logs.sh');
const FIXTURES = path.join(root, 'tests/fixtures/osp110');

const PKG = 'com.connect.mobile';
const CLEAR_CMD =
  `run-as ${PKG} sh -c 'rm -f files/broadcast_log.jsonl files/broadcast_log.jsonl.1 files/relay_log.jsonl ` +
  `files/relay_log.jsonl.1 files/synthetic_log.jsonl files/rescuer_logs/observations.csv ` +
  `files/rescuer_logs/observations.csv.prev'`;
const PUSH_CMD = `run-as ${PKG} sh -c 'mkdir -p files && cat > files/experiment_config.json'`;
const LISTED = [
  'broadcast_log.jsonl',
  'broadcast_log.jsonl.1',
  'relay_log.jsonl',
  'relay_log.jsonl.1',
  'synthetic_log.jsonl',
  'rescuer_logs/observations.csv',
  'rescuer_logs/observations.csv.prev',
];
const COLLECTED = [...LISTED, 'experiment_config.json'];
const DECOYS = ['broadcast_log.jsonl.bak', 'relay_log.jsonl.2', 'rescuer_logs/other.csv', 'datastore/session.preferences_pb'];
const CLOCK_CMDS = ['date +%s%3N', 'echo $EPOCHREALTIME', 'date +%s'];
const ROLES4 = 'SAMS1=victim,XIAO1=relay,NO3N1=relay,EPOC1=rescuer';

// Skip where no usable bash exists (e.g. Windows without Git Bash; WSL bash cannot run these paths).
function bashUsable(): boolean {
  const r = spawnSync('bash', ['--version'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return false;
  if (process.platform === 'win32') return /msys|mingw|cygwin/i.test(r.stdout);
  return true;
}
const HAS_BASH = bashUsable();

interface Sample {
  hostBeforeMs: number;
  hostAfterMs: number;
  deviceMs: number;
}
interface Clock {
  method: string;
  resolutionMs: number;
  measuredAt: string;
  samples: Sample[];
}
interface BatteryReading {
  file: string;
  level: number | null;
  usbPowered: boolean | null;
  collectedAt: string;
}
interface Device {
  dir: string;
  role: string;
  serial: string;
  brand: string;
  model: string;
  androidRelease: string;
  sdk: number | null;
  clockOffsetMs: number;
  offsetUncertaintyMs: number;
  clock: Clock;
  clockHistory: Clock[];
  files: { name: string; bytes: number }[];
  missing: string[];
  battery: { start: BatteryReading | null; end: BatteryReading | null };
  notes: string[];
}
interface RunJson {
  v: number;
  runId: string;
  env: string;
  runType: string | null;
  hopMode: string | null;
  package: string;
  tool: string;
  createdAt: string;
  updatedAt: string;
  notes: string[];
  devices: Device[];
}

let tmp = '';
let env: NodeJS.ProcessEnv = {};

function devFile(serial: string, name: string): string {
  return path.join(tmp, 'devices', serial, 'files', name);
}

/** Git Bash accepts C:/x/y but not always C:\\x\\y; a no-op elsewhere. */
const bashPath = (p: string) => p.replace(/\\/g, '/');

function run(script: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> {
  const r = spawnSync('bash', [bashPath(script), ...args], {
    cwd: tmp,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (r.error) throw r.error;
  return r;
}

/** Recorded fake adb calls, each as its argument list. */
function calls(): string[][] {
  const log = path.join(tmp, 'calls.log');
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => l.split('\x1f').slice(0, -1));
}

function callsFor(serial: string): string[][] {
  return calls().filter((c) => c[1] === serial);
}

function readRun(dir = 'run1'): RunJson {
  return JSON.parse(fs.readFileSync(path.join(tmp, dir, 'run.json'), 'utf8')) as RunJson;
}

function getDevice(runJson: RunJson, dir: string): Device {
  const d = runJson.devices.find((x) => x.dir === dir);
  if (!d) throw new Error(`device ${dir} not in run.json`);
  return d;
}

function writeConfig(text = '{"v":1,"relayAcceptHop":[0]}\n'): string {
  fs.writeFileSync(path.join(tmp, 'cfg.json'), text);
  return 'cfg.json';
}

/** Every file under a directory with its bytes (for "nothing changed" checks). */
function snapshot(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.set(path.relative(dir, p), fs.readFileSync(p));
    }
  };
  walk(dir);
  return out;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'osp110-'));
  fs.cpSync(path.join(FIXTURES, 'devices'), path.join(tmp, 'devices'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'bin'));
  const adb = path.join(tmp, 'bin', 'adb');
  fs.copyFileSync(path.join(FIXTURES, 'fake-adb.sh'), adb);
  fs.chmodSync(adb, 0o755);
  // Binary safety: every byte value, CRLF and UTF-8 in a file that must be copied byte for byte.
  const binary = Buffer.concat([
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
    Buffer.from('line one\r\nŞükrü ğüşiöç €\r\n', 'utf8'),
  ]);
  fs.writeFileSync(devFile('SAMS1', 'broadcast_log.jsonl.1'), binary);
  env = {
    ...process.env,
    ADB: bashPath(adb),
    FAKE_ADB_DIR: tmp,
    FAKE_ADB_LOG: path.join(tmp, 'calls.log'),
  };
  delete env.O6_HOST_CLOCK;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(!HAS_BASH)('OSP-110: collect-logs.sh (fake adb)', () => {
  function expectRunJsonContract(r: RunJson, tStart: number, tEnd: number) {
    expect(r.v).toBe(1);
    expect(r.runId).toBe('run1');
    expect(r.env).toBe('lab');
    expect(r.package).toBe(PKG);
    expect(r.tool).toBe('collect-logs.sh (OSP-110)');
    expect(r.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(r.updatedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(r.notes).toEqual([]);
    expect(r.devices.map((d) => [d.dir, d.serial, d.role])).toEqual([
      ['A', 'SAMS1', 'victim'],
      ['B', 'XIAO1', 'relay'],
      ['C', 'NO3N1', 'relay'],
      ['D', 'EPOC1', 'rescuer'],
    ]);
    for (const d of r.devices) {
      expect(typeof d.brand).toBe('string');
      expect(typeof d.model).toBe('string');
      expect(typeof d.androidRelease).toBe('string');
      expect(Number.isInteger(d.sdk)).toBe(true);
      expect(Number.isInteger(d.clockOffsetMs)).toBe(true);
      expect(Number.isInteger(d.offsetUncertaintyMs)).toBe(true);
      expect(d.clock.samples).toHaveLength(5);
      for (const s of d.clock.samples) {
        expect(Number.isInteger(s.hostBeforeMs) && Number.isInteger(s.hostAfterMs)).toBe(true);
        expect(Number.isInteger(s.deviceMs)).toBe(true);
        expect(s.hostBeforeMs).toBeGreaterThanOrEqual(tStart);
        expect(s.hostAfterMs).toBeGreaterThanOrEqual(s.hostBeforeMs);
        expect(s.hostAfterMs).toBeLessThanOrEqual(tEnd);
      }
      // The reported offset is the shortest-round-trip sample's (device - host midpoint); earliest on a tie.
      const best = d.clock.samples.reduce((x, y) => (y.hostAfterMs - y.hostBeforeMs < x.hostAfterMs - x.hostBeforeMs ? y : x));
      expect(d.clockOffsetMs).toBe(Math.round(best.deviceMs - (best.hostBeforeMs + best.hostAfterMs) / 2));
      expect(d.offsetUncertaintyMs).toBe(Math.ceil((best.hostAfterMs - best.hostBeforeMs) / 2) + d.clock.resolutionMs);
      expect(d.clockHistory).toEqual([d.clock]);
      expect(d.battery).toEqual({ start: null, end: null });
      for (const f of d.files) expect(Number.isInteger(f.bytes)).toBe(true);
    }
    const a = getDevice(r, 'A');
    expect(a).toMatchObject({ brand: 'samsung', model: 'SM-A536B', androidRelease: '13', sdk: 33 });
    expect(a.clock.method).toBe('date +%s%3N');
    expect(a.clock.resolutionMs).toBe(1);
    expect(a.clock.samples.every((s) => s.deviceMs === 1_700_000_000_123)).toBe(true);
    expect(a.clockOffsetMs).toBeGreaterThanOrEqual(1_700_000_000_123 - tEnd);
    expect(a.clockOffsetMs).toBeLessThanOrEqual(1_700_000_000_123 - tStart);
    expect(a.offsetUncertaintyMs).toBeGreaterThanOrEqual(1);
    expect(a.offsetUncertaintyMs).toBeLessThanOrEqual(Math.ceil((tEnd - tStart) / 2) + 1);
    expect(a.missing).toEqual([]);
    expect(a.notes).toEqual([]);
  }

  it('T-11.2: writes run.json (contract v1) with metadata and clock offset, copies files byte-identical', () => {
    const tStart = Date.now();
    const r = run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', ROLES4]);
    const tEnd = Date.now();
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const runJson = readRun();
    expectRunJsonContract(runJson, tStart, tEnd);

    const a = getDevice(runJson, 'A');
    expect(a.files.map((f) => f.name)).toEqual(COLLECTED);
    for (const name of COLLECTED) {
      const original = fs.readFileSync(devFile('SAMS1', name));
      const copy = fs.readFileSync(path.join(tmp, 'run1', 'A', name));
      expect(copy.equals(original), name).toBe(true);
      expect(a.files.find((f) => f.name === name)?.bytes).toBe(original.length);
    }
    // Only the listed files are collected, never other app data.
    for (const decoy of DECOYS) expect(fs.existsSync(path.join(tmp, 'run1', 'A', decoy))).toBe(false);
  });

  it('T-11.2: same result when the host clock is read with node (bash 3.2 path)', () => {
    const tStart = Date.now();
    const r = run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', ROLES4], { O6_HOST_CLOCK: 'node' });
    const tEnd = Date.now();
    expect(r.status).toBe(0);
    expectRunJsonContract(readRun(), tStart, tEnd);
  });

  it('T-11.2: strips CR from getprop output (adb shell through a pty)', () => {
    expect(run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'XIAO1=relay']).status).toBe(0);
    expect(getDevice(readRun(), 'A')).toMatchObject({
      brand: 'Xiaomi',
      model: '2201117TG',
      androidRelease: '12',
      sdk: 31,
    });
  });

  it('T-11.3: "date +%s%3N" printing "%3N" falls back; only "date +%s" works -> 1 s resolution', () => {
    expect(run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'NO3N1=relay']).status).toBe(0);
    const d = getDevice(readRun(), 'A');
    expect(d.clock.method).toBe('date +%s');
    expect(d.clock.resolutionMs).toBe(1000);
    expect(d.offsetUncertaintyMs).toBeGreaterThanOrEqual(1000);
    expect(d.clock.samples.every((s) => s.deviceMs === 1_700_000_002_000)).toBe(true);
    // Probe in the documented order, then 5 timed samples with the method that worked.
    const clockCalls = callsFor('NO3N1')
      .filter((c) => c[2] === 'shell' && CLOCK_CMDS.includes(c[3] ?? ''))
      .map((c) => c[3]);
    expect(clockCalls).toEqual([...CLOCK_CMDS, ...Array<string>(5).fill('date +%s')]);
  });

  it('T-11.3: falls back to $EPOCHREALTIME (ms resolution) when %3N is unsupported', () => {
    expect(run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'EPOC1=rescuer']).status).toBe(0);
    const d = getDevice(readRun(), 'A');
    expect(d.clock.method).toBe('echo $EPOCHREALTIME');
    expect(d.clock.resolutionMs).toBe(1);
    expect(d.clock.samples.every((s) => s.deviceMs === 1_700_000_003_789)).toBe(true);
    expect(d.offsetUncertaintyMs).toBeLessThan(1000);
  });

  it('T-11.3: no clock method works -> device noted as failed, others collected, exit 1', () => {
    const r = run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim,BRK1=relay']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('B (BRK1, relay): no device clock method works');
    const runJson = readRun();
    expect(runJson.devices.map((d) => d.serial)).toEqual(['SAMS1']);
    expect(runJson.notes.some((n) => n.includes('BRK1') && n.includes('no device clock method works'))).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'run1', 'B'))).toBe(false);
  });

  it('T-11.4: relay_log.jsonl missing -> collect continues, note in run.json, exit 0', () => {
    // A stale local copy from an earlier collect must not survive.
    fs.mkdirSync(path.join(tmp, 'run1', 'B'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'run1', 'B', 'relay_log.jsonl'), 'stale\n');
    const r = run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim,XIAO1=relay']);
    expect(r.status).toBe(0);
    const b = getDevice(readRun(), 'B');
    expect(b.missing).toEqual(expect.arrayContaining(['relay_log.jsonl', 'relay_log.jsonl.1']));
    expect(b.notes).toContain('relay_log.jsonl not found on device');
    expect(fs.existsSync(path.join(tmp, 'run1', 'B', 'relay_log.jsonl'))).toBe(false);
    for (const name of ['broadcast_log.jsonl', 'synthetic_log.jsonl', 'rescuer_logs/observations.csv']) {
      expect(fs.readFileSync(path.join(tmp, 'run1', 'B', name)).equals(fs.readFileSync(devFile('XIAO1', name)))).toBe(true);
    }
    expect(b.files.map((f) => f.name)).toEqual(['broadcast_log.jsonl', 'synthetic_log.jsonl', 'rescuer_logs/observations.csv']);
    expect(getDevice(readRun(), 'A').files).toHaveLength(COLLECTED.length);
  });

  it('copies through exec-out with stdin closed, never through "adb pull" or "adb shell cat"', () => {
    expect(run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim']).status).toBe(0);
    const all = calls();
    expect(all.filter((c) => c[2] === 'pull')).toEqual([]);
    expect(all.filter((c) => c[2] === 'shell' && /\bcat files\//.test(c[3] ?? ''))).toEqual([]);
    const copies = all.filter((c) => c[2] === 'exec-out').map((c) => c[3]);
    expect(copies).toEqual(COLLECTED.map((f) => `run-as ${PKG} cat files/${f}`));
  });

  it('battery start then end: one run folder, same letters, readings and clock history kept', () => {
    const args = ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=relay,XIAO1=relay', '--run-type', 'R-BAT'];
    expect(run(COLLECT, [...args, '--battery', 'start']).status).toBe(0);
    const first = readRun();
    fs.writeFileSync(
      path.join(tmp, 'devices', 'SAMS1', 'battery.txt'),
      'Current Battery Service state:\n  AC powered: false\n  USB powered: false\n  level: 89\n  scale: 100\n',
    );
    // Order of --roles changed on purpose: the letters come from run.json.
    const endArgs = ['--run', 'run1', '--env', 'lab', '--roles', 'XIAO1=relay,SAMS1=relay', '--battery', 'end'];
    expect(run(COLLECT, endArgs).status).toBe(0);
    const second = readRun();
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.runType).toBe('R-BAT');
    const a = getDevice(second, 'A');
    expect(a.serial).toBe('SAMS1');
    expect(getDevice(second, 'B').serial).toBe('XIAO1');
    expect(a.battery.start).toMatchObject({ file: 'battery_start.txt', level: 92, usbPowered: true });
    expect(a.battery.end).toMatchObject({ file: 'battery_end.txt', level: 89, usbPowered: false });
    expect(a.clockHistory).toHaveLength(2);
    expect(a.clock).toEqual(a.clockHistory[1]);
    for (const f of ['battery_start.txt', 'battery_end.txt']) {
      expect(fs.statSync(path.join(tmp, 'run1', 'A', f)).size).toBeGreaterThan(0);
    }
    expect(fs.readFileSync(path.join(tmp, 'run1', 'A', 'battery_end.txt'), 'utf8')).toContain('level: 89');
  });

  function partFiles(dir: string): string[] {
    return [...snapshot(path.join(tmp, dir)).keys()].filter((f) => f.includes('.part.'));
  }

  it('a copy that fails (adb exit status != 0) is not saved or listed; device failed, exit 1', () => {
    fs.writeFileSync(path.join(tmp, 'devices', 'SAMS1', 'unreadable'), 'relay_log.jsonl\n');
    const r = run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim']);
    expect(r.status).toBe(1);
    const a = getDevice(readRun(), 'A');
    expect(a.files.map((f) => f.name)).not.toContain('relay_log.jsonl');
    expect(a.files).toHaveLength(COLLECTED.length - 1);
    expect(a.notes).toContain('error: relay_log.jsonl: copy failed (adb exit status 1)');
    expect(fs.existsSync(path.join(tmp, 'run1', 'A', 'relay_log.jsonl'))).toBe(false);
    expect(partFiles('run1')).toEqual([]);
  });

  it('log rotated between the copies (rotated copy starts with the copied current file) -> error, exit 1', () => {
    const current = '{"seq":1}\n{"seq":2}\n';
    fs.writeFileSync(devFile('SAMS1', 'broadcast_log.jsonl'), current);
    fs.writeFileSync(devFile('SAMS1', 'broadcast_log.jsonl.1'), `${current}{"seq":3}\n`);
    const r = run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim']);
    expect(r.status).toBe(1);
    expect(getDevice(readRun(), 'A').notes).toContain(
      'error: broadcast_log.jsonl.1 holds the copied broadcast_log.jsonl (log rotated during copy; stop logging in the app and collect again)',
    );
  });

  it('dumpsys battery with exit 0 but no level line -> not saved, error, exit 1', () => {
    fs.writeFileSync(path.join(tmp, 'devices', 'SAMS1', 'battery.txt'), "Can't find service: battery\n");
    const r = run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim', '--battery', 'start']);
    expect(r.status).toBe(1);
    const a = getDevice(readRun(), 'A');
    expect(a.notes).toContain('error: dumpsys battery failed (no battery level read)');
    expect(a.battery.start).toBeNull();
    expect(fs.existsSync(path.join(tmp, 'run1', 'A', 'battery_start.txt'))).toBe(false);
    expect(partFiles('run1')).toEqual([]);
  });

  it('a run folder locked by another collect -> exit 1, run.json untouched; lock removed after a run', () => {
    const args = ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim'];
    expect(run(COLLECT, args).status).toBe(0);
    expect(fs.existsSync(path.join(tmp, 'run1', '.collect.lock'))).toBe(false);
    const before = fs.readFileSync(path.join(tmp, 'run1', 'run.json'));
    fs.mkdirSync(path.join(tmp, 'run1', '.collect.lock'));
    const r = run(COLLECT, args);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('another collect-logs.sh is running');
    expect(fs.readFileSync(path.join(tmp, 'run1', 'run.json')).equals(before)).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'run1', '.collect.lock'))).toBe(true);
  });

  it('the lock is taken before run.json is checked: a locked new folder -> exit 1, no adb call, no run.json', () => {
    fs.mkdirSync(path.join(tmp, 'run1', '.collect.lock'), { recursive: true });
    const r = run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('another collect-logs.sh is running');
    expect(calls()).toEqual([]);
    expect(fs.existsSync(path.join(tmp, 'run1', 'run.json'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'run1', '.collect.lock'))).toBe(true);
  });

  it('second collect keeps the earlier copy when a file is now missing or comes back truncated', () => {
    const args = ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim'];
    expect(run(COLLECT, [...args, '--battery', 'start']).status).toBe(0);
    const synthetic = fs.readFileSync(devFile('SAMS1', 'synthetic_log.jsonl'));
    const broadcast = fs.readFileSync(devFile('SAMS1', 'broadcast_log.jsonl'));
    fs.rmSync(devFile('SAMS1', 'synthetic_log.jsonl'));
    fs.writeFileSync(path.join(tmp, 'devices', 'SAMS1', 'truncate'), 'broadcast_log.jsonl\n');
    const r = run(COLLECT, [...args, '--battery', 'end']);
    expect(r.status).toBe(1); // the truncated copy is still an error
    const a = getDevice(readRun(), 'A');
    expect(fs.readFileSync(path.join(tmp, 'run1', 'A', 'synthetic_log.jsonl')).equals(synthetic)).toBe(true);
    expect(fs.readFileSync(path.join(tmp, 'run1', 'A', 'broadcast_log.jsonl')).equals(broadcast)).toBe(true);
    expect(a.files.find((f) => f.name === 'synthetic_log.jsonl')?.bytes).toBe(synthetic.length);
    expect(a.files.find((f) => f.name === 'broadcast_log.jsonl')?.bytes).toBe(broadcast.length);
    expect(a.missing).not.toContain('synthetic_log.jsonl');
    expect(a.notes).toContain('kept copy from earlier collection: synthetic_log.jsonl (missing on device now)');
    expect(a.notes).toContain('kept copy from earlier collection: broadcast_log.jsonl (truncated copy now)');
    expect(a.notes.some((n) => n.startsWith('error: broadcast_log.jsonl: truncated copy'))).toBe(true);
    expect(partFiles('run1')).toEqual([]);
  });

  it('device notes of earlier collections are kept (battery start and end)', () => {
    const args = ['--run', 'run1', '--env', 'lab', '--roles', 'XIAO1=relay'];
    expect(run(COLLECT, [...args, '--battery', 'start']).status).toBe(0);
    fs.writeFileSync(devFile('XIAO1', 'relay_log.jsonl'), '{"v":1}\n');
    fs.writeFileSync(path.join(tmp, 'devices', 'XIAO1', 'battery.txt'), 'Current Battery Service state:\n  scale: 100\n');
    // No "level:" line: the reading is an error now (exit 1), not only a note.
    expect(run(COLLECT, [...args, '--battery', 'end']).status).toBe(1);
    const a = getDevice(readRun(), 'A');
    expect(a.notes).toContain('relay_log.jsonl not found on device');
    expect(a.notes).toContain('error: dumpsys battery failed (no battery level read)');
    expect(a.battery.end).toBeNull();
    const history = a.clockHistory as (Clock & { notes: string[] })[];
    expect(history[0]?.notes).toContain('relay_log.jsonl not found on device');
    expect(history[1]?.notes).not.toContain('relay_log.jsonl not found on device');
    expect(history[1]?.notes).toContain('error: dumpsys battery failed (no battery level read)');
  });

  it('refuses to mix runs: other env, changed role, broken run.json -> exit 2, run.json unchanged', () => {
    expect(run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim']).status).toBe(0);
    const file = path.join(tmp, 'run1', 'run.json');
    const before = fs.readFileSync(file);
    const otherEnv = run(COLLECT, ['--run', 'run1', '--env', 'basement', '--roles', 'SAMS1=victim']);
    expect(otherEnv.status).toBe(2);
    expect(otherEnv.stderr).toContain('is for env "lab"');
    const otherRole = run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=relay']);
    expect(otherRole.status).toBe(2);
    expect(otherRole.stderr).toContain('roles cannot change');
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    fs.writeFileSync(file, '{ not json');
    expect(run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim']).status).toBe(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('{ not json');
  });

  it('release build, missing app or offline phone -> noted, other devices collected, exit 1', () => {
    const r = run(COLLECT, [
      '--run',
      'run1',
      '--env',
      'lab',
      '--roles',
      'SAMS1=victim,REL1=relay,NOAPP1=relay,OFF1=rescuer',
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('B (REL1, relay): release build -- use debug build');
    expect(r.stderr).toContain('C (NOAPP1, relay): app not installed');
    expect(r.stderr).toContain('D (OFF1, rescuer): not connected');
    const runJson = readRun();
    expect(runJson.devices.map((d) => d.serial)).toEqual(['SAMS1']);
    expect(runJson.notes).toHaveLength(3);
    expect(getDevice(runJson, 'A').files).toHaveLength(COLLECTED.length);
    // Nothing is read from a phone that failed the run-as check.
    expect(callsFor('REL1').map((c) => c[2])).toEqual(['get-state', 'shell']);
  });

  it('notes Android < 10 (NFR-COMP-01)', () => {
    expect(run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'OLD1=relay']).status).toBe(0);
    expect(getDevice(readRun(), 'A').notes).toContain('Android < 10 (sdk 28); outside NFR-COMP-01');
  });

  it.each([
    [['--env', 'lab', '--roles', 'SAMS1=victim']],
    [['--run', 'run1', '--roles', 'SAMS1=victim']],
    [['--run', 'run1', '--env', 'lab']],
    [['--run', 'run1', '--env', 'garden', '--roles', 'SAMS1=victim']],
    [['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=medic']],
    [['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1']],
    [['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim,SAMS1=relay']],
    [['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim,,XIAO1=relay']],
    [['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim,']],
    [['--run', 'run1', '--env', 'lab', '--roles', 'bad/serial=victim']],
    [['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim', '--battery', 'middle']],
    [['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim', '--run-type', 'R-FOO']],
    [['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim', '--hop-mode', 'magic']],
    [['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim', '--verbose']],
    [['--run', 'run1', '--env', 'lab', '--roles']],
  ])('usage error %j -> exit 2, no adb call, nothing written', (args) => {
    const r = run(COLLECT, args);
    expect(r.status).toBe(2);
    expect(calls()).toEqual([]);
    expect(fs.existsSync(path.join(tmp, 'run1'))).toBe(false);
  });

  it('accepts --opt=value and trims spaces in --roles', () => {
    const r = run(COLLECT, ['--run=run1', '--env=lab', '--roles=SAMS1=victim, XIAO1=relay']);
    expect(r.status).toBe(0);
    expect(readRun().devices.map((d) => d.serial)).toEqual(['SAMS1', 'XIAO1']);
  });

  it('adb missing -> exit 1 with a hint', () => {
    const r = run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim'], {
      ADB: path.join(tmp, 'no-such-adb'),
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('adb not found');
  });
});

describe.skipIf(!HAS_BASH)('OSP-110: prepare-devices.sh (fake adb)', () => {
  it('pushes the config (read back), deletes only the listed logs (plus rotated files)', () => {
    const cfg = writeConfig();
    const decoysBefore = DECOYS.map((f) => fs.readFileSync(devFile('SAMS1', f)));
    const r = run(PREPARE, ['--config', cfg, '--serials', 'SAMS1,XIAO1']);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('SAMS1: config pushed');
    expect(r.stdout).toContain('XIAO1: config pushed');
    // The config goes through exec-in (stdin EOF always reaches the device), never through "adb shell".
    expect(calls().filter((c) => c[3] === PUSH_CMD)).toEqual([
      ['-s', 'SAMS1', 'exec-in', PUSH_CMD],
      ['-s', 'XIAO1', 'exec-in', PUSH_CMD],
    ]);
    for (const serial of ['SAMS1', 'XIAO1']) {
      expect(fs.readFileSync(devFile(serial, 'experiment_config.json')).equals(fs.readFileSync(path.join(tmp, cfg)))).toBe(
        true,
      );
      for (const f of LISTED) expect(fs.existsSync(devFile(serial, f)), `${serial} ${f}`).toBe(false);
    }
    DECOYS.forEach((f, i) => expect(fs.readFileSync(devFile('SAMS1', f)).equals(decoysBefore[i] ?? Buffer.alloc(0))).toBe(true));
  });

  it('T-11.6: the only delete command is the fixed list, once per device (dry-run and real run)', () => {
    const cfg = writeConfig();
    const dry = run(PREPARE, ['--config', cfg, '--serials', 'SAMS1,XIAO1', '--dry-run']);
    expect(dry.status).toBe(0);
    expect(calls()).toEqual([]);
    const rmLines = dry.stdout.split('\n').filter((l) => !l.startsWith('#') && /\brm\b|delete|pm clear/.test(l));
    expect(rmLines).toEqual([`adb -s SAMS1 shell "${CLEAR_CMD}"`, `adb -s XIAO1 shell "${CLEAR_CMD}"`]);

    expect(run(PREPARE, ['--config', cfg, '--serials', 'SAMS1,XIAO1']).status).toBe(0);
    const destructive = calls().filter((c) => c.some((a) => /\brm\b|delete|pm clear|uninstall/.test(a)));
    expect(destructive).toEqual([
      ['-s', 'SAMS1', 'shell', CLEAR_CMD],
      ['-s', 'XIAO1', 'shell', CLEAR_CMD],
    ]);
  });

  it('T-11.5: release build -> exit 3 with message, no push and no delete', () => {
    const cfg = writeConfig();
    const r = run(PREPARE, ['--config', cfg, '--serials', 'REL1']);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('REL1: release build -- use debug build');
    expect(r.stdout).toContain('No device was changed');
    expect(calls()).toEqual([
      ['-s', 'REL1', 'get-state'],
      ['-s', 'REL1', 'shell', `run-as ${PKG} true`],
    ]);
  });

  it('T-11.5: one release build among debug builds -> no device is changed at all', () => {
    const cfg = writeConfig();
    const before = snapshot(path.join(tmp, 'devices'));
    const r = run(PREPARE, ['--config', cfg, '--serials', 'SAMS1,REL1']);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('REL1: release build -- use debug build');
    expect(r.stdout).not.toContain('SAMS1: config pushed');
    expect(calls().filter((c) => c[3] === PUSH_CMD || c[3] === CLEAR_CMD || c[2] === 'exec-out')).toEqual([]);
    expect(snapshot(path.join(tmp, 'devices'))).toEqual(before);
  });

  it('failure while changing phones -> exit 1, says which phones are prepared and which are not', () => {
    const cfg = writeConfig();
    fs.writeFileSync(path.join(tmp, 'devices', 'XIAO1', 'unreadable'), 'experiment_config.json\n');
    const r = run(PREPARE, ['--config', cfg, '--serials', 'SAMS1,XIAO1,NO3N1']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('SAMS1: config pushed');
    expect(r.stderr).toContain('error: XIAO1: config push failed (read-back does not match');
    expect(r.stderr).toContain('prepared: SAMS1; not prepared: XIAO1,NO3N1 (XIAO1 may be half done)');
    expect(r.stderr).toContain('run the same command again for all phones');
    expect(calls().filter((c) => c[1] === 'NO3N1' && (c[3] === PUSH_CMD || c[3] === CLEAR_CMD))).toEqual([]);
  });

  it('app not installed or phone offline -> exit 1, no device changed', () => {
    const cfg = writeConfig();
    const before = snapshot(path.join(tmp, 'devices'));
    const noApp = run(PREPARE, ['--config', cfg, '--serials', 'SAMS1,NOAPP1']);
    expect(noApp.status).toBe(1);
    expect(noApp.stderr).toContain('NOAPP1: app not installed (com.connect.mobile); no device was changed');
    const offline = run(PREPARE, ['--config', cfg, '--serials', 'SAMS1,OFF1']);
    expect(offline.status).toBe(1);
    expect(offline.stderr).toContain('OFF1: not connected');
    expect(calls().filter((c) => c[3] === PUSH_CMD || c[3] === CLEAR_CMD)).toEqual([]);
    expect(snapshot(path.join(tmp, 'devices'))).toEqual(before);
  });

  it.each([
    ['{"relayAcceptHop":[0]}', '"v":1'],
    ['{"v":2}', '"v":1'],
    ['not json', 'not valid JSON'],
    ['[1,2]', 'JSON object'],
    ['{"v":1,"relayAcceptHop":[9]}', 'relayAcceptHop'],
    ['{"v":1,"synthetic":{"ratePerMin":0}}', 'synthetic.ratePerMin'],
    // The remaining cases mirror connect-mobile ExperimentConfigParser / RelayConfig rules.
    ['{"v":1,"synthetic":{"ratePerMin":"6"}}', 'synthetic.ratePerMin must be an integer'],
    // JSON.parse turns these into integers; the app's intOrNull does not.
    ['{"v":1,"relayConfig":{"hopLimit":3.0}}', 'number 3.0 must be written as a plain integer'],
    ['{"v":1,"synthetic":{"ratePerMin":1e1}}', 'number 1e1 must be written as a plain integer'],
    ['{"v":1.0}', 'number 1.0 must be written as a plain integer'],
    ['{"v":1,"relayAcceptHop":[0,1E0]}', 'number 1E0 must be written as a plain integer'],
    ['{"v":1,"synthetic":{"ttl":16}}', 'synthetic.ttl must be 0..15'],
    ['{"v":1,"synthetic":{"hop":6}}', 'synthetic.hop must be 0..5'],
    ['{"v":1,"synthetic":{"ttl":0}}', 'ttl and synthetic.hop cannot both be 0'],
    ['{"v":1,"synthetic":{"ratePerMin":60,"sessions":2}}', 'too fast for 2 sessions'],
    ['{"v":1,"synthetic":{"bodies":[]}}', 'bodies must have 1..8 entries'],
    ['{"v":1,"synthetic":{"bodies":[{"headcount":0}]}}', 'bodies[0].headcount must be 1..255'],
    ['{"v":1,"synthetic":{"bodies":[{"battery":101}]}}', 'bodies[0].battery must be 0..100'],
    ['{"v":1,"synthetic":{"bodies":[{"healthAll":"yes"}]}}', 'healthAll must be true or false'],
    ['{"v":1,"relayConfig":{"scanMode":"FAST"}}', 'scanMode must be one of'],
    ['{"v":1,"relayConfig":{"hopLimit":2}}', 'hopLimit must be 3..5'],
    ['{"v":1,"relayConfig":{"retransmissions":6}}', 'retransmissions must be 1..5'],
    ['{"v":1,"relayConfig":{"txWindowMs":400}}', 'txWindowMs must be 500..5000'],
    ['{"v":1,"relayConfig":{"jitterMinMs":1500}}', 'must not exceed jitterMaxMs'],
    ['{"v":1,"relayConfig":{"jitterMaxMs":6000}}', 'jitterMaxMs must be at most 5000'],
  ])('config %s is rejected (exit 2, no adb call)', (text, message) => {
    const cfg = writeConfig(text);
    const r = run(PREPARE, ['--config', cfg, '--serials', 'SAMS1']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(message);
    expect(calls()).toEqual([]);
  });

  it.each([
    '{"v":1,"synthetic":{"ratePerMin":30,"sessions":2,"ttl":0,"hop":1,"bodies":[{"headcount":3,"healthAll":true,"battery":0}]}}',
    '{"v":1,"relayConfig":{"hopLimit":3,"retransmissions":5,"txWindowMs":500,"jitterMinMs":0,"jitterMaxMs":5000,"scanMode":"LOW_LATENCY"}}',
    // Decimal-looking text inside strings (keys or values) is not a number literal.
    '{"v":1,"note 3.0":"1e1 \\" 2.5","relayAcceptHop":[0]}',
  ])('valid config at the rule boundaries is accepted: %s', (text) => {
    const cfg = writeConfig(text);
    const r = run(PREPARE, ['--config', cfg, '--serials', 'SAMS1', '--dry-run']);
    expect(r.status).toBe(0);
  });

  it('unknown config keys only warn', () => {
    const cfg = writeConfig('{"v":1,"extra":true}');
    const r = run(PREPARE, ['--config', cfg, '--serials', 'SAMS1']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('unknown key "extra"');
  });

  it.each([
    [['--serials', 'SAMS1']],
    [['--config', 'cfg.json']],
    [['--config', 'missing.json', '--serials', 'SAMS1']],
    [['--config', 'cfg.json', '--serials', 'SAMS1,SAMS1']],
    [['--config', 'cfg.json', '--serials', 'SAMS1,,XIAO1']],
    [['--config', 'cfg.json', '--serials', '/sdcard']],
    [['--config', 'cfg.json', '--serials', 'SAMS1', '--force']],
  ])('usage error %j -> exit 2, no adb call', (args) => {
    writeConfig();
    expect(run(PREPARE, args).status).toBe(2);
    expect(calls()).toEqual([]);
  });
});

describe.skipIf(!HAS_BASH)('OSP-110: --dry-run (T-11.7 support)', () => {
  const PREPARE_EXPECTED = [
    '# prepare-devices.sh dry run: no adb calls, no changes',
    '# 1. check every device before any change',
    'adb -s SAMS1 get-state',
    `adb -s SAMS1 shell 'run-as ${PKG} true'`,
    'adb -s XIAO1 get-state',
    `adb -s XIAO1 shell 'run-as ${PKG} true'`,
    '# 2. per device: push config, read it back (compared with cfg.json), delete the logs',
    `adb -s SAMS1 exec-in "${PUSH_CMD}" < cfg.json`,
    `adb -s SAMS1 exec-out 'run-as ${PKG} cat files/experiment_config.json'`,
    `adb -s SAMS1 shell "${CLEAR_CMD}"`,
    `adb -s XIAO1 exec-in "${PUSH_CMD}" < cfg.json`,
    `adb -s XIAO1 exec-out 'run-as ${PKG} cat files/experiment_config.json'`,
    `adb -s XIAO1 shell "${CLEAR_CMD}"`,
    '',
  ].join('\n');

  function collectExpected(): string {
    const lines = ['# collect-logs.sh dry run: no adb calls, nothing written', '# run folder: run1  env: lab  battery: start'];
    for (const [dir, role, s] of [
      ['A', 'victim', 'SAMS1'],
      ['B', 'relay', 'XIAO1'],
    ] as const) {
      lines.push(`# device ${dir} role=${role} serial=${s}`, `adb -s ${s} get-state`, `adb -s ${s} shell 'run-as ${PKG} true'`);
      for (const p of ['ro.product.brand', 'ro.product.model', 'ro.build.version.release', 'ro.build.version.sdk']) {
        lines.push(`adb -s ${s} shell 'getprop ${p}'`);
      }
      lines.push('# device clock: first method that works, then 5 timed samples with it');
      for (const c of CLOCK_CMDS) lines.push(`adb -s ${s} shell '${c}'`);
      for (const f of COLLECTED) {
        lines.push(
          `adb -s ${s} shell "run-as ${PKG} sh -c 'if [ -f files/${f} ]; then wc -c < files/${f}; else echo MISSING; fi'"`,
          `adb -s ${s} exec-out 'run-as ${PKG} cat files/${f}' > run1/${dir}/${f}`,
        );
      }
      lines.push(`adb -s ${s} shell 'dumpsys battery' > run1/${dir}/battery_start.txt`);
    }
    lines.push('# write run1/run.json', '');
    return lines.join('\n');
  }

  const COLLECT_ARGS = ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim,XIAO1=relay', '--battery', 'start', '--dry-run'];

  it('prepare-devices.sh --dry-run prints the exact command list, needs no adb and no node', () => {
    writeConfig();
    const args = ['--config', 'cfg.json', '--serials', 'SAMS1,XIAO1', '--dry-run'];
    const first = run(PREPARE, args, { ADB: '/nonexistent/adb' });
    const second = run(PREPARE, args, { ADB: '/nonexistent/adb', NODE: '/nonexistent/node' });
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(first.stdout).toBe(PREPARE_EXPECTED);
    expect(second.stdout).toBe(first.stdout);
    expect(first.stdout).not.toContain(tmp);
    expect(calls()).toEqual([]);
  });

  it('collect-logs.sh --dry-run prints the exact command list and writes nothing', () => {
    const first = run(COLLECT, COLLECT_ARGS, { ADB: '/nonexistent/adb' });
    const second = run(COLLECT, COLLECT_ARGS, { ADB: '/nonexistent/adb', NODE: '/nonexistent/node' });
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(first.stdout).toBe(collectExpected());
    expect(second.stdout).toBe(first.stdout);
    expect(first.stdout).not.toContain(tmp);
    expect(calls()).toEqual([]);
    expect(fs.existsSync(path.join(tmp, 'run1'))).toBe(false);
  });

  it('a real run issues the dry-run commands in the same order (clock samples aside)', () => {
    const dryShell = run(COLLECT, COLLECT_ARGS)
      .stdout.split('\n')
      .filter((l) => l.startsWith('adb '));
    expect(run(COLLECT, COLLECT_ARGS.filter((a) => a !== '--dry-run')).status).toBe(0);
    // Fake adb probe: SAMS1 and XIAO1 answer "date +%s%3N" at once, so the other two methods are not called.
    const printed = calls()
      .filter((c, i, all) => !(c[3] === 'date +%s%3N' && all[i - 1]?.[3] === 'date +%s%3N'))
      .map((c) => ['adb', ...c].join(' '));
    const expected = dryShell
      .map((l) => l.replace(/ > \S+$/, '').replace(/'([^']*)'$/, '$1').replace(/"(.*)"$/, '$1'))
      .filter((l) => !/ (echo \$EPOCHREALTIME|date \+%s)$/.test(l))
      // A file that is not on the phone is only size-queried (MISSING), not copied.
      .filter((l) => {
        const m = / -s (\S+) exec-out run-as \S+ cat files\/(\S+)$/.exec(l);
        return !m || fs.existsSync(devFile(m[1] ?? '', m[2] ?? ''));
      });
    expect(printed).toEqual(expected);
  });

  it('every device command is MSYS-safe (Git Bash path conversion leaves it alone)', () => {
    writeConfig();
    expect(run(PREPARE, ['--config', 'cfg.json', '--serials', 'SAMS1']).status).toBe(0);
    expect(run(COLLECT, ['--run', 'run1', '--env', 'lab', '--roles', 'SAMS1=victim,NO3N1=relay', '--battery', 'start']).status).toBe(
      0,
    );
    const deviceArgs = calls().flatMap((c) => c.slice(3));
    expect(deviceArgs.length).toBeGreaterThan(20);
    for (const a of deviceArgs) {
      expect(a.startsWith('/'), a).toBe(false);
      expect(/ \/|=\/|:\/|\/dev\/null/.test(a), a).toBe(false);
    }
  });
});

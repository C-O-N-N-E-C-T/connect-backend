// Command line entry: argument parsing, exit codes and console summary.

import path from 'node:path';
import { analyze } from './analyze.ts';
import { ISO_WITH_ZONE } from './ids.ts';
import { writeOutputs } from './report.ts';
import { RunJsonError } from './run-json.ts';

export const USAGE = 'usage: node tools/o6-analysis/src/cli.ts <runDir> [--out <dir>] [--start <ms|ISO>] [--end <ms|ISO>] [--strict]';

export interface Io {
  out(s: string): void;
  err(s: string): void;
}

class UsageError extends Error {}

const defaultIo: Io = {
  out: (s) => process.stdout.write(s + '\n'),
  err: (s) => process.stderr.write(s + '\n'),
};

/** Smallest accepted epoch ms (2001-09-09): smaller integers are seconds or typos, not ms. */
export const MIN_EPOCH_MS = 1_000_000_000_000;

/** Host time in ms: an integer >= MIN_EPOCH_MS or an ISO 8601 timestamp with a zone (Z or +hh:mm). */
export function parseTime(flag: string, v: string): number {
  const ms = /^\d+$/.test(v) ? Number(v) : ISO_WITH_ZONE.test(v) ? Date.parse(v) : NaN;
  if (Number.isNaN(ms)) throw new UsageError(`${flag}: "${v}" is not epoch milliseconds or an ISO 8601 time with a zone (Z or +hh:mm)`);
  if (/^\d+$/.test(v) && ms < MIN_EPOCH_MS) throw new UsageError(`${flag}: "${v}" is too small for epoch milliseconds (seconds given?)`);
  return ms;
}

interface Args {
  runDir: string;
  outDir: string;
  startMs?: number;
  endMs?: number;
  strict: boolean;
}

function parseArgs(argv: string[]): Args | 'help' {
  let runDir: string | undefined;
  let outDir: string | undefined;
  let startMs: number | undefined;
  let endMs: number | undefined;
  let strict = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') return 'help';
    if (a === '--strict') {
      strict = true;
      continue;
    }
    if (a === '--out' || a === '--start' || a === '--end') {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      if (a === '--out') outDir = v;
      else if (a === '--start') startMs = parseTime(a, v);
      else endMs = parseTime(a, v);
    } else if (a.startsWith('-')) {
      throw new UsageError(`unknown option ${a}`);
    } else if (runDir === undefined) {
      runDir = a;
    } else {
      throw new UsageError(`unexpected argument ${a}`);
    }
  }
  if (runDir === undefined) throw new UsageError('missing <runDir>');
  if (startMs !== undefined && endMs !== undefined && endMs <= startMs) throw new UsageError('--end must be after --start');
  return { runDir, outDir: outDir ?? path.join(runDir, 'analysis'), startMs, endMs, strict };
}

export const EXIT_FAIL = 3;

/**
 * Returns the exit code: 0 success, 2 usage error or invalid run.json, 1 unexpected error;
 * with --strict, 3 if any result is FAIL (outputs are still written).
 */
export function main(argv: string[], io: Io = defaultIo): number {
  try {
    const args = parseArgs(argv);
    if (args === 'help') {
      io.out(USAGE);
      return 0;
    }
    const opts: { startMs?: number; endMs?: number } = {};
    if (args.startMs !== undefined) opts.startMs = args.startMs;
    if (args.endMs !== undefined) opts.endMs = args.endMs;
    const a = analyze(args.runDir, opts);
    const written = writeOutputs(args.outDir, a);
    for (const r of a.rows) io.out(`${r.ac.padEnd(7)} ${(r.lowConfidence ? `${r.status} (low confidence)` : r.status).padEnd(26)} ${r.value}`);
    io.out(`${a.problems.length} parse problem(s); wrote ${written.length} files to ${args.outDir}`);
    return args.strict && a.rows.some((r) => r.status === 'FAIL') ? EXIT_FAIL : 0;
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`error: ${e.message}\n${USAGE}`);
      return 2;
    }
    if (e instanceof RunJsonError) {
      io.err(`error: invalid run.json: ${e.message}`);
      return 2;
    }
    io.err(`error: unexpected failure: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return 1;
  }
}

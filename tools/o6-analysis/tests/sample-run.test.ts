import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { OUTPUT_FILES } from '../src/report.ts';

const toolDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(toolDir, '../..');
const CMD = 'node tools/o6-analysis/src/cli.ts tools/o6-analysis/fixtures/sample-run --out';

describe('T-10.16: README command on fixtures/sample-run', () => {
  it('writes the documented files; metrics.md matches the snapshot and the README example', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'o6-sample-'));
    const r = spawnSync(process.execPath, ['tools/o6-analysis/src/cli.ts', 'tools/o6-analysis/fixtures/sample-run', '--out', out], { cwd: repoRoot, encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(fs.readdirSync(out).sort()).toEqual([...OUTPUT_FILES].sort());

    const readme = fs.readFileSync(path.join(toolDir, 'README.md'), 'utf8');
    expect(readme).toContain(CMD);
    for (const f of OUTPUT_FILES) expect(readme).toContain(f);

    const md = fs.readFileSync(path.join(out, 'metrics.md'), 'utf8');
    await expect(md).toMatchFileSnapshot('__snapshots__/sample-run.metrics.md');
    expect(readme.replace(/\r/g, '')).toContain(md.trimEnd());
  });
});

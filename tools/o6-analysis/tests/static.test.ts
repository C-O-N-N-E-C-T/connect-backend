import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const toolDir = path.resolve(import.meta.dirname, '..');
const repoRoot = path.resolve(toolDir, '../..');
const srcFiles = fs.readdirSync(path.join(toolDir, 'src')).filter((f) => f.endsWith('.ts'));

describe('T-10.14: offline tool, backend untouched', () => {
  it('src imports only node:fs, node:path, node:readline and local .ts modules', () => {
    expect(srcFiles.length).toBeGreaterThan(5);
    const seen = new Set<string>();
    for (const f of srcFiles) {
      const text = fs.readFileSync(path.join(toolDir, 'src', f), 'utf8');
      const specs = [...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/g), ...text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      for (const s of specs) seen.add(s);
      for (const s of specs) expect(s, `${f}: ${s}`).toMatch(/^(node:(fs|path|readline)|\.\/[\w-]+\.ts)$/);
      expect(text, f).not.toMatch(/\bfetch\s*\(|supabase|node:https?\b|\brequire\s*\(|XMLHttpRequest|WebSocket/i);
    }
    expect(seen).toContain('node:fs');
    expect(seen).toContain('./types.ts');
  });

  it('backend configs do not reach tools/; scripts present; no new dependencies', () => {
    for (const f of ['vitest.config.ts', 'tsconfig.json', 'tsconfig.build.json']) {
      expect(fs.readFileSync(path.join(repoRoot, f), 'utf8'), f).not.toContain('tools');
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['o6:analyze']).toBe('node tools/o6-analysis/src/cli.ts');
    expect(pkg.scripts['test:o6']).toContain('vitest run --config tools/o6-analysis/vitest.config.ts');
    expect(pkg.scripts.test).toBe('vitest run');
  });
});

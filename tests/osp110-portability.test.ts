import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// OSP-110 (S6-11, AC-S6-11.4): static portability checks of the collection scripts, so that they keep
// working on macOS /bin/bash 3.2, bash 5 on Linux and Git Bash on Windows. The behaviour itself is
// tested in osp110-collect-scripts.test.ts; the Windows run is manual (T-11.7).
const root = path.resolve(import.meta.dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

const ENTRY_SCRIPTS = ['tools/o6-analysis/collect/prepare-devices.sh', 'tools/o6-analysis/collect/collect-logs.sh'];
const BASH_FILES = [...ENTRY_SCRIPTS, 'tools/o6-analysis/collect/lib/common.sh', 'tests/fixtures/osp110/fake-adb.sh'];
const ALL_FILES = [...BASH_FILES, 'tools/o6-analysis/collect/lib/run-json.mjs'];
const SCRIPT_FILES = BASH_FILES.slice(0, 3);

/** Code without comment lines (the header comments name the forbidden constructs on purpose). */
function code(file: string): string {
  return read(file)
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
}

const HAS_BASH = !spawnSync('bash', ['--version']).error;

describe('OSP-110: collection scripts portability', () => {
  it.skipIf(!HAS_BASH).each(BASH_FILES)('%s parses (bash -n)', (file) => {
    const r = spawnSync('bash', ['-n', path.join(root, file)], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it.each(ALL_FILES)('%s has LF line endings only', (file) => {
    expect(read(file)).not.toContain('\r');
  });

  it.each([...ENTRY_SCRIPTS, 'tests/fixtures/osp110/fake-adb.sh'])('%s starts with #!/usr/bin/env bash', (file) => {
    expect(read(file).split('\n')[0]).toBe('#!/usr/bin/env bash');
  });

  it.skipIf(process.platform === 'win32').each([...ENTRY_SCRIPTS, 'tests/fixtures/osp110/fake-adb.sh'])(
    '%s is executable on disk',
    (file) => {
      expect(fs.statSync(path.join(root, file)).mode & 0o111).not.toBe(0);
    },
  );

  const FORBIDDEN: [string, RegExp][] = [
    ['associative arrays (bash 4)', /declare\s+-A|local\s+-A/],
    ['mapfile / readarray (bash 4)', /\b(mapfile|readarray)\b/],
    ['namerefs (bash 4.3)', /\b(local|declare)\s+-n\b/],
    ['case modification (bash 4)', /\$\{[A-Za-z_][A-Za-z0-9_]*(,,|\^\^)/],
    ['[[ -v ]] (bash 4.2)', /\[\[\s+-v\b/],
    ['|& and &>> (bash 4)', /\|&|&>>/],
    ['coproc (bash 4)', /\bcoproc\b/],
    ['printf %q (output differs between bash versions)', /printf\s+['"]?%q/],
    ['echo -e (not portable)', /\becho\s+-e\b/],
    ['sed -i (GNU / BSD differ)', /\bsed\s+-i\b/],
    ['grep -P (GNU only)', /\bgrep\s+(-[A-Za-z]*P|--perl)/],
    ['readlink -f / realpath (not on macOS 12-)', /readlink\s+-f|\brealpath\b/],
    ['stat (GNU / BSD flags differ)', /\bstat\s+-[cf]\b/],
    ['timeout (GNU coreutils)', /(^|[\s;|&(])timeout\s/m],
    ['mktemp (flags differ)', /\bmktemp\b/],
    ['host date with %N / %3N (GNU only)', /\$\(\s*date\b|`date\b|^\s*date\b/m],
  ];

  it.each(SCRIPT_FILES)('%s uses no bash 4+ or GNU-only constructs', (file) => {
    const text = code(file);
    for (const [what, re] of FORBIDDEN) expect(re.test(text), `${file}: ${what}`).toBe(false);
  });

  it('device clock commands appear only as quoted device strings', () => {
    const text = code('tools/o6-analysis/collect/collect-logs.sh');
    const all = text.match(/date \+%s/g) ?? [];
    const quoted = text.match(/'date \+%s(%3N)?'/g) ?? [];
    expect(all.length).toBeGreaterThan(0);
    expect(quoted.length).toBe(all.length);
    expect(text).toContain("'echo $EPOCHREALTIME'");
  });

  it('run-as device commands use relative paths and no /dev/null (MSYS path conversion)', () => {
    for (const file of SCRIPT_FILES) {
      const strings = code(file).match(/"run-as [^"]*"/g) ?? [];
      for (const s of strings) expect(/ \/|=\/|:\/|\/dev\/null/.test(s), `${file}: ${s}`).toBe(false);
    }
    const logFiles = /^LOG_FILES="([^"]+)"/m.exec(read('tools/o6-analysis/collect/lib/common.sh'))?.[1] ?? '';
    expect(logFiles.split(' ').every((f) => f.startsWith('files/'))).toBe(true);
  });

  it('empty arrays are always expanded safely for bash 3.2 + set -u', () => {
    for (const file of SCRIPT_FILES) {
      // "${a[@]}" alone fails on an empty array in bash 3.2 with set -u; only arrays that are never empty may use it.
      const unsafe = (code(file).match(/(?<!\+)"\$\{([A-Z_]+)\[@\]\}"/g) ?? []).filter(
        (m) => !/SERIAL_LIST|SPLIT_ITEMS|SERIALS|COMMON_ARGS|SAMPLE_ARGS/.test(m),
      );
      expect(unsafe, file).toEqual([]);
    }
  });

  it('.gitattributes keeps scripts LF and fixtures byte-exact', () => {
    const attrs = read('.gitattributes');
    expect(attrs).toMatch(/^\*\.sh text eol=lf$/m);
    expect(attrs).toMatch(/^tests\/fixtures\/osp110\/fake-adb\.sh text eol=lf$/m);
    expect(attrs).toMatch(/^tests\/fixtures\/osp110\/devices\/\*\* -text$/m);
  });

  it('raw run folders are git-ignored and tools/ stays out of the build', () => {
    expect(read('.gitignore')).toMatch(/^o6-runs\/$/m);
    const build = JSON.parse(read('tsconfig.build.json')) as { include: string[] };
    expect(build.include).toEqual(['src/**/*']);
  });
});

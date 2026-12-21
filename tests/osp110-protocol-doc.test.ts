import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// OSP-110 (S6-11, AC-S6-11.1 / AC-S6-11.5): structural checks of tools/o6-analysis/PROTOCOL.md. The
// content review is manual (T-11.1 / T-11.8, team lead checklist in Jira); these checks only keep the
// required parts from disappearing.
const root = path.resolve(import.meta.dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const protocol = read('tools/o6-analysis/PROTOCOL.md');

/** Body of the "## <heading>" section (up to the next "## "). */
function section(headingStart: string): string {
  const lines = protocol.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`## ${headingStart}`));
  if (start < 0) return '';
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

const SECTIONS = [
  '1. Objectives and metric mapping',
  '2. Equipment',
  '3. Reference configuration and geometry',
  '4. Hop-forcing modes',
  '5. Run types and durations',
  '6. Pre-run checklist',
  '7. During-run log sheet',
  '8. Post-run',
  '9. Safety and ethics',
  '10. Threats to validity',
];
const RUN_TYPES = ['R-DEL', 'R-THR', 'R-BAT', 'R-CONSENT', 'R-DUP', 'R-COMP'];

describe('OSP-110: PROTOCOL.md', () => {
  it.each(SECTIONS)('has section "%s"', (heading) => {
    expect(section(heading).length).toBeGreaterThan(heading.length + 50);
  });

  it('covers the five SOW environments and the reference configuration', () => {
    const geometry = section('3. Reference configuration');
    for (const env of ['open_area', 'light_wall', 'concrete_wall', 'basement', 'stairwell']) {
      expect(geometry).toContain(`\`${env}\``);
    }
    expect(geometry).toMatch(/1 victim, 2 relays, 1 rescuer/);
  });

  it('maps every O6 AC to a run type in the metric table', () => {
    const rows = section('1. Objectives').split('\n').filter((l) => l.startsWith('| '));
    for (const ac of ['AC-05', 'AC-06', 'AC-07', 'AC-08', 'AC-09', 'AC-18', 'NFR-COMP-01']) {
      const row = rows.find((r) => r.startsWith(`| ${ac} `));
      expect(row, ac).toBeDefined();
      expect(RUN_TYPES.some((t) => row?.includes(t)), ac).toBe(true);
    }
  });

  it('defines all six run types', () => {
    const runTypes = section('5. Run types');
    for (const t of RUN_TYPES) expect(runTypes).toContain(`| ${t} |`);
  });

  it('describes the battery procedure in order', () => {
    const battery = section('Appendix A');
    const steps = ['batterystats --reset', '--battery start', 'Unplug USB', '60 min', '--battery end', 'dumpsys batterystats >'];
    const at = steps.map((s) => battery.indexOf(s));
    expect(at.every((i) => i >= 0), JSON.stringify(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('has the first S7 session checklist, using only options the scripts accept', () => {
    const checklist = section('Appendix B: First S7 session checklist');
    expect(checklist).toMatch(/2 phones/);
    expect(checklist).toMatch(/6\/min/);
    expect(checklist).toMatch(/5 min/);
    const commands = checklist.match(/bash tools\/o6-analysis\/collect\/[a-z-]+\.sh[^`]*/g) ?? [];
    expect(commands.some((c) => c.includes('prepare-devices.sh'))).toBe(true);
    expect(commands.some((c) => c.includes('collect-logs.sh'))).toBe(true);
    for (const command of commands) {
      const script = /collect\/([a-z-]+\.sh)/.exec(command)?.[1] ?? '';
      const usage = /usage\(\) \{\n {2}cat <<'EOF'\n([\s\S]*?)\nEOF/.exec(read(`tools/o6-analysis/collect/${script}`))?.[1] ?? '';
      expect(usage, script).not.toBe('');
      for (const flag of command.match(/--[a-z-]+/g) ?? []) expect(usage, `${script} ${flag}`).toContain(flag);
    }
  });
});

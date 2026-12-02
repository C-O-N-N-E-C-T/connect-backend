import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// OSP-97 migration'ının STATİK kontrolleri (veritabanına bağlanmaz). Davranışın gerçek
// doğrulaması tests/integration/osp97-sync.test.ts'te yerel Supabase üzerinde yapılır.

const MIGRATIONS = path.resolve(import.meta.dirname, '..', 'supabase', 'migrations');
const FILE = '20261202120000_osp97_victim_sync_tables.sql';
const OSP63_FILE = '20261126120000_osp63_rls_policies.sql';

const stripComments = (s: string) => s.replace(/--.*$/gm, '');
const sql = stripComments(fs.readFileSync(path.join(MIGRATIONS, FILE), 'utf8'));
const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();

const TABLES = ['victim_records', 'rescuer_observations', 'field_notes'] as const;
const FUNCTIONS = [
  ['sync_batch_audited', 'UUID, public.app_role, UUID, JSONB, JSONB, INTEGER, INTEGER'],
  ['list_victims', 'INTEGER'],
  ['get_victim_detail', 'UUID'],
  ['override_victim_audited', 'UUID, UUID, public.app_role, UUID, JSONB, TEXT'],
  ['purge_expired_records', ''],
] as const;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `CREATE TABLE public.<t> ( ... );` gövdesi. */
function tableBody(t: string): string {
  const m = sql.match(new RegExp(`CREATE\\s+TABLE\\s+public\\.${t}\\s*\\(([\\s\\S]*?)\\n\\);`, 'i'));
  expect(m, `table ${t}`).not.toBeNull();
  return m![1]!;
}

/** `CREATE OR REPLACE FUNCTION public.<f>(...) ... $$ body $$` -> [header, body]. */
function fn(name: string): [string, string] {
  const m = sql.match(
    new RegExp(`CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${name}\\s*\\(([\\s\\S]*?)\\$\\$([\\s\\S]*?)\\$\\$`, 'i'),
  );
  expect(m, `function ${name}`).not.toBeNull();
  return [m![1]!, m![2]!];
}

describe('OSP-97 migration: ordering and stub replacement', () => {
  it('runs after the OSP-63 RLS migration (and is the latest)', () => {
    expect(files.indexOf(FILE)).toBeGreaterThan(files.indexOf(OSP63_FILE));
    expect(files.at(-1)).toBe(FILE);
  });

  it('drops the stub tables and sync_observation_audited without CASCADE', () => {
    expect(sql).toMatch(/DROP\s+FUNCTION\s+IF\s+EXISTS\s+public\.sync_observation_audited\(/i);
    expect(sql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+public\.rescuer_observations\s*;/i);
    expect(sql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+public\.victim_records\s*;/i);
    expect(sql).not.toMatch(/DROP[^;]*CASCADE/i);
  });

  it('has no payload column left on the victim tables', () => {
    for (const t of ['victim_records', 'rescuer_observations']) {
      expect(tableBody(t)).not.toMatch(/^\s*payload\s/im);
    }
  });
});

describe('OSP-97 migration: tables', () => {
  it('victim_records: session_id UNIQUE, uint32 range, last_seq_num, seen timestamps, suspicious_flag, coordinator_override', () => {
    const b = tableBody('victim_records');
    expect(b).toMatch(/UNIQUE\s*\(\s*session_id\s*\)/i);
    expect(b).toMatch(/session_id\s+BETWEEN\s+1\s+AND\s+4294967295/i);
    expect(b).toMatch(/last_seq_num\s+INTEGER\s+NOT\s+NULL/i);
    expect(b).toMatch(/last_seq_num\s+BETWEEN\s+0\s+AND\s+65535/i);
    for (const col of ['first_seen_at', 'seq_first_seen_at', 'last_seen_at']) {
      expect(b).toMatch(new RegExp(`${col}\\s+TIMESTAMPTZ\\s+NOT\\s+NULL`, 'i'));
    }
    expect(b).toMatch(/suspicious_flag\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+false/i);
    expect(b).toMatch(/coordinator_override\s+JSONB\s+NOT\s+NULL/i);
    expect(b).toMatch(/id\s+UUID\s+PRIMARY\s+KEY/i);
  });

  it('rescuer_observations: FK to victim session (cascade), received_at default now(), observed_at separate, dedup key', () => {
    const b = tableBody('rescuer_observations');
    expect(b).toMatch(/session_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+public\.victim_records\(session_id\)\s+ON\s+DELETE\s+CASCADE/i);
    expect(b).toMatch(/received_at\s+TIMESTAMPTZ\s+NOT\s+NULL\s+DEFAULT\s+now\(\)/i);
    expect(b).toMatch(/observed_at\s+TIMESTAMPTZ\s+NOT\s+NULL/i);
    expect(b).not.toMatch(/observed_at[^,\n]*DEFAULT/i);
    expect(b).toMatch(
      /CONSTRAINT\s+rescuer_observations_dedup_key\s+UNIQUE\s*\(\s*rescuer_id\s*,\s*session_id\s*,\s*seq_num\s*,\s*observed_at\s*\)/i,
    );
    expect(b).toMatch(/octet_length\(raw_payload\)\s*=\s*18/i);
    expect(b).toMatch(/merge_status[^\n]*'created',\s*'updated',\s*'duplicate',\s*'stale',\s*'suspicious'/i);
  });

  it('field_notes: client-generated uuid PK (no default), FK to victim session with cascade', () => {
    const b = tableBody('field_notes');
    expect(b).toMatch(/id\s+UUID\s+PRIMARY\s+KEY\s*,/i);
    expect(b).toMatch(/session_id\s+BIGINT\s+NOT\s+NULL\s+REFERENCES\s+public\.victim_records\(session_id\)\s+ON\s+DELETE\s+CASCADE/i);
    expect(b).toMatch(/char_length\(note_text\)\s+BETWEEN\s+1\s+AND\s+2000/i);
    expect(b).toMatch(/received_at\s+TIMESTAMPTZ\s+NOT\s+NULL\s+DEFAULT\s+now\(\)/i);
  });
});

describe('OSP-97 migration: deny-by-default RLS (OSP-63)', () => {
  it.each(TABLES)('%s: RLS enabled, REVOKE ALL from client roles', (t) => {
    expect(sql).toMatch(new RegExp(`ALTER\\s+TABLE\\s+public\\.${t}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i'));
    expect(sql).toMatch(new RegExp(`REVOKE\\s+ALL\\s+ON\\s+public\\.${t}\\s+FROM\\s+PUBLIC,\\s*anon,\\s*authenticated`, 'i'));
  });

  it('creates no policy at all and never grants table rights to anon/authenticated', () => {
    expect(sql).not.toMatch(/CREATE\s+POLICY/i);
    expect(sql).not.toMatch(/GRANT[^;]*ON\s+(TABLE\s+)?public\.\w+[^;]*TO[^;]*\b(anon|authenticated|PUBLIC)\b/i);
  });

  it('service_role gets DML only (no TRUNCATE)', () => {
    expect(sql).toMatch(/GRANT\s+SELECT,\s*INSERT,\s*UPDATE,\s*DELETE\s+ON\s+public\.victim_records,\s*public\.rescuer_observations,\s*public\.field_notes\s+TO\s+service_role/i);
    expect(sql).not.toMatch(/GRANT[^;]*TRUNCATE/i);
  });

  it('repeats the OSP-63 guard block (relrowsecurity, has_table_privilege, security_invoker)', () => {
    expect(sql).toMatch(/relrowsecurity/i);
    expect(sql).toMatch(/has_table_privilege/i);
    expect(sql).toMatch(/security_invoker\s*=\s*true/i);
    for (const t of TABLES) expect(sql).toMatch(new RegExp(`'${t}'`));
  });
});

describe('OSP-97 migration: sync_batch_audited merge rules (Jira)', () => {
  const [header, body] = fn('sync_batch_audited');

  it('is SECURITY INVOKER with pinned empty search_path; no EXCEPTION blocks', () => {
    expect(header).toMatch(/SECURITY\s+INVOKER/i);
    expect(header).toMatch(/SET\s+search_path\s*=\s*''/i);
    expect(body).not.toMatch(/\bEXCEPTION\s+WHEN\b/i);
  });

  it('re-checks role (rescuer only), array types and batch size', () => {
    expect(body).toMatch(/p_actor_role\s+IS\s+DISTINCT\s+FROM\s+'rescuer'/i);
    expect(body).toMatch(/jsonb_typeof\(p_observations\)/i);
    expect(body).toMatch(/jsonb_array_length\(p_observations\)\s*>\s*500/i);
    expect(body).toMatch(/jsonb_array_length\(p_field_notes\)\s*>\s*200/i);
  });

  it('newer seq: INSERT ... ON CONFLICT (session_id) DO UPDATE ... WHERE EXCLUDED.last_seq_num > vr.last_seq_num', () => {
    expect(body).toMatch(
      /ON\s+CONFLICT\s*\(\s*session_id\s*\)\s+DO\s+UPDATE\s+SET[\s\S]*?WHERE\s+EXCLUDED\.last_seq_num\s*>\s*vr\.last_seq_num/i,
    );
  });

  it('same seq content comparison uses IS NOT DISTINCT FROM and excludes ttl / hop_count / rssi / location', () => {
    const m = body.match(/ELSIF\s*\(([\s\S]*?)\)\s*IS\s+NOT\s+DISTINCT\s+FROM\s*\(([\s\S]*?)\)\s*THEN/i);
    expect(m).not.toBeNull();
    const tuple = `${m![1]}\n${m![2]}`;
    for (const excluded of ['ttl', 'hop_count', 'rssi', 'location']) {
      expect(tuple, excluded).not.toMatch(new RegExp(excluded, 'i'));
    }
    for (const included of ['battery_pct', 'headcount', 'sos_duration_min', 'baro_pressure_raw', 'consent_mask', 'blood_type', 'chronic_flags']) {
      expect(tuple, included).toMatch(new RegExp(included, 'i'));
    }
  });

  it('suspicious path sets suspicious_flag = true and does not touch content columns', () => {
    const m = body.match(/v_status\s*:=\s*'suspicious';([\s\S]*?)END\s+IF;/i);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/suspicious_flag\s*=\s*true/i);
    expect(m![1]).not.toMatch(/battery_pct|headcount|last_seq_num/i);
  });

  it('stale path never overwrites content', () => {
    const m = body.match(/v_status\s*:=\s*'stale';([\s\S]*?)ELSIF/i);
    expect(m).not.toBeNull();
    expect(m![1]).not.toMatch(/battery_pct|headcount|last_seq_num|suspicious_flag/i);
  });

  it('observation row is always inserted (idempotent via dedup key), locks are NO KEY UPDATE, loops ordered by session_id', () => {
    expect(body).toMatch(/INSERT\s+INTO\s+public\.rescuer_observations/i);
    expect(body).toMatch(/ON\s+CONFLICT\s+ON\s+CONSTRAINT\s+rescuer_observations_dedup_key\s+DO\s+NOTHING/i);
    expect(body).toMatch(/FOR\s+NO\s+KEY\s+UPDATE/i);
    expect(body).not.toMatch(/FOR\s+UPDATE\s*;/i);
    const orders = body.match(/ORDER\s+BY\s+\(e\.value->>'session_id'\)::bigint/gi) ?? [];
    expect(orders).toHaveLength(2);
  });

  it('field notes are idempotent (ON CONFLICT (id) DO NOTHING) with UNKNOWN_SESSION / ID_CONFLICT', () => {
    expect(body).toMatch(/INSERT\s+INTO\s+public\.field_notes[\s\S]*?ON\s+CONFLICT\s*\(\s*id\s*\)\s+DO\s+NOTHING/i);
    expect(body).toMatch(/'UNKNOWN_SESSION'/);
    expect(body).toMatch(/'ID_CONFLICT'/);
  });

  it('writes OBSERVATION_SYNC audit rows in the same function, without note text or session ids', () => {
    expect(body).toMatch(/INSERT\s+INTO\s+public\.audit_logs[\s\S]*?'OBSERVATION_SYNC'/i);
    const audits = body.match(/INSERT\s+INTO\s+public\.audit_logs[\s\S]*?;/gi) ?? [];
    expect(audits.length).toBeGreaterThanOrEqual(2);
    for (const a of audits) {
      expect(a).not.toMatch(/note_text/i);
      expect(a).not.toMatch(/'session_id'/i);
    }
  });
});

describe('OSP-97 migration: read RPCs, override, purge', () => {
  it('list_victims / get_victim_detail are STABLE SECURITY INVOKER with pinned search_path', () => {
    for (const name of ['list_victims', 'get_victim_detail']) {
      const [header] = fn(name);
      expect(header).toMatch(/\bSTABLE\b/i);
      expect(header).toMatch(/SECURITY\s+INVOKER/i);
      expect(header).toMatch(/SET\s+search_path\s*=\s*''/i);
    }
  });

  it('get_victim_detail returns observations (raw_payload base64) and field_notes', () => {
    const [, body] = fn('get_victim_detail');
    expect(body).toMatch(/'observations'/);
    expect(body).toMatch(/'field_notes'/);
    expect(body).toMatch(/encode\(o\.raw_payload,\s*'base64'\)/i);
  });

  it('override merges coordinator_override, audits VICTIM_UPDATE with has_reason (never the reason text)', () => {
    const [header, body] = fn('override_victim_audited');
    expect(header).toMatch(/SET\s+search_path\s*=\s*''/i);
    expect(body).toMatch(/coordinator_override\s*=\s*v_row\.coordinator_override\s*\|\|\s*p_payload/i);
    expect(body).toMatch(/'VICTIM_UPDATE'/);
    expect(body).toMatch(/'has_reason',\s*p_reason\s+IS\s+NOT\s+NULL/i);
    const audit = body.match(/INSERT\s+INTO\s+public\.audit_logs[\s\S]*?;/i)![0];
    expect(audit).not.toMatch(/'reason',\s*p_reason/i);
  });

  it('purge uses last_seen_at / observed_at (not created_at), deletes children first, returns field_notes_deleted', () => {
    const [header, body] = fn('purge_expired_records');
    expect(header).toMatch(/SECURITY\s+DEFINER/i);
    expect(body).toMatch(/last_seen_at\s*<\s*v_cutoff/i);
    expect(body).toMatch(/observed_at\s*<\s*v_cutoff/i);
    expect(body).not.toMatch(/created_at\s*<\s*v_cutoff/i);
    const obs = body.search(/DELETE\s+FROM\s+public\.rescuer_observations/i);
    const notes = body.search(/DELETE\s+FROM\s+public\.field_notes/i);
    const victims = body.search(/DELETE\s+FROM\s+public\.victim_records/i);
    expect(obs).toBeGreaterThan(-1);
    expect(notes).toBeGreaterThan(obs);
    expect(victims).toBeGreaterThan(notes);
    for (const key of ['field_notes_deleted', 'rescuer_observations_deleted', 'victim_records_deleted', 'total_deleted']) {
      expect(body).toMatch(new RegExp(`'${key}'`));
    }
    expect(body).toMatch(/'RETENTION_PURGE'/);
  });

  it.each(FUNCTIONS)('%s: EXECUTE revoked from PUBLIC/anon/authenticated, granted to service_role', (name, args) => {
    const sig = `public\\.${name}\\(${esc(args)}\\)`;
    expect(sql).toMatch(new RegExp(`REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+${sig}\\s+FROM\\s+PUBLIC`, 'i'));
    expect(sql).toMatch(new RegExp(`REVOKE\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+${sig}\\s+FROM\\s+anon,\\s*authenticated`, 'i'));
    expect(sql).toMatch(new RegExp(`GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+${sig}\\s+TO\\s+service_role`, 'i'));
    expect(sql).not.toMatch(new RegExp(`GRANT[^;]*ON\\s+FUNCTION\\s+${sig}[^;]*TO[^;]*\\b(anon|authenticated)\\b`, 'i'));
  });

  it('never updates or deletes audit_logs (append-only)', () => {
    expect(sql).not.toMatch(/UPDATE\s+public\.audit_logs/i);
    expect(sql).not.toMatch(/DELETE\s+FROM\s+public\.audit_logs/i);
  });
});

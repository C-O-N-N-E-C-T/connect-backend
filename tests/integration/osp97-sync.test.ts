import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  anonClient,
  authed,
  createSessionUser,
  insertObservationRow,
  insertVictimRow,
  newCleanup,
  randomSessionId,
  runCleanup,
  serviceClient,
  userClient,
  type SessionUser,
} from './helpers.js';
import { DEFAULT_PACKET, encodeSosPayload, packetB64, type PacketFields } from '../helpers/sos-packet.js';

// =============================================================================================
// OSP-97 (FR-B-01, FR-B-02, AC-16): gerçek /sync birleştirmesi ve /victims okumaları —
// GERÇEK uygulama + YEREL Docker Supabase (sync_batch_audited, list_victims,
// get_victim_detail, override_victim_audited, purge_expired_records).
//
// Jira'daki 5 senaryo:
//   1. birebir kopya (duplicate)        2. aynı seq farklı içerik -> suspicious_flag
//   3. daha yeni seq -> güncelleme      4. daha eski seq -> ezmez (stale), gözlem saklanır
//   5. 3 farklı kurtarıcı -> 1 victim_records satırı, 3 rescuer_observations satırı
// Her test kendi rastgele session_id'sini kullanır; afterAll'da CASCADE ile silinir.
// =============================================================================================

// Uygulama yerel-config kontrolünden (helpers.ts) SONRA dinamik yüklenir (diğer dosyalarla aynı).
const { createApp } = await import('../../src/app.js');
const app = createApp();
const cleanup = newCleanup();
const admin = serviceClient();

let r1: SessionUser;
let r2: SessionUser;
let r3: SessionUser;
let coordinator: SessionUser;
let administrator: SessionUser;

beforeAll(async () => {
  r1 = await createSessionUser(app, cleanup, 'rescuer', 'osp97-r1');
  r2 = await createSessionUser(app, cleanup, 'rescuer', 'osp97-r2');
  r3 = await createSessionUser(app, cleanup, 'rescuer', 'osp97-r3');
  coordinator = await createSessionUser(app, cleanup, 'coordinator', 'osp97-coord');
  administrator = await createSessionUser(app, cleanup, 'administrator', 'osp97-admin');
});

afterAll(async () => {
  await runCleanup(cleanup);
});

// ---------------------------------------------------------------------------------------------
// Yardımcılar
// ---------------------------------------------------------------------------------------------
/** Yeni, temizliğe kayıtlı session_id. */
function newSession(): number {
  const id = randomSessionId();
  cleanup.sessionIds.add(id);
  return id;
}

/** `minutesAgo` dakika önceki ms hassasiyetinde ISO zaman (30 gün penceresinin içinde). */
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

interface Obs {
  raw_payload: string;
  rssi: number;
  observed_at: string;
  hop_count?: number;
  location?: { lat: number; lon: number; accuracy_m: number } | null;
}
const obs = (p: Partial<PacketFields>, o: Partial<Obs> = {}): Obs => ({
  raw_payload: packetB64(p),
  rssi: -65,
  observed_at: at(10),
  ...o,
});

function sync(user: SessionUser, body: unknown) {
  return authed(request(app).post('/api/v1/sync'), user).send(body as object);
}

async function victimOf(sessionId: number): Promise<Record<string, any> | null> {
  const { data, error } = await admin.from('victim_records').select('*').eq('session_id', sessionId);
  if (error) throw new Error(error.message);
  expect(data!.length).toBeLessThanOrEqual(1);
  return (data![0] as Record<string, any>) ?? null;
}

async function observationsOf(sessionId: number): Promise<Array<Record<string, any>>> {
  const { data, error } = await admin
    .from('rescuer_observations')
    .select('*')
    .eq('session_id', sessionId)
    .order('observed_at', { ascending: true });
  if (error) throw new Error(error.message);
  return data as Array<Record<string, any>>;
}

async function notesOf(sessionId: number): Promise<Array<Record<string, any>>> {
  const { data, error } = await admin.from('field_notes').select('*').eq('session_id', sessionId);
  if (error) throw new Error(error.message);
  return data as Array<Record<string, any>>;
}

async function syncAuditRows(actorId: string): Promise<Array<Record<string, any>>> {
  const { data, error } = await admin
    .from('audit_logs')
    .select('*')
    .eq('actor_user_id', actorId)
    .eq('action_type', 'OBSERVATION_SYNC')
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return data as Array<Record<string, any>>;
}

/** Bir aktörün son /sync isteğinin özet satırı (target_record_id NULL). */
async function lastSummary(actorId: string): Promise<Record<string, any>> {
  const rows = (await syncAuditRows(actorId)).filter((r) => r.target_record_id === null);
  return rows[rows.length - 1]!;
}

const ms = (v: string) => Date.parse(v);
const statuses = (res: request.Response) => res.body.observations.map((o: { status: string }) => o.status);

// =============================================================================================
// Jira senaryoları
// =============================================================================================
describe('OSP-97 scenario 1: exact duplicate', () => {
  it('same (session, seq) + same content from another rescuer -> duplicate; 1 victim row unchanged, 2 observations', async () => {
    const sid = newSession();
    const t0 = at(10);
    const t1 = at(9);
    const first = await sync(r1, { observations: [obs({ sessionId: sid }, { observed_at: t0, rssi: -60 })] });
    expect(first.status).toBe(200);
    expect(statuses(first)).toEqual(['created']);

    const second = await sync(r2, {
      observations: [
        obs({ sessionId: sid }, { observed_at: t1, rssi: -80, location: { lat: 41.0, lon: 29.0, accuracy_m: 8 } }),
      ],
    });
    expect(second.status).toBe(200);
    expect(statuses(second)).toEqual(['duplicate']);

    const v = (await victimOf(sid))!;
    expect(v).toMatchObject({
      last_seq_num: 1,
      battery_pct: 73,
      headcount: 1,
      suspicious_flag: false,
      created_by: r1.id,
      last_rssi: -80, // daha yeni gözlemin sinyali
    });
    expect(ms(v.first_seen_at)).toBe(ms(t0));
    expect(ms(v.last_seen_at)).toBe(ms(t1));

    const rows = await observationsOf(sid);
    expect(rows.map((r) => r.merge_status)).toEqual(['created', 'duplicate']);
    expect(rows.map((r) => r.rescuer_id)).toEqual([r1.id, r2.id]);
    expect(rows[1]).toMatchObject({ location_lat: 41.0, location_lon: 29.0, location_accuracy_m: 8 });
  });

  it('idempotent retry (same rescuer / session / seq / observed_at) -> duplicate and NO new row', async () => {
    const sid = newSession();
    const body = { observations: [obs({ sessionId: sid }, { observed_at: at(5) })] };
    expect(statuses(await sync(r1, body))).toEqual(['created']);
    const retry = await sync(r1, body);
    expect(retry.status).toBe(200);
    expect(statuses(retry)).toEqual(['duplicate']);
    expect(await observationsOf(sid)).toHaveLength(1);
    expect((await victimOf(sid))!.last_seq_num).toBe(1);
  });

  it('the same capture twice inside ONE batch -> [created, duplicate], 1 observation row', async () => {
    const sid = newSession();
    const item = obs({ sessionId: sid }, { observed_at: at(4) });
    const res = await sync(r1, { observations: [item, item] });
    expect(res.status).toBe(200);
    expect(statuses(res)).toEqual(['created', 'duplicate']);
    expect(await observationsOf(sid)).toHaveLength(1);
  });

  it('concurrent identical retries from the SAME rescuer (outbox double-send) -> 1 victim, 1 observation', async () => {
    const sid = newSession();
    const body = { observations: [obs({ sessionId: sid }, { observed_at: at(4) })] };
    const results = await Promise.all([sync(r1, body), sync(r1, body), sync(r1, body)]);
    for (const r of results) expect(r.status).toBe(200);
    expect(results.flatMap(statuses).sort()).toEqual(['created', 'duplicate', 'duplicate']);
    expect(await observationsOf(sid)).toHaveLength(1);
  });

  it('idempotent retry with the same instant in another UTC offset is still the same key', async () => {
    const sid = newSession();
    const base = new Date(Date.now() - 20 * 60_000);
    base.setUTCMilliseconds(0);
    const utc = base.toISOString();
    const plus3 = new Date(base.getTime() + 3 * 3600_000).toISOString().replace('.000Z', '.000+03:00');
    expect(statuses(await sync(r1, { observations: [obs({ sessionId: sid }, { observed_at: utc })] }))).toEqual([
      'created',
    ]);
    expect(statuses(await sync(r1, { observations: [obs({ sessionId: sid }, { observed_at: plus3 })] }))).toEqual([
      'duplicate',
    ]);
    expect(await observationsOf(sid)).toHaveLength(1);
  });

  it('relayed copy (different ttl / hop_count, rssi, location) is a duplicate, NOT suspicious', async () => {
    const sid = newSession();
    expect(statuses(await sync(r1, { observations: [obs({ sessionId: sid, ttl: 5, hopCount: 0 }, { observed_at: at(8) })] }))).toEqual(['created']);
    const relayed = await sync(r2, {
      observations: [obs({ sessionId: sid, ttl: 3, hopCount: 2 }, { observed_at: at(7), rssi: -95, hop_count: 2 })],
    });
    expect(statuses(relayed)).toEqual(['duplicate']);
    const v = (await victimOf(sid))!;
    expect(v.suspicious_flag).toBe(false);
    expect(v.suspicious_at).toBeNull();
    expect(v.last_hop_count).toBe(2);
    const rows = await observationsOf(sid);
    expect(rows[1]).toMatchObject({ ttl: 3, hop_count: 2, reported_hop_count: 2, merge_status: 'duplicate' });
  });
});

describe('OSP-97 scenario 2: same-seq content conflict', () => {
  it('different battery at the same seq -> suspicious, suspicious_flag=true, existing values NOT overwritten', async () => {
    const sid = newSession();
    expect(statuses(await sync(r1, { observations: [obs({ sessionId: sid, batteryPct: 73 }, { observed_at: at(10) })] }))).toEqual(['created']);
    const conflict = await sync(r2, { observations: [obs({ sessionId: sid, batteryPct: 50 }, { observed_at: at(9) })] });
    expect(conflict.status).toBe(200);
    expect(statuses(conflict)).toEqual(['suspicious']);

    const v = (await victimOf(sid))!;
    expect(v.suspicious_flag).toBe(true);
    expect(v.suspicious_at).not.toBeNull();
    expect(v.battery_pct).toBe(73);
    expect(v.last_seq_num).toBe(1);

    const rows = await observationsOf(sid);
    expect(rows.map((r) => r.merge_status)).toEqual(['created', 'suspicious']);
    // şüpheli gözlemin ham paketi korunur (adli inceleme için)
    expect(Buffer.from(rows[1]!.raw_payload.replace(/^\\x/, ''), 'hex')).toEqual(
      Buffer.from(encodeSosPayload({ ...DEFAULT_PACKET, sessionId: sid, batteryPct: 50 })),
    );
  });

  it('only the consent/health field differs (null vs 0) -> suspicious', async () => {
    const sid = newSession();
    expect(statuses(await sync(r1, { observations: [obs({ sessionId: sid, consentMask: 0, bloodType: null }, { observed_at: at(10) })] }))).toEqual(['created']);
    const res = await sync(r2, {
      observations: [obs({ sessionId: sid, consentMask: 1, bloodType: 0 }, { observed_at: at(9) })],
    });
    expect(statuses(res)).toEqual(['suspicious']);
    const v = (await victimOf(sid))!;
    expect(v).toMatchObject({ suspicious_flag: true, consent_mask: 0, blood_type: null });
  });

  it('suspicious_flag is sticky: a later newer-seq update applies content but keeps the flag', async () => {
    const sid = newSession();
    await sync(r1, { observations: [obs({ sessionId: sid, batteryPct: 73 }, { observed_at: at(10) })] });
    await sync(r2, { observations: [obs({ sessionId: sid, batteryPct: 50 }, { observed_at: at(9) })] });
    const upd = await sync(r1, { observations: [obs({ sessionId: sid, seqNum: 2, batteryPct: 40 }, { observed_at: at(8) })] });
    expect(statuses(upd)).toEqual(['updated']);
    expect(await victimOf(sid)).toMatchObject({ last_seq_num: 2, battery_pct: 40, suspicious_flag: true });
  });
});

describe('OSP-97 scenario 3: newer-seq update', () => {
  it('seq 1 then seq 2 -> updated; content, last_seq_num and seq_first_seen_at move, first_seen_at stays', async () => {
    const sid = newSession();
    const t0 = at(10);
    const t1 = at(5);
    await sync(r1, { observations: [obs({ sessionId: sid, seqNum: 1, batteryPct: 73 }, { observed_at: t0 })] });
    const res = await sync(r2, {
      observations: [obs({ sessionId: sid, seqNum: 2, batteryPct: 60, sosDurationMin: 12 }, { observed_at: t1, rssi: -50 })],
    });
    expect(res.status).toBe(200);
    expect(statuses(res)).toEqual(['updated']);

    const v = (await victimOf(sid))!;
    expect(v).toMatchObject({ last_seq_num: 2, battery_pct: 60, sos_duration_min: 12, last_rssi: -50, suspicious_flag: false });
    expect(ms(v.seq_first_seen_at)).toBe(ms(t1));
    expect(ms(v.first_seen_at)).toBe(ms(t0));
    expect(ms(v.last_seen_at)).toBe(ms(t1));
    expect((await observationsOf(sid)).map((r) => r.merge_status)).toEqual(['created', 'updated']);
  });

  it('within one batch, seq 3 and seq 5 for the same session end with seq 5 applied', async () => {
    const sid = newSession();
    const res = await sync(r1, {
      observations: [
        obs({ sessionId: sid, seqNum: 5, batteryPct: 50 }, { observed_at: at(4) }),
        obs({ sessionId: sid, seqNum: 3, batteryPct: 70 }, { observed_at: at(6) }),
      ],
    });
    expect(res.status).toBe(200);
    expect(statuses(res)).toEqual(['updated', 'created']);
    expect(await victimOf(sid)).toMatchObject({ last_seq_num: 5, battery_pct: 50 });
  });
});

describe('OSP-97 scenario 4: older-seq never overwrites', () => {
  it('seq 5 then seq 3 -> stale; content and last_seq_num unchanged; the seq-3 observation is stored', async () => {
    const sid = newSession();
    await sync(r1, { observations: [obs({ sessionId: sid, seqNum: 5, batteryPct: 80 }, { observed_at: at(10) })] });
    const res = await sync(r2, { observations: [obs({ sessionId: sid, seqNum: 3, batteryPct: 20 }, { observed_at: at(2) })] });
    expect(res.status).toBe(200);
    expect(statuses(res)).toEqual(['stale']);

    const v = (await victimOf(sid))!;
    expect(v).toMatchObject({ last_seq_num: 5, battery_pct: 80, suspicious_flag: false });
    const rows = await observationsOf(sid);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.seq_num === 3)).toMatchObject({ merge_status: 'stale', rescuer_id: r2.id });
  });
});

describe('OSP-97 scenario 5 (AC): multi-rescuer observation preservation', () => {
  it('3 rescuers send the identical packet CONCURRENTLY -> exactly 1 victim row, 3 observation rows, {created:1, duplicate:2}', async () => {
    const sid = newSession();
    const body = (u: SessionUser, i: number) => ({
      observations: [obs({ sessionId: sid }, { observed_at: at(3 + i), rssi: -60 - i })],
    });
    const results = await Promise.all([r1, r2, r3].map((u, i) => sync(u, body(u, i))));
    for (const r of results) expect(r.status).toBe(200);
    const all = results.flatMap(statuses).sort();
    expect(all).toEqual(['created', 'duplicate', 'duplicate']);

    const { data: victims } = await admin.from('victim_records').select('id').eq('session_id', sid);
    expect(victims).toHaveLength(1);
    const rows = await observationsOf(sid);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.rescuer_id))).toEqual(new Set([r1.id, r2.id, r3.id]));
  });

  it('repeated concurrent races (5 fresh sessions x 3 rescuers) never create a second victim row', async () => {
    for (let k = 0; k < 5; k += 1) {
      const sid = newSession();
      const results = await Promise.all(
        [r1, r2, r3].map((u) => sync(u, { observations: [obs({ sessionId: sid }, { observed_at: at(2) })] })),
      );
      for (const r of results) expect(r.status).toBe(200);
      expect(results.flatMap(statuses).filter((s: string) => s === 'created')).toHaveLength(1);
      const { data } = await admin.from('victim_records').select('id').eq('session_id', sid);
      expect(data).toHaveLength(1);
      expect(await observationsOf(sid)).toHaveLength(3);
    }
  });

  it('cross-session batches in opposite order, concurrently, 10 times -> no deadlock (all 200)', async () => {
    const x = newSession();
    const y = newSession();
    for (let i = 1; i <= 10; i += 1) {
      const [a, b] = await Promise.all([
        sync(r1, {
          observations: [
            obs({ sessionId: x, seqNum: 2 * i, batteryPct: i }, { observed_at: at(1) }),
            obs({ sessionId: y, seqNum: 2 * i, batteryPct: i }, { observed_at: at(1) }),
          ],
        }),
        sync(r2, {
          observations: [
            obs({ sessionId: y, seqNum: 2 * i + 1, batteryPct: i + 50 }, { observed_at: at(1) }),
            obs({ sessionId: x, seqNum: 2 * i + 1, batteryPct: i + 50 }, { observed_at: at(1) }),
          ],
        }),
      ]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
    }
    expect(await victimOf(x)).toMatchObject({ last_seq_num: 21, battery_pct: 60 });
    expect(await victimOf(y)).toMatchObject({ last_seq_num: 21, battery_pct: 60 });
  });
});

// =============================================================================================
// Doğrulama, zaman damgaları, saha notları
// =============================================================================================
describe('OSP-97 batch validation', () => {
  it('a malformed packet in a batch -> only that item rejected with its reason; others stored (200)', async () => {
    const sid = newSession();
    const full = Buffer.from(encodeSosPayload({ ...DEFAULT_PACKET, sessionId: sid }));
    const res = await sync(r1, {
      observations: [
        obs({ sessionId: sid }, { observed_at: at(5) }),
        { raw_payload: full.subarray(0, 17).toString('base64'), rssi: -70, observed_at: at(5) },
        { raw_payload: '@@@@', rssi: -70, observed_at: at(5) },
        obs({ sessionId: sid, seqNum: 9 }, { observed_at: new Date(Date.now() + 3600_000).toISOString() }),
        obs({ sessionId: sid, seqNum: 9 }, { observed_at: new Date(Date.now() - 31 * 86_400_000).toISOString() }),
        obs({ sessionId: sid, seqNum: 9, version: 2 }, { observed_at: at(5) }),
        obs({ sessionId: sid, seqNum: 9, hopCount: 6 }, { observed_at: at(5) }),
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.observations).toEqual([
      { status: 'created' },
      { status: 'rejected', reason: 'LEN' },
      { status: 'rejected', reason: 'ENCODING' },
      { status: 'rejected', reason: 'OBSERVED_AT_RANGE' },
      { status: 'rejected', reason: 'OBSERVED_AT_RANGE' },
      { status: 'rejected', reason: 'VERSION' },
      { status: 'rejected', reason: 'HOPS_EXCEEDED' },
    ]);
    expect(await observationsOf(sid)).toHaveLength(1);
    expect((await victimOf(sid))!.last_seq_num).toBe(1);
    const summary = await lastSummary(r1.id);
    expect(summary.metadata.observations).toMatchObject({ received: 7, created: 1, rejected: 6 });
  });

  it('structurally invalid body / 501 items -> 400; nothing written, no audit row', async () => {
    const sid = newSession();
    const before = (await syncAuditRows(r1.id)).length;
    const tooMany = Array.from({ length: 501 }, (_, i) => obs({ sessionId: sid, seqNum: i }, { observed_at: at(5) }));
    for (const body of [
      { observations: tooMany },
      {},
      { observations: 'x' },
      { payload: { legacy: true } },
      { observations: [{ ...obs({ sessionId: sid }), session_id: sid }] },
    ]) {
      const res = await sync(r1, body);
      expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(res.body.error_code).toBe('VALIDATION_ERROR');
    }
    expect(await victimOf(sid)).toBeNull();
    expect(await syncAuditRows(r1.id)).toHaveLength(before);
  });

  it('500 observations in one batch is accepted', async () => {
    const sid = newSession();
    const items = Array.from({ length: 500 }, (_, i) =>
      obs({ sessionId: sid, seqNum: i }, { observed_at: new Date(Date.now() - 600_000 + i).toISOString() }),
    );
    const res = await sync(r3, { observations: items });
    expect(res.status).toBe(200);
    expect(res.body.observations).toHaveLength(500);
    expect((await victimOf(sid))!.last_seq_num).toBe(499);
    expect(await observationsOf(sid)).toHaveLength(500);
  });

  it('uint32 session ids above 2^31 (0xFFFFFFFF) round-trip exactly through decode -> bigint -> JSON', async () => {
    const sid = 0xffffffff;
    await admin.from('victim_records').delete().eq('session_id', sid).throwOnError();
    cleanup.sessionIds.add(sid);
    const res = await sync(r1, { observations: [obs({ sessionId: sid }, { observed_at: at(2) })] });
    expect(statuses(res)).toEqual(['created']);
    const v = (await victimOf(sid))!;
    expect(Number(v.session_id)).toBe(4294967295);
    const detail = await authed(request(app).get(`/api/v1/victims/${v.id}`), coordinator);
    expect(detail.body.victim.session_id).toBe(4294967295);
    expect(detail.body.victim.observations[0].session_id).toBe(4294967295);
  });

  it('received_at is server time and distinct from the phone observed_at', async () => {
    const sid = newSession();
    const observed = at(120);
    const before = Date.now();
    await sync(r1, { observations: [obs({ sessionId: sid }, { observed_at: observed })] });
    const after = Date.now();
    const [row] = await observationsOf(sid);
    expect(ms(row!.observed_at)).toBe(ms(observed));
    // yerel Docker saati ile test sürecinin saati arasında küçük sapma payı
    expect(ms(row!.received_at)).toBeGreaterThanOrEqual(before - 5_000);
    expect(ms(row!.received_at)).toBeLessThanOrEqual(after + 5_000);
    expect(ms(row!.received_at) - ms(row!.observed_at)).toBeGreaterThan(110 * 60_000);
  });

  it('defence in depth: sync_batch_audited refuses a non-rescuer actor even for service_role', async () => {
    const { error } = await admin.rpc('sync_batch_audited', {
      p_actor_user_id: coordinator.id,
      p_actor_role: 'coordinator',
      p_device_id: coordinator.deviceId,
      p_observations: [],
      p_field_notes: [],
      p_rejected_observations: 0,
      p_rejected_field_notes: 0,
    });
    expect(error?.code).toBe('42501');
  });
});

describe('OSP-97 field notes', () => {
  it('note for a victim created in the same batch -> created; retry -> duplicate (1 row); created_at vs received_at kept separately', async () => {
    const sid = newSession();
    const id = randomUUID();
    const createdAt = at(60);
    const note = { id, session_id: sid, note_text: 'Sol bacak sıkışmış, bilinci açık', created_at: createdAt };
    const res = await sync(r1, { observations: [obs({ sessionId: sid }, { observed_at: at(61) })], field_notes: [note] });
    expect(res.status).toBe(200);
    expect(res.body.field_notes).toEqual([{ status: 'created' }]);

    const retry = await sync(r1, { field_notes: [note] });
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ observations: [], field_notes: [{ status: 'duplicate' }] });

    const rows = await notesOf(sid);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, rescuer_id: r1.id, note_text: note.note_text });
    expect(ms(rows[0]!.created_at)).toBe(ms(createdAt));
    expect(Math.abs(ms(rows[0]!.received_at) - Date.now())).toBeLessThan(60_000);
  });

  it('note for an unknown session -> rejected UNKNOWN_SESSION, nothing stored', async () => {
    const sid = newSession();
    const res = await sync(r1, {
      field_notes: [{ id: randomUUID(), session_id: sid, note_text: 'kimse yok', created_at: at(1) }],
    });
    expect(res.status).toBe(200);
    expect(res.body.field_notes).toEqual([{ status: 'rejected', reason: 'UNKNOWN_SESSION' }]);
    expect(await victimOf(sid)).toBeNull();
  });

  it('another rescuer reusing a note id with different text -> rejected ID_CONFLICT; original text unchanged', async () => {
    const sid = newSession();
    const id = randomUUID();
    await sync(r1, {
      observations: [obs({ sessionId: sid }, { observed_at: at(3) })],
      field_notes: [{ id, session_id: sid, note_text: 'orijinal', created_at: at(3) }],
    });
    const res = await sync(r2, { field_notes: [{ id, session_id: sid, note_text: 'ezme denemesi', created_at: at(2) }] });
    expect(res.body.field_notes).toEqual([{ status: 'rejected', reason: 'ID_CONFLICT' }]);
    const rows = await notesOf(sid);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ note_text: 'orijinal', rescuer_id: r1.id });
  });
});

// =============================================================================================
// RBAC, GET, audit, override
// =============================================================================================
describe('OSP-97 RBAC', () => {
  it('coordinator and administrator -> 403 on POST /sync; no OBSERVATION_SYNC audit, nothing stored', async () => {
    const sid = newSession();
    for (const u of [coordinator, administrator]) {
      const res = await sync(u, { observations: [obs({ sessionId: sid }, { observed_at: at(1) })] });
      expect(res.status).toBe(403);
      expect(await syncAuditRows(u.id)).toHaveLength(0);
    }
    expect(await victimOf(sid)).toBeNull();
  });

  it('rescuer -> 403 on GET /victims and GET /victims/:id', async () => {
    const v = await insertVictimRow(admin, cleanup);
    expect((await authed(request(app).get('/api/v1/victims'), r1)).status).toBe(403);
    expect((await authed(request(app).get(`/api/v1/victims/${v.id}`), r1)).status).toBe(403);
  });
});

describe('OSP-97 GET /victims and /victims/:id: consolidated record', () => {
  let sid: number;
  let victimId: string;
  const noteId = randomUUID();

  beforeAll(async () => {
    sid = newSession();
    // 3 kurtarıcı + bir şüpheli gözlem + bir saha notu; en yeni görülen kayıt (liste başında)
    await sync(r1, { observations: [obs({ sessionId: sid }, { observed_at: at(0.5) })] });
    await sync(r2, { observations: [obs({ sessionId: sid }, { observed_at: at(0.4) })] });
    await sync(r3, {
      observations: [obs({ sessionId: sid, batteryPct: 10 }, { observed_at: at(0.3) })],
      field_notes: [{ id: noteId, session_id: sid, note_text: 'GET notu', created_at: at(0.3) }],
    });
    victimId = (await victimOf(sid))!.id;
  });

  it('coordinator GET /victims includes the victim with suspicious_flag and counts; no-store; VICTIM_LIST_VIEW audit', async () => {
    const res = await authed(request(app).get('/api/v1/victims'), coordinator);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const item = res.body.victims.find((v: { id: string }) => v.id === victimId);
    expect(item).toMatchObject({
      session_id: sid,
      suspicious_flag: true,
      battery_pct: 73,
      observation_count: 3,
      rescuer_count: 3,
      field_note_count: 1,
    });
    const { data } = await admin
      .from('audit_logs')
      .select('*')
      .eq('actor_user_id', coordinator.id)
      .eq('action_type', 'VICTIM_LIST_VIEW');
    expect(data!.length).toBeGreaterThanOrEqual(1);
  });

  it('coordinator and administrator GET /victims/:id -> observations (base64 raw_payload), field_notes, suspicious_flag; no-store; VICTIM_VIEW audit', async () => {
    for (const u of [coordinator, administrator]) {
      const res = await authed(request(app).get(`/api/v1/victims/${victimId}`), u);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const v = res.body.victim;
      expect(v).toMatchObject({ id: victimId, session_id: sid, suspicious_flag: true, last_seq_num: 1 });
      expect(v.observations).toHaveLength(3);
      expect(new Set(v.observations.map((o: { rescuer_id: string }) => o.rescuer_id))).toEqual(
        new Set([r1.id, r2.id, r3.id]),
      );
      const expectedRaw = packetB64({ sessionId: sid });
      expect(v.observations.filter((o: { raw_payload: string }) => o.raw_payload === expectedRaw)).toHaveLength(2);
      expect(v.observations.map((o: { merge_status: string }) => o.merge_status).sort()).toEqual([
        'created',
        'duplicate',
        'suspicious',
      ]);
      expect(v.field_notes).toEqual([expect.objectContaining({ id: noteId, note_text: 'GET notu', rescuer_id: r3.id })]);

      const { data } = await admin
        .from('audit_logs')
        .select('*')
        .eq('actor_user_id', u.id)
        .eq('action_type', 'VICTIM_VIEW')
        .eq('target_record_id', victimId);
      expect(data!.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('GET /victims/:id unknown -> 404 and no VICTIM_VIEW row', async () => {
    const missing = randomUUID();
    const res = await authed(request(app).get(`/api/v1/victims/${missing}`), coordinator);
    expect(res.status).toBe(404);
    const { data } = await admin.from('audit_logs').select('id').eq('target_record_id', missing);
    expect(data).toEqual([]);
  });
});

describe('OSP-97 audit (OBSERVATION_SYNC)', () => {
  it('one summary row (target null, batch_id, counts) + one row per victim with the same batch_id; no note text or session ids', async () => {
    const a = newSession();
    const b = newSession();
    const secretText = `gizli-not-${randomUUID()}`;
    const res = await sync(r2, {
      observations: [obs({ sessionId: a }, { observed_at: at(2) }), obs({ sessionId: b }, { observed_at: at(2) })],
      field_notes: [{ id: randomUUID(), session_id: a, note_text: secretText, created_at: at(2) }],
    });
    expect(res.status).toBe(200);

    const summary = await lastSummary(r2.id);
    expect(summary).toMatchObject({ actor_role: 'rescuer', device_id: r2.deviceId, target_record_id: null });
    expect(summary.metadata).toMatchObject({
      observations: { received: 2, created: 2, updated: 0, duplicate: 0, stale: 0, suspicious: 0, rejected: 0 },
      field_notes: { received: 1, created: 1, duplicate: 0, rejected: 0 },
      victim_count: 2,
    });
    const batchId = summary.metadata.batch_id as string;
    expect(batchId).toMatch(/^[0-9a-f-]{36}$/);

    const { data: perVictim } = await admin
      .from('audit_logs')
      .select('*')
      .eq('action_type', 'OBSERVATION_SYNC')
      .eq('metadata->>batch_id', batchId)
      .not('target_record_id', 'is', null);
    const ids = [(await victimOf(a))!.id, (await victimOf(b))!.id].sort();
    expect(perVictim!.map((r) => r.target_record_id).sort()).toEqual(ids);
    for (const row of perVictim!) {
      expect(row).toMatchObject({ actor_user_id: r2.id, actor_role: 'rescuer', device_id: r2.deviceId });
    }

    const dump = JSON.stringify([summary, ...perVictim!]);
    expect(dump).not.toContain(secretText);
    expect(dump).not.toContain(String(a));
    expect(dump).not.toContain(String(b));
  });
});

describe('OSP-97 coordinator override still works', () => {
  it('PATCH /victims/:id/override merges coordinator_override, VICTIM_UPDATE audit (has_reason only); a later sync keeps it', async () => {
    const sid = newSession();
    await sync(r1, { observations: [obs({ sessionId: sid }, { observed_at: at(3) })] });
    const victimId = (await victimOf(sid))!.id;

    const res = await authed(request(app).patch(`/api/v1/victims/${victimId}/override`), coordinator).send({
      payload: { status: 'rescued' },
      reason: 'ekip teyit etti',
    });
    expect(res.status).toBe(200);
    expect(res.body.victim.coordinator_override).toMatchObject({
      status: 'rescued',
      _override: { by: coordinator.id, reason: 'ekip teyit etti' },
    });

    const { data: audit } = await admin
      .from('audit_logs')
      .select('*')
      .eq('actor_user_id', coordinator.id)
      .eq('action_type', 'VICTIM_UPDATE')
      .eq('target_record_id', victimId);
    expect(audit).toHaveLength(1);
    expect(audit![0]!.metadata).toEqual({ override: true, has_reason: true });
    expect(JSON.stringify(audit)).not.toContain('ekip teyit etti');

    // daha yeni seq içeriği günceller ama koordinatör override'ını silmez
    await sync(r2, { observations: [obs({ sessionId: sid, seqNum: 2, batteryPct: 30 }, { observed_at: at(1) })] });
    const detail = await authed(request(app).get(`/api/v1/victims/${victimId}`), coordinator);
    expect(detail.body.victim).toMatchObject({ battery_pct: 30, coordinator_override: { status: 'rescued' } });
  });

  it('administrator cannot override (403)', async () => {
    const v = await insertVictimRow(admin, cleanup);
    const res = await authed(request(app).patch(`/api/v1/victims/${v.id}/override`), administrator).send({
      payload: { status: 'x' },
    });
    expect(res.status).toBe(403);
  });
});

// =============================================================================================
// OSP-67 saklama (last_seen_at / observed_at) ve RLS
// =============================================================================================
describe('OSP-97 / OSP-67 retention purge', () => {
  const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();

  it('purges by last_seen_at / observed_at: first seen 40d ago but last seen yesterday is KEPT; expired victim cascades notes', async () => {
    // Süresi dolmuş: son görülme 31 gün önce -> kayıt + gözlem + not silinir
    const expired = await insertVictimRow(admin, cleanup, {
      first_seen_at: daysAgo(40),
      seq_first_seen_at: daysAgo(40),
      last_seen_at: daysAgo(31),
    });
    await insertObservationRow(admin, expired.session_id, { observed_at: daysAgo(31) });
    const expiredNote = randomUUID();
    await admin
      .from('field_notes')
      .insert({ id: expiredNote, session_id: expired.session_id, note_text: 'eski', created_at: daysAgo(31) })
      .throwOnError();

    // Canlı: İLK görülme 40 gün önce ama SON görülme dün -> kalır (created_at/first_seen'e göre değil)
    const alive = await insertVictimRow(admin, cleanup, {
      first_seen_at: daysAgo(40),
      seq_first_seen_at: daysAgo(40),
      last_seen_at: daysAgo(1),
    });
    const oldObs = await insertObservationRow(admin, alive.session_id, { observed_at: daysAgo(35) });
    const newObs = await insertObservationRow(admin, alive.session_id, { observed_at: daysAgo(1), seq_num: 2 });
    const aliveNote = randomUUID();
    await admin
      .from('field_notes')
      .insert({ id: aliveNote, session_id: alive.session_id, note_text: 'canlı', created_at: daysAgo(39) })
      .throwOnError();

    const { data: summary, error } = await admin.rpc('purge_expired_records');
    expect(error).toBeNull();
    expect(summary.field_notes_deleted).toBeGreaterThanOrEqual(1);
    expect(summary.victim_records_deleted).toBeGreaterThanOrEqual(1);
    expect(summary.rescuer_observations_deleted).toBeGreaterThanOrEqual(2);
    expect(summary.total_deleted).toBe(
      summary.field_notes_deleted + summary.victim_records_deleted + summary.rescuer_observations_deleted,
    );

    expect(await victimOf(expired.session_id)).toBeNull();
    expect(await observationsOf(expired.session_id)).toHaveLength(0);
    expect((await admin.from('field_notes').select('id').eq('id', expiredNote)).data).toEqual([]);

    expect(await victimOf(alive.session_id)).not.toBeNull();
    const aliveObs = (await observationsOf(alive.session_id)).map((r) => r.id);
    expect(aliveObs).toEqual([newObs]);
    expect(aliveObs).not.toContain(oldObs);
    expect((await admin.from('field_notes').select('id').eq('id', aliveNote)).data).toEqual([{ id: aliveNote }]);

    const { data: auditRow } = await admin.from('audit_logs').select('*').eq('id', summary.audit_log_id).single();
    expect(auditRow).toMatchObject({ action_type: 'RETENTION_PURGE', actor_user_id: null });
    expect(auditRow!.metadata).toHaveProperty('field_notes_deleted', summary.field_notes_deleted);
  });

  it('deleting a victim cascades its observations and field notes (FK ON DELETE CASCADE)', async () => {
    const v = await insertVictimRow(admin, cleanup);
    await insertObservationRow(admin, v.session_id);
    await admin
      .from('field_notes')
      .insert({ id: randomUUID(), session_id: v.session_id, note_text: 'x', created_at: new Date().toISOString() })
      .throwOnError();
    await admin.from('victim_records').delete().eq('id', v.id).throwOnError();
    expect(await observationsOf(v.session_id)).toHaveLength(0);
    expect(await notesOf(v.session_id)).toHaveLength(0);
  });
});

describe('OSP-97 RLS: the three tables are closed to client roles', () => {
  it.each(['victim_records', 'rescuer_observations', 'field_notes'] as const)(
    'anon and authenticated SELECT %s -> 42501',
    async (table) => {
      const anon = await anonClient().from(table).select('*').limit(1);
      expect(anon.error?.code).toBe('42501');
      expect(anon.data).toBeNull();
      for (const u of [r1, coordinator, administrator]) {
        const res = await userClient(u.accessToken).from(table).select('*').limit(1);
        expect(res.error?.code, `${u.role} ${table}`).toBe('42501');
        expect(res.data).toBeNull();
      }
    },
  );

  it('a rescuer JWT cannot call sync_batch_audited directly (bypassing the backend)', async () => {
    const { error } = await userClient(r1.accessToken).rpc('sync_batch_audited', {
      p_actor_user_id: r1.id,
      p_actor_role: 'rescuer',
      p_device_id: r1.deviceId,
      p_observations: [],
      p_field_notes: [],
      p_rejected_observations: 0,
      p_rejected_field_notes: 0,
    });
    expect(error?.code).toBe('42501');
  });
});

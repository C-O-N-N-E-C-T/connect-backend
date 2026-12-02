import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { supabaseAdmin } from '../src/config/supabase.js';
import {
  ACTOR,
  AUTH_HEADER,
  MISSING_ID,
  RECORD_ID,
  RESCUER_ACTOR,
  RESCUER_AUTH_HEADER,
  fakeAuditStore,
  fakeGuardDeps,
  fakeVictimStore,
  victim,
  type FakeAuditStore,
  type FakeVictimStore,
} from './helpers/osp65-fakes.js';
import { packetB64 } from './helpers/sos-packet.js';

// AC-28, GERÇEK OSP-62 uçları (src/routes/business.ts) üzerinde, gerçek uygulama ile:
// OSP-61 guard -> requireRole -> doğrulama -> store -> OSP-65 audit -> cevap.
// Sadece store'lar bellekte.

const realDbSpy = vi.spyOn(supabaseAdmin, 'from').mockImplementation(() => {
  throw new Error('Real Supabase access is forbidden in tests');
});

afterAll(() => {
  expect(realDbSpy).not.toHaveBeenCalled();
  realDbSpy.mockRestore();
});

let audit: FakeAuditStore;
let store: FakeVictimStore;

beforeEach(() => {
  audit = fakeAuditStore();
  store = fakeVictimStore(
    [
      victim(),
      victim({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
      victim({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }),
    ],
    audit,
  );
});

// OSP-97: geçerli bir /sync gövdesi (fikstür kayıtlarından farklı yeni bir session_id).
const NEW_SESSION_ID = 0x0a0b0c0d;
const syncBody = (overrides: Record<string, unknown> = {}) => ({
  observations: [
    {
      raw_payload: packetB64({ sessionId: NEW_SESSION_ID }),
      rssi: -70,
      observed_at: new Date().toISOString(),
      ...overrides,
    },
  ],
});

const app = () =>
  createApp({ authGuardDeps: fakeGuardDeps(), victimStore: store, auditLogStore: audit });

describe('OSP-65: one audit row per successful victim-data request (AC-28)', () => {
  it('GET /victims -> 200 and ONE VICTIM_LIST_VIEW summary row (not one per record)', async () => {
    const res = await request(app()).get('/api/v1/victims').set(AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.victims).toHaveLength(3);
    expect(audit.rows).toEqual([
      {
        actor: ACTOR,
        action_type: 'VICTIM_LIST_VIEW',
        target_record_id: null,
        metadata: { filters: {}, result_count: 3 },
      },
    ]);
  });

  it('GET /victims/:id -> 200 and one VICTIM_VIEW row with target_record_id', async () => {
    const res = await request(app()).get(`/api/v1/victims/${RECORD_ID}`).set(AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.victim.id).toBe(RECORD_ID);
    expect(audit.rows).toEqual([{ actor: ACTOR, action_type: 'VICTIM_VIEW', target_record_id: RECORD_ID }]);
  });

  it('PATCH /victims/:id/override -> 200 and one VICTIM_UPDATE row (has_reason, not the text)', async () => {
    const res = await request(app())
      .patch(`/api/v1/victims/${RECORD_ID}/override`)
      .set(AUTH_HEADER)
      .send({ payload: { triage: 'red' }, reason: 'visual check' });
    expect(res.status).toBe(200);
    expect(audit.rows).toEqual([
      {
        actor: ACTOR,
        action_type: 'VICTIM_UPDATE',
        target_record_id: RECORD_ID,
        metadata: { override: true, has_reason: true },
      },
    ]);
    // Gerekçe metni değiştirilemez audit tablosuna girmez; yalnızca kayıtta kalır.
    expect(JSON.stringify(audit.rows)).not.toContain('visual check');
    expect(store.records[0]?.coordinator_override._override).toMatchObject({ reason: 'visual check' });
  });

  it('PATCH /victims/:id/override without a reason -> has_reason: false', async () => {
    await request(app())
      .patch(`/api/v1/victims/${RECORD_ID}/override`)
      .set(AUTH_HEADER)
      .send({ payload: { triage: 'yellow' } })
      .expect(200);
    expect(audit.rows[0]?.metadata).toEqual({ override: true, has_reason: false });
  });

  it('POST /sync (rescuer) -> 200 and one OBSERVATION_SYNC summary row (batch counts)', async () => {
    const res = await request(app()).post('/api/v1/sync').set(RESCUER_AUTH_HEADER).send(syncBody());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ observations: [{ status: 'created' }], field_notes: [] });
    expect(audit.rows).toEqual([
      {
        actor: RESCUER_ACTOR,
        action_type: 'OBSERVATION_SYNC',
        target_record_id: null,
        metadata: expect.objectContaining({
          observations: expect.objectContaining({ received: 1, created: 1, rejected: 0 }),
        }),
      },
    ]);
  });

  it('POST /sync with every item rejected -> still 200 and one summary row (rejected: 1)', async () => {
    const res = await request(app())
      .post('/api/v1/sync')
      .set(RESCUER_AUTH_HEADER)
      .send(syncBody({ raw_payload: Buffer.alloc(17).toString('base64') }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ observations: [{ status: 'rejected', reason: 'LEN' }], field_notes: [] });
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.metadata).toMatchObject({ observations: { received: 1, rejected: 1, created: 0 } });
    expect(store.observations).toHaveLength(0);
  });
});

describe('OSP-65: failed requests write no audit row', () => {
  it.each([
    ['rescuer on GET /victims (403)', () => request(app()).get('/api/v1/victims').set(RESCUER_AUTH_HEADER), 403],
    ['coordinator on POST /sync (403)', () => request(app()).post('/api/v1/sync').set(AUTH_HEADER).send(syncBody()), 403],
    ['invalid /sync body (400)', () =>
      request(app()).post('/api/v1/sync').set(RESCUER_AUTH_HEADER).send({ payload: {} }), 400],
    ['unknown id (404)', () => request(app()).get(`/api/v1/victims/${MISSING_ID}`).set(AUTH_HEADER), 404],
    ['override of unknown id (404)', () =>
      request(app()).patch(`/api/v1/victims/${MISSING_ID}/override`).set(AUTH_HEADER).send({ payload: { a: 1 } }), 404],
    ['invalid uuid (400)', () => request(app()).get('/api/v1/victims/not-a-uuid').set(AUTH_HEADER), 400],
    ['invalid override body (400)', () =>
      request(app()).patch(`/api/v1/victims/${RECORD_ID}/override`).set(AUTH_HEADER).send({ payload: {} }), 400],
    ['no token (401)', () => request(app()).get('/api/v1/victims'), 401],
  ] as const)('%s', async (_name, call, status) => {
    const res = await call();
    expect(res.status).toBe(status);
    expect(audit.write).not.toHaveBeenCalled();
  });
});

describe('OSP-65: safety', () => {
  it.each([
    ['GET /victims', () => request(app()).get('/api/v1/victims').set(AUTH_HEADER)],
    ['GET /victims/:id', () => request(app()).get(`/api/v1/victims/${RECORD_ID}`).set(AUTH_HEADER)],
    ['POST /sync', () => request(app()).post('/api/v1/sync').set(RESCUER_AUTH_HEADER).send(syncBody())],
  ] as const)('fail closed: audit write fails on %s -> 500 and no victim data', async (_name, call) => {
    audit.fail = true;
    const res = await call();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error_code: 'INTERNAL_ERROR', message: expect.any(String) });
    expect(res.text).not.toContain('trapped');
    expect(res.text).not.toContain('created');
  });

  it('atomic: audit write fails on POST /sync -> 500 and the observation is NOT stored (no duplicate on retry)', async () => {
    audit.fail = true;
    const body = syncBody();
    const call = () => request(app()).post('/api/v1/sync').set(RESCUER_AUTH_HEADER).send(body);
    expect((await call()).status).toBe(500);
    expect((await call()).status).toBe(500);
    expect(store.observations).toHaveLength(0);

    audit.fail = false;
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.body.observations).toEqual([{ status: 'created' }]);
    expect(store.observations).toHaveLength(1);
    expect(audit.rows).toHaveLength(1);
  });

  it('atomic: audit write fails on PATCH override -> 500 and the victim record is unchanged', async () => {
    audit.fail = true;
    const before = structuredClone(store.records[0]);
    const res = await request(app())
      .patch(`/api/v1/victims/${RECORD_ID}/override`)
      .set(AUTH_HEADER)
      .send({ payload: { triage: 'black' }, reason: 'x' });
    expect(res.status).toBe(500);
    expect(res.text).not.toContain('trapped');
    expect(store.records[0]).toEqual(before);
  });

  it('the actor comes from the verified token, not from spoofed headers or body', async () => {
    await request(app())
      .patch(`/api/v1/victims/${RECORD_ID}/override`)
      .set(AUTH_HEADER)
      .set('X-User-Id', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')
      .send({ payload: { actor_user_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', role: 'administrator' } })
      .expect(200);
    expect(audit.rows[0]?.actor).toEqual(ACTOR);
  });

  // TODO(atama tablosu): atama kalıcı kaydedildiğinde bu test "bir audit satırı yazılır" olmalı.
  it('POST /assignments (stub, persists nothing) is not audited and still answers 201', async () => {
    const res = await request(app())
      .post('/api/v1/assignments')
      .set(AUTH_HEADER)
      .send({ victim_id: RECORD_ID, rescuer_id: RESCUER_ACTOR.user_id });
    expect(res.status).toBe(201);
    expect(audit.write).not.toHaveBeenCalled();
  });
});

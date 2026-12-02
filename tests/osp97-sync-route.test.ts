import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { supabaseAdmin } from '../src/config/supabase.js';
import type { VictimStore } from '../src/services/victim-store.js';
import { AppError } from '../src/types/errors.js';
import {
  AUTH_HEADER,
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
import { DEFAULT_PACKET, encodeSosPayload, packetB64 } from './helpers/sos-packet.js';

// OSP-97: POST /api/v1/sync ve GET /victims(/:id) — gerçek uygulama (guard -> requireRole ->
// Zod -> prepareSyncBatch -> store -> audit), bellekte duran store'larla. Gerçek birleştirme
// semantiği (SQL) tests/integration/osp97-sync.test.ts'te yerel Supabase'de doğrulanır.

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
  store = fakeVictimStore([victim()], audit);
});

const app = (victimStore: VictimStore = store) =>
  createApp({ authGuardDeps: fakeGuardDeps(), victimStore, auditLogStore: audit });

const NEW_SESSION = 0x01020304;
const nowIso = () => new Date().toISOString();
const obs = (o: Record<string, unknown> = {}) => ({
  raw_payload: packetB64({ sessionId: NEW_SESSION }),
  rssi: -70,
  observed_at: nowIso(),
  ...o,
});
const sync = (body: unknown, headers: Record<string, string> = RESCUER_AUTH_HEADER, a = app()) =>
  request(a).post('/api/v1/sync').set(headers).send(body as object);

interface Vector {
  id: string;
  companyId: number;
  manufacturerDataHex: string;
  expected: { result: 'ok' } | { result: 'rejected'; reason: string };
}
const here = dirname(fileURLToPath(import.meta.url));
const payloadVectors = (
  JSON.parse(readFileSync(resolve(here, 'fixtures/protocol/test-vectors.json'), 'utf8')) as { vectors: Vector[] }
).vectors.filter((v) => v.companyId === 0xffff && v.manufacturerDataHex.toUpperCase().startsWith('434E'));

describe('OSP-97 POST /sync: per-item results (200)', () => {
  it('mixed batch -> 200, results aligned with request order, only valid items stored', async () => {
    const full = Buffer.from(encodeSosPayload({ ...DEFAULT_PACKET, sessionId: NEW_SESSION }));
    const res = await sync({
      observations: [
        obs(),
        obs({ raw_payload: full.subarray(0, 17).toString('base64') }),
        obs({ raw_payload: '@@@@' }),
        obs({ observed_at: new Date(Date.now() + 3600_000).toISOString() }),
        obs({ raw_payload: packetB64({ sessionId: NEW_SESSION, version: 2 }) }),
        obs({ raw_payload: packetB64({ sessionId: NEW_SESSION, seqNum: 2, batteryPct: 50 }) }),
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      observations: [
        { status: 'created' },
        { status: 'rejected', reason: 'LEN' },
        { status: 'rejected', reason: 'ENCODING' },
        { status: 'rejected', reason: 'OBSERVED_AT_RANGE' },
        { status: 'rejected', reason: 'VERSION' },
        { status: 'updated' },
      ],
      field_notes: [],
    });
    expect(store.observations).toHaveLength(2);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      action_type: 'OBSERVATION_SYNC',
      target_record_id: null,
      metadata: { observations: expect.objectContaining({ received: 6, created: 1, updated: 1, rejected: 4 }) },
    });
  });

  it('all items rejected -> still 200, store called with empty arrays, one summary audit row', async () => {
    const spy = vi.spyOn(store, 'syncBatch');
    const res = await sync({
      observations: [obs({ raw_payload: '' })],
      field_notes: [
        { id: randomUUID(), session_id: 1, note_text: 'x', created_at: '2000-01-01T00:00:00Z' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      observations: [{ status: 'rejected', reason: 'LEN' }],
      field_notes: [{ status: 'rejected', reason: 'CREATED_AT_RANGE' }],
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toMatchObject({
      observations: [],
      field_notes: [],
      rejected: { observations: 1, field_notes: 1 },
    });
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.metadata).toMatchObject({ observations: { rejected: 1 }, field_notes: { rejected: 1 } });
  });

  it('field notes: created for a victim created in the same batch, UNKNOWN_SESSION otherwise', async () => {
    const res = await sync({
      observations: [obs()],
      field_notes: [
        { id: randomUUID(), session_id: NEW_SESSION, note_text: 'nefes alıyor', created_at: nowIso() },
        { id: randomUUID(), session_id: 999, note_text: 'kayıp', created_at: nowIso() },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.field_notes).toEqual([
      { status: 'created' },
      { status: 'rejected', reason: 'UNKNOWN_SESSION' },
    ]);
  });

  it('actor comes only from req.auth (store receives the verified rescuer identity)', async () => {
    const spy = vi.spyOn(store, 'syncBatch');
    const res = await sync({ observations: [obs()] });
    expect(res.status).toBe(200);
    expect(spy.mock.calls[0]![1]).toEqual(RESCUER_ACTOR);
    expect(store.observations[0]!.rescuer_id).toBe(RESCUER_ACTOR.user_id);
    // gövdeden kimlik enjekte edilemez
    const forged = await sync({ observations: [obs({ rescuer_id: randomUUID() })] });
    expect(forged.status).toBe(400);
  });

  it.each(payloadVectors.map((v) => [v.id, v] as const))(
    'shared test vector %s over HTTP -> created or rejected with the vector reason',
    async (_id, v) => {
      const raw = Buffer.from(v.manufacturerDataHex.slice(4), 'hex').toString('base64');
      // Boş store: vektörlerin session_id'leri fikstür kaydıyla çakışmasın.
      const empty = fakeVictimStore([], audit);
      const res = await sync({ observations: [obs({ raw_payload: raw })] }, RESCUER_AUTH_HEADER, app(empty));
      expect(res.status).toBe(200);
      expect(res.body.observations[0]).toEqual(
        v.expected.result === 'ok' ? { status: 'created' } : { status: 'rejected', reason: v.expected.reason },
      );
    },
  );
});

describe('OSP-97 POST /sync: whole-request 400 (structural) and RBAC', () => {
  it.each([
    ['empty body', {}],
    ['both arrays empty', { observations: [], field_notes: [] }],
    ['legacy stub body {payload}', { payload: { x: 1 } }],
    ['observations not an array', { observations: 'x' }],
    ['501 observations', { observations: Array.from({ length: 501 }, () => obs()) }],
    ['raw_payload > 64 chars', { observations: [obs({ raw_payload: 'A'.repeat(65) })] }],
    ['session_id injected', { observations: [obs({ session_id: 1 })] }],
  ])('%s -> 400 VALIDATION_ERROR, nothing stored, no audit', async (_label, body) => {
    const spy = vi.spyOn(store, 'syncBatch');
    const res = await sync(body);
    expect(res.status).toBe(400);
    expect(res.body.error_code).toBe('VALIDATION_ERROR');
    expect(spy).not.toHaveBeenCalled();
    expect(audit.rows).toHaveLength(0);
  });

  it('coordinator -> 403 on /sync (role check before validation), store untouched', async () => {
    const spy = vi.spyOn(store, 'syncBatch');
    const res = await sync({ observations: [obs()] }, AUTH_HEADER);
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
    expect(audit.rows).toHaveLength(0);
  });

  it('rescuer -> 403 on GET /victims and GET /victims/:id', async () => {
    expect((await request(app()).get('/api/v1/victims').set(RESCUER_AUTH_HEADER)).status).toBe(403);
    expect((await request(app()).get(`/api/v1/victims/${RECORD_ID}`).set(RESCUER_AUTH_HEADER)).status).toBe(403);
    expect(audit.rows).toHaveLength(0);
  });

  it('no token -> 401', async () => {
    const res = await request(app()).post('/api/v1/sync').send({ observations: [obs()] });
    expect(res.status).toBe(401);
  });
});

describe('OSP-97 POST /sync: failure handling', () => {
  it('store error -> 500 without leaking internal details', async () => {
    const failing: VictimStore = {
      ...store,
      syncBatch: vi.fn(async () => {
        throw new AppError(500, 'INTERNAL_ERROR', 'An unexpected internal server error occurred.');
      }),
    };
    const res = await sync({ observations: [obs()] }, RESCUER_AUTH_HEADER, app(failing));
    expect(res.status).toBe(500);
    expect(res.body.error_code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toMatch(/victim_records|sync_batch|session/i);
  });

  it('audit failure -> 500 and nothing is stored (same transaction)', async () => {
    audit.fail = true;
    const res = await sync({ observations: [obs()] });
    expect(res.status).toBe(500);
    expect(store.observations).toHaveLength(0);
    expect(store.records).toHaveLength(1);
  });

  it('every successful /sync writes exactly one OBSERVATION_SYNC summary row', async () => {
    const res = await sync({ observations: [obs()] });
    expect(res.status).toBe(200);
    expect(audit.rows.filter((r) => r.action_type === 'OBSERVATION_SYNC')).toHaveLength(1);
  });
});

describe('OSP-97 GET /victims(/:id): consolidated record', () => {
  it('GET /victims/:id returns observations, field_notes and suspicious_flag; Cache-Control no-store', async () => {
    const a = app();
    // aynı seq farklı içerik -> suspicious
    await sync(
      {
        observations: [
          obs({ raw_payload: packetB64({ sessionId: 305419896, seqNum: 1, batteryPct: 10 }) }),
        ],
        field_notes: [{ id: randomUUID(), session_id: 305419896, note_text: 'not', created_at: nowIso() }],
      },
      RESCUER_AUTH_HEADER,
      a,
    );
    audit.rows.length = 0;
    const res = await request(a).get(`/api/v1/victims/${RECORD_ID}`).set(AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.victim).toMatchObject({
      id: RECORD_ID,
      suspicious_flag: true,
      battery_pct: 73,
      observations: [expect.objectContaining({ merge_status: 'suspicious' })],
      field_notes: [expect.objectContaining({ note_text: 'not' })],
    });
    expect(audit.rows).toEqual([expect.objectContaining({ action_type: 'VICTIM_VIEW', target_record_id: RECORD_ID })]);
  });

  it('GET /victims returns summaries with counts; Cache-Control no-store; one VICTIM_LIST_VIEW', async () => {
    const res = await request(app()).get('/api/v1/victims').set(AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.victims[0]).toMatchObject({
      id: RECORD_ID,
      suspicious_flag: false,
      observation_count: 0,
      rescuer_count: 0,
      field_note_count: 0,
    });
    expect(audit.rows.map((r) => r.action_type)).toEqual(['VICTIM_LIST_VIEW']);
  });

  it('GET /victims/:id unknown -> 404, invalid uuid -> 400, no VICTIM_VIEW audit', async () => {
    expect((await request(app()).get(`/api/v1/victims/${randomUUID()}`).set(AUTH_HEADER)).status).toBe(404);
    expect((await request(app()).get('/api/v1/victims/305419896').set(AUTH_HEADER)).status).toBe(400);
    expect(audit.rows).toHaveLength(0);
  });
});

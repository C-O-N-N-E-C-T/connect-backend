import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { supabaseAdmin } from '../src/config/supabase.js';
import { API_OPERATIONS } from '../src/openapi/operations.js';
import { OFFLINE_GRANT_TTL_MS } from '../src/services/offline-grant.js';
import { AppError } from '../src/types/errors.js';
import { RECORD_ID } from './helpers/osp65-fakes.js';
import {
  ADMIN_ID,
  COORD_DEVICE_ID,
  COORD_ID,
  MISSING_ID,
  RESCUER_DEVICE_ID,
  adminAuth,
  coordAuth,
  rescuerAuth,
} from './helpers/osp66-fakes.js';
import { conformingSuccesses, createContractWorld, expectConforms } from './helpers/osp96-contract.js';
import { packetB64 } from './helpers/sos-packet.js';

// OSP-96: real responses of every operation, and representative errors, parse against the
// documented schema, status, error codes and headers (see expectConforms).

const realFromSpy = vi.spyOn(supabaseAdmin, 'from').mockImplementation(() => {
  throw new Error('Real Supabase access is forbidden in tests');
});
const realRpcSpy = vi.spyOn(supabaseAdmin, 'rpc').mockImplementation(() => {
  throw new Error('Real Supabase RPC is forbidden in tests');
});

afterAll(() => {
  expect(realFromSpy).not.toHaveBeenCalled();
  expect(realRpcSpy).not.toHaveBeenCalled();
  realFromSpy.mockRestore();
  realRpcSpy.mockRestore();
});

let world: ReturnType<typeof createContractWorld>;
beforeEach(() => {
  world = createContractWorld();
});

const api = () => request(world.app);
const sessionBody = (device_id: string) => ({ device_id, device_name: 'Pixel 8' });

describe('OSP-96 conformance: one success per operation', () => {
  it('getHealth and getApiHealth', async () => {
    expectConforms('getHealth', await api().get('/health'));
    expectConforms('getApiHealth', await api().get('/api/v1/health'));
  });

  it('createSession as rescuer -> 200 with a 72 h offline mission grant', async () => {
    const res = await api().post('/api/v1/auth/session').set(rescuerAuth).send(sessionBody(RESCUER_DEVICE_ID));
    expectConforms('createSession', res);
    const grant = res.body.offline_mission_grant;
    expect(grant).toBeDefined();
    expect(Date.parse(grant.expires_at) - Date.parse(grant.authenticated_at)).toBe(OFFLINE_GRANT_TTL_MS);
  });

  it('createSession as coordinator -> 200 without a grant', async () => {
    const res = await api().post('/api/v1/auth/session').set(coordAuth).send(sessionBody(COORD_DEVICE_ID));
    expectConforms('createSession', res);
    expect(res.body).not.toHaveProperty('offline_mission_grant');
    expect(res.body.role).toBe('coordinator');
  });

  it('logout -> 204 without a body', async () => {
    expectConforms('logout', await api().post('/api/v1/auth/logout').set(rescuerAuth));
  });

  it('getMe', async () => {
    expectConforms('getMe', await api().get('/api/v1/auth/me').set(coordAuth));
  });

  it('syncBatch -> per-item results, including a rejected item with a reason', async () => {
    const res = await api()
      .post('/api/v1/sync')
      .set(rescuerAuth)
      .send({
        observations: [
          { raw_payload: packetB64({ sessionId: 0x01020304 }), rssi: -70, observed_at: new Date().toISOString() },
          { raw_payload: '@@@@', rssi: -70, observed_at: new Date().toISOString() },
        ],
      });
    expectConforms('syncBatch', res);
    expect(res.body.observations.map((o: { status: string }) => o.status)).toEqual(['created', 'rejected']);
  });

  it('listVictims and getVictim (with an observation and a field note)', async () => {
    await api()
      .post('/api/v1/sync')
      .set(rescuerAuth)
      .send({
        observations: [{ raw_payload: packetB64(), rssi: -60, observed_at: new Date().toISOString() }],
        field_notes: [
          {
            id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
            session_id: 305419896,
            note_text: 'two people, east side',
            created_at: new Date().toISOString(),
          },
        ],
      })
      .expect(200);

    const list = await api().get('/api/v1/victims').set(coordAuth);
    expectConforms('listVictims', list);
    const detail = await api().get(`/api/v1/victims/${RECORD_ID}`).set(adminAuth);
    expectConforms('getVictim', detail);
    expect(detail.body.victim.observations).toHaveLength(1);
    expect(detail.body.victim.field_notes).toHaveLength(1);
  });

  it('overrideVictim', async () => {
    const res = await api()
      .patch(`/api/v1/victims/${RECORD_ID}/override`)
      .set(coordAuth)
      .send({ payload: { headcount: 2 }, reason: 'confirmed on site' });
    expectConforms('overrideVictim', res);
  });

  it('createAssignment -> 201 stub', async () => {
    const res = await api()
      .post('/api/v1/assignments')
      .set(coordAuth)
      .send({ victim_id: RECORD_ID, rescuer_id: COORD_ID, note: 'go' });
    expectConforms('createAssignment', res);
  });

  it('listUsers and createUser', async () => {
    expectConforms('listUsers', await api().get('/api/v1/admin/users?limit=2&offset=1').set(adminAuth));
    const created = await api()
      .post('/api/v1/admin/users')
      .set(adminAuth)
      .send({ email: 'New@Connect.Internal', password: 'Sufficiently-Long-1', full_name: ' N ', role: 'rescuer' });
    expectConforms('createUser', created);
  });

  it('listUserDevices', async () => {
    const res = await api().get(`/api/v1/admin/users/${COORD_ID}/devices`).set(adminAuth);
    expectConforms('listUserDevices', res);
    expect(res.body.devices).toHaveLength(2);
  });

  it('revokeUserDevice -> REVOKED, then ALREADY_REVOKED', async () => {
    const url = `/api/v1/admin/users/${COORD_ID}/devices/${COORD_DEVICE_ID}/revoke`;
    const first = await api().post(url).set(adminAuth);
    expectConforms('revokeUserDevice', first);
    expect(first.body.status).toBe('REVOKED');
    const second = await api().post(url).set(adminAuth);
    expectConforms('revokeUserDevice', second);
    expect(second.body.status).toBe('ALREADY_REVOKED');
  });

  it('revokeAllUserSessions and reactivateUser', async () => {
    expectConforms('revokeAllUserSessions', await api().post(`/api/v1/admin/users/${COORD_ID}/revoke-all`).set(adminAuth));
    expectConforms('reactivateUser', await api().post(`/api/v1/admin/users/${COORD_ID}/reactivate`).set(adminAuth));
  });

  it('listAuditLogs (rows with metadata)', async () => {
    await api().post(`/api/v1/admin/users/${COORD_ID}/reactivate`).set(adminAuth).expect(200);
    const res = await api().get('/api/v1/admin/audit-logs').set(adminAuth);
    expectConforms('listAuditLogs', res);
    expect(res.body.logs.length).toBeGreaterThan(0);
  });

  it('every documented operation produced a conforming success above', () => {
    expect([...conformingSuccesses].sort()).toEqual(API_OPERATIONS.map((op) => op.operationId).sort());
  });
});

describe('OSP-96 conformance: representative errors', () => {
  const originalNodeEnv = env.NODE_ENV;
  afterEach(() => {
    env.NODE_ENV = originalNodeEnv;
  });

  it('400 invalid UUID path parameter', async () => {
    const res = await api().get('/api/v1/victims/not-a-uuid').set(coordAuth);
    expect(res.status).toBe(400);
    expectConforms('getVictim', res);
  });

  it('400 malformed JSON body, even on an endpoint that reads no body (/auth/me)', async () => {
    const res = await api()
      .get('/api/v1/auth/me')
      .set(coordAuth)
      .set('Content-Type', 'application/json')
      .send('{"broken":');
    expect(res.status).toBe(400);
    expectConforms('getMe', res);
  });

  it('401 without a token carries WWW-Authenticate', async () => {
    const res = await api().get('/api/v1/victims');
    expect(res.status).toBe(401);
    expectConforms('listVictims', res);
  });

  it('403 ROLE_FORBIDDEN for createUser with role administrator', async () => {
    const res = await api()
      .post('/api/v1/admin/users')
      .set(adminAuth)
      .send({ email: 'boss@connect.internal', password: 'Sufficiently-Long-1', full_name: 'B', role: 'administrator' });
    expect(res.status).toBe(403);
    expect(res.body.error_code).toBe('ROLE_FORBIDDEN');
    expectConforms('createUser', res);
  });

  it('403 DEVICE_REVOKED / ACCOUNT_DISABLED from the guard', async () => {
    await api().post(`/api/v1/admin/users/${COORD_ID}/devices/${COORD_DEVICE_ID}/revoke`).set(adminAuth).expect(200);
    const revoked = await api().get('/api/v1/victims').set(coordAuth);
    expect(revoked.body.error_code).toBe('DEVICE_REVOKED');
    expectConforms('listVictims', revoked);

    world.dir.profiles.get(ADMIN_ID)!.is_active = false;
    const disabled = await api().get('/api/v1/admin/users').set(adminAuth);
    expect(disabled.body.error_code).toBe('ACCOUNT_DISABLED');
    expectConforms('listUsers', disabled);
  });

  it('404 NOT_FOUND for a missing victim and a missing user', async () => {
    const victim = await api().get(`/api/v1/victims/${MISSING_ID}`).set(coordAuth);
    expect(victim.status).toBe(404);
    expectConforms('getVictim', victim);
    const user = await api().get(`/api/v1/admin/users/${MISSING_ID}/devices`).set(adminAuth);
    expect(user.status).toBe(404);
    expectConforms('listUserDevices', user);
  });

  it('409 CONFLICT for revoke-all on your own account and for a duplicate e-mail', async () => {
    const self = await api().post(`/api/v1/admin/users/${ADMIN_ID}/revoke-all`).set(adminAuth);
    expect(self.status).toBe(409);
    expectConforms('revokeAllUserSessions', self);

    world.authAdmin.failCreate = true;
    world.authAdmin.failCreateWith = 'email_exists';
    const duplicate = await api()
      .post('/api/v1/admin/users')
      .set(adminAuth)
      .send({ email: 'rescuer@connect.internal', password: 'Sufficiently-Long-1', full_name: 'R', role: 'rescuer' });
    expect(duplicate.status).toBe(409);
    expectConforms('createUser', duplicate);
  });

  it('429 RATE_LIMITED on the 11th POST /auth/session, with RateLimit-* and Retry-After', async () => {
    for (let i = 0; i < 10; i++) {
      expectConforms('createSession', await api().post('/api/v1/auth/session'));
    }
    const limited = await api().post('/api/v1/auth/session');
    expect(limited.status).toBe(429);
    expectConforms('createSession', limited);
  });

  it('500 INTERNAL_ERROR when a store fails', async () => {
    world.victims.listVictims = async () => {
      throw new AppError(500, 'INTERNAL_ERROR', 'An unexpected internal server error occurred.');
    };
    const res = await api().get('/api/v1/victims').set(coordAuth);
    expect(res.status).toBe(500);
    expectConforms('listVictims', res);
  });

  it('426 HTTPS_REQUIRED in production over plain HTTP, with Upgrade', async () => {
    env.NODE_ENV = 'production';
    const res = await request(createApp()).get('/health');
    expect(res.status).toBe(426);
    expectConforms('getHealth', res);
  });
});

import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { supabaseAdmin } from '../src/config/supabase.js';
import {
  DEVICE_ID as RESCUER_DEVICE_ID,
  OTHER_USER_ID as COORDINATOR_ID,
  OTHER_USER_TOKEN as COORDINATOR_TOKEN,
  TOKEN as RESCUER_TOKEN,
  USER_ID as RESCUER_ID,
  createFakeWorld,
  profile,
} from './helpers/osp60-fakes.js';
import { fakeAuditStore, fakeVictimStore } from './helpers/osp65-fakes.js';
import {
  ADMIN_ID,
  adminAuth,
  createDirectory,
  fakeAdminStore,
  fakeAuthAdmin,
  guardDepsFor,
} from './helpers/osp66-fakes.js';
import { expectConforms } from './helpers/osp96-contract.js';
import { packetB64 } from './helpers/sos-packet.js';

// OSP-96: end-to-end flows through the real app, every response checked against the
// documented contract. Revocation acceptance criteria stay in tests/osp66-admin-api.test.ts.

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

const COORDINATOR_DEVICE_ID = 'abababab-abab-4bab-8bab-abababababab';
const VICTIM_SESSION = 0x0a0b0c0d;

describe('OSP-96 flow: field to dashboard', () => {
  it('rescuer logs in and syncs; coordinator reviews, overrides and assigns; rescuer logs out', async () => {
    // Session world (osp60): bindings and LOGIN/LOGOUT rows are real state the guard reads.
    const world = createFakeWorld();
    world.tables.user_profiles.push(profile({ id: COORDINATOR_ID, full_name: 'Coordinator', role: 'coordinator' }));
    const audit = fakeAuditStore();
    const victims = fakeVictimStore([], audit);
    const app = createApp({
      authGuardDeps: world.deps,
      sessionStore: world.store,
      victimStore: victims,
      auditLogStore: audit,
    });
    const rescuer = { Authorization: `Bearer ${RESCUER_TOKEN}` };
    const coordinator = { Authorization: `Bearer ${COORDINATOR_TOKEN}` };

    // 1. Before login the token's session is not bound.
    const early = await request(app).get('/api/v1/auth/me').set(rescuer);
    expectConforms('getMe', early);
    expect(early.body.error_code).toBe('SESSION_NOT_BOUND');

    // 2. Rescuer binds the session and gets the offline grant.
    const login = await request(app)
      .post('/api/v1/auth/session')
      .set(rescuer)
      .send({ device_id: RESCUER_DEVICE_ID, device_name: 'Rescuer phone' });
    expectConforms('createSession', login);
    expect(login.body.offline_mission_grant).toBeDefined();

    const me = await request(app).get('/api/v1/auth/me').set(rescuer);
    expectConforms('getMe', me);
    expect(me.body).toEqual({ user_id: RESCUER_ID, role: 'rescuer', device_id: RESCUER_DEVICE_ID });

    // 3. Rescuer uploads one observation; a new victim record is created.
    const sync = await request(app)
      .post('/api/v1/sync')
      .set(rescuer)
      .send({
        observations: [
          {
            raw_payload: packetB64({ sessionId: VICTIM_SESSION }),
            rssi: -65,
            observed_at: new Date().toISOString(),
            location: { lat: 41.01, lon: 28.97, accuracy_m: 8 },
          },
        ],
      });
    expectConforms('syncBatch', sync);
    expect(sync.body).toEqual({ observations: [{ status: 'created' }], field_notes: [] });

    // 4. Coordinator binds a session (no grant) and reviews the record.
    const coordLogin = await request(app)
      .post('/api/v1/auth/session')
      .set(coordinator)
      .send({ device_id: COORDINATOR_DEVICE_ID, device_name: 'Dashboard' });
    expectConforms('createSession', coordLogin);
    expect(coordLogin.body).not.toHaveProperty('offline_mission_grant');

    const list = await request(app).get('/api/v1/victims').set(coordinator);
    expectConforms('listVictims', list);
    expect(list.body.victims).toHaveLength(1);
    const record = list.body.victims[0];
    expect(record).toMatchObject({ session_id: VICTIM_SESSION, observation_count: 1, rescuer_count: 1 });

    const detail = await request(app).get(`/api/v1/victims/${record.id}`).set(coordinator);
    expectConforms('getVictim', detail);
    expect(detail.body.victim.observations).toHaveLength(1);
    expect(detail.body.victim.observations[0]).toMatchObject({ rescuer_id: RESCUER_ID, location_lat: 41.01 });

    // 5. Override and (stub) assignment.
    const override = await request(app)
      .patch(`/api/v1/victims/${record.id}/override`)
      .set(coordinator)
      .send({ payload: { headcount: 3 }, reason: '  confirmed by voice contact  ' });
    expectConforms('overrideVictim', override);
    expect(override.body.victim.coordinator_override).toMatchObject({
      headcount: 3,
      _override: { by: COORDINATOR_ID, reason: 'confirmed by voice contact' },
    });

    const assignment = await request(app)
      .post('/api/v1/assignments')
      .set(coordinator)
      .send({ victim_id: record.id, rescuer_id: RESCUER_ID });
    expectConforms('createAssignment', assignment);
    expect(assignment.status).toBe(201);
    expect(assignment.body).toEqual({
      stub: true,
      persisted: false,
      assignment: { victim_id: record.id, rescuer_id: RESCUER_ID, assigned_by: COORDINATOR_ID },
    });

    // 6. A coordinator cannot upload field data.
    const coordSync = await request(app)
      .post('/api/v1/sync')
      .set(coordinator)
      .send({ observations: [{ raw_payload: packetB64(), rssi: -60, observed_at: new Date().toISOString() }] });
    expectConforms('syncBatch', coordSync);
    expect(coordSync.body.error_code).toBe('ROLE_FORBIDDEN');

    // 7. Rescuer logs out; the same token is no longer bound.
    const logout = await request(app).post('/api/v1/auth/logout').set(rescuer);
    expectConforms('logout', logout);
    expect(logout.status).toBe(204);

    const after = await request(app).get('/api/v1/auth/me').set(rescuer);
    expectConforms('getMe', after);
    expect(after.body.error_code).toBe('SESSION_NOT_BOUND');

    // The coordinator's session is untouched by the rescuer's logout.
    expectConforms('getMe', await request(app).get('/api/v1/auth/me').set(coordinator).expect(200));

    // 8. Audit trail. Session rows live in the session world, victim rows in the audit store;
    //    the stub assignment writes none.
    expect(world.tables.audit_logs.map((row) => [row.action_type, row.actor_user_id])).toEqual([
      ['LOGIN', RESCUER_ID],
      ['LOGIN', COORDINATOR_ID],
      ['LOGOUT', RESCUER_ID],
    ]);
    expect(audit.rows.map((row) => [row.action_type, row.actor.user_id, row.target_record_id ?? null])).toEqual([
      ['OBSERVATION_SYNC', RESCUER_ID, null],
      ['VICTIM_LIST_VIEW', COORDINATOR_ID, null],
      ['VICTIM_VIEW', COORDINATOR_ID, record.id],
      ['VICTIM_UPDATE', COORDINATOR_ID, record.id],
    ]);
  });
});

describe('OSP-96 flow: administrator provisioning', () => {
  it('administrator creates a coordinator, finds it in the list and in the audit log', async () => {
    const dir = createDirectory();
    const authAdmin = fakeAuthAdmin();
    const app = createApp({ authGuardDeps: guardDepsFor(dir), adminStore: fakeAdminStore(dir), authAdmin });

    const created = await request(app)
      .post('/api/v1/admin/users')
      .set(adminAuth)
      .send({
        email: '  Field.Lead@Connect.Internal ',
        password: 'Sufficiently-Long-1',
        full_name: '  Field Lead ',
        role: 'coordinator',
      });
    expectConforms('createUser', created);
    expect(created.status).toBe(201);
    const newId: string = created.body.user.id;
    expect(created.body.user).toEqual({
      id: newId,
      email: 'field.lead@connect.internal',
      full_name: 'Field Lead',
      role: 'coordinator',
      is_active: true,
    });

    const list = await request(app).get('/api/v1/admin/users?limit=100').set(adminAuth);
    expectConforms('listUsers', list);
    expect(list.body.users.map((u: { id: string }) => u.id)).toContain(newId);
    expect(list.body).toMatchObject({ limit: 100, offset: 0 });

    const devices = await request(app).get(`/api/v1/admin/users/${newId}/devices`).set(adminAuth);
    expectConforms('listUserDevices', devices);
    expect(devices.body.devices).toEqual([]);

    const logs = await request(app)
      .get(`/api/v1/admin/audit-logs?action_type=USER_CREATED&target_record_id=${newId}`)
      .set(adminAuth);
    expectConforms('listAuditLogs', logs);
    expect(logs.body.logs).toHaveLength(1);
    expect(logs.body.logs[0]).toMatchObject({
      action_type: 'USER_CREATED',
      actor_user_id: ADMIN_ID,
      actor_role: 'administrator',
      target_record_id: newId,
      metadata: { role: 'coordinator' },
    });
  });
});

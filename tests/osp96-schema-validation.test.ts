import { describe, expect, it } from 'vitest';
import { envSchema } from '../src/config/env.js';
import {
  auditLogsQuerySchema,
  createUserBodySchema,
  deviceIdParamSchema,
  listUsersQuerySchema,
  userIdParamSchema,
} from '../src/schemas/admin.js';
import { DEVICE_NAME_MAX_LENGTH, sessionRequestSchema } from '../src/schemas/auth-session.js';
import { assignmentBodySchema, victimIdParamSchema, victimOverrideBodySchema } from '../src/schemas/business.js';
import {
  SYNC_REJECT_REASONS,
  errorResponseSchema,
  meResponseSchema,
  sessionResponseSchema,
  syncResponseSchema,
  victimRecordSchema,
} from '../src/schemas/responses.js';
import { APP_ROLES, AUDIT_ACTION_TYPES } from '../src/types/database.js';
import { victim } from './helpers/osp65-fakes.js';

// OSP-96: unit checks of the request, environment and response schemas the document is built
// from. Only rules not already covered elsewhere (POST /sync body: osp97-sync-schema; session
// body over HTTP: osp60-auth-session; required env vars: health.test.ts).

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const ok = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) => schema.safeParse(value).success;

describe('OSP-96 schema: sessionRequestSchema', () => {
  it('strips unknown keys and trims device_name', () => {
    expect(sessionRequestSchema.parse({ device_id: UUID, device_name: '  Pixel 8 ', user_id: UUID_2 })).toEqual({
      device_id: UUID,
      device_name: 'Pixel 8',
    });
  });

  it('device_name length is bounded by DEVICE_NAME_MAX_LENGTH after trimming', () => {
    const name = (n: number) => 'x'.repeat(n);
    expect(ok(sessionRequestSchema, { device_id: UUID, device_name: name(DEVICE_NAME_MAX_LENGTH) })).toBe(true);
    expect(ok(sessionRequestSchema, { device_id: UUID, device_name: ` ${name(DEVICE_NAME_MAX_LENGTH)} ` })).toBe(true);
    expect(ok(sessionRequestSchema, { device_id: UUID, device_name: name(DEVICE_NAME_MAX_LENGTH + 1) })).toBe(false);
    expect(ok(sessionRequestSchema, { device_id: 'not-a-uuid', device_name: 'x' })).toBe(false);
  });
});

describe('OSP-96 schema: victimOverrideBodySchema', () => {
  it.each([
    ['empty payload', { payload: {} }],
    ['array payload', { payload: ['x'] }],
    ['string payload', { payload: 'x' }],
    ['missing payload', { reason: 'x' }],
    ['unknown key', { payload: { a: 1 }, extra: true }],
    ['blank reason', { payload: { a: 1 }, reason: '   ' }],
    ['reason of 501 chars', { payload: { a: 1 }, reason: 'r'.repeat(501) }],
  ])('rejects %s', (_name, body) => {
    expect(ok(victimOverrideBodySchema, body)).toBe(false);
  });

  it('accepts an optional reason of up to 500 chars and trims it', () => {
    expect(victimOverrideBodySchema.parse({ payload: { a: 1 } })).toEqual({ payload: { a: 1 } });
    expect(victimOverrideBodySchema.parse({ payload: { a: 1 }, reason: '  why  ' }).reason).toBe('why');
    expect(ok(victimOverrideBodySchema, { payload: { a: 1 }, reason: 'r'.repeat(500) })).toBe(true);
  });
});

describe('OSP-96 schema: assignmentBodySchema', () => {
  it('requires both UUIDs; note is optional, trimmed and at most 500 chars; strict', () => {
    expect(assignmentBodySchema.parse({ victim_id: UUID, rescuer_id: UUID_2, note: '  go  ' })).toEqual({
      victim_id: UUID,
      rescuer_id: UUID_2,
      note: 'go',
    });
    expect(ok(assignmentBodySchema, { victim_id: UUID, rescuer_id: UUID_2 })).toBe(true);
    expect(ok(assignmentBodySchema, { victim_id: UUID, rescuer_id: UUID_2, note: 'n'.repeat(500) })).toBe(true);
    expect(ok(assignmentBodySchema, { victim_id: UUID, rescuer_id: UUID_2, note: 'n'.repeat(501) })).toBe(false);
    expect(ok(assignmentBodySchema, { victim_id: UUID, rescuer_id: 'x' })).toBe(false);
    expect(ok(assignmentBodySchema, { victim_id: UUID })).toBe(false);
    expect(ok(assignmentBodySchema, { victim_id: UUID, rescuer_id: UUID_2, assigned_by: UUID })).toBe(false);
  });
});

describe('OSP-96 schema: id path parameters', () => {
  it.each([
    ['victimIdParamSchema', victimIdParamSchema],
    ['userIdParamSchema', userIdParamSchema],
    ['deviceIdParamSchema', deviceIdParamSchema],
  ])('%s accepts UUIDs (current behaviour: upper case too) and rejects anything else', (_name, schema) => {
    expect(ok(schema, UUID)).toBe(true);
    expect(ok(schema, 'ABCDEFAB-ABCD-4BCD-8BCD-ABCDEFABCDEF')).toBe(true);
    for (const bad of ['', 'abc', `${UUID}x`, '1', ' 11111111-1111-4111-8111-111111111111']) {
      expect(ok(schema, bad), bad).toBe(false);
    }
  });
});

describe('OSP-96 schema: createUserBodySchema', () => {
  const valid = { email: 'a@connect.internal', password: 'p'.repeat(10), full_name: 'A', role: 'rescuer' };

  it('trims and lower-cases the e-mail, trims full_name and strips unknown keys (not strict)', () => {
    expect(
      createUserBodySchema.parse({ ...valid, email: '  Mixed.Case@Connect.Internal ', full_name: '  Ayşe  ', is_active: false }),
    ).toEqual({ ...valid, email: 'mixed.case@connect.internal', full_name: 'Ayşe' });
  });

  it('e-mail must be valid and at most 254 chars', () => {
    expect(ok(createUserBodySchema, { ...valid, email: 'not-an-email' })).toBe(false);
    // 64-char local part, 63-char labels: syntactically valid at any of these lengths.
    const email = (length: number) =>
      `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(length - 64 - 1 - 63 - 1 - 63 - 1 - 3)}.io`;
    expect(email(254)).toHaveLength(254);
    expect(ok(createUserBodySchema, { ...valid, email: email(254) })).toBe(true);
    expect(ok(createUserBodySchema, { ...valid, email: email(255) })).toBe(false);
  });

  it('password is 10..72 chars', () => {
    for (const [length, expected] of [[9, false], [10, true], [72, true], [73, false]] as const) {
      expect(ok(createUserBodySchema, { ...valid, password: 'p'.repeat(length) }), String(length)).toBe(expected);
    }
  });

  it('full_name is 1..100 chars after trimming', () => {
    expect(ok(createUserBodySchema, { ...valid, full_name: '   ' })).toBe(false);
    expect(ok(createUserBodySchema, { ...valid, full_name: 'n'.repeat(100) })).toBe(true);
    expect(ok(createUserBodySchema, { ...valid, full_name: ` ${'n'.repeat(100)} ` })).toBe(true);
    expect(ok(createUserBodySchema, { ...valid, full_name: 'n'.repeat(101) })).toBe(false);
  });

  it('every APP_ROLES value passes the schema (administrator is refused by the route, not here)', () => {
    for (const role of APP_ROLES) expect(ok(createUserBodySchema, { ...valid, role }), role).toBe(true);
    expect(ok(createUserBodySchema, { ...valid, role: 'superuser' })).toBe(false);
  });
});

describe('OSP-96 schema: listUsersQuerySchema', () => {
  it('defaults to limit 50, offset 0 and coerces query strings', () => {
    expect(listUsersQuerySchema.parse({})).toEqual({ limit: 50, offset: 0 });
    expect(listUsersQuerySchema.parse({ limit: '100', offset: '100000' })).toEqual({ limit: 100, offset: 100000 });
    expect(listUsersQuerySchema.parse({ limit: '1' })).toEqual({ limit: 1, offset: 0 });
  });

  it.each([
    ['limit 0', { limit: '0' }],
    ['limit 101', { limit: '101' }],
    ['limit 1.5', { limit: '1.5' }],
    ['limit abc', { limit: 'abc' }],
    ['offset -1', { offset: '-1' }],
    ['offset 100001', { offset: '100001' }],
  ])('rejects %s', (_name, query) => {
    expect(ok(listUsersQuerySchema, query)).toBe(false);
  });
});

describe('OSP-96 schema: auditLogsQuerySchema', () => {
  it('accepts every AUDIT_ACTION_TYPES value and rejects others', () => {
    for (const action_type of AUDIT_ACTION_TYPES) expect(ok(auditLogsQuerySchema, { action_type })).toBe(true);
    expect(ok(auditLogsQuerySchema, { action_type: 'login' })).toBe(false);
  });

  it('actor_user_id and target_record_id must be UUIDs', () => {
    expect(ok(auditLogsQuerySchema, { actor_user_id: UUID, target_record_id: UUID_2 })).toBe(true);
    expect(ok(auditLogsQuerySchema, { actor_user_id: 'me' })).toBe(false);
    expect(ok(auditLogsQuerySchema, { target_record_id: '42' })).toBe(false);
  });

  it('from / to accept UTC (Z) timestamps only; an offset such as +03:00 is rejected', () => {
    expect(ok(auditLogsQuerySchema, { from: '2026-11-20T00:00:00Z', to: '2026-11-21T00:00:00.123Z' })).toBe(true);
    expect(ok(auditLogsQuerySchema, { from: '2026-11-20T03:00:00+03:00' })).toBe(false);
    expect(ok(auditLogsQuerySchema, { to: '2026-11-20' })).toBe(false);
  });

  it('shares the paging rules with the user list', () => {
    expect(auditLogsQuerySchema.parse({})).toEqual({ limit: 50, offset: 0 });
    expect(ok(auditLogsQuerySchema, { limit: '101' })).toBe(false);
  });
});

describe('OSP-96 schema: envSchema', () => {
  const required = {
    SUPABASE_URL: 'https://x.supabase.co',
    SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_ROLE_KEY: 'service',
    DATABASE_URL: 'postgresql://localhost/db',
  };

  it('applies the defaults (development, port 3000, localhost dashboard, no proxy)', () => {
    expect(envSchema.parse(required)).toMatchObject({
      NODE_ENV: 'development',
      PORT: 3000,
      CORS_ORIGIN: 'http://localhost:5173',
      TRUST_PROXY: 0,
    });
    expect(envSchema.parse({ ...required, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
  });

  it.each([
    ['NODE_ENV staging', { NODE_ENV: 'staging' }],
    ['TRUST_PROXY -1', { TRUST_PROXY: '-1' }],
    ['TRUST_PROXY true', { TRUST_PROXY: 'true' }],
    ['CORS_ORIGIN not a URL', { CORS_ORIGIN: 'dashboard' }],
  ])('rejects %s', (_name, overrides) => {
    expect(ok(envSchema, { ...required, ...overrides })).toBe(false);
  });
});

describe('OSP-96 schema: response schemas', () => {
  it('the osp65 victim() fake is a valid VictimRecord', () => {
    expect(victimRecordSchema.safeParse(victim()).success).toBe(true);
    expect(victimRecordSchema.safeParse({ ...victim(), extra: 1 }).success).toBe(false);
  });

  it('MeResponse never carries session_id', () => {
    const me = { user_id: UUID, role: 'rescuer', device_id: UUID_2 };
    expect(meResponseSchema.safeParse(me).success).toBe(true);
    expect(meResponseSchema.safeParse({ ...me, session_id: UUID }).success).toBe(false);
  });

  it('SessionResponse: grant optional, but a grant must be complete', () => {
    const base = { user_id: UUID, role: 'coordinator', device_id: UUID_2 };
    const grant = {
      user_id: UUID,
      device_id: UUID_2,
      authenticated_at: '2026-11-22T10:00:00.000Z',
      expires_at: '2026-11-25T10:00:00.000Z',
    };
    expect(sessionResponseSchema.safeParse(base).success).toBe(true);
    expect(sessionResponseSchema.safeParse({ ...base, offline_mission_grant: grant }).success).toBe(true);
    const { expires_at: _drop, ...partial } = grant;
    expect(sessionResponseSchema.safeParse({ ...base, offline_mission_grant: partial }).success).toBe(false);
    expect(
      sessionResponseSchema.safeParse({ ...base, offline_mission_grant: { ...grant, authenticated_at: '2026-11-22 10:00' } })
        .success,
    ).toBe(false);
  });

  it('ErrorResponse rejects an unknown error_code and extra fields', () => {
    expect(errorResponseSchema.safeParse({ error_code: 'NOT_FOUND', message: 'x' }).success).toBe(true);
    expect(errorResponseSchema.safeParse({ error_code: 'TEAPOT', message: 'x' }).success).toBe(false);
    expect(errorResponseSchema.safeParse({ error_code: 'NOT_FOUND', message: 'x', details: [] }).success).toBe(false);
  });

  it('SyncResponse accepts every SYNC_REJECT_REASONS value on rejected items', () => {
    for (const reason of SYNC_REJECT_REASONS) {
      const body = { observations: [{ status: 'rejected', reason }], field_notes: [{ status: 'rejected', reason }] };
      expect(syncResponseSchema.safeParse(body).success, reason).toBe(true);
    }
    expect(syncResponseSchema.safeParse({ observations: [{ status: 'rejected', reason: 'NOPE' }], field_notes: [] }).success).toBe(
      false,
    );
    expect(syncResponseSchema.safeParse({ observations: [], field_notes: [{ status: 'updated' }] }).success).toBe(false);
  });
});

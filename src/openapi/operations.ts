import { z, type AnyZodObject, type ZodTypeAny } from 'zod';
import {
  auditLogsQuerySchema,
  createUserBodySchema,
  deviceIdParamSchema,
  listUsersQuerySchema,
  userIdParamSchema,
} from '../schemas/admin.js';
import { sessionRequestSchema } from '../schemas/auth-session.js';
import {
  assignmentBodySchema,
  syncBodySchema,
  victimIdParamSchema,
  victimOverrideBodySchema,
} from '../schemas/business.js';
import {
  adminDeviceListResponseSchema,
  adminUserListResponseSchema,
  apiHealthResponseSchema,
  assignmentStubResponseSchema,
  auditLogListResponseSchema,
  createUserResponseSchema,
  healthResponseSchema,
  meResponseSchema,
  revokeDeviceResponseSchema,
  sessionResponseSchema,
  syncResponseSchema,
  userDisabledResponseSchema,
  userReactivatedResponseSchema,
  victimDetailResponseSchema,
  victimListResponseSchema,
  victimOverrideResponseSchema,
} from '../schemas/responses.js';
import type { AppRole } from '../types/database.js';
import type { ErrorCode } from '../types/errors.js';

/**
 * OSP-96: the single list of documented operations. `buildOpenApiDocument()` turns it into the
 * OpenAPI document, and the tests check it against the routes the app really registers, so an
 * endpoint cannot be added (or removed) without updating this table.
 *
 * Request schemas are the SAME instances the routes validate with; nothing is redeclared here.
 */

export type HttpMethod = 'get' | 'post' | 'patch';

/**
 * - `none`:    public, no token.
 * - `token`:   valid Bearer token, no device binding yet (POST /api/v1/auth/session only).
 * - `session`: OSP-61 guard: token + active account + session bound to a non-revoked device.
 */
export type AuthMode = 'none' | 'token' | 'session';

/** Statuses whose error codes depend on the operation; the shared ones are added by the builder. */
export type OperationErrorStatus = 400 | 403 | 404 | 409;

export interface ApiOperation {
  operationId: string;
  method: HttpMethod;
  /** Full path in OpenAPI form, e.g. `/api/v1/victims/{id}`. */
  path: string;
  tags: [string];
  summary: string;
  description?: string;
  auth: AuthMode;
  /** Roles allowed by `requireRole`; any other role gets 403 ROLE_FORBIDDEN. */
  roles?: readonly AppRole[];
  /** Counted by the OSP-64 auth rate limiter (429 RATE_LIMITED). */
  rateLimited?: boolean;
  /** Validated but not persisted (published as `x-stub: true`). */
  stub?: boolean;
  request?: {
    params?: AnyZodObject;
    query?: AnyZodObject;
    body?: ZodTypeAny;
  };
  success: {
    status: 200 | 201 | 204;
    description: string;
    schema?: ZodTypeAny;
    /** The response carries `Cache-Control: no-store`. */
    noStore?: boolean;
  };
  errors?: Partial<Record<OperationErrorStatus, readonly ErrorCode[]>>;
}

const victimIdParams = z.object({ id: victimIdParamSchema });
const userIdParams = z.object({ id: userIdParamSchema });
const userDeviceParams = z.object({ id: userIdParamSchema, deviceId: deviceIdParamSchema });

const COORDINATOR_OR_ADMIN: readonly AppRole[] = ['coordinator', 'administrator'];
const ADMIN_ONLY: readonly AppRole[] = ['administrator'];

export const API_OPERATIONS: readonly ApiOperation[] = [
  {
    operationId: 'getHealth',
    method: 'get',
    path: '/health',
    tags: ['Health'],
    summary: 'Liveness check',
    description: 'Used by the Render health check. No token, no rate limit.',
    auth: 'none',
    success: { status: 200, description: 'The service is running.', schema: healthResponseSchema },
  },
  {
    operationId: 'getApiHealth',
    method: 'get',
    path: '/api/v1/health',
    tags: ['Health'],
    summary: 'API v1 liveness check',
    description: 'Public. Only the exact path matches; `/api/v1/health/` hits the guard (401).',
    auth: 'none',
    success: { status: 200, description: 'API v1 is available.', schema: apiHealthResponseSchema },
  },
  {
    operationId: 'createSession',
    method: 'post',
    path: '/api/v1/auth/session',
    tags: ['Auth'],
    summary: 'Bind the access token session to a device (login)',
    description: [
      'Call once after Supabase sign-in, before any other protected endpoint. Binds the',
      "token's `session_id` to `device_id` and writes a `LOGIN` audit row in the same transaction.",
      '',
      'Order: token (401) -> body (400) -> account (403 `ACCOUNT_DISABLED`) -> device',
      '(403 `DEVICE_REVOKED`). A malformed JSON body is rejected with 400 even before the token',
      'check. Unknown body keys are ignored. Only rescuers receive `offline_mission_grant`',
      '(valid for 72 hours); coordinators and administrators get 200 without it.',
    ].join('\n'),
    auth: 'token',
    rateLimited: true,
    request: { body: sessionRequestSchema },
    success: {
      status: 200,
      description: 'Session bound to the device.',
      schema: sessionResponseSchema,
      noStore: true,
    },
  },
  {
    operationId: 'logout',
    method: 'post',
    path: '/api/v1/auth/logout',
    tags: ['Auth'],
    summary: 'Unbind this session (logout)',
    description:
      'Clears the device binding of this session only and writes a `LOGOUT` audit row. No body.',
    auth: 'session',
    rateLimited: true,
    success: { status: 204, description: 'Logged out. No body.' },
  },
  {
    operationId: 'getMe',
    method: 'get',
    path: '/api/v1/auth/me',
    tags: ['Auth'],
    summary: 'Current session check',
    description: [
      'Lightweight check used by the web dashboard to detect a revoked device or account.',
      'Writes no audit row and is not counted by the auth rate limiter.',
    ].join('\n'),
    auth: 'session',
    success: {
      status: 200,
      description: 'The session is valid.',
      schema: meResponseSchema,
      noStore: true,
    },
  },
  {
    operationId: 'syncBatch',
    method: 'post',
    path: '/api/v1/sync',
    tags: ['Sync'],
    summary: 'Upload a batch of BLE observations and field notes',
    description: [
      'A structurally invalid body (wrong type, too many items, unknown field, empty batch)',
      'rejects the whole request with 400 and nothing is stored. Items that are valid JSON but',
      'cannot be processed (for example an undecodable packet) are answered individually with',
      '`status: rejected` and a `reason`; the other items are processed. Results are returned in',
      'request order.',
    ].join('\n'),
    auth: 'session',
    roles: ['rescuer'],
    request: { body: syncBodySchema },
    success: { status: 200, description: 'Per-item results.', schema: syncResponseSchema },
  },
  {
    operationId: 'listVictims',
    method: 'get',
    path: '/api/v1/victims',
    tags: ['Victims'],
    summary: 'List victim records',
    description: 'Writes one `VICTIM_LIST_VIEW` audit row per call.',
    auth: 'session',
    roles: COORDINATOR_OR_ADMIN,
    success: {
      status: 200,
      description: 'Victim records with observation, rescuer and field note counts.',
      schema: victimListResponseSchema,
      noStore: true,
    },
  },
  {
    operationId: 'getVictim',
    method: 'get',
    path: '/api/v1/victims/{id}',
    tags: ['Victims'],
    summary: 'Get one victim record with observations and field notes',
    description: 'Writes a `VICTIM_VIEW` audit row.',
    auth: 'session',
    roles: COORDINATOR_OR_ADMIN,
    request: { params: victimIdParams },
    success: {
      status: 200,
      description: 'The victim record.',
      schema: victimDetailResponseSchema,
      noStore: true,
    },
    errors: { 404: ['NOT_FOUND'] },
  },
  {
    operationId: 'overrideVictim',
    method: 'patch',
    path: '/api/v1/victims/{id}/override',
    tags: ['Victims'],
    summary: 'Apply coordinator overrides to a victim record',
    description: [
      'Merges `payload` into `coordinator_override` and writes a `VICTIM_UPDATE` audit row in the',
      'same transaction. Administrators are read-only and get 403.',
    ].join('\n'),
    auth: 'session',
    roles: ['coordinator'],
    request: { params: victimIdParams, body: victimOverrideBodySchema },
    success: {
      status: 200,
      description: 'The updated victim record.',
      schema: victimOverrideResponseSchema,
    },
    errors: { 404: ['NOT_FOUND'] },
  },
  {
    operationId: 'createAssignment',
    method: 'post',
    path: '/api/v1/assignments',
    tags: ['Assignments'],
    summary: 'Assign a rescuer to a victim record (stub)',
    description: 'STUB: the body is validated and echoed back; nothing is stored or audited yet.',
    auth: 'session',
    roles: ['coordinator'],
    stub: true,
    request: { body: assignmentBodySchema },
    success: {
      status: 201,
      description: 'Assignment accepted (not persisted).',
      schema: assignmentStubResponseSchema,
    },
  },
  {
    operationId: 'listUsers',
    method: 'get',
    path: '/api/v1/admin/users',
    tags: ['Admin'],
    summary: 'List user accounts',
    description: 'Paged, newest first.',
    auth: 'session',
    roles: ADMIN_ONLY,
    request: { query: listUsersQuerySchema },
    success: {
      status: 200,
      description: 'One page of users.',
      schema: adminUserListResponseSchema,
      noStore: true,
    },
  },
  {
    operationId: 'createUser',
    method: 'post',
    path: '/api/v1/admin/users',
    tags: ['Admin'],
    summary: 'Create a rescuer or coordinator account',
    description: [
      "`role: 'administrator'` passes validation but is refused with 403 `ROLE_FORBIDDEN` before",
      'any account is created. A duplicate e-mail address answers 409 `CONFLICT`. Writes a',
      '`USER_CREATED` audit row.',
    ].join('\n'),
    auth: 'session',
    roles: ADMIN_ONLY,
    request: { body: createUserBodySchema },
    success: {
      status: 201,
      description: 'Account created.',
      schema: createUserResponseSchema,
      noStore: true,
    },
    errors: { 409: ['CONFLICT'] },
  },
  {
    operationId: 'listUserDevices',
    method: 'get',
    path: '/api/v1/admin/users/{id}/devices',
    tags: ['Admin'],
    summary: "List a user's devices",
    description: 'Session ids are never returned; `has_session` tells whether one is bound.',
    auth: 'session',
    roles: ADMIN_ONLY,
    request: { params: userIdParams },
    success: {
      status: 200,
      description: 'Devices of the user.',
      schema: adminDeviceListResponseSchema,
      noStore: true,
    },
    errors: { 404: ['NOT_FOUND'] },
  },
  {
    operationId: 'revokeUserDevice',
    method: 'post',
    path: '/api/v1/admin/users/{id}/devices/{deviceId}/revoke',
    tags: ['Admin'],
    summary: 'Revoke a single device',
    description: [
      'The next call from that device answers 403 `DEVICE_REVOKED`; other devices keep working.',
      'Idempotent: a second call answers `ALREADY_REVOKED` and writes no audit row.',
    ].join('\n'),
    auth: 'session',
    roles: ADMIN_ONLY,
    request: { params: userDeviceParams },
    success: {
      status: 200,
      description: 'The device is revoked.',
      schema: revokeDeviceResponseSchema,
      noStore: true,
    },
    errors: { 404: ['NOT_FOUND'] },
  },
  {
    operationId: 'revokeAllUserSessions',
    method: 'post',
    path: '/api/v1/admin/users/{id}/revoke-all',
    tags: ['Admin'],
    summary: 'Disable an account and revoke all of its sessions',
    description: [
      'Every session of the user answers 403 `ACCOUNT_DISABLED` from the next call, and new',
      'sign-ins are blocked. Targeting your own account answers 409 `CONFLICT`.',
    ].join('\n'),
    auth: 'session',
    roles: ADMIN_ONLY,
    request: { params: userIdParams },
    success: {
      status: 200,
      description: 'The account is disabled.',
      schema: userDisabledResponseSchema,
      noStore: true,
    },
    errors: { 404: ['NOT_FOUND'], 409: ['CONFLICT'] },
  },
  {
    operationId: 'reactivateUser',
    method: 'post',
    path: '/api/v1/admin/users/{id}/reactivate',
    tags: ['Admin'],
    summary: 'Re-enable a disabled account',
    description: 'Tokens issued before the account was disabled stay invalid; sign in again.',
    auth: 'session',
    roles: ADMIN_ONLY,
    request: { params: userIdParams },
    success: {
      status: 200,
      description: 'The account is active again.',
      schema: userReactivatedResponseSchema,
      noStore: true,
    },
    errors: { 404: ['NOT_FOUND'] },
  },
  {
    operationId: 'listAuditLogs',
    method: 'get',
    path: '/api/v1/admin/audit-logs',
    tags: ['Admin'],
    summary: 'List audit log rows',
    description: 'Filtered and paged. `from` / `to` must be UTC timestamps ending in `Z`.',
    auth: 'session',
    roles: ADMIN_ONLY,
    request: { query: auditLogsQuerySchema },
    success: {
      status: 200,
      description: 'One page of audit rows.',
      schema: auditLogListResponseSchema,
      noStore: true,
    },
  },
];

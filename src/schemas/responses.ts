import '../openapi/zod-extend.js';
import { z } from 'zod';
import { ACTIVITY_STATE_NAMES, REJECT_REASONS } from '../protocol/sos-codec.js';
import type { SessionResponse } from '../routes/auth.js';
import type { AdminDeviceRow, AdminUserRow } from '../services/admin-store.js';
import type { OfflineMissionGrant } from '../services/offline-grant.js';
import type { SyncRejectReason, SyncResponse } from '../services/sync-batch.js';
import {
  APP_ROLES,
  AUDIT_ACTION_TYPES,
  type AuditLog,
  type FieldNote,
  type FieldNoteSyncStatus,
  type ObservationSyncStatus,
  type RescuerObservation,
  type VictimDetail,
  type VictimRecord,
  type VictimSummary,
} from '../types/database.js';
import { ERROR_CODES, type ErrorResponsePayload } from '../types/errors.js';

/**
 * OSP-96: response bodies of every documented endpoint, as Zod schemas. They feed the OpenAPI
 * document (src/openapi/document.ts) and the response conformance tests; routes only import
 * the inferred TYPES (`satisfies ...`), so nothing here runs on the request path.
 *
 * All objects are `.strict()`: a field that reaches a response without being added here fails
 * the conformance tests instead of silently going undocumented. The type assertions at the end
 * of the file break the build when a schema and its TypeScript type drift apart.
 */

const uuid = z.string().uuid();
/** ISO 8601 with an offset (`Z` or `±hh:mm`), as PostgreSQL / `toISOString()` produce it. */
const timestamp = z.string().datetime({ offset: true });
const int = z.number().int();
const jsonObject = z.record(z.string(), z.unknown());
const appRole = z.enum(APP_ROLES);

/** Item status of POST /api/v1/sync (rescuer_observations.merge_status + `rejected`). */
export const OBSERVATION_SYNC_STATUSES = [
  'created',
  'updated',
  'duplicate',
  'stale',
  'suspicious',
  'rejected',
] as const;
export const FIELD_NOTE_SYNC_STATUSES = ['created', 'duplicate', 'rejected'] as const;
/** Packet codes (sos-codec) + server checks (sync-batch) + SQL checks (sync_batch_audited). */
export const SYNC_REJECT_REASONS = [
  ...REJECT_REASONS,
  'ENCODING',
  'OBSERVED_AT_RANGE',
  'CREATED_AT_RANGE',
  'UNKNOWN_SESSION',
  'ID_CONFLICT',
] as const;

// --- Health ------------------------------------------------------------------------------

export const healthResponseSchema = z
  .object({ status: z.literal('ok'), service: z.literal('connect-backend') })
  .strict()
  .openapi('HealthResponse');

export const apiHealthResponseSchema = z
  .object({
    status: z.literal('ok'),
    service: z.literal('connect-backend'),
    version: z.literal('v1'),
  })
  .strict()
  .openapi('ApiHealthResponse');

// --- Auth --------------------------------------------------------------------------------

export const offlineMissionGrantSchema = z
  .object({
    user_id: uuid,
    device_id: uuid,
    authenticated_at: timestamp.openapi({
      description: 'Moment the session was bound (UTC, `Z` offset).',
    }),
    expires_at: timestamp.openapi({ description: 'Always exactly `authenticated_at` + 72 h.' }),
  })
  .strict()
  .openapi('OfflineMissionGrant', {
    description:
      'UNSIGNED grant that lets the Android app keep working offline for up to 72 hours.',
  });

export const sessionResponseSchema = z
  .object({
    user_id: uuid,
    role: appRole,
    device_id: uuid,
    offline_mission_grant: offlineMissionGrantSchema
      .optional()
      .openapi({ description: "Present only when `role` is `'rescuer'`." }),
  })
  .strict()
  .openapi('SessionResponse');

export const meResponseSchema = z
  .object({ user_id: uuid, role: appRole, device_id: uuid })
  .strict()
  .openapi('MeResponse');

// --- Sync --------------------------------------------------------------------------------

const syncRejectReason = z.enum(SYNC_REJECT_REASONS).openapi({
  description: 'Set only when `status` is `rejected`.',
});

export const syncResponseSchema = z
  .object({
    observations: z
      .object({ status: z.enum(OBSERVATION_SYNC_STATUSES), reason: syncRejectReason.optional() })
      .strict()
      .array(),
    field_notes: z
      .object({ status: z.enum(FIELD_NOTE_SYNC_STATUSES), reason: syncRejectReason.optional() })
      .strict()
      .array(),
  })
  .strict()
  .openapi('SyncResponse', {
    description: 'One result per submitted item, in request order.',
  });

// --- Victims -----------------------------------------------------------------------------

/** VictimRecord fields, inlined into VictimSummary / VictimDetail (no `allOf`, so each is strict). */
const victimRecordShape = {
  id: uuid,
  session_id: int,
  last_seq_num: int,
  first_seen_at: timestamp,
  seq_first_seen_at: timestamp,
  last_seen_at: timestamp,
  protocol_version: int,
  seg_idx: int,
  seg_total: int,
  headcount: int,
  battery_pct: int,
  sos_duration_min: int,
  baro_pressure_raw: int,
  baro_pressure: z.number().nullable().openapi({ description: 'hPa; null when not available.' }),
  activity_state: z.enum(ACTIVITY_STATE_NAMES),
  baro_calibrated: z.boolean(),
  consent_mask: int,
  // Health fields are null when the matching consent bit is 0 (AC-27).
  blood_type: int.nullable(),
  age_group: int.nullable(),
  gender: int.nullable(),
  allergy_flags: int.nullable(),
  chronic_flags: int.nullable(),
  last_rssi: int,
  last_hop_count: int,
  suspicious_flag: z.boolean(),
  suspicious_at: timestamp.nullable(),
  coordinator_override: jsonObject.openapi({
    description: 'Coordinator overrides, plus `_override: { by, at, reason? }`.',
  }),
  created_by: uuid.nullable(),
  created_at: timestamp,
  updated_at: timestamp,
};

export const victimRecordSchema = z.object(victimRecordShape).strict().openapi('VictimRecord');

export const victimSummarySchema = z
  .object({
    ...victimRecordShape,
    observation_count: int,
    rescuer_count: int,
    field_note_count: int,
  })
  .strict()
  .openapi('VictimSummary');

export const rescuerObservationSchema = z
  .object({
    id: uuid,
    session_id: int,
    seq_num: int,
    rescuer_id: uuid.nullable(),
    device_id: uuid.nullable(),
    raw_payload: z.string(),
    ttl: int,
    hop_count: int,
    reported_hop_count: int.nullable(),
    rssi: int,
    location_lat: z.number().nullable(),
    location_lon: z.number().nullable(),
    location_accuracy_m: z.number().nullable(),
    merge_status: z.enum(OBSERVATION_SYNC_STATUSES).exclude(['rejected']),
    observed_at: timestamp,
    received_at: timestamp,
  })
  .strict()
  .openapi('RescuerObservation');

export const fieldNoteSchema = z
  .object({
    id: uuid,
    session_id: int,
    rescuer_id: uuid.nullable(),
    note_text: z.string(),
    created_at: timestamp,
    received_at: timestamp,
  })
  .strict()
  .openapi('FieldNote');

export const victimDetailSchema = z
  .object({
    ...victimRecordShape,
    observations: rescuerObservationSchema.array(),
    field_notes: fieldNoteSchema.array(),
  })
  .strict()
  .openapi('VictimDetail');

export const victimListResponseSchema = z
  .object({ victims: victimSummarySchema.array() })
  .strict()
  .openapi('VictimListResponse');

export const victimDetailResponseSchema = z
  .object({ victim: victimDetailSchema })
  .strict()
  .openapi('VictimDetailResponse');

export const victimOverrideResponseSchema = z
  .object({ victim: victimRecordSchema })
  .strict()
  .openapi('VictimOverrideResponse');

export const assignmentStubResponseSchema = z
  .object({
    stub: z.literal(true),
    persisted: z.literal(false),
    assignment: z
      .object({
        victim_id: uuid,
        rescuer_id: uuid,
        note: z.string().optional(),
        assigned_by: uuid,
      })
      .strict(),
  })
  .strict()
  .openapi('AssignmentStubResponse', {
    description: 'STUB: the assignment is validated and echoed back, but not stored.',
  });

// --- Admin -------------------------------------------------------------------------------

export const adminUserSchema = z
  .object({
    id: uuid,
    email: z.string().nullable(),
    full_name: z.string().nullable(),
    role: appRole,
    is_active: z.boolean(),
    created_at: timestamp,
    all_sessions_revoked_at: timestamp.nullable(),
  })
  .strict()
  .openapi('AdminUser');

export const adminUserListResponseSchema = z
  .object({ users: adminUserSchema.array(), limit: int, offset: int })
  .strict()
  .openapi('AdminUserListResponse');

export const createUserResponseSchema = z
  .object({
    user: z
      .object({
        id: uuid,
        email: z.string(),
        full_name: z.string(),
        role: z.enum(['rescuer', 'coordinator']),
        is_active: z.literal(true),
      })
      .strict(),
  })
  .strict()
  .openapi('CreateUserResponse');

export const adminDeviceSchema = z
  .object({
    device_id: uuid,
    device_name: z.string().nullable(),
    last_login_at: timestamp.nullable(),
    is_device_revoked: z.boolean(),
    device_revoked_at: timestamp.nullable(),
    has_session: z.boolean().openapi({
      description: 'Whether a session is bound to the device. The session id is never returned.',
    }),
  })
  .strict()
  .openapi('AdminDevice');

export const adminDeviceListResponseSchema = z
  .object({ devices: adminDeviceSchema.array() })
  .strict()
  .openapi('AdminDeviceListResponse');

export const revokeDeviceResponseSchema = z
  .object({
    device_id: uuid,
    is_device_revoked: z.literal(true),
    status: z.enum(['REVOKED', 'ALREADY_REVOKED']),
  })
  .strict()
  .openapi('RevokeDeviceResponse');

export const userDisabledResponseSchema = z
  .object({ user: z.object({ id: uuid, is_active: z.literal(false) }).strict() })
  .strict()
  .openapi('UserDisabledResponse');

export const userReactivatedResponseSchema = z
  .object({ user: z.object({ id: uuid, is_active: z.literal(true) }).strict() })
  .strict()
  .openapi('UserReactivatedResponse');

export const auditLogSchema = z
  .object({
    id: uuid,
    actor_user_id: uuid.nullable(),
    actor_role: appRole.nullable(),
    device_id: uuid.nullable(),
    action_type: z.string().openapi({
      description: `Known values: ${AUDIT_ACTION_TYPES.join(', ')}.`,
    }),
    target_record_id: uuid.nullable(),
    metadata: jsonObject.optional(),
    created_at: timestamp,
  })
  .strict()
  .openapi('AuditLog');

export const auditLogListResponseSchema = z
  .object({ logs: auditLogSchema.array(), limit: int, offset: int })
  .strict()
  .openapi('AuditLogListResponse');

// --- Errors ------------------------------------------------------------------------------

export const errorResponseSchema = z
  .object({ error_code: z.enum(ERROR_CODES), message: z.string() })
  .strict()
  .openapi('ErrorResponse', { description: 'Unified HTTP Error Contract.' });

// --- Types for the routes (`satisfies`) ----------------------------------------------------

export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type ApiHealthResponse = z.infer<typeof apiHealthResponseSchema>;
export type MeResponse = z.infer<typeof meResponseSchema>;
export type VictimListResponse = z.infer<typeof victimListResponseSchema>;
export type VictimDetailResponse = z.infer<typeof victimDetailResponseSchema>;
export type VictimOverrideResponse = z.infer<typeof victimOverrideResponseSchema>;
export type AssignmentStubResponse = z.infer<typeof assignmentStubResponseSchema>;
export type AdminUserListResponse = z.infer<typeof adminUserListResponseSchema>;
export type CreateUserResponse = z.infer<typeof createUserResponseSchema>;
export type AdminDeviceListResponse = z.infer<typeof adminDeviceListResponseSchema>;
export type RevokeDeviceResponse = z.infer<typeof revokeDeviceResponseSchema>;
export type UserDisabledResponse = z.infer<typeof userDisabledResponseSchema>;
export type UserReactivatedResponse = z.infer<typeof userReactivatedResponseSchema>;
export type AuditLogListResponse = z.infer<typeof auditLogListResponseSchema>;

// --- Compile-time drift guard ------------------------------------------------------------
// Mutual assignability plus equal top-level keys between each schema and the TypeScript type
// the code really returns (the key check also catches a new optional field on either side).

type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Same<A, B> = Mutual<A, B> extends true ? Mutual<keyof A, keyof B> : false;
type Assert<T extends true> = T;

type ResponseSchemaDriftGuard = [
  Assert<Same<z.infer<typeof sessionResponseSchema>, SessionResponse>>,
  Assert<Same<z.infer<typeof offlineMissionGrantSchema>, OfflineMissionGrant>>,
  Assert<Same<z.infer<typeof syncResponseSchema>, SyncResponse>>,
  Assert<Same<z.infer<typeof victimRecordSchema>, VictimRecord>>,
  Assert<Same<z.infer<typeof victimSummarySchema>, VictimSummary>>,
  Assert<Same<z.infer<typeof victimDetailSchema>, VictimDetail>>,
  Assert<Same<z.infer<typeof rescuerObservationSchema>, RescuerObservation>>,
  Assert<Same<z.infer<typeof fieldNoteSchema>, FieldNote>>,
  Assert<Same<z.infer<typeof adminUserSchema>, AdminUserRow>>,
  Assert<Same<z.infer<typeof adminDeviceSchema>, AdminDeviceRow>>,
  Assert<Same<z.infer<typeof auditLogSchema>, AuditLog>>,
  Assert<Same<z.infer<typeof errorResponseSchema>, ErrorResponsePayload>>,
  Assert<Same<(typeof OBSERVATION_SYNC_STATUSES)[number], ObservationSyncStatus>>,
  Assert<Same<(typeof FIELD_NOTE_SYNC_STATUSES)[number], FieldNoteSyncStatus>>,
  Assert<Same<(typeof SYNC_REJECT_REASONS)[number], SyncRejectReason>>,
];

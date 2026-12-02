export const APP_ROLES = ['rescuer', 'coordinator', 'administrator'] as const;

export type AppRole = (typeof APP_ROLES)[number];

export const AUDIT_ACTION_TYPES = [
  'LOGIN',
  'LOGOUT',
  // OSP-60: verified user whose /auth/session was refused (metadata.reason:
  // 'ACCOUNT_DISABLED' | 'DEVICE_REVOKED'). 401 / 400 attempts are never audited.
  'LOGIN_REJECTED',
  'USER_CREATED',
  'DEVICE_REVOKED',
  'ACCOUNT_DISABLED',
  'USER_REACTIVATED',
  'VICTIM_LIST_VIEW',
  'VICTIM_VIEW',
  'VICTIM_UPDATE',
  'RETENTION_PURGE',
  // OSP-65 / OSP-97: POST /api/v1/sync bir gözlem batch'ini işledi. Batch başına bir özet satırı
  // (target_record_id = NULL, metadata.batch_id + sayılar) ve etkilenen her kazazede için bir
  // satır (target_record_id = victim_records.id, aynı batch_id).
  'OBSERVATION_SYNC',
] as const;


export type AuditActionType = (typeof AUDIT_ACTION_TYPES)[number];

export interface UserProfile {
  id: string;
  full_name: string | null;
  role: AppRole;
  is_active: boolean;
  all_sessions_revoked_at: string | null;
  created_at: string;
}

export interface UserDevice {
  id: string;
  user_id: string;
  device_id: string;
  device_name: string | null;
  session_id: string | null;
  last_login_at: string | null;
  is_device_revoked: boolean;
  device_revoked_at: string | null;
}

export interface AuditLog {
  id: string;
  actor_user_id: string | null;
  actor_role: AppRole | null;
  device_id: string | null;
  action_type: AuditActionType | string;
  target_record_id: string | null;
  metadata?: Record<string, unknown>;
  created_at: string;
}

export interface RetentionPurgeResult {
  retention_days: number;
  cutoff_at: string;
  rescuer_observations_deleted: number;
  /** OSP-97: kazazedeyle birlikte silinen saha notları. */
  field_notes_deleted: number;
  victim_records_deleted: number;
  total_deleted: number;
  audit_log_id: string;
}

/** OSP-97: mobil ActivityState enum adları (victim_records.activity_state). */
export type ActivityStateName = 'INCONCLUSIVE' | 'DETECTED' | 'NOT_DETECTED';

/**
 * OSP-97: public.victim_records — kazazede başına tek, konsolide satır. Sütun adları mobil
 * DiscoveredVictimEntity ile aynıdır. `session_id` uint32'dir (< 2^53, JS number güvenli).
 * Sağlık alanları rıza biti 0 ise `null`dır (AC-27).
 */
export interface VictimRecord {
  id: string;
  session_id: number;
  last_seq_num: number;
  first_seen_at: string;
  seq_first_seen_at: string;
  last_seen_at: string;
  protocol_version: number;
  seg_idx: number;
  seg_total: number;
  headcount: number;
  battery_pct: number;
  sos_duration_min: number;
  baro_pressure_raw: number;
  /** hPa; 0xFFFF (N/A) ise null. */
  baro_pressure: number | null;
  activity_state: ActivityStateName;
  baro_calibrated: boolean;
  consent_mask: number;
  blood_type: number | null;
  age_group: number | null;
  gender: number | null;
  allergy_flags: number | null;
  chronic_flags: number | null;
  last_rssi: number;
  last_hop_count: number;
  suspicious_flag: boolean;
  suspicious_at: string | null;
  /** Koordinatör override'ları (+ `_override: {by, at, reason?}`). */
  coordinator_override: Record<string, unknown>;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** GET /victims liste öğesi. */
export interface VictimSummary extends VictimRecord {
  observation_count: number;
  rescuer_count: number;
  field_note_count: number;
}

/** Gözlem birleştirme sonucu (rescuer_observations.merge_status + `rejected`). */
export type ObservationSyncStatus =
  | 'created'
  | 'updated'
  | 'duplicate'
  | 'stale'
  | 'suspicious'
  | 'rejected';
export type FieldNoteSyncStatus = 'created' | 'duplicate' | 'rejected';

/** OSP-97: public.rescuer_observations — kurtarıcının her yakalaması. */
export interface RescuerObservation {
  id: string;
  session_id: number;
  seq_num: number;
  rescuer_id: string | null;
  device_id: string | null;
  /** 18 baytlık yükün ("CN" hariç) base64 hali. */
  raw_payload: string;
  ttl: number;
  hop_count: number;
  reported_hop_count: number | null;
  rssi: number;
  location_lat: number | null;
  location_lon: number | null;
  location_accuracy_m: number | null;
  merge_status: Exclude<ObservationSyncStatus, 'rejected'>;
  /** Telefon zamanı. */
  observed_at: string;
  /** Sunucu zamanı. */
  received_at: string;
}

/** OSP-97: public.field_notes — kazazedeye (session_id) ait saha notu. */
export interface FieldNote {
  id: string;
  session_id: number;
  rescuer_id: string | null;
  note_text: string;
  created_at: string;
  received_at: string;
}

/** GET /victims/:id: konsolide kayıt + gözlemler + saha notları. */
export interface VictimDetail extends VictimRecord {
  observations: RescuerObservation[];
  field_notes: FieldNote[];
}

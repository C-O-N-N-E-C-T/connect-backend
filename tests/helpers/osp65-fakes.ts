/**
 * OSP-65 test sahteleri: bir koordinatör ve bir kurtarıcı içeren guard bağımlılıkları
 * (tests/osp61-auth-guard.test.ts ile aynı yapı), bellekte duran AuditLogStore ve bellekte
 * duran VictimStore (OSP-62). Ağ yok, Supabase yok.
 */
import { vi } from 'vitest';
import type { AuthGuardDeps } from '../../src/middleware/auth.js';
import type { AuditEntry, AuditLogStore } from '../../src/services/audit-log.js';
import type { SyncBatchResult, VictimStore } from '../../src/services/victim-store.js';
import type {
  FieldNote,
  RescuerObservation,
  VictimDetail,
  VictimRecord,
  VictimSummary,
} from '../../src/types/database.js';
import { AppError } from '../../src/types/errors.js';

export const USER_ID = '11111111-1111-4111-8111-111111111111';
export const SESSION_ID = '33333333-3333-4333-8333-333333333333';
export const DEVICE_ID = '44444444-4444-4444-8444-444444444444';
export const RESCUER_ID = '22222222-2222-4222-8222-222222222222';
export const RESCUER_SESSION_ID = '66666666-6666-4666-8666-666666666666';
export const RESCUER_DEVICE_ID = '55555555-5555-4555-8555-555555555555';
export const RECORD_ID = '88888888-8888-4888-8888-888888888888';
export const OBSERVATION_ID = '99999999-9999-4999-8999-999999999999';
export const MISSING_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const TOKEN = 'valid.test.token';
export const RESCUER_TOKEN = 'valid.rescuer.token';

/** TOKEN için guard'ın eklediği koordinatör kimliği. */
export const ACTOR = {
  user_id: USER_ID,
  role: 'coordinator',
  device_id: DEVICE_ID,
  session_id: SESSION_ID,
} as const;

/** RESCUER_TOKEN için guard'ın eklediği kurtarıcı kimliği. */
export const RESCUER_ACTOR = {
  user_id: RESCUER_ID,
  role: 'rescuer',
  device_id: RESCUER_DEVICE_ID,
  session_id: RESCUER_SESSION_ID,
} as const;

export const AUTH_HEADER = { Authorization: `Bearer ${TOKEN}` };
export const RESCUER_AUTH_HEADER = { Authorization: `Bearer ${RESCUER_TOKEN}` };

export function fakeGuardDeps(): AuthGuardDeps {
  const tables: Record<string, Array<Record<string, unknown>>> = {
    user_profiles: [
      { id: USER_ID, role: 'coordinator', is_active: true, all_sessions_revoked_at: null },
      { id: RESCUER_ID, role: 'rescuer', is_active: true, all_sessions_revoked_at: null },
    ],
    user_devices: [
      { user_id: USER_ID, device_id: DEVICE_ID, session_id: SESSION_ID, is_device_revoked: false },
      {
        user_id: RESCUER_ID,
        device_id: RESCUER_DEVICE_ID,
        session_id: RESCUER_SESSION_ID,
        is_device_revoked: false,
      },
    ],
  };
  const from = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    const builder = {
      select: (_columns: string) => builder,
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return builder;
      },
      maybeSingle: async () => ({
        data: (tables[table] ?? []).find((row) => filters.every(([c, v]) => row[c] === v)) ?? null,
        error: null,
      }),
    };
    return builder;
  };
  const now = Math.floor(Date.now() / 1000);
  const claimsFor: Record<string, { sub: string; session_id: string }> = {
    [TOKEN]: { sub: USER_ID, session_id: SESSION_ID },
    [RESCUER_TOKEN]: { sub: RESCUER_ID, session_id: RESCUER_SESSION_ID },
  };
  const getClaims = async (token: string) => {
    const base = claimsFor[token];
    return base
      ? {
          data: {
            claims: { ...base, iat: now - 60, exp: now + 3600, aud: 'authenticated' },
            header: { alg: 'ES256' },
            signature: new Uint8Array(),
          },
          error: null,
        }
      : { data: null, error: { name: 'AuthInvalidJwtError', message: 'Invalid JWT' } };
  };
  return { authClient: { auth: { getClaims } }, dbClient: { from } } as unknown as AuthGuardDeps;
}

export interface FakeAuditStore extends AuditLogStore {
  rows: AuditEntry[];
  fail: boolean;
  write: ReturnType<typeof vi.fn> & AuditLogStore['write'];
}

export function fakeAuditStore(): FakeAuditStore {
  const store = {
    rows: [] as AuditEntry[],
    fail: false,
  } as FakeAuditStore;
  store.write = vi.fn(async (entry: AuditEntry) => {
    if (store.fail) throw new AppError(500, 'INTERNAL_ERROR', 'An unexpected internal server error occurred.');
    store.rows.push(entry);
  }) as FakeAuditStore['write'];
  return store;
}

/** OSP-97: geçerli, tam bir victim_records satırı (session_id 0x12345678, Sprint 5 varsayılanı). */
export function victim(overrides: Partial<VictimRecord> = {}): VictimRecord {
  return {
    id: RECORD_ID,
    session_id: 305419896,
    last_seq_num: 1,
    first_seen_at: '2026-11-22T10:00:00.000Z',
    seq_first_seen_at: '2026-11-22T10:00:00.000Z',
    last_seen_at: '2026-11-22T10:00:00.000Z',
    protocol_version: 1,
    seg_idx: 0,
    seg_total: 1,
    headcount: 1,
    battery_pct: 73,
    sos_duration_min: 0,
    baro_pressure_raw: 65535,
    baro_pressure: null,
    activity_state: 'INCONCLUSIVE',
    baro_calibrated: false,
    consent_mask: 0,
    blood_type: null,
    age_group: null,
    gender: null,
    allergy_flags: null,
    chronic_flags: null,
    last_rssi: -60,
    last_hop_count: 0,
    suspicious_flag: false,
    suspicious_at: null,
    // "Veri sızmaz" kontrolleri 'trapped' metnini arar.
    coordinator_override: { note: 'trapped under debris' },
    created_by: USER_ID,
    created_at: '2026-11-22T10:00:00+00:00',
    updated_at: '2026-11-22T10:00:00+00:00',
    ...overrides,
  };
}

/** sync_batch_audited'in içerik karşılaştırmasına giren alanlar (ttl / hop / rssi / konum hariç). */
const CONTENT_FIELDS = [
  'protocol_version',
  'seg_idx',
  'seg_total',
  'headcount',
  'battery_pct',
  'sos_duration_min',
  'baro_pressure_raw',
  'activity_state',
  'baro_calibrated',
  'consent_mask',
  'blood_type',
  'age_group',
  'gender',
  'allergy_flags',
  'chronic_flags',
] as const;

/**
 * src/services/victim-store.ts ile aynı sözleşmeye sahip, bellekte duran VictimStore.
 *
 * Yazma metotları gerçek SQL fonksiyonları gibi davranır: yeni durum hesaplanır, audit
 * satırı `audit` store'una yazılır ve değişiklik ANCAK audit başarılı olursa uygulanır
 * (audit hata verirse transaction geri alınmış gibi hiçbir şey değişmez).
 *
 * `syncBatch` SQL birleştirmesinin basitleştirilmiş kopyasıdır (created / updated / duplicate /
 * stale / suspicious; idempotent tekrar; UNKNOWN_SESSION / ID_CONFLICT notları). Gerçek
 * davranış entegrasyon testlerinde (yerel Supabase) doğrulanır.
 */
export interface FakeVictimStore extends VictimStore {
  records: VictimRecord[];
  observations: RescuerObservation[];
  notes: FieldNote[];
}

export function fakeVictimStore(
  initial: VictimRecord[] = [victim()],
  audit: AuditLogStore = fakeAuditStore(),
): FakeVictimStore {
  const records = initial.map((r) => ({ ...r, coordinator_override: { ...r.coordinator_override } }));
  const observations: RescuerObservation[] = [];
  const notes: FieldNote[] = [];
  let seq = 0;
  const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

  const summary = (r: VictimRecord): VictimSummary => {
    const obs = observations.filter((o) => o.session_id === r.session_id);
    return {
      ...r,
      observation_count: obs.length,
      rescuer_count: new Set(obs.map((o) => o.rescuer_id)).size,
      field_note_count: notes.filter((n) => n.session_id === r.session_id).length,
    };
  };

  return {
    records,
    observations,
    notes,
    async listVictims() {
      return records.map(summary);
    },
    async getVictim(id): Promise<VictimDetail | null> {
      const record = records.find((r) => r.id === id);
      if (!record) return null;
      return {
        ...record,
        observations: observations.filter((o) => o.session_id === record.session_id).map((o) => ({ ...o })),
        field_notes: notes.filter((n) => n.session_id === record.session_id).map((n) => ({ ...n })),
      };
    },
    async overrideVictim(id, payload, actor, options = {}) {
      const record = records.find((r) => r.id === id);
      if (!record) return null;
      const merged = {
        ...record.coordinator_override,
        ...payload,
        _override: { by: actor.user_id, ...(options.reason !== undefined ? { reason: options.reason } : {}) },
      };
      await audit.write({
        actor,
        action_type: 'VICTIM_UPDATE',
        target_record_id: id,
        metadata: { override: true, has_reason: options.reason !== undefined },
      });
      record.coordinator_override = merged;
      return { ...record };
    },
    async syncBatch(input, actor): Promise<SyncBatchResult> {
      // Kopya üzerinde hesapla; audit başarılı olursa uygula (tek transaction benzetimi).
      const nextRecords = records.map((r) => ({ ...r }));
      const newObservations: RescuerObservation[] = [];
      const newNotes: FieldNote[] = [];
      const result: SyncBatchResult = { observations: [], field_notes: [] };
      const now = new Date().toISOString();

      for (const o of input.observations) {
        const p = o.packet;
        const content = {
          protocol_version: p.version,
          seg_idx: p.segIdx,
          seg_total: p.segTotal,
          headcount: p.headcount,
          battery_pct: p.batteryPct,
          sos_duration_min: p.sosDurationMin,
          baro_pressure_raw: p.baroPressureRaw,
          activity_state: (['INCONCLUSIVE', 'DETECTED', 'NOT_DETECTED'] as const)[p.activityState],
          baro_calibrated: p.baroCalibrated,
          consent_mask: p.consentMask,
          blood_type: p.bloodType,
          age_group: p.ageGroup,
          gender: p.gender,
          allergy_flags: p.allergyFlags,
          chronic_flags: p.chronicFlags,
        };
        const retry = [...observations, ...newObservations].some(
          (x) =>
            x.rescuer_id === actor.user_id &&
            x.session_id === p.sessionId &&
            x.seq_num === p.seqNum &&
            x.observed_at === o.observed_at,
        );
        if (retry) {
          result.observations.push({ idx: o.idx, status: 'duplicate' });
          continue;
        }
        let status: SyncBatchResult['observations'][number]['status'];
        const existing = nextRecords.find((r) => r.session_id === p.sessionId);
        if (!existing) {
          status = 'created';
          nextRecords.push(
            victim({
              id: nextId(),
              session_id: p.sessionId,
              last_seq_num: p.seqNum,
              first_seen_at: o.observed_at,
              seq_first_seen_at: o.observed_at,
              last_seen_at: o.observed_at,
              ...content,
              baro_pressure: p.baroPressureHpa,
              last_rssi: o.rssi,
              last_hop_count: p.hopCount,
              coordinator_override: {},
              created_by: actor.user_id,
              created_at: now,
              updated_at: now,
            }),
          );
        } else if (p.seqNum > existing.last_seq_num) {
          status = 'updated';
          Object.assign(existing, content, {
            last_seq_num: p.seqNum,
            seq_first_seen_at: o.observed_at,
            baro_pressure: p.baroPressureHpa,
          });
          if (o.observed_at >= existing.last_seen_at) {
            Object.assign(existing, { last_seen_at: o.observed_at, last_rssi: o.rssi, last_hop_count: p.hopCount });
          }
        } else if (p.seqNum < existing.last_seq_num) {
          status = 'stale';
        } else if (CONTENT_FIELDS.every((f) => existing[f] === content[f])) {
          status = 'duplicate';
          if (o.observed_at >= existing.last_seen_at) {
            Object.assign(existing, { last_seen_at: o.observed_at, last_rssi: o.rssi, last_hop_count: p.hopCount });
          }
        } else {
          status = 'suspicious';
          existing.suspicious_flag = true;
          existing.suspicious_at ??= now;
        }
        newObservations.push({
          id: nextId(),
          session_id: p.sessionId,
          seq_num: p.seqNum,
          rescuer_id: actor.user_id,
          device_id: actor.device_id,
          raw_payload: o.raw_payload,
          ttl: p.ttl,
          hop_count: p.hopCount,
          reported_hop_count: o.reported_hop_count,
          rssi: o.rssi,
          location_lat: o.location?.lat ?? null,
          location_lon: o.location?.lon ?? null,
          location_accuracy_m: o.location?.accuracy_m ?? null,
          merge_status: status,
          observed_at: o.observed_at,
          received_at: now,
        });
        result.observations.push({ idx: o.idx, status });
      }

      for (const n of input.field_notes) {
        if (!nextRecords.some((r) => r.session_id === n.session_id)) {
          result.field_notes.push({ idx: n.idx, status: 'rejected', reason: 'UNKNOWN_SESSION' });
          continue;
        }
        const existing = [...notes, ...newNotes].find((x) => x.id === n.id);
        if (!existing) {
          // `idx` yalnızca istekteki sıra; field_notes sütunu değil (OSP-96: katı yanıt şemaları).
          const { idx: _idx, ...note } = n;
          newNotes.push({ ...note, rescuer_id: actor.user_id, received_at: now });
          result.field_notes.push({ idx: n.idx, status: 'created' });
        } else if (
          existing.session_id === n.session_id &&
          existing.rescuer_id === actor.user_id &&
          existing.note_text === n.note_text
        ) {
          result.field_notes.push({ idx: n.idx, status: 'duplicate' });
        } else {
          result.field_notes.push({ idx: n.idx, status: 'rejected', reason: 'ID_CONFLICT' });
        }
      }

      const count = <T extends { status: string }>(items: T[]) =>
        items.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
      const obsCounts = count(result.observations);
      const noteCounts = count(result.field_notes);
      await audit.write({
        actor,
        action_type: 'OBSERVATION_SYNC',
        target_record_id: null,
        metadata: {
          observations: {
            received: input.observations.length + input.rejected.observations,
            created: obsCounts.created ?? 0,
            updated: obsCounts.updated ?? 0,
            duplicate: obsCounts.duplicate ?? 0,
            stale: obsCounts.stale ?? 0,
            suspicious: obsCounts.suspicious ?? 0,
            rejected: input.rejected.observations,
          },
          field_notes: {
            received: input.field_notes.length + input.rejected.field_notes,
            created: noteCounts.created ?? 0,
            duplicate: noteCounts.duplicate ?? 0,
            rejected: (noteCounts.rejected ?? 0) + input.rejected.field_notes,
          },
        },
      });

      records.splice(0, records.length, ...nextRecords);
      observations.push(...newObservations);
      notes.push(...newNotes);
      return result;
    },
  };
}

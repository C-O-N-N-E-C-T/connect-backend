import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from '../config/supabase.js';
import { ACTIVITY_STATE_NAMES, type SosPacket } from '../protocol/sos-codec.js';
import type {
  FieldNoteSyncStatus,
  ObservationSyncStatus,
  VictimDetail,
  VictimRecord,
  VictimSummary,
} from '../types/database.js';
import { AppError } from '../types/errors.js';
import type { AuthContext } from '../types/express.js';

/**
 * OSP-62 / OSP-97: Kazazede verisi uçlarının veri erişim katmanı.
 * Route'lar veritabanına doğrudan değil bu arayüz üzerinden erişir; böylece testler bellekte
 * duran sahte bir store enjekte eder (`createApp({ victimStore })`) ve hiçbir test gerçek
 * (paylaşılan) Supabase projesine dokunmaz.
 *
 * OSP-65 (AC-28): YAZMA metotları (`overrideVictim`, `syncBatch`) audit satırını da aynı DB
 * transaction'ında yazar (SQL fonksiyonları, migration
 * `20261202120000_osp97_victim_sync_tables.sql`). Audit yazılamazsa değişiklik de geri alınır
 * ve metot 500 fırlatır. Okuma metotları audit yazmaz; onu route `victimAudit` ile yapar.
 */
/** Override'a eşlik eden ek bilgiler. */
export interface OverrideOptions {
  /**
   * Koordinatörün override gerekçesi; verilirse `_override.reason` olarak kayıtta saklanır.
   * Audit satırına metin değil, yalnızca `has_reason` yazılır.
   */
  reason?: string | undefined;
}

/** OSP-97: çözülmüş ve doğrulanmış tek gözlem (src/services/sync-batch.ts üretir). */
export interface SyncObservationInput {
  /** İstekteki sıra (sonuçlar bununla eşlenir). */
  idx: number;
  /** Kanonik base64, 18 bayt ("CN" hariç). */
  raw_payload: string;
  packet: SosPacket;
  rssi: number;
  /** Gövdedeki hop_count (bilgi amaçlı); esas değer `packet.hopCount`. */
  reported_hop_count: number | null;
  /** Telefon zamanı, ms hassasiyetinde UTC ISO. */
  observed_at: string;
  location: { lat: number; lon: number; accuracy_m: number } | null;
}

export interface SyncFieldNoteInput {
  idx: number;
  id: string;
  session_id: number;
  note_text: string;
  /** Telefon zamanı, ms hassasiyetinde UTC ISO. */
  created_at: string;
}

export interface SyncBatchInput {
  observations: SyncObservationInput[];
  field_notes: SyncFieldNoteInput[];
  /** Backend'de önceden reddedilen öğe sayıları (yalnızca audit özetindeki sayılar için). */
  rejected: { observations: number; field_notes: number };
}

export interface SyncBatchResult {
  observations: Array<{ idx: number; status: Exclude<ObservationSyncStatus, 'rejected'> }>;
  field_notes: Array<{ idx: number; status: FieldNoteSyncStatus; reason?: string }>;
}

export interface VictimStore {
  listVictims(): Promise<VictimSummary[]>;
  /** Kayıt yoksa `null`. */
  getVictim(id: string): Promise<VictimDetail | null>;
  /** Kayıt yoksa `null` (hiçbir şey yazılmaz); varsa güncel kayıt + VICTIM_UPDATE audit satırı. */
  overrideVictim(
    id: string,
    payload: Record<string, unknown>,
    actor: AuthContext,
    options?: OverrideOptions,
  ): Promise<VictimRecord | null>;
  /**
   * OSP-97: tüm batch (birleştirme + gözlem satırları + notlar + OBSERVATION_SYNC audit
   * satırları) tek RPC / tek transaction. Her iki dizi boş olsa da çağrılır: özet audit
   * satırı her başarılı /sync için yazılır.
   */
  syncBatch(input: SyncBatchInput, actor: AuthContext): Promise<SyncBatchResult>;
}

// Listeleme için üst sınır; sayfalama E9'da eklenecek.
const LIST_LIMIT = 100;

const OBSERVATION_STATUSES = new Set(['created', 'updated', 'duplicate', 'stale', 'suspicious']);
const FIELD_NOTE_STATUSES = new Set(['created', 'duplicate', 'rejected']);

/** Gözlemi sync_batch_audited'in beklediği snake_case öğeye çevirir. */
function toSqlObservation(o: SyncObservationInput) {
  const p = o.packet;
  return {
    idx: o.idx,
    raw_payload: o.raw_payload,
    session_id: p.sessionId,
    seq_num: p.seqNum,
    protocol_version: p.version,
    seg_idx: p.segIdx,
    seg_total: p.segTotal,
    ttl: p.ttl,
    hop_count: p.hopCount,
    headcount: p.headcount,
    battery_pct: p.batteryPct,
    sos_duration_min: p.sosDurationMin,
    baro_pressure_raw: p.baroPressureRaw,
    activity_state: ACTIVITY_STATE_NAMES[p.activityState],
    baro_calibrated: p.baroCalibrated,
    consent_mask: p.consentMask,
    blood_type: p.bloodType,
    age_group: p.ageGroup,
    gender: p.gender,
    allergy_flags: p.allergyFlags,
    chronic_flags: p.chronicFlags,
    rssi: o.rssi,
    reported_hop_count: o.reported_hop_count,
    observed_at: o.observed_at,
    location_lat: o.location?.lat ?? null,
    location_lon: o.location?.lon ?? null,
    location_accuracy_m: o.location?.accuracy_m ?? null,
  };
}

/** RPC cevabını doğrular: her gönderilen öğe için tam olarak bir, geçerli sonuç. */
function parseSyncResult(data: unknown, input: SyncBatchInput): SyncBatchResult | null {
  if (!data || typeof data !== 'object') return null;
  const { observations, field_notes } = data as Record<string, unknown>;
  if (!Array.isArray(observations) || !Array.isArray(field_notes)) return null;
  if (observations.length !== input.observations.length) return null;
  if (field_notes.length !== input.field_notes.length) return null;

  const obsIdx = new Set(input.observations.map((o) => o.idx));
  const noteIdx = new Set(input.field_notes.map((n) => n.idx));
  const out: SyncBatchResult = { observations: [], field_notes: [] };
  for (const r of observations as Array<Record<string, unknown>>) {
    if (!r || typeof r.idx !== 'number' || !obsIdx.delete(r.idx)) return null;
    if (typeof r.status !== 'string' || !OBSERVATION_STATUSES.has(r.status)) return null;
    out.observations.push({
      idx: r.idx,
      status: r.status as Exclude<ObservationSyncStatus, 'rejected'>,
    });
  }
  for (const r of field_notes as Array<Record<string, unknown>>) {
    if (!r || typeof r.idx !== 'number' || !noteIdx.delete(r.idx)) return null;
    if (typeof r.status !== 'string' || !FIELD_NOTE_STATUSES.has(r.status)) return null;
    out.field_notes.push({
      idx: r.idx,
      status: r.status as FieldNoteSyncStatus,
      ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
    });
  }
  return out;
}

// Supabase hatasının ayrıntısı (tablo/sütun adları vb.) istemciye asla gönderilmez.
const storeError = () =>
  new AppError(500, 'INTERNAL_ERROR', 'An unexpected internal server error occurred.');

/**
 * Supabase (service-role) üzerinde çalışan gerçek uygulama. RLS, anon/authenticated
 * rollerine bu tabloları kapattığı için service-role client gerekir; yetki kontrolü
 * (rol) bu katmana gelmeden `requireRole` ile yapılmış olur.
 */
export function createSupabaseVictimStore(
  client: Pick<SupabaseClient, 'rpc'>,
): VictimStore {
  return {
    async listVictims() {
      const { data, error } = await client.rpc('list_victims', { p_limit: LIST_LIMIT });
      if (error || !Array.isArray(data)) throw storeError();
      return data as VictimSummary[];
    },

    async getVictim(id) {
      const { data, error } = await client.rpc('get_victim_detail', { p_victim_id: id });
      if (error) throw storeError();
      return (data as VictimDetail | null) ?? null;
    },

    async overrideVictim(id, payload, actor, options = {}) {
      // Oku + birleştir + yaz + audit tek SQL fonksiyonunda (satır kilitli).
      const { data, error } = await client.rpc('override_victim_audited', {
        p_victim_id: id,
        p_actor_user_id: actor.user_id,
        p_actor_role: actor.role,
        p_device_id: actor.device_id,
        p_payload: payload,
        p_reason: options.reason ?? null,
      });
      if (error) throw storeError();
      return (data as VictimRecord | null) ?? null;
    },

    async syncBatch(input, actor) {
      // rescuer_id / created_by her zaman doğrulanmış kimlikten (req.auth) gelir, gövdeden değil.
      const { data, error } = await client.rpc('sync_batch_audited', {
        p_actor_user_id: actor.user_id,
        p_actor_role: actor.role,
        p_device_id: actor.device_id,
        p_observations: input.observations.map(toSqlObservation),
        p_field_notes: input.field_notes.map((n) => ({
          idx: n.idx,
          id: n.id,
          session_id: n.session_id,
          note_text: n.note_text,
          created_at: n.created_at,
        })),
        p_rejected_observations: input.rejected.observations,
        p_rejected_field_notes: input.rejected.field_notes,
      });
      if (error) throw storeError();
      const result = parseSyncResult(data, input);
      if (!result) {
        console.error('[connect-backend] OSP-97: malformed sync_batch_audited response');
        throw storeError();
      }
      return result;
    },
  };
}

// Gerçek store ilk kullanımda oluşturulur (tembel); modül import edildiğinde hiçbir sorgu
// yapılmaz. Testler sahte store verdiği için bu fonksiyon testlerde hiç çağrılmaz.
let lazyStore: VictimStore | undefined;
function getDefaultStore(): VictimStore {
  lazyStore ??= createSupabaseVictimStore(supabaseAdmin);
  return lazyStore;
}

/** Üretim store'u: `createApp()` seçeneksiz çağrıldığında kullanılır. */
export const defaultVictimStore: VictimStore = {
  listVictims: () => getDefaultStore().listVictims(),
  getVictim: (id) => getDefaultStore().getVictim(id),
  overrideVictim: (id, payload, actor, options) =>
    getDefaultStore().overrideVictim(id, payload, actor, options),
  syncBatch: (input, actor) => getDefaultStore().syncBatch(input, actor),
};

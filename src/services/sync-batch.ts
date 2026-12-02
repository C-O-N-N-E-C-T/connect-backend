import { decodeSosPayload, type RejectReason } from '../protocol/sos-codec.js';
import type { syncBodySchema } from '../schemas/business.js';
import type { FieldNoteSyncStatus, ObservationSyncStatus } from '../types/database.js';
import type { z } from 'zod';
import type {
  SyncBatchInput,
  SyncBatchResult,
  SyncFieldNoteInput,
  SyncObservationInput,
} from './victim-store.js';

/**
 * OSP-97: POST /sync batch'inin saf (I/O'suz) hazırlık ve birleştirme mantığı.
 *
 * 1. `prepareSyncBatch`: Zod'dan geçmiş gövdedeki her öğeyi ayrı ayrı doğrular. Çözülemeyen
 *    paket veya zaman aralığı dışı öğe tüm isteği değil yalnızca o öğeyi `rejected` yapar
 *    (`reason` = red kodu). Kalanlar store'a (tek RPC / tek transaction) gider.
 * 2. `mergeSyncResults`: önceden reddedilenlerle store sonuçlarını istek sırasına geri dizer.
 *
 * Öğe başına kontrol sırası (gözlem): base64 (ENCODING) -> paket çözme (LEN, VERSION, ...,
 * test-vectors.json `rejectOrder`) -> observed_at aralığı (OBSERVED_AT_RANGE).
 */

/** Telefon saati sapması için tolerans: gelecekte en çok 5 dk. */
export const OBSERVED_AT_MAX_FUTURE_MS = 5 * 60_000;
/** 30 günden eski gözlem saklama süresini (OSP-67) zaten aşmıştır. */
export const OBSERVED_AT_MAX_AGE_MS = 30 * 24 * 3600_000;

/** Sunucuya özgü red kodları (paket red kodlarına ek olarak). */
export type ServerRejectReason = 'ENCODING' | 'OBSERVED_AT_RANGE' | 'CREATED_AT_RANGE';
/** SQL tarafında üretilen not red kodları. */
export type StoreRejectReason = 'UNKNOWN_SESSION' | 'ID_CONFLICT';
export type SyncRejectReason = RejectReason | ServerRejectReason | StoreRejectReason;

export interface ObservationItemResult {
  status: ObservationSyncStatus;
  reason?: SyncRejectReason;
}
export interface FieldNoteItemResult {
  status: FieldNoteSyncStatus;
  reason?: SyncRejectReason;
}

export interface SyncResponse {
  observations: ObservationItemResult[];
  field_notes: FieldNoteItemResult[];
}

export interface PreparedSyncBatch {
  input: SyncBatchInput;
  /** İstek sırasıyla; önceden reddedilen öğe dolu, store'a gidecek öğe `undefined`. */
  preResults: {
    observations: Array<ObservationItemResult | undefined>;
    field_notes: Array<FieldNoteItemResult | undefined>;
  };
}

type SyncBody = z.infer<typeof syncBodySchema>;

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Yalnızca kanonik standart base64 kabul edilir (`Buffer.from` hoşgörülüdür: geçersiz
 * karakterleri atlar). Base64url, boşluk, eksik dolgu veya kanonik olmayan son bitler ENCODING.
 * Boş dize geçerli base64'tür (0 bayt) ve paket çözücüde LEN olur.
 */
export function decodeRawPayload(
  b64: string,
): { ok: true; bytes: Uint8Array } | { ok: false; reason: 'ENCODING' } {
  if (b64.length % 4 !== 0 || !BASE64_RE.test(b64)) return { ok: false, reason: 'ENCODING' };
  const buf = Buffer.from(b64, 'base64');
  if (buf.toString('base64') !== b64) return { ok: false, reason: 'ENCODING' };
  return { ok: true, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
}

/** Zaman aralığı kontrolü; geçerliyse ms hassasiyetinde UTC ISO döner (tekrar anahtarı sabit kalır). */
function normaliseTime(value: string, nowMs: number): string | null {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  if (ms > nowMs + OBSERVED_AT_MAX_FUTURE_MS || ms < nowMs - OBSERVED_AT_MAX_AGE_MS) return null;
  return new Date(ms).toISOString();
}

export function prepareSyncBatch(body: SyncBody, nowMs: number): PreparedSyncBatch {
  const observations: SyncObservationInput[] = [];
  const fieldNotes: SyncFieldNoteInput[] = [];
  const preObservations: Array<ObservationItemResult | undefined> = [];
  const preNotes: Array<FieldNoteItemResult | undefined> = [];

  body.observations.forEach((item, idx) => {
    const raw = decodeRawPayload(item.raw_payload);
    if (!raw.ok) {
      preObservations.push({ status: 'rejected', reason: raw.reason });
      return;
    }
    const decoded = decodeSosPayload(raw.bytes);
    if (!decoded.ok) {
      preObservations.push({ status: 'rejected', reason: decoded.reason });
      return;
    }
    const observedAt = normaliseTime(item.observed_at, nowMs);
    if (observedAt === null) {
      preObservations.push({ status: 'rejected', reason: 'OBSERVED_AT_RANGE' });
      return;
    }
    preObservations.push(undefined);
    observations.push({
      idx,
      raw_payload: item.raw_payload,
      packet: decoded.packet,
      rssi: item.rssi,
      reported_hop_count: item.hop_count ?? null,
      observed_at: observedAt,
      location: item.location ?? null,
    });
  });

  body.field_notes.forEach((note, idx) => {
    const createdAt = normaliseTime(note.created_at, nowMs);
    if (createdAt === null) {
      preNotes.push({ status: 'rejected', reason: 'CREATED_AT_RANGE' });
      return;
    }
    preNotes.push(undefined);
    fieldNotes.push({
      idx,
      id: note.id.toLowerCase(),
      session_id: note.session_id,
      note_text: note.note_text,
      created_at: createdAt,
    });
  });

  return {
    input: {
      observations,
      field_notes: fieldNotes,
      rejected: {
        observations: body.observations.length - observations.length,
        field_notes: body.field_notes.length - fieldNotes.length,
      },
    },
    preResults: { observations: preObservations, field_notes: preNotes },
  };
}

/**
 * Store sonuçlarını (`idx` ile) önceden reddedilenlerin arasına yerleştirir. Store'un her
 * gönderilen öğe için tam bir sonuç döndürdüğü victim-store.ts'te doğrulanır; yine de eksik
 * sonuç bir programlama hatasıdır ve fırlatılır (500).
 */
export function mergeSyncResults(
  pre: PreparedSyncBatch['preResults'],
  stored: SyncBatchResult,
): SyncResponse {
  const obsByIdx = new Map(stored.observations.map((r) => [r.idx, r]));
  const notesByIdx = new Map(stored.field_notes.map((r) => [r.idx, r]));

  const observations = pre.observations.map((preItem, idx): ObservationItemResult => {
    if (preItem) return preItem;
    const r = obsByIdx.get(idx);
    if (!r) throw new Error(`OSP-97: missing store result for observation ${idx}`);
    return { status: r.status };
  });
  const field_notes = pre.field_notes.map((preItem, idx): FieldNoteItemResult => {
    if (preItem) return preItem;
    const r = notesByIdx.get(idx);
    if (!r) throw new Error(`OSP-97: missing store result for field note ${idx}`);
    return r.status === 'rejected' && r.reason
      ? { status: r.status, reason: r.reason as SyncRejectReason }
      : { status: r.status };
  });
  return { observations, field_notes };
}

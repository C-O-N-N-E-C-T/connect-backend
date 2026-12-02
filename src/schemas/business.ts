import { z } from 'zod';

/**
 * OSP-62: İş uçları için Zod şemaları. /sync OSP-97 ile gerçek batch biçimine geçti; override
 * ve atama gövdeleri hâlâ STUB'dır (E9 koordinatör paneli görevlerinde genişletilecek). `.strict()` bilinmeyen alanları reddeder ki istemci, sunucunun
 * görmezden geldiği alanlara güvenmesin.
 */

/** Serbest biçimli JSON nesnesi (override: victim_records.coordinator_override'a birleştirilir). */
const jsonObject = z.record(z.string(), z.unknown());

/** `:id` route parametresi: victim_records.id (UUID; session_id ayrı bir sütundur). */
export const victimIdParamSchema = z.string().uuid();

/** OSP-97 — POST /api/v1/sync sınırları (yapısal ihlal tüm isteği 400 yapar). */
export const SYNC_MAX_OBSERVATIONS = 500;
export const SYNC_MAX_FIELD_NOTES = 200;
/** 18 bayt base64 = 24 karakter; içerik öğe başına kontrol edilir (ENCODING / LEN), burada yalnızca üst sınır. */
export const RAW_PAYLOAD_MAX_CHARS = 64;
export const NOTE_TEXT_MAX_CHARS = 2000;

/** ISO 8601 zaman damgası (Z veya ±hh:mm ofsetli). */
const isoDateTime = z.string().datetime({ offset: true });

/**
 * Saha notu metni. NUL karakteri (PG text reddeder) ve eşsiz UTF-16 vekil karakteri (PG jsonb
 * reddeder) 500'e dönüşmesin diye burada 400 ile reddedilir.
 */
const noteText = z
  .string()
  .min(1)
  .max(NOTE_TEXT_MAX_CHARS)
  .refine((s) => s.trim().length > 0, { message: 'note_text must not be blank' })
  .refine((s) => !s.includes('\u0000'), { message: 'note_text must not contain NUL' })
  .refine((s) => !/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/.test(s), {
    message: 'note_text must be valid UTF-16',
  });

/**
 * Tek bir BLE yakalaması. session_id / seq_num / kazazede alanları istemciden ALINMAZ: sunucu
 * `raw_payload`'ı çözerek türetir. `hop_count` yalnızca bilgi amaçlıdır (paketin kendi hop
 * değeri esastır).
 */
const observationSchema = z
  .object({
    raw_payload: z.string().max(RAW_PAYLOAD_MAX_CHARS),
    rssi: z.number().int().min(-127).max(126),
    hop_count: z.number().int().min(0).max(15).optional(),
    observed_at: isoDateTime,
    location: z
      .object({
        lat: z.number().min(-90).max(90),
        lon: z.number().min(-180).max(180),
        accuracy_m: z.number().min(0).max(100_000),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

/** Kazazedeye (session_id) ait saha notu; `id` istemcide üretilir (idempotent tekrar). */
const fieldNoteSchema = z
  .object({
    id: z.string().uuid(),
    session_id: z.number().int().min(1).max(0xffffffff),
    note_text: noteText,
    created_at: isoDateTime,
  })
  .strict();

/** OSP-97 — POST /api/v1/sync: gözlem + saha notu batch'i (en az bir öğe). */
export const syncBodySchema = z
  .object({
    observations: z.array(observationSchema).max(SYNC_MAX_OBSERVATIONS).default([]),
    field_notes: z.array(fieldNoteSchema).max(SYNC_MAX_FIELD_NOTES).default([]),
  })
  .strict()
  .refine((b) => b.observations.length + b.field_notes.length > 0, {
    message: 'at least one observation or field note is required',
  });

export type SyncObservationBody = z.infer<typeof observationSchema>;
export type SyncFieldNoteBody = z.infer<typeof fieldNoteSchema>;

/** STUB — PATCH /api/v1/victims/:id/override: koordinatörün kayda uyguladığı alan değişiklikleri. */
export const victimOverrideBodySchema = z
  .object({
    // Boş bir override anlamsızdır; en az bir alan istenir.
    payload: jsonObject.refine((value) => Object.keys(value).length > 0, {
      message: 'payload must contain at least one field',
    }),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

/** STUB — POST /api/v1/assignments: kurtarıcıyı bir kazazede kaydına atama (kalıcı tablo yok). */
export const assignmentBodySchema = z
  .object({
    victim_id: z.string().uuid(),
    rescuer_id: z.string().uuid(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export type SyncBody = z.infer<typeof syncBodySchema>;
export type VictimOverrideBody = z.infer<typeof victimOverrideBodySchema>;
export type AssignmentBody = z.infer<typeof assignmentBodySchema>;

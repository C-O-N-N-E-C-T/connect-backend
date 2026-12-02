-- =========================================================================================
-- OSP-97: Gerçek /sync ve /victims tabloları (FR-B-01, FR-B-02, AC-16)
-- =========================================================================================
-- OSP-58'in STUB tabloları (victim_records / rescuer_observations: id, created_at,
-- created_by, payload jsonb) gerçek şemayla değiştirilir:
--
--   victim_records        kazazede başına TEK satır (session_id UNIQUE). Sütun adları mobil
--                         Room varlığı DiscoveredVictimEntity ile aynıdır (sözleşme).
--   rescuer_observations  kurtarıcının her yakalaması (HER ZAMAN saklanır; birleştirme
--                         sonucu merge_status sütununda). received_at = sunucu zamanı,
--                         observed_at = telefon zamanı (ayrı tutulur).
--   field_notes           kazazedeye (session_id) ait saha notları; id istemcide üretilir,
--                         ON CONFLICT (id) DO NOTHING ile idempotent.
--
-- Birleştirme kuralları (Jira OSP-97), public.sync_batch_audited içinde:
--   - aynı (session_id, seq_num) + aynı içerik   -> 'duplicate' (kayıt içeriği değişmez)
--   - aynı (session_id, seq_num) + FARKLI içerik -> 'suspicious', suspicious_flag = true
--     (içerik ASLA sessizce ezilmez). ttl, hop_count, rssi ve konum karşılaştırılmaz.
--   - daha yeni seq_num -> ON CONFLICT ... DO UPDATE ... WHERE EXCLUDED.last_seq_num > ...
--   - daha eski seq_num -> 'stale', içerik ezilmez (gözlem satırı yine saklanır).
--
-- Tüm batch TEK fonksiyon çağrısı ve TEK transaction'dır; OBSERVATION_SYNC audit satırları
-- aynı transaction'da yazılır (OSP-65). Fonksiyonlarda EXCEPTION bloğu yoktur: her hata tüm
-- batch'i geri alır.
--
-- RLS: üç tablo da OSP-63 gibi deny-by-default (politika yok, istemci rollerinde hiçbir
-- yetki yok). Yalnızca backend (service_role) erişir.
--
-- UYARI (yıkıcı): stub tablolar silinir. Stub'larda yalnızca test verisi vardır; uzak projeye
-- push etmeden önce bunun doğru olduğunu teyit edin.
-- =========================================================================================


-- 1. Stub'ları kaldır ----------------------------------------------------------------------
-- CASCADE yok: beklenmedik bir bağımlılık varsa migration yüksek sesle başarısız olsun.
-- override_victim_audited ve purge_expired_records gövdeleri (plpgsql bağımlılık izlemez)
-- aşağıda yeniden tanımlanır.
DROP FUNCTION IF EXISTS public.sync_observation_audited(UUID, public.app_role, UUID, JSONB);
DROP TABLE IF EXISTS public.rescuer_observations;
DROP TABLE IF EXISTS public.victim_records;


-- 2. victim_records: kazazede başına tek satır ---------------------------------------------
CREATE TABLE public.victim_records (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),  -- API'deki :id
  session_id           BIGINT NOT NULL,
  last_seq_num         INTEGER NOT NULL,
  first_seen_at        TIMESTAMPTZ NOT NULL,   -- ilk keşif (telefon zamanı); geriye gitmez
  seq_first_seen_at    TIMESTAMPTZ NOT NULL,   -- last_seq_num'un ilk görüldüğü an
  last_seen_at         TIMESTAMPTZ NOT NULL,   -- en son gözlem; 30 gün saklama buna göre
  protocol_version     SMALLINT NOT NULL,
  seg_idx              SMALLINT NOT NULL,
  seg_total            SMALLINT NOT NULL,
  headcount            SMALLINT NOT NULL,
  battery_pct          SMALLINT NOT NULL,
  sos_duration_min     INTEGER NOT NULL,
  baro_pressure_raw    INTEGER NOT NULL,       -- normatif değer (karşılaştırmada kullanılır)
  baro_pressure        NUMERIC(6,2) GENERATED ALWAYS AS (
                         CASE WHEN baro_pressure_raw <= 65534 THEN 500 + baro_pressure_raw / 100.0 END
                       ) STORED,               -- hPa, 0xFFFF = N/A -> NULL
  activity_state       TEXT NOT NULL DEFAULT 'INCONCLUSIVE',
  baro_calibrated      BOOLEAN NOT NULL,
  consent_mask         SMALLINT NOT NULL,
  blood_type           SMALLINT,
  age_group            SMALLINT,
  gender               SMALLINT,
  allergy_flags        SMALLINT,
  chronic_flags        SMALLINT,
  last_rssi            SMALLINT NOT NULL,
  last_hop_count       SMALLINT NOT NULL,
  suspicious_flag      BOOLEAN NOT NULL DEFAULT false,  -- yapışkan: yeni seq sıfırlamaz
  suspicious_at        TIMESTAMPTZ,
  coordinator_override JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by           UUID REFERENCES auth.users(id) ON DELETE SET NULL,  -- ilk kurtarıcı
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT victim_records_session_id_key UNIQUE (session_id),
  CONSTRAINT victim_records_session_id_range CHECK (session_id BETWEEN 1 AND 4294967295),
  CONSTRAINT victim_records_seq_range CHECK (last_seq_num BETWEEN 0 AND 65535),
  CONSTRAINT victim_records_version CHECK (protocol_version = 1),
  CONSTRAINT victim_records_segment CHECK (seg_total BETWEEN 1 AND 3 AND seg_idx >= 0 AND seg_idx < seg_total),
  CONSTRAINT victim_records_headcount CHECK (headcount BETWEEN 1 AND 255),
  CONSTRAINT victim_records_battery CHECK (battery_pct BETWEEN 0 AND 100),
  CONSTRAINT victim_records_sos_duration CHECK (sos_duration_min BETWEEN 0 AND 65535),
  CONSTRAINT victim_records_baro_raw CHECK (baro_pressure_raw BETWEEN 0 AND 65535),
  CONSTRAINT victim_records_activity CHECK (activity_state IN ('INCONCLUSIVE', 'DETECTED', 'NOT_DETECTED')),
  CONSTRAINT victim_records_consent CHECK (consent_mask BETWEEN 0 AND 31),
  CONSTRAINT victim_records_blood CHECK (blood_type BETWEEN 0 AND 8),
  CONSTRAINT victim_records_age CHECK (age_group BETWEEN 0 AND 5),
  CONSTRAINT victim_records_gender CHECK (gender BETWEEN 0 AND 3),
  CONSTRAINT victim_records_allergy CHECK (allergy_flags BETWEEN 0 AND 7),
  CONSTRAINT victim_records_chronic CHECK (chronic_flags BETWEEN 0 AND 7),
  -- Rıza tutarlılığı (AC-27, eşleme hatalarını yakalar): alan NULL <=> rıza biti 0.
  CONSTRAINT victim_records_consent_blood CHECK ((blood_type IS NULL) = ((consent_mask & 1) = 0)),
  CONSTRAINT victim_records_consent_age CHECK ((age_group IS NULL) = ((consent_mask & 2) = 0)),
  CONSTRAINT victim_records_consent_gender CHECK ((gender IS NULL) = ((consent_mask & 4) = 0)),
  CONSTRAINT victim_records_consent_allergy CHECK ((allergy_flags IS NULL) = ((consent_mask & 8) = 0)),
  CONSTRAINT victim_records_consent_chronic CHECK ((chronic_flags IS NULL) = ((consent_mask & 16) = 0)),
  CONSTRAINT victim_records_rssi CHECK (last_rssi BETWEEN -127 AND 126),
  CONSTRAINT victim_records_hop CHECK (last_hop_count BETWEEN 0 AND 5),
  CONSTRAINT victim_records_override_object CHECK (jsonb_typeof(coordinator_override) = 'object')
);

-- Saklama (purge) ve liste sıralaması.
CREATE INDEX idx_victim_records_last_seen_at ON public.victim_records (last_seen_at);


-- 3. rescuer_observations: her yakalama korunur --------------------------------------------
-- rescuer_id NULL olabilir (ON DELETE SET NULL): kullanıcı silinince gözlem silinmez.
CREATE TABLE public.rescuer_observations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id          BIGINT NOT NULL REFERENCES public.victim_records(session_id) ON DELETE CASCADE,
  seq_num             INTEGER NOT NULL CHECK (seq_num BETWEEN 0 AND 65535),
  rescuer_id          UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  device_id           UUID,                                -- req.auth.device_id
  raw_payload         BYTEA NOT NULL CHECK (octet_length(raw_payload) = 18),  -- "CN" hariç
  ttl                 SMALLINT NOT NULL CHECK (ttl BETWEEN 0 AND 15),
  hop_count           SMALLINT NOT NULL CHECK (hop_count BETWEEN 0 AND 5),    -- paketten (esas)
  reported_hop_count  SMALLINT CHECK (reported_hop_count BETWEEN 0 AND 15),   -- gövdeden (bilgi)
  rssi                SMALLINT NOT NULL CHECK (rssi BETWEEN -127 AND 126),
  location_lat        DOUBLE PRECISION CHECK (location_lat BETWEEN -90 AND 90),
  location_lon        DOUBLE PRECISION CHECK (location_lon BETWEEN -180 AND 180),
  location_accuracy_m REAL CHECK (location_accuracy_m >= 0),
  merge_status        TEXT NOT NULL CHECK (merge_status IN ('created', 'updated', 'duplicate', 'stale', 'suspicious')),
  observed_at         TIMESTAMPTZ NOT NULL,                -- telefon zamanı
  received_at         TIMESTAMPTZ NOT NULL DEFAULT now(),  -- sunucu zamanı
  CONSTRAINT rescuer_observations_location_all_or_none CHECK (
    (location_lat IS NULL) = (location_lon IS NULL)
    AND (location_lat IS NULL) = (location_accuracy_m IS NULL)
  ),
  -- İdempotent tekrar: aynı kurtarıcı aynı yakalamayı yeniden gönderirse yeni satır yok.
  CONSTRAINT rescuer_observations_dedup_key UNIQUE (rescuer_id, session_id, seq_num, observed_at)
);

CREATE INDEX idx_rescuer_observations_session_observed
  ON public.rescuer_observations (session_id, observed_at DESC);
CREATE INDEX idx_rescuer_observations_observed_at
  ON public.rescuer_observations (observed_at);


-- 4. field_notes: kazazedeye ait saha notları ----------------------------------------------
CREATE TABLE public.field_notes (
  id          UUID PRIMARY KEY,                            -- istemcide üretilir (idempotent)
  session_id  BIGINT NOT NULL REFERENCES public.victim_records(session_id) ON DELETE CASCADE,
  rescuer_id  UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  note_text   TEXT NOT NULL CHECK (char_length(note_text) BETWEEN 1 AND 2000),
  created_at  TIMESTAMPTZ NOT NULL,                        -- telefon zamanı
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()           -- sunucu zamanı
);

CREATE INDEX idx_field_notes_session_created ON public.field_notes (session_id, created_at);


-- 5. RLS + yetkiler (deny-by-default, OSP-63 ile aynı) -------------------------------------
ALTER TABLE public.victim_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rescuer_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.field_notes ENABLE ROW LEVEL SECURITY;
-- Bilinçli olarak HİÇBİR politika yok.

-- Supabase yeni public tablolarda anon/authenticated'a ALL (TRUNCATE dahil) verir: kapat.
-- service_role yalnızca DML ile sınırlanır (TRUNCATE/TRIGGER/REFERENCES yok).
REVOKE ALL ON public.victim_records FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.rescuer_observations FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.field_notes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE
   ON public.victim_records, public.rescuer_observations, public.field_notes
   TO service_role;


-- 6. POST /sync: tüm batch tek fonksiyon + tek transaction ---------------------------------
-- Girdi backend'de çözülmüş ve doğrulanmıştır (src/services/sync-batch.ts); bu fonksiyon yine
-- de rol / dizi tipi / boyut kontrollerini savunma amaçlı tekrarlar.
--
-- Gözlem öğesi: {idx, raw_payload (base64), session_id, seq_num, protocol_version, seg_idx,
--   seg_total, ttl, hop_count, headcount, battery_pct, sos_duration_min, baro_pressure_raw,
--   activity_state, baro_calibrated, consent_mask, blood_type, age_group, gender,
--   allergy_flags, chronic_flags, rssi, reported_hop_count, observed_at, location_lat,
--   location_lon, location_accuracy_m}
-- Not öğesi: {idx, id, session_id, note_text, created_at}
-- Dönüş: {batch_id, observations: [{idx, status, victim_id}], field_notes: [{idx, status,
--   reason?, victim_id}]} — her dizi idx'e göre sıralı.
--
-- Kilit sırası (deadlock önleme): gözlemler session_id, seq_num, observed_at, idx sırasıyla;
-- notlar session_id, idx sırasıyla işlenir. Böylece her sync transaction'ı kazazede satır
-- kilitlerini artan session_id sırasıyla alır.
CREATE OR REPLACE FUNCTION public.sync_batch_audited(
  p_actor_user_id UUID,
  p_actor_role public.app_role,
  p_device_id UUID,
  p_observations JSONB,
  p_field_notes JSONB,
  p_rejected_observations INTEGER DEFAULT 0,
  p_rejected_field_notes INTEGER DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_batch_id UUID := gen_random_uuid();
  v_obs JSONB;
  v_note JSONB;
  v_idx INTEGER;
  v_session BIGINT;
  v_seq INTEGER;
  v_observed TIMESTAMPTZ;
  v_rssi SMALLINT;
  v_hop SMALLINT;
  v_status TEXT;
  v_reason TEXT;
  v_victim_id UUID;
  v_inserted BOOLEAN;
  v_row public.victim_records;
  v_obs_results JSONB := '[]'::jsonb;
  v_note_results JSONB := '[]'::jsonb;
  v_obs_counts JSONB;
  v_note_counts JSONB;
  v_victim_count INTEGER;
BEGIN
  -- Savunma: route zaten requireRole('rescuer') ile korunur.
  IF p_actor_role IS DISTINCT FROM 'rescuer'::public.app_role THEN
    RAISE EXCEPTION 'OSP-97: only rescuers may sync observations'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF jsonb_typeof(p_observations) IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_field_notes) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'OSP-97: observations and field_notes must be arrays'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF jsonb_array_length(p_observations) > 500 OR jsonb_array_length(p_field_notes) > 200 THEN
    RAISE EXCEPTION 'OSP-97: batch too large'
      USING ERRCODE = 'program_limit_exceeded';
  END IF;

  -- 6a. Gözlemler -------------------------------------------------------------------------
  FOR v_obs IN
    SELECT e.value
      FROM jsonb_array_elements(p_observations) AS e
     ORDER BY (e.value->>'session_id')::bigint,
              (e.value->>'seq_num')::integer,
              (e.value->>'observed_at')::timestamptz,
              (e.value->>'idx')::integer
  LOOP
    v_idx := (v_obs->>'idx')::integer;
    v_session := (v_obs->>'session_id')::bigint;
    v_seq := (v_obs->>'seq_num')::integer;
    v_observed := (v_obs->>'observed_at')::timestamptz;
    v_rssi := (v_obs->>'rssi')::smallint;
    v_hop := (v_obs->>'hop_count')::smallint;
    v_victim_id := NULL;

    -- (a) İdempotent tekrar: aynı kurtarıcı aynı yakalamayı yeniden gönderdi -> yan etki yok.
    IF EXISTS (
      SELECT 1
        FROM public.rescuer_observations AS o
       WHERE o.rescuer_id = p_actor_user_id
         AND o.session_id = v_session
         AND o.seq_num = v_seq
         AND o.observed_at = v_observed
    ) THEN
      v_status := 'duplicate';
      SELECT vr.id INTO v_victim_id FROM public.victim_records AS vr WHERE vr.session_id = v_session;
    ELSE
      -- (b) Yeni oturum -> INSERT; daha yeni seq -> atomik güncelleme (Jira: ON CONFLICT ...
      -- DO UPDATE ... WHERE excluded.seq > mevcut seq). Eski/aynı seq'te satır değişmez.
      INSERT INTO public.victim_records AS vr (
        session_id, last_seq_num, first_seen_at, seq_first_seen_at, last_seen_at,
        protocol_version, seg_idx, seg_total, headcount, battery_pct, sos_duration_min,
        baro_pressure_raw, activity_state, baro_calibrated, consent_mask, blood_type,
        age_group, gender, allergy_flags, chronic_flags, last_rssi, last_hop_count, created_by
      )
      VALUES (
        v_session, v_seq, v_observed, v_observed, v_observed,
        (v_obs->>'protocol_version')::smallint,
        (v_obs->>'seg_idx')::smallint,
        (v_obs->>'seg_total')::smallint,
        (v_obs->>'headcount')::smallint,
        (v_obs->>'battery_pct')::smallint,
        (v_obs->>'sos_duration_min')::integer,
        (v_obs->>'baro_pressure_raw')::integer,
        v_obs->>'activity_state',
        (v_obs->>'baro_calibrated')::boolean,
        (v_obs->>'consent_mask')::smallint,
        (v_obs->>'blood_type')::smallint,
        (v_obs->>'age_group')::smallint,
        (v_obs->>'gender')::smallint,
        (v_obs->>'allergy_flags')::smallint,
        (v_obs->>'chronic_flags')::smallint,
        v_rssi, v_hop, p_actor_user_id
      )
      ON CONFLICT (session_id) DO UPDATE SET
        last_seq_num      = EXCLUDED.last_seq_num,
        seq_first_seen_at = EXCLUDED.seq_first_seen_at,
        first_seen_at     = LEAST(vr.first_seen_at, EXCLUDED.first_seen_at),
        last_seen_at      = GREATEST(vr.last_seen_at, EXCLUDED.last_seen_at),
        last_rssi         = CASE WHEN EXCLUDED.last_seen_at >= vr.last_seen_at
                                 THEN EXCLUDED.last_rssi ELSE vr.last_rssi END,
        last_hop_count    = CASE WHEN EXCLUDED.last_seen_at >= vr.last_seen_at
                                 THEN EXCLUDED.last_hop_count ELSE vr.last_hop_count END,
        protocol_version  = EXCLUDED.protocol_version,
        seg_idx           = EXCLUDED.seg_idx,
        seg_total         = EXCLUDED.seg_total,
        headcount         = EXCLUDED.headcount,
        battery_pct       = EXCLUDED.battery_pct,
        sos_duration_min  = EXCLUDED.sos_duration_min,
        baro_pressure_raw = EXCLUDED.baro_pressure_raw,
        activity_state    = EXCLUDED.activity_state,
        baro_calibrated   = EXCLUDED.baro_calibrated,
        consent_mask      = EXCLUDED.consent_mask,
        blood_type        = EXCLUDED.blood_type,
        age_group         = EXCLUDED.age_group,
        gender            = EXCLUDED.gender,
        allergy_flags     = EXCLUDED.allergy_flags,
        chronic_flags     = EXCLUDED.chronic_flags,
        updated_at        = now()
      WHERE EXCLUDED.last_seq_num > vr.last_seq_num
      RETURNING vr.id, (vr.xmax = 0) INTO v_victim_id, v_inserted;

      IF FOUND THEN
        v_status := CASE WHEN v_inserted THEN 'created' ELSE 'updated' END;
      ELSE
        -- WHERE yanlış olsa da ON CONFLICT DO UPDATE çakışan satırı kilitlemiştir.
        SELECT * INTO v_row
          FROM public.victim_records AS vr
         WHERE vr.session_id = v_session
           FOR NO KEY UPDATE;
        v_victim_id := v_row.id;

        IF v_seq < v_row.last_seq_num THEN
          -- Eski seq: içerik ASLA ezilmez; yalnızca daha erken ilk keşif zamanı alınır.
          v_status := 'stale';
          UPDATE public.victim_records
             SET first_seen_at = v_observed
           WHERE id = v_row.id
             AND first_seen_at > v_observed;
        ELSIF (
          v_row.protocol_version, v_row.seg_idx, v_row.seg_total, v_row.headcount,
          v_row.battery_pct, v_row.sos_duration_min, v_row.baro_pressure_raw,
          v_row.activity_state, v_row.baro_calibrated, v_row.consent_mask, v_row.blood_type,
          v_row.age_group, v_row.gender, v_row.allergy_flags, v_row.chronic_flags
        ) IS NOT DISTINCT FROM (
          (v_obs->>'protocol_version')::smallint,
          (v_obs->>'seg_idx')::smallint,
          (v_obs->>'seg_total')::smallint,
          (v_obs->>'headcount')::smallint,
          (v_obs->>'battery_pct')::smallint,
          (v_obs->>'sos_duration_min')::integer,
          (v_obs->>'baro_pressure_raw')::integer,
          v_obs->>'activity_state',
          (v_obs->>'baro_calibrated')::boolean,
          (v_obs->>'consent_mask')::smallint,
          (v_obs->>'blood_type')::smallint,
          (v_obs->>'age_group')::smallint,
          (v_obs->>'gender')::smallint,
          (v_obs->>'allergy_flags')::smallint,
          (v_obs->>'chronic_flags')::smallint
        ) THEN
          -- Aynı seq + aynı içerik (ttl / hop / rssi / konum karşılaştırılmaz): 'duplicate'.
          -- İçerik değişmez; yalnızca görülme zamanları ve son sinyal bilgisi ilerler.
          v_status := 'duplicate';
          UPDATE public.victim_records
             SET last_seen_at      = GREATEST(last_seen_at, v_observed),
                 last_rssi         = CASE WHEN v_observed >= last_seen_at THEN v_rssi ELSE last_rssi END,
                 last_hop_count    = CASE WHEN v_observed >= last_seen_at THEN v_hop ELSE last_hop_count END,
                 seq_first_seen_at = LEAST(seq_first_seen_at, v_observed),
                 first_seen_at     = LEAST(first_seen_at, v_observed),
                 updated_at        = now()
           WHERE id = v_row.id;
        ELSE
          -- Aynı seq + FARKLI içerik: şüpheli; mevcut değerler korunur.
          v_status := 'suspicious';
          UPDATE public.victim_records
             SET suspicious_flag = true,
                 suspicious_at   = COALESCE(suspicious_at, now()),
                 updated_at      = now()
           WHERE id = v_row.id;
        END IF;
      END IF;

      -- (c) Gözlem satırı HER ZAMAN saklanır (created/updated/duplicate/stale/suspicious).
      INSERT INTO public.rescuer_observations (
        session_id, seq_num, rescuer_id, device_id, raw_payload, ttl, hop_count,
        reported_hop_count, rssi, location_lat, location_lon, location_accuracy_m,
        merge_status, observed_at
      )
      VALUES (
        v_session, v_seq, p_actor_user_id, p_device_id,
        decode(v_obs->>'raw_payload', 'base64'),
        (v_obs->>'ttl')::smallint,
        v_hop,
        (v_obs->>'reported_hop_count')::smallint,
        v_rssi,
        (v_obs->>'location_lat')::double precision,
        (v_obs->>'location_lon')::double precision,
        (v_obs->>'location_accuracy_m')::real,
        v_status,
        v_observed
      )
      ON CONFLICT ON CONSTRAINT rescuer_observations_dedup_key DO NOTHING;

      -- Aynı kurtarıcının eşzamanlı tekrarı (yarış): satır zaten var.
      IF NOT FOUND THEN
        v_status := 'duplicate';
      END IF;
    END IF;

    v_obs_results := v_obs_results || jsonb_build_object(
      'idx', v_idx, 'status', v_status, 'victim_id', v_victim_id
    );
  END LOOP;

  -- 6b. Saha notları (gözlemlerden SONRA: aynı batch'te oluşan kazazedeye not eklenebilir) --
  FOR v_note IN
    SELECT e.value
      FROM jsonb_array_elements(p_field_notes) AS e
     ORDER BY (e.value->>'session_id')::bigint, (e.value->>'idx')::integer
  LOOP
    v_idx := (v_note->>'idx')::integer;
    v_session := (v_note->>'session_id')::bigint;
    v_reason := NULL;

    -- KEY SHARE: kazazede silinemez ama NO KEY UPDATE (birleştirme) ile çakışmaz.
    SELECT vr.id INTO v_victim_id
      FROM public.victim_records AS vr
     WHERE vr.session_id = v_session
       FOR KEY SHARE;

    IF NOT FOUND THEN
      v_victim_id := NULL;
      v_status := 'rejected';
      v_reason := 'UNKNOWN_SESSION';
    ELSE
      INSERT INTO public.field_notes (id, session_id, rescuer_id, note_text, created_at)
      VALUES (
        (v_note->>'id')::uuid,
        v_session,
        p_actor_user_id,
        v_note->>'note_text',
        (v_note->>'created_at')::timestamptz
      )
      ON CONFLICT (id) DO NOTHING;

      IF FOUND THEN
        v_status := 'created';
      ELSIF EXISTS (
        SELECT 1
          FROM public.field_notes AS n
         WHERE n.id = (v_note->>'id')::uuid
           AND n.session_id = v_session
           AND n.rescuer_id IS NOT DISTINCT FROM p_actor_user_id
           AND n.note_text = v_note->>'note_text'
      ) THEN
        v_status := 'duplicate';
      ELSE
        -- Aynı id başka bir nota ait: asla ezilmez.
        v_status := 'rejected';
        v_reason := 'ID_CONFLICT';
        v_victim_id := NULL;
      END IF;
    END IF;

    v_note_results := v_note_results || jsonb_strip_nulls(jsonb_build_object(
      'idx', v_idx, 'status', v_status, 'reason', v_reason, 'victim_id', v_victim_id
    ));
  END LOOP;

  -- 6c. Audit (aynı transaction; serbest metin ve session_id YAZILMAZ) ----------------------
  SELECT COALESCE(jsonb_object_agg(s.status, s.n), '{}'::jsonb)
    INTO v_obs_counts
    FROM (
      SELECT r->>'status' AS status, count(*) AS n
        FROM jsonb_array_elements(v_obs_results) AS r
       GROUP BY 1
    ) AS s;

  SELECT COALESCE(jsonb_object_agg(s.status, s.n), '{}'::jsonb)
    INTO v_note_counts
    FROM (
      SELECT r->>'status' AS status, count(*) AS n
        FROM jsonb_array_elements(v_note_results) AS r
       GROUP BY 1
    ) AS s;

  SELECT count(DISTINCT x.victim_id)
    INTO v_victim_count
    FROM (
      SELECT (r->>'victim_id')::uuid AS victim_id FROM jsonb_array_elements(v_obs_results) AS r
      UNION ALL
      SELECT (r->>'victim_id')::uuid FROM jsonb_array_elements(v_note_results) AS r
    ) AS x
   WHERE x.victim_id IS NOT NULL;

  -- (1) Batch başına TEK özet satırı: tüm öğeler önceden reddedilmiş olsa bile yazılır.
  INSERT INTO public.audit_logs (actor_user_id, actor_role, device_id, action_type, target_record_id, metadata)
  VALUES (
    p_actor_user_id,
    p_actor_role,
    p_device_id,
    'OBSERVATION_SYNC',
    NULL,
    jsonb_build_object(
      'batch_id', v_batch_id,
      'observations', jsonb_build_object(
        'received',   jsonb_array_length(p_observations) + COALESCE(p_rejected_observations, 0),
        'created',    COALESCE((v_obs_counts->>'created')::integer, 0),
        'updated',    COALESCE((v_obs_counts->>'updated')::integer, 0),
        'duplicate',  COALESCE((v_obs_counts->>'duplicate')::integer, 0),
        'stale',      COALESCE((v_obs_counts->>'stale')::integer, 0),
        'suspicious', COALESCE((v_obs_counts->>'suspicious')::integer, 0),
        'rejected',   COALESCE(p_rejected_observations, 0)
      ),
      'field_notes', jsonb_build_object(
        'received',  jsonb_array_length(p_field_notes) + COALESCE(p_rejected_field_notes, 0),
        'created',   COALESCE((v_note_counts->>'created')::integer, 0),
        'duplicate', COALESCE((v_note_counts->>'duplicate')::integer, 0),
        'rejected',  COALESCE((v_note_counts->>'rejected')::integer, 0) + COALESCE(p_rejected_field_notes, 0)
      ),
      'victim_count', v_victim_count
    )
  );

  -- (2) Etkilenen her kazazede için bir satır (OSP-66 target_record_id filtresi işe yarasın).
  INSERT INTO public.audit_logs (actor_user_id, actor_role, device_id, action_type, target_record_id, metadata)
  SELECT p_actor_user_id,
         p_actor_role,
         p_device_id,
         'OBSERVATION_SYNC',
         per.victim_id,
         jsonb_build_object(
           'batch_id', v_batch_id,
           'observations', COALESCE(per.obs, '{}'::jsonb),
           'field_notes', COALESCE(per.notes, '{}'::jsonb)
         )
    FROM (
      SELECT v.victim_id,
             (SELECT jsonb_object_agg(c.status, c.n)
                FROM (SELECT r->>'status' AS status, count(*) AS n
                        FROM jsonb_array_elements(v_obs_results) AS r
                       WHERE (r->>'victim_id')::uuid = v.victim_id
                       GROUP BY 1) AS c) AS obs,
             (SELECT jsonb_object_agg(c.status, c.n)
                FROM (SELECT r->>'status' AS status, count(*) AS n
                        FROM jsonb_array_elements(v_note_results) AS r
                       WHERE (r->>'victim_id')::uuid = v.victim_id
                       GROUP BY 1) AS c) AS notes
        FROM (
          SELECT DISTINCT x.victim_id
            FROM (
              SELECT (r->>'victim_id')::uuid AS victim_id FROM jsonb_array_elements(v_obs_results) AS r
              UNION ALL
              SELECT (r->>'victim_id')::uuid FROM jsonb_array_elements(v_note_results) AS r
            ) AS x
           WHERE x.victim_id IS NOT NULL
        ) AS v
    ) AS per
   ORDER BY per.victim_id;

  RETURN jsonb_build_object(
    'batch_id', v_batch_id,
    'observations', COALESCE(
      (SELECT jsonb_agg(r ORDER BY (r->>'idx')::integer) FROM jsonb_array_elements(v_obs_results) AS r),
      '[]'::jsonb),
    'field_notes', COALESCE(
      (SELECT jsonb_agg(r ORDER BY (r->>'idx')::integer) FROM jsonb_array_elements(v_note_results) AS r),
      '[]'::jsonb)
  );
END;
$$;


-- 7. Okuma RPC'leri (GET /victims, GET /victims/:id) ---------------------------------------
-- Liste: en son görülen önce; en çok 100 satır. Sayılar ilişkili tablolardan.
CREATE OR REPLACE FUNCTION public.list_victims(p_limit INTEGER DEFAULT 100)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT COALESCE(
           jsonb_agg(t.item ORDER BY t.last_seen_at DESC, t.id),
           '[]'::jsonb
         )
    FROM (
      SELECT v.id,
             v.last_seen_at,
             to_jsonb(v) || jsonb_build_object(
               'observation_count',
                 (SELECT count(*) FROM public.rescuer_observations AS o WHERE o.session_id = v.session_id),
               'rescuer_count',
                 (SELECT count(DISTINCT o.rescuer_id) FROM public.rescuer_observations AS o WHERE o.session_id = v.session_id),
               'field_note_count',
                 (SELECT count(*) FROM public.field_notes AS n WHERE n.session_id = v.session_id)
             ) AS item
        FROM public.victim_records AS v
       ORDER BY v.last_seen_at DESC, v.id
       LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 100)
    ) AS t;
$$;

-- Ayrıntı: konsolide kayıt + gözlemler (en yeni 1000) + saha notları. Kayıt yoksa NULL.
CREATE OR REPLACE FUNCTION public.get_victim_detail(p_victim_id UUID)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT to_jsonb(v) || jsonb_build_object(
           'observations', COALESCE((
             SELECT jsonb_agg(
                      (to_jsonb(o) - 'raw_payload')
                        || jsonb_build_object('raw_payload', encode(o.raw_payload, 'base64'))
                      ORDER BY o.observed_at DESC, o.id)
               FROM (
                 SELECT *
                   FROM public.rescuer_observations AS ro
                  WHERE ro.session_id = v.session_id
                  ORDER BY ro.observed_at DESC, ro.id
                  LIMIT 1000
               ) AS o
           ), '[]'::jsonb),
           'field_notes', COALESCE((
             SELECT jsonb_agg(to_jsonb(n) ORDER BY n.created_at, n.id)
               FROM public.field_notes AS n
              WHERE n.session_id = v.session_id
           ), '[]'::jsonb)
         )
    FROM public.victim_records AS v
   WHERE v.id = p_victim_id;
$$;


-- 8. PATCH /victims/:id/override: payload yerine coordinator_override --------------------
-- İmza ve audit davranışı OSP-65 ile aynı; yalnızca birleştirilen sütun değişti.
CREATE OR REPLACE FUNCTION public.override_victim_audited(
  p_victim_id UUID,
  p_actor_user_id UUID,
  p_actor_role public.app_role,
  p_device_id UUID,
  p_payload JSONB,
  p_reason TEXT DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_row public.victim_records;
BEGIN
  -- NO KEY UPDATE: eşzamanlı override'lar sıralanır; gözlem/not FK eklemeleri (KEY SHARE) beklemez.
  SELECT * INTO v_row
    FROM public.victim_records
   WHERE id = p_victim_id
     FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  UPDATE public.victim_records
     SET coordinator_override = v_row.coordinator_override
                                || p_payload
                                || jsonb_build_object(
                                     '_override',
                                     jsonb_strip_nulls(jsonb_build_object(
                                       'by', p_actor_user_id,
                                       'at', now(),
                                       'reason', p_reason
                                     ))
                                   ),
         updated_at = now()
   WHERE id = p_victim_id
  RETURNING * INTO v_row;

  -- Gerekçe metni değil, yalnızca var olup olmadığı.
  INSERT INTO public.audit_logs (actor_user_id, actor_role, device_id, action_type, target_record_id, metadata)
  VALUES (
    p_actor_user_id,
    p_actor_role,
    p_device_id,
    'VICTIM_UPDATE',
    v_row.id,
    jsonb_build_object('override', true, 'has_reason', p_reason IS NOT NULL)
  );

  RETURN to_jsonb(v_row);
END;
$$;


-- 9. OSP-67 saklama: last_seen_at / observed_at'e göre 30 gün -------------------------------
-- Dönüş anahtarları korunur, field_notes_deleted eklenir. pg_cron işi fonksiyonu adıyla
-- çağırdığı için zamanlama değişmez.
CREATE OR REPLACE FUNCTION public.purge_expired_records()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cutoff TIMESTAMPTZ := now() - interval '30 days';
  v_observations_deleted INTEGER := 0;
  v_field_notes_deleted INTEGER := 0;
  v_victims_deleted INTEGER := 0;
  v_total_deleted INTEGER := 0;
  v_summary JSONB;
  v_audit_log_id UUID;
  v_expired BIGINT[];
BEGIN
  -- Süresi dolan kazazedeleri kilitle; o anda bir sync'in kilitlediği satırlar ATLANIR
  -- (SKIP LOCKED). Böylece purge hiçbir zaman sync'i beklemez ve kilit sırası farkından doğan
  -- deadlock (sync: gözlem kazazedeleri + not kazazedeleri iki geçişte) imkânsızdır.
  -- Atlanan satır ya sync tarafından yenilenir ya da bir sonraki günlük çalışmada silinir.
  -- Kilit tutulduğu için seçilen satırların last_seen_at'i bu transaction boyunca değişemez.
  SELECT coalesce(array_agg(x.session_id), ARRAY[]::BIGINT[])
    INTO v_expired
    FROM (
      SELECT v.session_id
        FROM public.victim_records AS v
       WHERE v.last_seen_at < v_cutoff
       ORDER BY v.session_id
         FOR UPDATE SKIP LOCKED
    ) AS x;

  -- Çocuk tablolar önce (doğru sayımlar için açıkça; FK CASCADE yalnızca emniyet ağı).
  -- Yaşayan kazazedelerin 30 günden eski gözlemleri de silinir; sync 30 günden eski
  -- observed_at'i zaten reddettiği için bu satırlar eşzamanlı bir sync ile çakışmaz.
  DELETE FROM public.rescuer_observations AS o
   WHERE o.observed_at < v_cutoff
      OR o.session_id = ANY (v_expired);
  GET DIAGNOSTICS v_observations_deleted = ROW_COUNT;

  DELETE FROM public.field_notes AS n
   WHERE n.session_id = ANY (v_expired);
  GET DIAGNOSTICS v_field_notes_deleted = ROW_COUNT;

  DELETE FROM public.victim_records AS v
   WHERE v.session_id = ANY (v_expired);
  GET DIAGNOSTICS v_victims_deleted = ROW_COUNT;

  v_total_deleted := v_observations_deleted + v_field_notes_deleted + v_victims_deleted;

  v_summary := jsonb_build_object(
    'retention_days', 30,
    'cutoff_at', v_cutoff,
    'rescuer_observations_deleted', v_observations_deleted,
    'field_notes_deleted', v_field_notes_deleted,
    'victim_records_deleted', v_victims_deleted,
    'total_deleted', v_total_deleted
  );

  INSERT INTO public.audit_logs (actor_user_id, actor_role, device_id, action_type, target_record_id, metadata)
  VALUES (NULL, NULL, NULL, 'RETENTION_PURGE', NULL, v_summary)
  RETURNING id INTO v_audit_log_id;

  RETURN v_summary || jsonb_build_object('audit_log_id', v_audit_log_id);
END;
$$;


-- 10. Fonksiyon yetkileri: yalnızca backend (service_role) --------------------------------
REVOKE ALL ON FUNCTION public.sync_batch_audited(UUID, public.app_role, UUID, JSONB, JSONB, INTEGER, INTEGER) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.sync_batch_audited(UUID, public.app_role, UUID, JSONB, JSONB, INTEGER, INTEGER) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_batch_audited(UUID, public.app_role, UUID, JSONB, JSONB, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.list_victims(INTEGER) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.list_victims(INTEGER) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_victims(INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.get_victim_detail(UUID) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.get_victim_detail(UUID) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_victim_detail(UUID) TO service_role;

REVOKE ALL ON FUNCTION public.override_victim_audited(UUID, UUID, public.app_role, UUID, JSONB, TEXT) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.override_victim_audited(UUID, UUID, public.app_role, UUID, JSONB, TEXT) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.override_victim_audited(UUID, UUID, public.app_role, UUID, JSONB, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.purge_expired_records() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.purge_expired_records() FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_expired_records() TO service_role;


-- 11. Guard (OSP-63, üç tabloyla genişletilmiş) --------------------------------------------
-- Migration'ı (ve geri alınmasını) başarısız kılar: RLS kapalı public tablo, deny-by-default
-- tabloda istemci politikası, istemci rolünde tablo yetkisi veya security_invoker'sız view.
DO $$
DECLARE
  v_missing text;
  v_policies text;
  v_views text;
  v_table text;
  v_role text;
BEGIN
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
    INTO v_missing
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relkind IN ('r', 'p')
     AND NOT c.relrowsecurity;

  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'OSP-97: RLS is not enabled on public table(s): %', v_missing;
  END IF;

  SELECT string_agg(tablename || '.' || policyname, ', ')
    INTO v_policies
    FROM pg_policies
   WHERE schemaname = 'public'
     AND tablename IN ('victim_records', 'rescuer_observations', 'field_notes', 'audit_logs')
     AND roles && ARRAY['public', 'anon', 'authenticated']::name[];

  IF v_policies IS NOT NULL THEN
    RAISE EXCEPTION 'OSP-97: deny-by-default tables must have no policy, found: %', v_policies;
  END IF;

  FOREACH v_table IN ARRAY ARRAY['public.victim_records', 'public.rescuer_observations', 'public.field_notes'] LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_table_privilege(v_role, v_table, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') THEN
        RAISE EXCEPTION 'OSP-97: % still has a privilege on %', v_role, v_table;
      END IF;
    END LOOP;
  END LOOP;

  SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
    INTO v_views
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relkind IN ('v', 'm')
     AND NOT COALESCE('security_invoker=true' = ANY (c.reloptions), false);

  IF v_views IS NOT NULL THEN
    RAISE EXCEPTION 'OSP-97: public view(s) without security_invoker bypass RLS: %', v_views;
  END IF;
END
$$;

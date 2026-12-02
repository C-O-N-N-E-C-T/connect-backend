/**
 * OSP-97: 18 baytlık SOS paketinin sunucu tarafı çözücüsü (spesifikasyon v2.3, big-endian).
 *
 * connect-mobile `protocol/SosCodec.kt` dosyasının birebir TypeScript portudur. Ortak sözleşme
 * `connect-mobile/protocol/test-vectors.json` dosyasıdır (kopyası:
 * tests/fixtures/protocol/test-vectors.json); kontrol sırası ve red kodları oradaki
 * `rejectOrder` ile aynıdır.
 *
 * Bayt haritası (magic "CN" hariç yük):
 *  0      header         [7..4] version, [3..2] segIdx, [1..0] segTotal
 *  1..4   sessionId      UInt32
 *  5..6   seqNum         UInt16
 *  7      routing        [7..4] ttl, [3..0] hopCount
 *  8      headcount      UInt8
 *  9      batteryPct     UInt8
 *  10..11 sosDurationMin UInt16
 *  12..13 baroPressure   UInt16 (500 hPa ofsetli, 0xFFFF = N/A)
 *  14     flags          [7..6] activityState, [5] baroCalibrated, [4..0] reserved
 *  15     consentMask    bit0..4 rıza, bit5..7 reserved
 *  16     bloodAndAge    [7..4] bloodType, [3..0] ageGroup
 *  17     medFlags       [7..6] gender, [5..3] alerji bayrakları, [2..0] kronik bayrakları
 *
 * Sunucuya gelen `raw_payload`, telefonun Room'da sakladığı gibi magic'siz 18 bayttır; bu yüzden
 * sunucu yolu `decodeSosPayload` kullanır (şirket kimliği ve magic BLE tarama düzeyindedir,
 * sunucuya hiç gelmez). `decodeManufacturerData` yalnızca test vektörleriyle tam eşlik için vardır.
 *
 * Okumalar DataView ile işaretsiz yapılır: `b << 24` 0x80 üstü baytlarda negatif sayı üretir.
 * Fonksiyonlar durumsuzdur; girdi dizisi asla değiştirilmez.
 */

export const SOS_PAYLOAD_SIZE = 18;
export const SOS_COMPANY_ID = 0xffff;
export const SOS_MAGIC = [0x43, 0x4e] as const;
export const SOS_VERSION = 1;
export const SOS_MAX_HOPS = 5;
export const SOS_BATTERY_MAX = 100;
export const BARO_OFFSET_HPA = 500;
export const BARO_NOT_AVAILABLE = 0xffff;
export const BARO_MAX_RAW = 0xfffe;

/** Red kodları, spesifikasyondaki kontrol sırasıyla (test-vectors.json `rejectOrder`). */
export const REJECT_REASONS = [
  'COMPANY_ID',
  'MAGIC',
  'LEN',
  'VERSION',
  'SEGMENT',
  'SESSION_ZERO',
  'HEADCOUNT_ZERO',
  'BATTERY_RANGE',
  'ROUTING_ZERO',
  'HOPS_EXCEEDED',
  'ACTIVITY_INVALID',
  'BLOOD_RANGE',
  'AGE_RANGE',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

/** activityState kodu -> mobil enum adı (victim_records.activity_state TEXT değeri). */
export const ACTIVITY_STATE_NAMES = ['INCONCLUSIVE', 'DETECTED', 'NOT_DETECTED'] as const;
export type ActivityStateName = (typeof ACTIVITY_STATE_NAMES)[number];

// Mobil enum aralıkları (SosEnums.kt): fromCode bu aralık dışında null döner.
const BLOOD_TYPE_MAX = 8;
const AGE_GROUP_MAX = 5;
const BARO_CALIBRATED_BIT = 0x20;
/** ConsentBit.DEFINED_MASK: bit5..7 reserved, yok sayılır. */
const CONSENT_DEFINED_MASK = 0x1f;
const CONSENT_BLOOD_TYPE = 0x01;
const CONSENT_AGE_GROUP = 0x02;
const CONSENT_GENDER = 0x04;
const CONSENT_ALLERGIES = 0x08;
const CONSENT_CHRONIC = 0x10;

/** Alan adları test-vectors.json `expected.packet` anahtarlarıyla birebir aynıdır. */
export interface SosPacket {
  version: number;
  segIdx: number;
  segTotal: number;
  sessionId: number;
  seqNum: number;
  ttl: number;
  hopCount: number;
  headcount: number;
  batteryPct: number;
  sosDurationMin: number;
  baroPressureRaw: number;
  /** Bilgi amaçlı; normatif alan baroPressureRaw'dır. null = N/A (0xFFFF). */
  baroPressureHpa: number | null;
  activityState: 0 | 1 | 2;
  baroCalibrated: boolean;
  consentMask: number;
  /** Rıza biti 0 ise null (AC-27). */
  bloodType: number | null;
  ageGroup: number | null;
  gender: number | null;
  allergyFlags: number | null;
  chronicFlags: number | null;
}

export type DecodeResult =
  | { ok: true; packet: SosPacket }
  | { ok: false; reason: RejectReason };

/** raw <= 0xFFFE ise 500 + raw/100 hPa, aksi halde null (N/A). */
export function baroHpaFromRaw(raw: number): number | null {
  return raw <= BARO_MAX_RAW ? BARO_OFFSET_HPA + raw / 100 : null;
}

const reject = (reason: RejectReason): DecodeResult => ({ ok: false, reason });

/** [offset] konumundan başlayan 18 baytı doğrular ve çözer; diziyi yalnızca okur. */
function decodeAt(bytes: Uint8Array, offset: number): DecodeResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u8 = (i: number) => view.getUint8(offset + i);
  const u16 = (i: number) => view.getUint16(offset + i, false);

  const header = u8(0);
  const version = header >>> 4;
  const segIdx = (header >>> 2) & 0x03;
  const segTotal = header & 0x03;
  if (version !== SOS_VERSION) return reject('VERSION');
  if (segTotal === 0 || segIdx >= segTotal) return reject('SEGMENT');

  const sessionId = view.getUint32(offset + 1, false);
  if (sessionId === 0) return reject('SESSION_ZERO');

  const headcount = u8(8);
  if (headcount === 0) return reject('HEADCOUNT_ZERO');

  const batteryPct = u8(9);
  if (batteryPct > SOS_BATTERY_MAX) return reject('BATTERY_RANGE');

  const routing = u8(7);
  const ttl = routing >>> 4;
  const hopCount = routing & 0x0f;
  if (ttl === 0 && hopCount === 0) return reject('ROUTING_ZERO');
  if (hopCount > SOS_MAX_HOPS) return reject('HOPS_EXCEEDED');

  const flags = u8(14);
  // flags [4..0] reserved: ileriye uyumluluk için 1 olsa da reddedilmez, yalnızca yok sayılır.
  const activityCode = flags >>> 6;
  if (activityCode > 2) return reject('ACTIVITY_INVALID');

  // Aralık kontrolleri rıza bitinden BAĞIMSIZ olarak ham nibble'a uygulanır.
  const bloodAndAge = u8(16);
  const bloodRaw = bloodAndAge >>> 4;
  const ageRaw = bloodAndAge & 0x0f;
  if (bloodRaw > BLOOD_TYPE_MAX) return reject('BLOOD_RANGE');
  if (ageRaw > AGE_GROUP_MAX) return reject('AGE_RANGE');

  // Rıza koruması (AC-27): rıza biti 0 olan sağlık alanı veri bitleri ne olursa olsun null.
  const consent = u8(15) & CONSENT_DEFINED_MASK;
  const med = u8(17);
  const has = (bit: number) => (consent & bit) !== 0;
  const baroPressureRaw = u16(12);

  return {
    ok: true,
    packet: {
      version,
      segIdx,
      segTotal,
      sessionId,
      seqNum: u16(5),
      ttl,
      hopCount,
      headcount,
      batteryPct,
      sosDurationMin: u16(10),
      baroPressureRaw,
      baroPressureHpa: baroHpaFromRaw(baroPressureRaw),
      activityState: activityCode as 0 | 1 | 2,
      baroCalibrated: (flags & BARO_CALIBRATED_BIT) !== 0,
      consentMask: consent,
      bloodType: has(CONSENT_BLOOD_TYPE) ? bloodRaw : null,
      ageGroup: has(CONSENT_AGE_GROUP) ? ageRaw : null,
      gender: has(CONSENT_GENDER) ? med >>> 6 : null,
      allergyFlags: has(CONSENT_ALLERGIES) ? (med >>> 3) & 0x07 : null,
      chronicFlags: has(CONSENT_CHRONIC) ? med & 0x07 : null,
    },
  };
}

/**
 * Magic'siz 18 baytlık yükü çözer (sunucu yolu: /sync `raw_payload`). Şirket kimliği ve magic
 * kontrolü yapılmaz; uzunluk 18 değilse LEN döner.
 */
export function decodeSosPayload(payload: Uint8Array): DecodeResult {
  if (payload.length !== SOS_PAYLOAD_SIZE) return reject('LEN');
  return decodeAt(payload, 0);
}

/**
 * BLE üretici verisini ("CN" + 18 bayt) doğrular ve çözer; mobil `SosCodec.decode` ile aynı.
 * Sunucu bu yolu kullanmaz; ortak test vektörlerinin tamamını çalıştırabilmek için vardır.
 */
export function decodeManufacturerData(
  companyId: number,
  data: Uint8Array | null,
): DecodeResult {
  if (companyId !== SOS_COMPANY_ID) return reject('COMPANY_ID');
  if (data === null || data.length < SOS_MAGIC.length || data[0] !== SOS_MAGIC[0] || data[1] !== SOS_MAGIC[1]) {
    return reject('MAGIC');
  }
  if (data.length - SOS_MAGIC.length !== SOS_PAYLOAD_SIZE) return reject('LEN');
  return decodeAt(data, SOS_MAGIC.length);
}

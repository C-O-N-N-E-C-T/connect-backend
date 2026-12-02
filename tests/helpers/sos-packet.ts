/**
 * OSP-97 test yardımcısı: sentetik SOS paketi üretir (yalnızca testler; üretim kodu kodlamaz).
 * Mobil `SosCodec.encodePayload` ile aynı bayt düzeni: rıza verilmeyen alanların veri bitleri ve
 * tüm reserved bitler 0 yazılır. `roundTrip: true` vektörleriyle doğrulanır
 * (tests/osp97-sos-codec.test.ts).
 */
import type { SosPacket } from '../../src/protocol/sos-codec.js';

export type PacketFields = Omit<SosPacket, 'baroPressureHpa'> & { baroPressureHpa?: number | null };

/** Sprint 5 varsayılanı (test-vectors.json `valid-minimal-sprint5-default`). */
export const DEFAULT_PACKET: PacketFields = {
  version: 1,
  segIdx: 0,
  segTotal: 1,
  sessionId: 305419896,
  seqNum: 1,
  ttl: 5,
  hopCount: 0,
  headcount: 1,
  batteryPct: 73,
  sosDurationMin: 0,
  baroPressureRaw: 65535,
  activityState: 0,
  baroCalibrated: false,
  consentMask: 0,
  bloodType: null,
  ageGroup: null,
  gender: null,
  allergyFlags: null,
  chronicFlags: null,
};

/** 18 baytlık yük (magic hariç). Değerler doğrulanmaz: geçersiz paket üretmek de mümkündür. */
export function encodeSosPayload(p: PacketFields): Uint8Array {
  const out = new Uint8Array(18);
  const view = new DataView(out.buffer);
  out[0] = ((p.version & 0x0f) << 4) | ((p.segIdx & 0x03) << 2) | (p.segTotal & 0x03);
  view.setUint32(1, p.sessionId >>> 0, false);
  view.setUint16(5, p.seqNum & 0xffff, false);
  out[7] = ((p.ttl & 0x0f) << 4) | (p.hopCount & 0x0f);
  out[8] = p.headcount & 0xff;
  out[9] = p.batteryPct & 0xff;
  view.setUint16(10, p.sosDurationMin & 0xffff, false);
  view.setUint16(12, p.baroPressureRaw & 0xffff, false);
  out[14] = ((p.activityState & 0x03) << 6) | (p.baroCalibrated ? 0x20 : 0);
  out[15] = p.consentMask & 0xff;
  out[16] = (((p.bloodType ?? 0) & 0x0f) << 4) | ((p.ageGroup ?? 0) & 0x0f);
  out[17] = (((p.gender ?? 0) & 0x03) << 6) | (((p.allergyFlags ?? 0) & 0x07) << 3) | ((p.chronicFlags ?? 0) & 0x07);
  return out;
}

/** Varsayılan pakete `overrides` uygulanmış yükün base64 hali (/sync `raw_payload`). */
export function packetB64(overrides: Partial<PacketFields> = {}): string {
  return Buffer.from(encodeSosPayload({ ...DEFAULT_PACKET, ...overrides })).toString('base64');
}

/** Mobil `SosProtocol.baroRawFromHpa`: floor((hPa-500)*100+0.5); aralık dışı / null / NaN -> 65535. */
export function baroRawFromHpa(hPa: number | null): number {
  if (hPa === null || !Number.isFinite(hPa)) return 65535;
  const raw = Math.floor((hPa - 500) * 100 + 0.5);
  return raw >= 0 && raw <= 65534 ? raw : 65535;
}

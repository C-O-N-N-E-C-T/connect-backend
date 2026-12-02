import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BARO_NOT_AVAILABLE,
  REJECT_REASONS,
  SOS_COMPANY_ID,
  SOS_MAGIC,
  SOS_MAX_HOPS,
  SOS_PAYLOAD_SIZE,
  baroHpaFromRaw,
  decodeManufacturerData,
  decodeSosPayload,
  type DecodeResult,
  type SosPacket,
} from '../src/protocol/sos-codec.js';
import { baroRawFromHpa, encodeSosPayload } from './helpers/sos-packet.js';

/**
 * OSP-97: sunucu çözücüsü, mobil ile ORTAK test vektörlerine (connect-mobile/protocol/
 * test-vectors.json) karşı doğrulanır. Vektörler backend CI'ı kardeş repoya bağımlı olmasın diye
 * tests/fixtures/protocol/ altına kopyalanmıştır; kardeş repo varsa kopyanın birebir aynı
 * olduğu ayrıca kontrol edilir.
 *
 * Sunucu yolu (`decodeSosPayload`) magic'siz 18 bayt alır. COMPANY_ID ve MAGIC vektörleri BLE
 * tarama düzeyindedir (şirket kimliği ve "CN" sunucuya hiç gelmez): bu 4 vektör sunucu yolunda
 * uygulanamaz, ama tümü `decodeManufacturerData` portu üzerinden yine çalıştırılır.
 */

interface Vector {
  id: string;
  companyId: number;
  manufacturerDataHex: string;
  roundTrip?: boolean;
  expected:
    | { result: 'ok'; packet: SosPacket }
    | { result: 'rejected'; reason: string };
}
interface VectorFile {
  constants: Record<string, number | string>;
  rejectOrder: string[];
  vectors: Vector[];
  baroEncoding: Array<{ id: string; hPa: number | null; special: string | null; expectedRaw: number }>;
}

const here = dirname(fileURLToPath(import.meta.url));
const VENDORED = resolve(here, 'fixtures/protocol/test-vectors.json');
const MOBILE = resolve(here, '../../connect-mobile/protocol/test-vectors.json');
const file = JSON.parse(readFileSync(VENDORED, 'utf8')) as VectorFile;

const hexToBytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));

/** Sunucu tel düzeyinde uygulanamayan vektörler (şirket kimliği / magic sunucuya gelmez). */
const NOT_APPLICABLE_AT_SERVER = [
  'reject-company-apple',
  'reject-magic-wrong',
  'reject-magic-empty',
  'reject-magic-single-byte',
];

const payloadApplicable = (v: Vector) =>
  v.companyId === SOS_COMPANY_ID && v.manufacturerDataHex.toUpperCase().startsWith('434E');

/** baroPressureHpa bilgi amaçlıdır: 2 ondalığa yuvarlanarak karşılaştırılır. */
function normalise(packet: SosPacket) {
  return {
    ...packet,
    baroPressureHpa:
      packet.baroPressureHpa === null ? null : Math.round(packet.baroPressureHpa * 100) / 100,
  };
}

function expectMatches(result: DecodeResult, vector: Vector) {
  if (vector.expected.result === 'ok') {
    expect(result.ok, vector.id).toBe(true);
    if (result.ok) expect(normalise(result.packet)).toEqual(normalise(vector.expected.packet));
  } else {
    expect(result).toEqual({ ok: false, reason: vector.expected.reason });
  }
}

describe('OSP-97 SOS codec — shared test vectors', () => {
  it('vector file covers ok and every reject reason', () => {
    expect(file.vectors).toHaveLength(29);
    const reasons = new Set(
      file.vectors.flatMap((v) => (v.expected.result === 'rejected' ? [v.expected.reason] : [])),
    );
    expect([...reasons].sort()).toEqual([...REJECT_REASONS].sort());
  });

  it('exactly the 4 company-id / magic vectors are not applicable at server wire level', () => {
    expect(file.vectors.filter((v) => !payloadApplicable(v)).map((v) => v.id).sort()).toEqual(
      [...NOT_APPLICABLE_AT_SERVER].sort(),
    );
  });

  describe.each(file.vectors.map((v) => [v.id, v] as const))('decodeManufacturerData: %s', (_id, vector) => {
    it('matches the expected result', () => {
      expectMatches(decodeManufacturerData(vector.companyId, hexToBytes(vector.manufacturerDataHex)), vector);
    });
  });

  describe.each(file.vectors.filter(payloadApplicable).map((v) => [v.id, v] as const))(
    'decodeSosPayload (server path, magic stripped): %s',
    (_id, vector) => {
      it('matches the expected result', () => {
        expectMatches(decodeSosPayload(hexToBytes(vector.manufacturerDataHex.slice(4))), vector);
      });
    },
  );

  it('round-trip vectors re-encode to the same 18 bytes', () => {
    const roundTrips = file.vectors.filter((v) => v.roundTrip);
    expect(roundTrips.length).toBeGreaterThan(0);
    for (const v of roundTrips) {
      const bytes = hexToBytes(v.manufacturerDataHex.slice(4));
      const decoded = decodeSosPayload(bytes);
      expect(decoded.ok).toBe(true);
      if (decoded.ok) expect(Buffer.from(encodeSosPayload(decoded.packet)).toString('hex')).toBe(
        Buffer.from(bytes).toString('hex'),
      );
    }
  });

  it.each(file.baroEncoding.map((c) => [c.id, c] as const))('baro encoding %s', (_id, c) => {
    const hPa = c.special === 'NaN' ? Number.NaN : c.hPa;
    expect(baroRawFromHpa(hPa)).toBe(c.expectedRaw);
  });

  it('constants and reject order match the TS codec', () => {
    expect(file.rejectOrder).toEqual([...REJECT_REASONS]);
    expect(file.constants.companyId).toBe(SOS_COMPANY_ID);
    expect(file.constants.magicHex).toBe(Buffer.from(SOS_MAGIC).toString('hex').toUpperCase());
    expect(file.constants.payloadLength).toBe(SOS_PAYLOAD_SIZE);
    expect(file.constants.maxHops).toBe(SOS_MAX_HOPS);
    expect(file.constants.baroNotAvailable).toBe(BARO_NOT_AVAILABLE);
  });

  it.skipIf(!existsSync(MOBILE))('vendored copy is byte-identical to connect-mobile', () => {
    expect(readFileSync(VENDORED)).toEqual(readFileSync(MOBILE));
  });
});

describe('OSP-97 SOS codec — edge cases', () => {
  it('does not mutate the input', () => {
    const bytes = hexToBytes('11DEADBEEFFFFF32C8649C40C87D601F65EF');
    const copy = Uint8Array.from(bytes);
    decodeSosPayload(bytes);
    expect(bytes).toEqual(copy);
  });

  it('reads uint32 session ids above 2^31 as unsigned', () => {
    const r = decodeSosPayload(hexToBytes('11DEADBEEFFFFF32C8649C40C87D601F65EF'));
    expect(r.ok && r.packet.sessionId).toBe(3735928559);
  });

  it('works on a sub-view of a larger buffer', () => {
    const big = hexToBytes('AAAA11DEADBEEFFFFF32C8649C40C87D601F65EFBB');
    const r = decodeSosPayload(big.subarray(2, 20));
    expect(r.ok && r.packet.sessionId).toBe(3735928559);
  });

  it('LEN for empty / 17 / 19 byte payloads', () => {
    expect(decodeSosPayload(new Uint8Array(0))).toEqual({ ok: false, reason: 'LEN' });
    expect(decodeSosPayload(new Uint8Array(17))).toEqual({ ok: false, reason: 'LEN' });
    expect(decodeSosPayload(new Uint8Array(19))).toEqual({ ok: false, reason: 'LEN' });
  });

  it('baroHpaFromRaw: 65534 -> 1155.34 (rounded), 65535 -> null', () => {
    expect(Math.round((baroHpaFromRaw(65534) ?? 0) * 100) / 100).toBe(1155.34);
    expect(baroHpaFromRaw(65535)).toBeNull();
    expect(baroHpaFromRaw(0)).toBe(500);
  });
});

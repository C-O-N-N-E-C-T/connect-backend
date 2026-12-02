import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  NOTE_TEXT_MAX_CHARS,
  RAW_PAYLOAD_MAX_CHARS,
  SYNC_MAX_FIELD_NOTES,
  SYNC_MAX_OBSERVATIONS,
  syncBodySchema,
} from '../src/schemas/business.js';
import { packetB64 } from './helpers/sos-packet.js';

// OSP-97: POST /sync gövdesinin YAPISAL doğrulaması (Zod). Yapısal ihlal tüm isteği 400 yapar
// (route testi: tests/osp97-sync-route.test.ts); burada şema doğrudan sınanır.

const NOW = new Date().toISOString();
const obs = (o: Record<string, unknown> = {}) => ({
  raw_payload: packetB64(),
  rssi: -70,
  observed_at: NOW,
  ...o,
});
const note = (o: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  session_id: 305419896,
  note_text: 'enkaz altında, ses veriyor',
  created_at: NOW,
  ...o,
});
const ok = (body: unknown) => syncBodySchema.safeParse(body).success;

describe('OSP-97 syncBodySchema: limits', () => {
  it('exposes the documented limits (500 observations / 200 notes / 64 chars / 2000 chars)', () => {
    expect(SYNC_MAX_OBSERVATIONS).toBe(500);
    expect(SYNC_MAX_FIELD_NOTES).toBe(200);
    expect(RAW_PAYLOAD_MAX_CHARS).toBe(64);
    expect(NOTE_TEXT_MAX_CHARS).toBe(2000);
  });

  it('500 observations pass, 501 fail', () => {
    expect(ok({ observations: Array.from({ length: 500 }, () => obs()) })).toBe(true);
    expect(ok({ observations: Array.from({ length: 501 }, () => obs()) })).toBe(false);
  });

  it('200 field notes pass, 201 fail', () => {
    expect(ok({ field_notes: Array.from({ length: 200 }, () => note()) })).toBe(true);
    expect(ok({ field_notes: Array.from({ length: 201 }, () => note()) })).toBe(false);
  });

  it('at least one item is required: {}, both arrays empty -> invalid', () => {
    expect(ok({})).toBe(false);
    expect(ok({ observations: [], field_notes: [] })).toBe(false);
  });

  it('only notes (no observations) or only observations is valid; defaults are []', () => {
    const a = syncBodySchema.parse({ field_notes: [note()] });
    expect(a.observations).toEqual([]);
    const b = syncBodySchema.parse({ observations: [obs()] });
    expect(b.field_notes).toEqual([]);
  });

  it('non-object / wrong container types are invalid', () => {
    for (const body of [null, 'x', 42, [], { observations: 'x' }, { field_notes: {} }, { payload: 'x' }]) {
      expect(ok(body), JSON.stringify(body)).toBe(false);
    }
  });
});

describe('OSP-97 syncBodySchema: strictness (unknown keys -> invalid)', () => {
  it('rejects unknown root keys', () => {
    expect(ok({ observations: [obs()], rescuer_id: randomUUID() })).toBe(false);
  });
  it('rejects unknown observation keys (client cannot send session_id / seq_num / rescuer_id)', () => {
    for (const extra of [{ session_id: 1 }, { seq_num: 1 }, { rescuer_id: randomUUID() }, { received_at: NOW }]) {
      expect(ok({ observations: [obs(extra)] }), JSON.stringify(extra)).toBe(false);
    }
  });
  it('rejects unknown location keys', () => {
    expect(ok({ observations: [obs({ location: { lat: 1, lon: 2, accuracy_m: 3, alt: 4 } })] })).toBe(false);
  });
  it('rejects unknown field-note keys', () => {
    expect(ok({ field_notes: [note({ rescuer_id: randomUUID() })] })).toBe(false);
  });
});

describe('OSP-97 syncBodySchema: observation fields', () => {
  it('raw_payload: 64 chars passes structurally, 65 chars fails; non-string fails', () => {
    expect(ok({ observations: [obs({ raw_payload: 'A'.repeat(64) })] })).toBe(true);
    expect(ok({ observations: [obs({ raw_payload: 'A'.repeat(65) })] })).toBe(false);
    expect(ok({ observations: [obs({ raw_payload: 123 })] })).toBe(false);
    expect(ok({ observations: [obs({ raw_payload: undefined })] })).toBe(false);
  });

  it('raw_payload content (bad base64 / wrong length) is NOT a structural error (per-item rejection)', () => {
    expect(ok({ observations: [obs({ raw_payload: '@@@@' })] })).toBe(true);
    expect(ok({ observations: [obs({ raw_payload: '' })] })).toBe(true);
  });

  it('rssi: -127 and 126 pass; -128, 127, 1.5, string fail', () => {
    expect(ok({ observations: [obs({ rssi: -127 })] })).toBe(true);
    expect(ok({ observations: [obs({ rssi: 126 })] })).toBe(true);
    for (const rssi of [-128, 127, 1.5, '-70', null]) {
      expect(ok({ observations: [obs({ rssi })] }), String(rssi)).toBe(false);
    }
  });

  it('hop_count is optional, 0..15 integer', () => {
    expect(ok({ observations: [obs({ hop_count: 0 })] })).toBe(true);
    expect(ok({ observations: [obs({ hop_count: 15 })] })).toBe(true);
    expect(ok({ observations: [obs({ hop_count: 16 })] })).toBe(false);
    expect(ok({ observations: [obs({ hop_count: -1 })] })).toBe(false);
    expect(ok({ observations: [obs({ hop_count: 1.5 })] })).toBe(false);
  });

  it('observed_at must be ISO 8601 with offset', () => {
    expect(ok({ observations: [obs({ observed_at: '2026-12-02T10:00:00Z' })] })).toBe(true);
    expect(ok({ observations: [obs({ observed_at: '2026-12-02T13:00:00.123+03:00' })] })).toBe(true);
    for (const v of ['yesterday', '2026-12-02', '2026-12-02 10:00:00', 1733130000000, null]) {
      expect(ok({ observations: [obs({ observed_at: v })] }), String(v)).toBe(false);
    }
  });

  it('location: null / omitted / valid pass; out-of-range or partial fails', () => {
    expect(ok({ observations: [obs({ location: null })] })).toBe(true);
    expect(ok({ observations: [obs({ location: { lat: 41.0, lon: 29.0, accuracy_m: 5 } })] })).toBe(true);
    for (const location of [
      { lat: 91, lon: 0, accuracy_m: 1 },
      { lat: 0, lon: 181, accuracy_m: 1 },
      { lat: 0, lon: 0, accuracy_m: -1 },
      { lat: 0, lon: 0 },
    ]) {
      expect(ok({ observations: [obs({ location })] }), JSON.stringify(location)).toBe(false);
    }
  });
});

describe('OSP-97 syncBodySchema: field notes', () => {
  it('id must be a UUID', () => {
    expect(ok({ field_notes: [note({ id: 'not-a-uuid' })] })).toBe(false);
  });

  it('session_id: 1 and 2^32-1 pass; 0, 2^32, 1.5, negative, string fail', () => {
    expect(ok({ field_notes: [note({ session_id: 1 })] })).toBe(true);
    expect(ok({ field_notes: [note({ session_id: 0xffffffff })] })).toBe(true);
    for (const session_id of [0, 2 ** 32, 1.5, -1, '5']) {
      expect(ok({ field_notes: [note({ session_id })] }), String(session_id)).toBe(false);
    }
  });

  it('created_at must be ISO 8601', () => {
    expect(ok({ field_notes: [note({ created_at: 'now' })] })).toBe(false);
  });

  it('note_text: empty, whitespace-only, 2001 chars, NUL, lone surrogates -> invalid', () => {
    for (const note_text of ['', '   \n\t', 'a'.repeat(2001), 'a\u0000b', 'a\uD800b', 'a\uDC00b', '\uD83D']) {
      expect(ok({ field_notes: [note({ note_text })] }), JSON.stringify(note_text)).toBe(false);
    }
  });

  it('note_text: 2000 chars, Turkish text and a valid surrogate pair (emoji) pass', () => {
    for (const note_text of ['a'.repeat(2000), 'Çığ altında, ŞÜÖ ğı', 'yaralı 🚑 bilinci açık']) {
      expect(ok({ field_notes: [note({ note_text })] }), note_text.slice(0, 20)).toBe(true);
    }
  });
});

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { syncBodySchema } from '../src/schemas/business.js';
import {
  OBSERVED_AT_MAX_AGE_MS,
  OBSERVED_AT_MAX_FUTURE_MS,
  decodeRawPayload,
  mergeSyncResults,
  prepareSyncBatch,
} from '../src/services/sync-batch.js';
import { DEFAULT_PACKET, encodeSosPayload, packetB64 } from './helpers/sos-packet.js';

// OSP-97: src/services/sync-batch.ts (saf; I/O yok). Öğe başına kontrol sırası:
// ENCODING -> paket red kodları (test-vectors.json rejectOrder) -> OBSERVED_AT_RANGE.

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const b64 = (bytes: Uint8Array | number[]) => Buffer.from(Uint8Array.from(bytes)).toString('base64');

const body = (b: Record<string, unknown>) => syncBodySchema.parse(b);
const obs = (o: Record<string, unknown> = {}) => ({
  raw_payload: packetB64(),
  rssi: -70,
  observed_at: iso(NOW),
  ...o,
});
const note = (o: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  session_id: 305419896,
  note_text: 'not',
  created_at: iso(NOW),
  ...o,
});

/** Tek gözlemlik batch'in sonucu: önceden red ise {status, reason}, değilse 'accepted'. */
function single(o: Record<string, unknown>) {
  const { input, preResults } = prepareSyncBatch(body({ observations: [obs(o)] }), NOW);
  return preResults.observations[0] ?? { accepted: input.observations[0]! };
}

interface Vector {
  id: string;
  companyId: number;
  manufacturerDataHex: string;
  expected: { result: 'ok' } | { result: 'rejected'; reason: string };
}
const here = dirname(fileURLToPath(import.meta.url));
const vectors = (
  JSON.parse(readFileSync(resolve(here, 'fixtures/protocol/test-vectors.json'), 'utf8')) as { vectors: Vector[] }
).vectors;
/** Sunucu tel düzeyinde uygulanabilen vektörler ("CN" ile başlar, şirket kimliği doğru). */
const payloadVectors = vectors.filter(
  (v) => v.companyId === 0xffff && v.manufacturerDataHex.toUpperCase().startsWith('434E'),
);

describe('OSP-97 decodeRawPayload: canonical standard base64 only', () => {
  it('accepts canonical base64 of 18 bytes', () => {
    const r = decodeRawPayload(packetB64());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.bytes).toEqual(encodeSosPayload(DEFAULT_PACKET));
  });

  it('empty string is valid base64 (0 bytes) -> decoded as empty (LEN later)', () => {
    const r = decodeRawPayload('');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.bytes.length).toBe(0);
  });

  it.each([
    ['invalid characters', '@@@@'],
    ['non-canonical trailing bits', 'AB=='],
    ['non-canonical trailing bits (2)', 'AAB='],
    ['missing padding', 'AA'],
    ['base64url "-"', packetB64().replace(/.$/, '-').padEnd(24, 'A')],
    ['base64url "_"', '____'],
    ['whitespace inside', `${packetB64().slice(0, 12)} ${packetB64().slice(13)}`],
    ['trailing newline', `${packetB64()}\n`],
    ['too much padding', 'A==='],
  ])('ENCODING: %s', (_label, value) => {
    expect(decodeRawPayload(value)).toEqual({ ok: false, reason: 'ENCODING' });
  });
});

describe('OSP-97 prepareSyncBatch: per-item rejections', () => {
  it('ENCODING is reported before packet decoding', () => {
    expect(single({ raw_payload: '@@@@' })).toEqual({ status: 'rejected', reason: 'ENCODING' });
  });

  it('LEN: empty, 17 bytes, 19 bytes', () => {
    const full = Array.from(encodeSosPayload(DEFAULT_PACKET));
    expect(single({ raw_payload: '' })).toEqual({ status: 'rejected', reason: 'LEN' });
    expect(single({ raw_payload: b64(full.slice(0, 17)) })).toEqual({ status: 'rejected', reason: 'LEN' });
    expect(single({ raw_payload: b64([...full, 0]) })).toEqual({ status: 'rejected', reason: 'LEN' });
  });

  it('a bad packet AND an out-of-range observed_at -> packet reason wins (order: decode before time)', () => {
    expect(single({ raw_payload: '', observed_at: iso(NOW + 3600_000) })).toEqual({
      status: 'rejected',
      reason: 'LEN',
    });
  });

  it.each(payloadVectors.map((v) => [v.id, v] as const))(
    'shared test vector %s passes through with the expected result',
    (_id, v) => {
      const raw = b64(Buffer.from(v.manufacturerDataHex.slice(4), 'hex'));
      const r = single({ raw_payload: raw });
      if (v.expected.result === 'ok') expect(r).toHaveProperty('accepted');
      else expect(r).toEqual({ status: 'rejected', reason: v.expected.reason });
    },
  );

  it('covers all 25 payload-level vectors', () => {
    expect(payloadVectors).toHaveLength(25);
  });
});

describe('OSP-97 prepareSyncBatch: observed_at / created_at range', () => {
  it('observed_at boundaries: now+5m passes, +5m+1ms fails, -30d passes, -30d-1ms fails', () => {
    expect(single({ observed_at: iso(NOW + OBSERVED_AT_MAX_FUTURE_MS) })).toHaveProperty('accepted');
    expect(single({ observed_at: iso(NOW + OBSERVED_AT_MAX_FUTURE_MS + 1) })).toEqual({
      status: 'rejected',
      reason: 'OBSERVED_AT_RANGE',
    });
    expect(single({ observed_at: iso(NOW - OBSERVED_AT_MAX_AGE_MS) })).toHaveProperty('accepted');
    expect(single({ observed_at: iso(NOW - OBSERVED_AT_MAX_AGE_MS - 1) })).toEqual({
      status: 'rejected',
      reason: 'OBSERVED_AT_RANGE',
    });
  });

  it('constants: 5 minutes future, 30 days past', () => {
    expect(OBSERVED_AT_MAX_FUTURE_MS).toBe(5 * 60 * 1000);
    expect(OBSERVED_AT_MAX_AGE_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it('created_at uses the same window with CREATED_AT_RANGE', () => {
    const run = (created_at: string) =>
      prepareSyncBatch(body({ field_notes: [note({ created_at })] }), NOW).preResults.field_notes[0];
    expect(run(iso(NOW + OBSERVED_AT_MAX_FUTURE_MS))).toBeUndefined();
    expect(run(iso(NOW + OBSERVED_AT_MAX_FUTURE_MS + 1))).toEqual({ status: 'rejected', reason: 'CREATED_AT_RANGE' });
    expect(run(iso(NOW - OBSERVED_AT_MAX_AGE_MS))).toBeUndefined();
    expect(run(iso(NOW - OBSERVED_AT_MAX_AGE_MS - 1))).toEqual({ status: 'rejected', reason: 'CREATED_AT_RANGE' });
  });

  it('normalises observed_at / created_at to ms UTC ISO (stable retry key)', () => {
    const local = '2026-12-02T15:00:00+03:00';
    const { input } = prepareSyncBatch(
      body({ observations: [obs({ observed_at: local })], field_notes: [note({ created_at: local })] }),
      NOW,
    );
    expect(input.observations[0]!.observed_at).toBe('2026-12-02T12:00:00.000Z');
    expect(input.field_notes[0]!.created_at).toBe('2026-12-02T12:00:00.000Z');
  });
});

describe('OSP-97 prepareSyncBatch: accepted item mapping', () => {
  it('decodes the packet server-side (session/seq come from the payload, not the client)', () => {
    const { input } = prepareSyncBatch(
      body({ observations: [obs({ raw_payload: packetB64({ sessionId: 0xdeadbeef, seqNum: 65535 }) })] }),
      NOW,
    );
    expect(input.observations[0]!.packet.sessionId).toBe(0xdeadbeef);
    expect(input.observations[0]!.packet.seqNum).toBe(65535);
  });

  it('packet hop is authoritative; body hop_count only goes to reported_hop_count', () => {
    const { input } = prepareSyncBatch(
      body({ observations: [obs({ raw_payload: packetB64({ hopCount: 2 }), hop_count: 9 })] }),
      NOW,
    );
    expect(input.observations[0]!.packet.hopCount).toBe(2);
    expect(input.observations[0]!.reported_hop_count).toBe(9);
    const noHop = prepareSyncBatch(body({ observations: [obs()] }), NOW).input.observations[0]!;
    expect(noHop.reported_hop_count).toBeNull();
  });

  it('location is passed through, missing location becomes null', () => {
    const loc = { lat: 41.01, lon: 28.97, accuracy_m: 12 };
    const { input } = prepareSyncBatch(body({ observations: [obs({ location: loc }), obs()] }), NOW);
    expect(input.observations[0]!.location).toEqual(loc);
    expect(input.observations[1]!.location).toBeNull();
  });

  it('field note id is lower-cased (one canonical key for ON CONFLICT (id))', () => {
    const id = randomUUID().toUpperCase();
    const { input } = prepareSyncBatch(body({ field_notes: [note({ id })] }), NOW);
    expect(input.field_notes[0]!.id).toBe(id.toLowerCase());
  });

  it('keeps the original request idx and counts rejections for audit', () => {
    const { input, preResults } = prepareSyncBatch(
      body({
        observations: [obs({ raw_payload: '@@@@' }), obs(), obs({ raw_payload: '' }), obs()],
        field_notes: [note({ created_at: iso(NOW - 40 * 86_400_000) }), note()],
      }),
      NOW,
    );
    expect(input.observations.map((o) => o.idx)).toEqual([1, 3]);
    expect(input.field_notes.map((n) => n.idx)).toEqual([1]);
    expect(input.rejected).toEqual({ observations: 2, field_notes: 1 });
    expect(preResults.observations).toEqual([
      { status: 'rejected', reason: 'ENCODING' },
      undefined,
      { status: 'rejected', reason: 'LEN' },
      undefined,
    ]);
  });
});

describe('OSP-97 mergeSyncResults', () => {
  it('re-interleaves store results with pre-rejections in request order', () => {
    const pre = {
      observations: [{ status: 'rejected' as const, reason: 'LEN' as const }, undefined, undefined],
      field_notes: [undefined, { status: 'rejected' as const, reason: 'CREATED_AT_RANGE' as const }],
    };
    const merged = mergeSyncResults(pre, {
      // store sonuçları sırasız gelebilir: idx ile eşlenir
      observations: [
        { idx: 2, status: 'stale' },
        { idx: 1, status: 'created' },
      ],
      field_notes: [{ idx: 0, status: 'rejected', reason: 'UNKNOWN_SESSION' }],
    });
    expect(merged).toEqual({
      observations: [{ status: 'rejected', reason: 'LEN' }, { status: 'created' }, { status: 'stale' }],
      field_notes: [
        { status: 'rejected', reason: 'UNKNOWN_SESSION' },
        { status: 'rejected', reason: 'CREATED_AT_RANGE' },
      ],
    });
  });

  it('does not leak store-only keys (victim_id) to the client', () => {
    const merged = mergeSyncResults(
      { observations: [undefined], field_notes: [undefined] },
      {
        observations: [{ idx: 0, status: 'created', victim_id: 'x' } as never],
        field_notes: [{ idx: 0, status: 'created', victim_id: 'x' } as never],
      },
    );
    expect(merged).toEqual({ observations: [{ status: 'created' }], field_notes: [{ status: 'created' }] });
  });

  it('a missing store result is a programming error (throws -> 500)', () => {
    expect(() =>
      mergeSyncResults({ observations: [undefined], field_notes: [] }, { observations: [], field_notes: [] }),
    ).toThrow();
  });
});

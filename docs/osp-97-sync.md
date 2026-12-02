# OSP-97: Real `/sync` and `/victims` tables (FR-B-01, FR-B-02, AC-16)

Migration: [`supabase/migrations/20261202120000_osp97_victim_sync_tables.sql`](../supabase/migrations/20261202120000_osp97_victim_sync_tables.sql).
It drops the OSP-58 stub tables (`id, created_at, created_by, payload`) and creates the real ones.
The drop is destructive. The stubs only ever held test rows. Confirm this before pushing to a hosted project.

## Tables

| Table | One row per | Key | Notes |
|---|---|---|---|
| `victim_records` | victim (SOS session) | `id` UUID (API `:id`), `session_id` BIGINT UNIQUE | Column names match the mobile `DiscoveredVictimEntity`: `last_seq_num`, `first_seen_at`, `seq_first_seen_at`, `last_seen_at`, decoded packet fields, `last_rssi`, `last_hop_count`. Also `suspicious_flag`/`suspicious_at`, `coordinator_override` (jsonb), `created_by` (first rescuer). |
| `rescuer_observations` | rescuer capture (always kept) | UNIQUE `(rescuer_id, session_id, seq_num, observed_at)` | `raw_payload` bytea (18 bytes, no "CN"), `ttl`, `hop_count` (from the packet), `reported_hop_count` (from the body, informational), `rssi`, `location_*`, `merge_status`, `observed_at` (phone time), `received_at` (server time). |
| `field_notes` | note (client-generated `id`) | `id` UUID | Belongs to the victim (`session_id`), not to an observation. `created_at` (phone time), `received_at` (server time). |

Both child tables reference `victim_records(session_id) ON DELETE CASCADE`.
All three tables are deny-by-default: RLS on, no policy, and ALL revoked from `PUBLIC`, `anon` and `authenticated`.
`service_role` keeps only SELECT/INSERT/UPDATE/DELETE. The OSP-63 guard block is repeated with `field_notes` added.

## `POST /api/v1/sync` (rescuer only)

```json
{
  "observations": [
    { "raw_payload": "<base64 of the 18-byte payload, magic 'CN' stripped>",
      "rssi": -70, "hop_count": 1, "observed_at": "2026-12-02T10:00:00Z",
      "location": { "lat": 41.0, "lon": 29.0, "accuracy_m": 8 } }
  ],
  "field_notes": [
    { "id": "<uuid>", "session_id": 305419896, "note_text": "voice heard", "created_at": "2026-12-02T10:01:00Z" }
  ]
}
```

- `observations` allows 0..500 items and `field_notes` allows 0..200, but there must be at least one item in total.
- `hop_count` and `location` are optional. `location` may be `null`.
- The server decodes `raw_payload` and derives `session_id`, `seq_num` and every victim field from it. The client never sends them for an observation.
- `rescuer_id` always comes from `req.auth.user_id`.

**400 `VALIDATION_ERROR` (whole request, nothing written, no audit row):**
- the body is not an object, or a type is wrong;
- an unknown key is present, at the root, item or location level;
- there are too many items, or no items at all;
- `raw_payload` is longer than 64 characters;
- `rssi` is outside -127..126;
- `session_id` is outside 1..2^32-1;
- a date is not ISO 8601;
- `note_text` is empty or blank, longer than 2000 characters, or contains NUL or a lone surrogate.

The JSON body limit stays at 1 MB (`api-v1.ts`). A full batch of 500 observations is about 90 KB. A maximal notes batch can go over 1 MB; the client should split it.

**200** returns one result per item, in request order:

```json
{ "observations": [{ "status": "created" }, { "status": "rejected", "reason": "LEN" }],
  "field_notes":  [{ "status": "duplicate" }] }
```

| Observation status | Meaning |
|---|---|
| `created` | New victim row. |
| `updated` | Newer `seq_num`; content replaced via `ON CONFLICT (session_id) DO UPDATE ... WHERE EXCLUDED.last_seq_num > vr.last_seq_num`. |
| `duplicate` | Same `seq_num` and same content, or an idempotent retry. Victim content is unchanged; `last_seen_at`, `last_rssi` and `last_hop_count` move forward. A retry adds no new observation row. |
| `stale` | Older `seq_num`. Content is never overwritten. Only an earlier `first_seen_at` is taken. |
| `suspicious` | Same `seq_num` but **different** content. Sets `suspicious_flag = true`, keeps the existing values, and the flag is sticky. |
| `rejected` | Not stored. `reason` is a packet reject code (`LEN`, `VERSION`, `SEGMENT`, `SESSION_ZERO`, `HEADCOUNT_ZERO`, `BATTERY_RANGE`, `ROUTING_ZERO`, `HOPS_EXCEEDED`, `ACTIVITY_INVALID`, `BLOOD_RANGE`, `AGE_RANGE`), `ENCODING` (not canonical standard base64), or `OBSERVED_AT_RANGE` (more than 5 minutes in the future or more than 30 days old). |

- "Content" means every decoded field **except** `ttl` and `hop_count`. `rssi` and location are not in the packet.
- Raw bytes are never compared.
- Consent-null fields are compared with `IS NOT DISTINCT FROM`, so null ≠ 0.
- Every non-rejected observation is stored in `rescuer_observations`, with its `merge_status`.

| Field note status | Meaning |
|---|---|
| `created` | Stored. |
| `duplicate` | Same `id` from the same rescuer with the same session and text (retry). |
| `rejected` | `UNKNOWN_SESSION` (no victim with that `session_id`), `ID_CONFLICT` (the `id` belongs to a different note, which is never overwritten), or `CREATED_AT_RANGE`. |

Notes are processed after observations, so a note can target a victim created in the same batch.

### Wire format and the shared test vectors

`raw_payload` holds the 18 bytes **after** the "CN" magic, which is how the phone stores them.
`src/protocol/sos-codec.ts` is a port of the mobile `SosCodec`. It is tested against `connect-mobile/protocol/test-vectors.json`, vendored at `tests/fixtures/protocol/test-vectors.json`; a parity test checks the vendored copy when the sibling repo is present.

- All 29 vectors run through `decodeManufacturerData`.
- The 25 payload-level vectors also run through the server path, `decodeSosPayload`.
- The 4 COMPANY_ID / MAGIC vectors do not apply at the server: the company id and magic are BLE scan-level and never reach the server.

### Transaction, concurrency, audit

- The whole batch is a single call to `sync_batch_audited` (one RPC, one transaction, no `EXCEPTION` blocks), so any error rolls back everything.
- Victims are locked in ascending `session_id` order, which prevents deadlocks.
- Inside one batch, observations of the same session are applied in `seq_num` order.
- Audit rows are written in the same transaction, and contain no note text and no session ids:
  - one `OBSERVATION_SYNC` summary row: `target_record_id NULL`, metadata `{batch_id, observations:{received, created, updated, duplicate, stale, suspicious, rejected}, field_notes:{received, created, duplicate, rejected}, victim_count}`;
  - one `OBSERVATION_SYNC` row per touched victim: `target_record_id = victim id`, same `batch_id`, per-status counts.
- The summary row is written even when every item was rejected.

## `GET /api/v1/victims`, `GET /api/v1/victims/:id` (coordinator, administrator)

- `list_victims(p_limit)` returns at most 100 rows, ordered by `last_seen_at DESC`. Each row has every `victim_records` column plus `observation_count`, `rescuer_count` and `field_note_count`.
- `get_victim_detail(p_victim_id)` returns the victim, its `observations` (latest 1000, `raw_payload` as base64) and its `field_notes`.
- The audit rows (`VICTIM_LIST_VIEW`, `VICTIM_VIEW`) are unchanged.

## Override

`PATCH /victims/:id/override` works as before, but merges into `coordinator_override` instead of the removed `payload` column. The audit row is the same `VICTIM_UPDATE` with `has_reason`.

## Retention (OSP-67)

`purge_expired_records()` keeps its name, its cron job and its return keys, and adds `field_notes_deleted`.

- Victims are deleted when `last_seen_at` is older than 30 days, together with their observations and notes.
- Observations of live victims are deleted individually when `observed_at` is older than 30 days.
- Expired victims are locked with `FOR UPDATE SKIP LOCKED`. A victim that a concurrent sync holds is skipped, never waited on, so sync and purge cannot deadlock. A skipped victim is either refreshed by that sync or deleted on the next daily run.

## Follow-ups

- The mobile `SyncBackend` still sends the old `{payload}` body and would get 400. It needs a mobile task; the outbox is currently `EmptyOutboxStore`, so no traffic is affected.
- Segmented packets (`segTotal > 1`): two segments of the same seq are flagged `suspicious`. This is out of scope for v1.
- Nothing clears `suspicious_flag` yet. Clearing it is a future coordinator action.

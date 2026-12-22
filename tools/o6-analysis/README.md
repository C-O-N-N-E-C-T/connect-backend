# O6 log analysis tool (OSP-109)

Offline command-line tool that turns one collected O6 run folder into the acceptance numbers
AC-05 (delivery), AC-06 (latency), AC-07 (throughput over >= 2 hops), AC-08 (relay battery)
and AC-09 (no duplicate cycles / one logical record per instance). It only reads files:
no database, no network, no backend runtime code, no new dependencies (`node:fs` and
`node:path` only). TypeScript runs directly with Node type stripping (Node >= 22.18; the repo
uses the version in `.nvmrc`).

## Commands

Run from the `connect-backend` folder:

```sh
# analyse a run folder; outputs go to --out (default: <runDir>/analysis)
npm run o6:analyze -- <runDir> --out <outDir>

# same without npm, on the bundled example run
node tools/o6-analysis/src/cli.ts tools/o6-analysis/fixtures/sample-run --out /tmp/o6-sample

# restrict the run window (host time, epoch ms >= 10^12 or ISO 8601 with a zone: Z or +hh:mm)
node tools/o6-analysis/src/cli.ts <runDir> --out <outDir> --start 2027-01-11T09:00:00Z --end 2027-01-11T10:00:00Z

# type check and tests of the tool (also run in CI after the backend unit tests)
npm run test:o6
```

Exit codes: `0` success (also when metrics are FAIL or NOT ENOUGH DATA), `2` usage error or
invalid `run.json` (unreadable, not JSON, `v` missing or other than 1, no `devices` array, bad device
`dir` / `role`), `1` unexpected error. With `--strict` the exit code is `3` when any result is
FAIL (outputs are still written), for use as a CI gate; without it nothing changes. The console prints one line per result.

The tool has its own `tsconfig.json` and `vitest.config.ts`; the backend `typecheck`, `build`
and `npm test` do not include `tools/`.

## Input

A run folder in the section 6.7 layout produced by the OSP-110 collector:

```
<run>/run.json
<run>/<dir>/broadcast_log.jsonl[.1]          victim (also read on relays for battery samples)
<run>/<dir>/synthetic_log.jsonl[.1]          victim, debug builds
<run>/<dir>/relay_log.jsonl[.1]              relay
<run>/<dir>/rescuer_logs/observations.csv[.prev]   rescuer
<run>/<dir>/battery_start.txt, battery_end.txt     dumpsys battery output
```

- `run.json` v1: `runId`, `notes[]`, `devices[]` with `dir`, `role` (victim | relay | rescuer),
  `serial`, `clockOffsetMs` (device clock - host clock), `offsetUncertaintyMs`,
  `battery.start|end.level`. Other fields are ignored.
- Rotated files (`.1` for jsonl, `.prev` for observations.csv) are read before the main file.
  The app rotates by renaming the full file, so the two files never share lines: every line is
  kept, and a repeated line is a real repeat (it counts for AC-09). The app keeps only one
  rotated file, so lines older than it may have been deleted by a later rotation; see
  "Log gaps" below. A UTF-8 BOM at the start of a file is ignored.
- jsonl lines use `ts` (ISO 8601 with a zone, `Z` or `+hh:mm`, device clock); a `ts` without a zone
  is a parse problem (it would be read as local time of the analysing machine). `el` is ignored. `sid` is a JSON number.
  observations.csv uses the 11-column header of the mobile app; `session_id_hex` is hex text.
  A header in another column order (or with extra columns) is mapped by column name, with a
  parse problem; a header that lacks a canonical column makes the whole file a parse problem
  and it is skipped; a file without a header is read in the canonical order. A first line is a
  header only if its first cell is not an integer and it names a canonical column, so a
  malformed first data row is a parse problem of that row, not a reason to skip the file.
  Both sid forms become 8-digit lowercase hex.
- Battery level: `run.json` `battery.start/end.level`, else `level:` in `battery_start.txt` /
  `battery_end.txt` (ignored if the path is not a regular file).
- Only the files a phone actually had need to exist. A missing folder or file makes the
  dependent metric NOT ENOUGH DATA and is listed under "Data notes".
- Malformed lines (bad JSON, missing `ev` / `ts`, missing sid/seq on an emit or cycle line,
  wrong CSV column count or bad numbers in an accepted row) are skipped and listed in
  `parse_report.csv`. Unknown events, kinds and keys are ignored. Aggregated relay `rx` drop
  lines (`why: exp_filter` with `n` and no ttl/rssi; `internal_error` / `parse:<reason>` with
  only `act`, `why`, `n`) are valid.

## Definitions

These are also printed at the top of `metrics.md`.

- Host time: `corrected = device time - clockOffsetMs`.
- Instance = (sid, seq, seg). Victim and synthetic logs have no seg, so seg = 0 (baseline
  segTotal = 1); rescuer rows with seg != 0 are counted in a data note and not used for
  AC-05 / AC-06 / AC-07 (they still count for AC-09a).
- t0 = first `on_air` / `update` / `resumed` line for (sid, seq) in a victim's
  `broadcast_log` or `synthetic_log` (`update` with `air: false` counts too).
- t1 = first rescuer row for the instance with `event_kind` FIRST_RECEPTION, SEQ_UPDATE,
  STALE_SEQ or RSSI_SAMPLE, over all rescuers; hop = `hop_count` of that row.
- Run window: start = earliest t0 (no t0: earliest rescuer row); end = latest timestamp of a
  victim log line or rescuer row (REJECTED rescuer rows included). Relay logs do not move the
  end (a long relay log or a relay with a wrong clock would add empty AC-07 minutes); a run with
  only relay logs uses them. `--start` / `--end` override the bounds and restrict the data:
  instances whose t0 is outside the window are dropped with their rescuer rows; rows of
  instances whose t0 is inside the window are kept even after `--end` (so a late delivery stays
  in AC-06 instead of disappearing); rescuer rows without a victim t0 and relay `cycle` lines
  outside the window are ignored, relay active time is clipped to
  the window and battery violations count only inside it (all with a data / battery note).
- Censored: t0 > end - 60 s. Censored instances are excluded from AC-05 and AC-06 and listed in
  `metrics.md` and in `instances.csv` (`censored=true`).
- AC-05 = eligible instances (t0 present, not censored) with 0 <= t1 - t0 <= 60 000 ms
  (inclusive) / eligible. A negative latency (t1 < t0) is a clock offset error, not a delivery. PASS if >= 85 % (exact integer comparison).
  Without any rescuer log AC-05 is NOT ENOUGH DATA (nothing could have been observed), not 0 % FAIL.
- AC-06 = median (even n: mean of the two middle values) and p90 (nearest rank) of t1 - t0
  over eligible instances that have a t1. PASS if median <= 15 000 ms. If a victim or rescuer
  device has `offsetUncertaintyMs` > 500 (or no `clockOffsetMs` or `offsetUncertaintyMs`), AC-06 is marked "low
  confidence"; relay offsets do not enter t1 - t0.
- AC-07 = rescuer instances with hop >= 2 whose t1 falls in minute m = 1..M after start, where
  M = floor((end - start) / 60 s) - 1 (minute 0 is warm-up, the trailing partial minute is
  dropped). Reports min, median and overall = total / M; PASS if overall >= 5/min.
- AC-08, per relay: active intervals start at `relay_on` or `resume` and end at the next
  `relay_off` (any `why`) or `suspend`; an interval still open at the end of the log is closed
  at run end. A log whose first boundary line is `relay_off` / `suspend` (its start is not in the
  log) is active from its first line, with a note. %/h = (start level - end level) / active hours; FAIL above 2.5 %/h.
  Violations: `relay_on` or `resume` with `bat` < 20; `tx` after a battery sample < 15 (from
  `relay_on` / `resume` or the phone's `broadcast_log`) with no `suspend`, `relay_off` or
  battery sample >= 15 (charging) in between (one violation per low episode, with the tx count).
  Every `tx` line counts, `air: false` too: the relay tried to transmit, which is what the
  policy forbids. `relay_log` has no periodic battery level, and a relay phone writes
  `broadcast_log` only while it sends its own SOS; without such samples a relay gets a note,
  because a level falling below 15 while active cannot be seen.
  Without `--start` / `--end`, open intervals close at the last line of the run (relay logs
  included). Active time < 0.4 h gives a note: one 1 % level step alone is above 2.5 %/h. Overall FAIL if any relay fails
  or has a violation, else NOT ENOUGH DATA if a relay has no log or battery levels, else PASS.
  Note: the battery levels are read at the start and end of the whole collection, while the
  denominator is relay-active time only, so drain while the relay was inactive is charged to
  active hours and %/h is an upper bound (conservative: it can cause a FAIL, never hide one).
- AC-09a = more than one FIRST_RECEPTION / SEQ_UPDATE / STALE_SEQ row per instance per
  rescuer; AC-09b = more than one relay `cycle` line per instance per relay. Each found case is
  one row in `dedup_violations.csv`. AC-09 is FAIL if either fails, PASS if both pass.
- Log gaps: a rotated file means older lines may be gone, but one rotation deletes nothing, so
  results are not changed; they are marked "low confidence" where the gap alone could change
  them, with a data note per rotated log:
  - victim: the first visible instance of each session on a victim with a rotated log may have
    a late t0 unless that line is `on_air` (`t0_may_be_late` in `instances.csv`);
  - rescuer: instances with t0 before the first row of a rotated rescuer log may miss an
    earlier reception (`t1_may_be_late`);
  - AC-05 / AC-06: low confidence if the best case (lost receptions within 0 ms, unseen
    deliveries delivered) and the worst case (late t0 instances not delivered) differ;
  - AC-07: low confidence if leaving out the minutes before the first row of a rotated rescuer
    log changes the result;
  - AC-08: active time is a lower bound on a relay with a rotated log or a log that starts
    inside an active interval, so its rate is an upper bound: a FAIL that rests only on such
    a rate is low confidence (a violation, or another relay's rate, is a certain FAIL);
  - AC-09: deleted lines can only hide repeats (data note).

### Decisions where the specification is silent (proposals)

- A1 Run window as above; `run.json` has no start/end field.
- A2 Only `victim` devices provide t0. A relay phone's own SOS is not a t0 source (proposal).
- A3 AC-06 uses every eligible instance with a t1, also those over 60 s (proposal). Negative
  latencies are kept in AC-06 and counted in a data note; for AC-05 they are not delivered.
- A4 AC-07 uses the hop at t1.
- A5 Missing `clockOffsetMs`: 0 is used, a data note is written and AC-06 is low confidence.
- A6 Missing files / folders and seg != 0 go to "Data notes", not to `parse_report.csv`.
- A7 Battery level from `run.json`, else from `battery_*.txt`; USB powered at a reading gives a
  data note (drain may be understated).
- A8 tx after < 15 %: one violation per low episode, with the number of tx lines.
- A9 `update` with `air: false` still counts for t0.
- A10 CI runs `npm run test:o6` as its own step; `npm test` is unchanged.
- A11 AC-08 %/h is an upper bound (battery levels span the whole collection, see AC-08).

## Output (`--out` folder)

| File | Content |
|---|---|
| `metrics.md` | definitions, run window, results table (AC, metric, value, threshold, PASS / FAIL / NOT ENOUGH DATA, n), AC-07 per minute, clock offsets and confidence, per-session delivery and latency, censored instances, relay battery, data notes, parse problem count |
| `instances.csv` | `sid,seq,seg,t0,t1,latency_ms,hop,delivered60,censored,t0_may_be_late,t1_may_be_late` (host ms; empty = unknown) |
| `dedup_violations.csv` | `check,device,sid,seq,seg,count,where` (`where` = `file:line` list) |
| `battery.csv` | `device,serial,start_level,end_level,active_hours,pct_per_hour,status,violations,notes` |
| `hops.csv` | `hop,instances` (hop at t1 of every rescuer instance) |
| `parse_report.csv` | `file,line,problem` (paths relative to the run folder) |

Output is deterministic (sorted rows, no generation time), so two runs on the same folder give
identical files.

## Example: `fixtures/sample-run`

A hand-made ~3 minute run: victim A (session `1a2b3c4d` in a rotated `broadcast_log` with a
torn line, synthetic session `deadbeef`), relay B (battery from the txt files), relay C
(relay_log only, no battery data), rescuer D (`observations.csv.prev` + main, one orphan
instance). It is also the snapshot test input (`tests/sample-run.test.ts`).

```sh
node tools/o6-analysis/src/cli.ts tools/o6-analysis/fixtures/sample-run --out /tmp/o6-sample
```

Console:

```
AC-05   PASS                       90.0 % (9/10)
AC-06   PASS                       median 4500 ms, p90 9000 ms
AC-07   FAIL                       overall 2.00/min, min 1, median 2
AC-08   NOT ENOUGH DATA            max 0.0 %/h, 0 violations
AC-09a  PASS                       0 violations
AC-09b  PASS                       0 violations
AC-09   PASS                       0 violations
1 parse problem(s); wrote 6 files to /tmp/o6-sample
```

`metrics.md`:

````markdown
# O6 analysis: sample-run

## Definitions

- All times are host time: corrected = device time - clockOffsetMs (clockOffsetMs = device clock - host clock).
- Instance = (sid, seq, seg); sid as 8-digit lowercase hex; victim and synthetic logs have no seg, so seg = 0.
- t0 = first victim on_air / update / resumed line for (sid, seq) in broadcast_log or synthetic_log (role victim only).
- t1 = first rescuer observations.csv row for the instance with event_kind FIRST_RECEPTION, SEQ_UPDATE, STALE_SEQ or RSSI_SAMPLE; hop = hop_count of that row.
- Run window: start = earliest t0 (no t0: earliest rescuer row), end = latest victim log line or rescuer row (relay logs only if there is neither); --start / --end override and drop instances with t0 outside the window, rescuer rows without a victim t0 and relay cycle lines outside it, and clip relay active time to it; rows of instances with t0 inside the window are kept.
- Censored = t0 later than end - 60 s; censored instances are excluded from AC-05 and AC-06 and listed below.
- AC-05 = instances with 0 <= t1 - t0 <= 60 000 ms / eligible (t0 present, not censored); PASS if >= 85 %; NOT ENOUGH DATA without any rescuer log. Rescuer rows with seg != 0 are not used for AC-05 / AC-06 / AC-07.
- Log gap: the app keeps one rotated file per log, so lines older than it may be deleted. t0 may be late for the first visible instance of a session on a victim with a rotated log when that line is not on_air; t1 may be late (or a delivery unseen) for an instance with t0 before the first row of a rotated rescuer log. AC-05, AC-06 and AC-07 are low confidence if such instances or minutes alone could change the result; AC-08 if its FAIL rests only on the rate of a relay with a rotated log or a log that starts inside an active interval (active time is then a lower bound).
- AC-06 = median and p90 (nearest rank) of t1 - t0 over eligible instances with t1 (also > 60 s); PASS if median <= 15 000 ms. If a victim or rescuer device has offsetUncertaintyMs > 500, or no clockOffsetMs or offsetUncertaintyMs, AC-06 is marked low confidence.
- AC-07 = rescuer instances with hop >= 2 per minute since start; minute 0 is warm-up and the trailing partial minute is dropped; PASS if overall >= 5/min.
- AC-08 = per relay (start level - end level) / active hours; active from relay_on or resume to the next relay_off (any why) or suspend; a log that starts with relay_off or suspend is active from its first line. Violations: relay_on or resume with bat < 20; tx line (on air or not) after a battery level < 15 (broadcast_log sample, relay_on or resume) with no suspend, relay_off or level >= 15 in between (one per low episode). PASS if every relay <= 2.5 %/h and no violations.
- AC-09a = more than one FIRST_RECEPTION / SEQ_UPDATE / STALE_SEQ row per instance per rescuer; AC-09b = more than one relay cycle line per instance per relay. PASS if no violations.

## Run window

- start: 2027-01-11T09:00:00.000Z (1799658000000)
- end: 2027-01-11T09:03:20.000Z (1799658200000)
- source: derived from the logs

## Results

| AC | Metric | Value | Threshold | Result | n |
|---|---|---|---|---|---|
| AC-05 | delivered within 60 s / eligible | 90.0 % (9/10) | >= 85 % | PASS | 10 |
| AC-06 | latency t1 - t0 (median, p90) | median 4500 ms, p90 9000 ms | median <= 15000 ms | PASS | 10 |
| AC-07 | rescuer instances with hop >= 2 per minute | overall 2.00/min, min 1, median 2 | overall >= 5/min | FAIL | 2 |
| AC-08 | relay battery drain per active hour; policy violations | max 0.0 %/h, 0 violations | <= 2.5 %/h, 0 violations | NOT ENOUGH DATA | 2 |
| AC-09a | rescuer FR/SU/SS rows per instance > 1 | 0 violations | 0 violations | PASS | 12 |
| AC-09b | relay cycle lines per instance per relay > 1 | 0 violations | 0 violations | PASS | 9 |
| AC-09 | AC-09a and AC-09b | 0 violations | 0 violations | PASS | 21 |

AC-07 per minute (minutes 1..2): 1, 3

## Clock offsets

| Device | Role | Serial | clockOffsetMs | offsetUncertaintyMs |
|---|---|---|---|---|
| A | victim | SAMPLE-A | 1500 | 15 |
| B | relay | SAMPLE-B | 0 | 10 |
| C | relay | SAMPLE-C | 200 | 40 |
| D | rescuer | SAMPLE-D | -800 | 25 |

All victim and rescuer devices have clockOffsetMs and offsetUncertaintyMs <= 500 (relay offsets do not affect AC-06).

## Per session

| Session | Eligible | Delivered <= 60 s | % | AC-05 | Median ms | p90 ms | n | AC-06 |
|---|---|---|---|---|---|---|---|---|
| 1a2b3c4d | 5 | 5 | 100.0 | PASS | 6000 | 9000 | 5 | PASS |
| deadbeef | 5 | 4 | 80.0 | FAIL | 4000 | 70000 | 5 | PASS |

## Censored instances

- 1a2b3c4d:6:0 t0 2027-01-11T09:02:30.000Z, delivered after 5000 ms
- deadbeef:6:0 t0 2027-01-11T09:02:40.000Z, not delivered

## Relay battery

| Device | Serial | Start % | End % | Active h | %/h | Result | Notes |
|---|---|---|---|---|---|---|---|
| B | SAMPLE-B | 80 | 80 | 0.054 | 0.0 | PASS | no broadcast_log battery samples: tx after low battery is checked only against relay_on / resume levels; active time < 0.4 h: a 1 % level step alone exceeds 2.5 %/h |
| C | SAMPLE-C | - | - | 0.048 | - | NOT ENOUGH DATA | no broadcast_log battery samples: tx after low battery is checked only against relay_on / resume levels; battery start/end level missing; active time < 0.4 h: a 1 % level step alone exceeds 2.5 %/h |

No battery policy violations.

## Data notes

- run.json note: Hand-made example run for README and snapshot test; not field data.
- A/broadcast_log.jsonl: rotated file present; lines before 2027-01-11T08:59:59.700Z may have been deleted by an earlier rotation (t0 of the first instance of a session may be late)
- D/rescuer_logs/observations.csv: rotated file present; lines before 2027-01-11T09:00:04.000Z may have been deleted by an earlier rotation (receptions of earlier instances may be missing)
- 1 rescuer instance(s) without a victim t0 (orphans): listed in instances.csv, not eligible for AC-05/AC-06
- 1 instance(s) delivered after more than 60 s: not delivered for AC-05, included in AC-06
- 1 eligible instance(s) with a possible log gap (rotated logs; t0_may_be_late / t1_may_be_late in instances.csv): AC-05 / AC-06 low confidence where they alone could change the result

## Parse problems

1 problem(s); see parse_report.csv.
````

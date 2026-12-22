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

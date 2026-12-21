# O6 experiment protocol (E11 baseline tests T1-T3)

Jira: OSP-110 (S6-11), epic E11. Used in SOW S7 for the O6 baseline tests T1-T3 by Eren and Ömer.
Scripts: [`collect/prepare-devices.sh`](collect/prepare-devices.sh) and [`collect/collect-logs.sh`](collect/collect-logs.sh)
(usage, run.json contract and exit codes: [`collect/README.md`](collect/README.md)). Analysis: S6-10 (OSP-109),
same folder.

Status of the numbers in this document: repetitions and durations are a **proposal**; the story owner
decides them (K16, K18). The placement rule (70 % of the measured direct range) is a proposal too. Mark any
change in the run notes.

All commands run from the `connect-backend` repository root in bash (Git Bash on Windows, Terminal on
macOS / Linux). Run folders go to `o6-runs/` (git-ignored). **Raw logs are never committed.**

Contents:

1. Objectives and metric mapping
2. Equipment
3. Reference configuration and geometry
4. Hop-forcing modes
5. Run types and durations
6. Pre-run checklist
7. During-run log sheet
8. Post-run
9. Safety and ethics
10. Threats to validity
- Appendix A: Battery procedure
- Appendix B: First S7 session checklist
- Appendix C: Run folder and run.json
- Appendix D: Traceability

## 1. Objectives and metric mapping

Goal: measure O6 (multi-hop BLE relay) against the SOW acceptance criteria in five environments with the
reference configuration, so that S6-10 can compute every metric from the run folders alone. Metric
definitions are the ones implemented in S6-10 (OSP-109); this table only says which run feeds which metric.

| AC | Meaning | Run type | S6-10 metric | Pass threshold | Minimum data |
|---|---|---|---|---|---|
| AC-05 | SOS delivery over the relay chain | R-DEL | delivery ratio: share of victim seq numbers seen by the rescuer within 60 s | >= 85 % delivered within 60 s | >= 3 runs per environment; the last 60 s of a run are censored |
| AC-06 | Delivery latency | R-DEL | median latency victim tx -> rescuer rx, clock-corrected (`clockOffsetMs`) | median <= 15 s | same runs as AC-05; a device with `offsetUncertaintyMs` > 500 marks the result low confidence |
| AC-07 | Relay throughput over >= 3 hops | R-THR | records per minute at the rescuer with hop >= 2 | >= 5 records/min | 3-link chain, 10 min; the first minute is warm-up |
| AC-08 | Relay battery cost and battery rules | R-BAT | battery drain %/h of each relay; violations: relay_on with battery < 20 %, tx after battery < 15 % without suspend | <= 2.5 %/h and 0 violations | 60 min, screen off, unplugged, start >= 80 % |
| AC-08 (0 %) | No relay cost without consent | R-CONSENT | relay_on / tx events while relay consent is off | 0 events (0 % relay cost) | 30 min, fresh install, all consents off |
| AC-09 | No duplicates / no cycles | R-DUP | duplicate cycles; logical records per SOS instance at the rescuer | no duplicate cycles; one logical record per instance | two parallel relays, 10 min |
| AC-18 | Fairness between victims | R-DEL (two synthetic sessions, X and Y) | as defined in S6-10 (per-session delivery) | TBD (K18, story owner); proposal: difference < 10 percentage points | R-DEL runs with `synthetic.sessions` = 2 |
| NFR-COMP-01 | Android 10+ and two brands | R-COMP | relayed packets per brand, log parse errors, `sdk` in run.json | >= 200 relayed packets per brand, 0 parse errors, every device sdk >= 29 | at least 2 brands among the 4 phones |

T1-T3 (SOW S7) are the R-DEL / R-THR / R-BAT runs above, repeated in every environment of section 3.

## 2. Equipment

- 4 Android phones, Android 10+ (sdk >= 29), at least 2 brands (NFR-COMP-01). The same **debug** build
  of `com.connect.mobile` on all phones (a release build is refused by the scripts).
- Laptop with Android platform-tools (`adb` on PATH, or `ADB=/path/to/adb`), Node >= 18 (the helper uses
  Node built-ins only), this repository; on Windows, Git Bash.
- USB cables (one per phone) and a USB hub if needed.
- Tape measure (>= 30 m) or laser distance meter; paper notebook and pen; a watch synchronised to the
  laptop clock.
- Power banks for charging between runs. **Not used during battery runs (R-BAT).**
- Masking tape to mark phone positions on the floor; phone stands (same height, about 1 m).

Device table (fill in once per session; copy into the run notes):

| Device id | Brand | Model | Android | Build hash (debug) | Role | Serial (`adb devices`) |
|---|---|---|---|---|---|---|
| A | | | | | victim | |
| B | | | | | relay (R1) | |
| C | | | | | relay (R2) | |
| D | | | | | rescuer | |

The folder letters A-D follow the order of `--roles` in `collect-logs.sh`; always list the phones in this
order (victim, R1, R2, rescuer).

## 3. Reference configuration and geometry

Reference configuration: **1 victim, 2 relays, 1 rescuer** (4 phones). Environments (SOW S7 / E11) and the
`--env` value used by the scripts:

| Environment | `--env` |
|---|---|
| Open area | `open_area` |
| Light wall (plaster board / brick) | `light_wall` |
| Reinforced concrete wall | `concrete_wall` |
| Basement | `basement` |
| Stairwell | `stairwell` |
| Lab / pilot (not a SOW environment) | `lab` |

Per environment, before the formal runs:

1. **Measure the max reliable direct range D** (victim to rescuer, no relays running): place victim and
   rescuer, run the victim's synthetic generator (6/min) for 2 min, then collect. D is the largest
   distance at which the rescuer sees >= 80 % of the victim's seq numbers with hop 0. Try in steps
   (e.g. 5 m outdoors, 2 m indoors) and record every step.
2. **Place R1 and R2 at about 0.7 x D** (proposal): victim to R1 = 0.7 D, R1 to R2 = 0.7 D, R2 to
   rescuer = 0.7 D, so that victim to rescuer (about 2.1 D) is out of direct range.
3. Check that the rescuer sees no hop-0 packet from the victim (physical mode) before starting.

Drawings (V victim, R1/R2 relays, S rescuer; `|`, `#` and `=` are obstacles):

```
Open area                  V ---0.7D--- R1 ---0.7D--- R2 ---0.7D--- S

Light wall                 V ---0.7D--- R1 --|--0.7D--- R2 ---0.7D--- S
                                            plaster/brick wall between R1 and R2

Reinforced concrete wall   V ---0.7D--- R1 --#--0.7D--- R2 ---0.7D--- S
                                            concrete wall between R1 and R2

Basement                   [ basement            ]
                           [ V ---0.7D--- R1     ]  stairs  R2 ---0.7D--- S (ground floor)
                           (R1 near the basement door, R2 at the top of the stairs)

Stairwell                  floor N+2:  S
                                       |  0.7D (along the stairs)
                           floor N+1:  R2
                                       |  0.7D
                           floor N:    R1
                                       |  0.7D
                           floor N-1:  V
```

Distances table (record per environment; measure along the straight line, and also along the walking
path where they differ):

| Environment | Date | D (m) | V-R1 (m) | R1-R2 (m) | R2-S (m) | V-S (m) | Obstacles / notes |
|---|---|---|---|---|---|---|---|
| | | | | | | | |

## 4. Hop-forcing modes

The run notes and `run.json` (`--hop-mode`) must say which mode was used.

- **Physical (preferred, S7):** the chain is forced by distance and obstacles alone (section 3). All
  phones use the plain config (`{"v":1}`; the victim adds its `synthetic` block).
- **Filter-based (S6-9 config; lab / pilot only):** the phones may be close together; each phone only
  accepts the hop count it would see in the real chain. Configs (`files/experiment_config.json`, pushed
  with `prepare-devices.sh`, one call per role):

| Phone | Config |
|---|---|
| A victim | `{"v":1,"synthetic":{"ratePerMin":6,"durationMin":30}}` |
| B relay R1 | `{"v":1,"relayAcceptHop":[0]}` |
| C relay R2 | `{"v":1,"relayAcceptHop":[1]}` |
| D rescuer | `{"v":1,"rescuerAcceptHop":[2]}` |

`"v":1` is required: without it the app ignores the whole file and silently uses defaults
(`prepare-devices.sh` refuses such a file). Hop filters apply immediately; a `relayConfig` change needs
the relay turned off and on again in the app. Every phone's Experiment tools screen must show "Config file
applied." before the run.

## 5. Run types and durations

Proposal; the story owner decides repetitions and durations (K18).

| Run type | AC | Load | Duration | Repetitions | Screen / power |
|---|---|---|---|---|---|
| R-DEL | AC-05, AC-06 (AC-18 with 2 sessions) | synthetic 6/min | 30 min | >= 3 per environment | screen on, may be plugged |
| R-THR | AC-07 | synthetic 6/min, 3-link chain | 10 min | >= 1 per environment | screen on, may be plugged |
| R-BAT | AC-08 | relay running | 60 min | >= 1 | screen off, unplugged, start >= 80 % (Appendix A) |
| R-CONSENT | AC-08 (0 %) | fresh install, all consents off | 30 min | 1 | screen off, unplugged |
| R-DUP | AC-09 | two parallel relays (R1 and R2 at the same distance) | 10 min | >= 1 | screen on |
| R-COMP | NFR-COMP-01 | synthetic 6/min until >= 200 relayed packets per brand | as needed | 1 per brand pair | screen on |

Run id: `<yyyymmdd>_<env>_<type>_<n>`, e.g. `20270111_basement_R-DEL_2`; run folder
`o6-runs/<run id>`. One run folder per run; never reuse a folder for another run.

## 6. Pre-run checklist

Tick every item before each run (copy into the log sheet):

- [ ] Same debug build hash on all phones (Settings > About or the app's debug screen).
- [ ] Automatic date and time on, on every phone.
- [ ] Bluetooth on; Wi-Fi state as planned (write it down).
- [ ] Battery >= 80 % on every phone.
- [ ] Battery optimisation for the app off on every phone.
- [ ] No real profile data: all consents off, no real names; only synthetic packets.
- [ ] Synthetic generator and relay stopped in the app.
- [ ] Battery runs only: `adb -s <S> shell dumpsys batterystats --reset` on each relay (Appendix A).
- [ ] Config pushed and logs cleared, first as a dry run, then for real:

```
bash tools/o6-analysis/collect/prepare-devices.sh --config <config.json> --serials <S1,S2,S3,S4> --dry-run
bash tools/o6-analysis/collect/prepare-devices.sh --config <config.json> --serials <S1,S2,S3,S4>
```

  (filter mode: one call per role with that role's config, section 4). Expected output per phone:
  `<serial>: config pushed (N bytes, verified), logs cleared`. If a phone prints
  `release build -- use debug build`, nothing was changed on any phone: install the debug build and repeat.
- [ ] Every phone's Experiment tools screen shows "Config file applied.".
- [ ] Screen state per run type (section 5); USB unplugged for R-BAT / R-CONSENT.
- [ ] Phones at the marked positions, same orientation (screen up, top pointing to the next hop).

## 7. During-run log sheet

One sheet per run (paper or a text file next to the run folder; copy it into the Jira comment):

```
Run id:                      Environment / --env:          Run type:        Hop mode: physical | filter
Operators:                   Weather / temperature:        Wi-Fi APs nearby (count):
Device table: A=          B=          C=          D=
Distances (m): V-R1=      R1-R2=      R2-S=      V-S=       D (direct range)=
Start time (host clock, HH:MM:SS):            End time (host clock):
Battery at start (A/B/C/D %):                 Battery at end:

Time (host)  | Event (incident, people walking through, door opened / closed, phone moved, app crash)
-------------+------------------------------------------------------------------------------------
             |
```

Note every person walking between phones, every door state change and anything that touched a phone.

## 8. Post-run

1. In the app, stop the synthetic generator and the relay on every phone (so no file is written while it
   is copied).
2. Collect (the folder letters follow `--roles`):

```
bash tools/o6-analysis/collect/collect-logs.sh --run o6-runs/<run id> --env <env> \
  --roles <S1>=victim,<S2>=relay,<S3>=relay,<S4>=rescuer --run-type <type> --hop-mode <physical|filter>
```

   Exit 0: all phones collected (files that do not exist on a phone are only noted in `run.json`).
   Exit 1: at least one phone failed; fix (cable, debug build) and run the same command again on the same
   folder.
3. Verify: no empty or missing file that the run type needs:

```
find o6-runs/<run id> -type f -size 0
grep -n '"missing"' -A8 o6-runs/<run id>/run.json
```

   Check `offsetUncertaintyMs` of every device; above 500 ms S6-10 marks AC-06 low confidence.
4. Run S6-10 (OSP-109) on the run folder; its command is documented with the tool in this folder.
5. Archive the run folder as a zip and attach it to the Jira issue of the run (or the team drive):
   `cd o6-runs && zip -r <run id>.zip <run id>` (macOS / Linux) or
   `Compress-Archive -Path o6-runs\<run id> -DestinationPath o6-runs\<run id>.zip` (Windows PowerShell).
6. **Never commit raw logs** (`o6-runs/` is git-ignored).

## 9. Safety and ethics

- Basement and stairwell: get written access permission from the building manager before the session;
  keep stairwells passable, never block fire exits or fire doors.
- Always two people present; both have a charged phone of their own.
- No real victims and no real emergency: only synthetic packets; put a note "Bluetooth test in progress"
  near the phones in public places.
- No personal data: all consents off, no real profile data on the phones; the logs only hold synthetic
  data and must still not leave the team drive / Jira.
- Stop the session if anyone feels unsafe (darkness, wet stairs, crowds).

## 10. Threats to validity

- **Clock offset:** latency (AC-06) depends on the device clock offsets in `run.json`; the offset has an
  uncertainty (`offsetUncertaintyMs`, half round trip + device clock resolution). Keep automatic time on;
  `date +%s` only (1 s resolution) adds 1000 ms. Battery runs measure the offset at start and end
  (`clockHistory`) to show drift.
- **Wi-Fi / BT interference:** count nearby Wi-Fi APs and BT devices; avoid peak hours; note crowds.
- **Phone orientation and body shadowing:** same height and orientation for every run; nobody stands
  between phones (log it when it happens).
- **OS background limits per brand:** some brands stop background BLE work with the screen off; always
  turn battery optimisation off, and compare brands in R-COMP.
- **USB charging:** a connected phone charges, so battery levels are only valid while unplugged
  (Appendix A).
- **adb hangs:** the scripts have no portable timeout. If a command hangs for more than a minute, press
  Ctrl-C, reconnect the phone and run the same command again (the run folder is updated, not duplicated).
- **Repetitions:** 3 runs per environment give a rough spread only; report them as such.

## Appendix A: Battery procedure

For R-BAT (and R-CONSENT). The USB connection charges the phone, so level readings are valid only while
the phone is unplugged.

1. Reset battery statistics on each relay: `adb -s <S> shell dumpsys batterystats --reset`.
2. Record the start reading (phones still connected):

```
bash tools/o6-analysis/collect/collect-logs.sh --run o6-runs/<run id> --env <env> \
  --roles <S1>=victim,<S2>=relay,<S3>=relay,<S4>=rescuer --run-type R-BAT --battery start
```

3. Unplug USB from every phone; turn the screens off; start the relay; note the time.
4. Run for 60 min; do not touch the phones.
5. Reconnect USB and record the end reading with the same `--run` folder and `--roles`:

```
bash tools/o6-analysis/collect/collect-logs.sh --run o6-runs/<run id> --env <env> \
  --roles <S1>=victim,<S2>=relay,<S3>=relay,<S4>=rescuer --run-type R-BAT --battery end
```

6. Save the battery statistics of each relay: `adb -s <S> shell dumpsys batterystats > o6-runs/<run id>/<dir>/batterystats.txt`
   (`<dir>` is the device's letter, B or C).

## Appendix B: First S7 session checklist

For Eren and Ömer at the start of S7, before the formal runs: 2 phones, lab, synthetic 6/min, 5 min, direct
link (victim and rescuer only, no relay). It proves the tooling end to end on real phones. The commands are
the same as in sections 6 and 8.

- [ ] 1. Two phones with the same debug build, Android 10+, automatic time on, Bluetooth on, battery >= 80 %.
- [ ] 2. `adb devices` lists both phones as `device`; write down serials S1 (victim) and S2 (rescuer).
- [ ] 3. Create `o6-runs/first-session.json` with `{"v":1,"synthetic":{"ratePerMin":6,"durationMin":5}}`.
- [ ] 4. Dry run, and check that it lists only the commands you expect:
  `bash tools/o6-analysis/collect/prepare-devices.sh --config o6-runs/first-session.json --serials S1,S2 --dry-run`
- [ ] 5. Real run; expect "config pushed (N bytes, verified), logs cleared" for both phones:
  `bash tools/o6-analysis/collect/prepare-devices.sh --config o6-runs/first-session.json --serials S1,S2`
- [ ] 6. On both phones the Experiment tools screen shows "Config file applied.".
- [ ] 7. Start the rescuer scan on S2, then the synthetic generator on S1; note the host start time; wait
  5 min (the generator stops by itself); stop the rescuer scan.
- [ ] 8. Collect (dry run first, then real):
  `bash tools/o6-analysis/collect/collect-logs.sh --run o6-runs/first-session --env lab --roles S1=victim,S2=rescuer --run-type R-DEL --hop-mode physical --dry-run`
  `bash tools/o6-analysis/collect/collect-logs.sh --run o6-runs/first-session --env lab --roles S1=victim,S2=rescuer --run-type R-DEL --hop-mode physical`
- [ ] 9. Exit code 0; `o6-runs/first-session/run.json` has 2 devices with brand, model, Android version and
  `clockOffsetMs`; `offsetUncertaintyMs` < 500 for both.
- [ ] 10. `A/synthetic_log.jsonl` has about 30 lines (6/min x 5 min); `B/rescuer_logs/observations.csv` has the
  header and accepted rows of the victim's session; `find o6-runs/first-session -type f -size 0` prints
  nothing that the run needs.
- [ ] 11. Run S6-10 on `o6-runs/first-session` (if merged) and check it reads the folder without errors.
- [ ] 12. Zip the folder, attach it to the S7 Jira issue, tick this checklist in a Jira comment.

## Appendix C: Run folder and run.json

The section 6.7 layout and the run.json contract v1 (fields, types, merge rules) are specified in
[`collect/README.md`](collect/README.md#run-folder-section-67-layout).

## Appendix D: Traceability

| OSP-110 acceptance criterion | Where |
|---|---|
| AC-S6-11.1 (protocol: 10 sections, 5 environments, reference configuration, AC mapping) | sections 1-10 of this file |
| AC-S6-11.2 (run folder in the section 6.7 layout, metadata, clock offset with uncertainty) | `collect/collect-logs.sh`, `collect/README.md`, `tests/osp110-collect-scripts.test.ts` |
| AC-S6-11.3 (refuses release builds, deletes only the listed files) | `collect/prepare-devices.sh`, `tests/osp110-collect-scripts.test.ts` |
| AC-S6-11.4 (Git Bash, macOS, Linux; `--dry-run`) | `collect/README.md` (portability), `tests/osp110-portability.test.ts` |
| AC-S6-11.5 (first S7 session checklist) | Appendix B |

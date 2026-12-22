# O6 log collection scripts (OSP-110 / S6-11)

Two bash scripts that prepare the phones for an O6 run and collect their logs into a run folder for the
S6-10 analysis. The procedure around them is in [`../PROTOCOL.md`](../PROTOCOL.md).

| Script | Does |
|---|---|
| `prepare-devices.sh` | checks the debug build, pushes `experiment_config.json`, deletes the experiment logs |
| `collect-logs.sh` | device metadata, clock offset, byte-exact log copy, battery reading, `run.json` |
| `lib/common.sh` | shared bash helpers (quoting, adb wrapper, run-as check) |
| `lib/run-json.mjs` | Node helper (built-ins only): host ms clock on bash 3.2, config check, clock offset, `run.json` merge |

Run them from the repository root with `bash` (they are not npm scripts, so that Windows users do not
depend on cmd.exe):

```
bash tools/o6-analysis/collect/prepare-devices.sh --config <experiment_config.json> --serials S1,S2,S3,S4 [--dry-run]
bash tools/o6-analysis/collect/collect-logs.sh --run o6-runs/<run id> --env <env> \
  --roles S1=victim,S2=relay,S3=relay,S4=rescuer [--battery start|end] [--run-type <type>] \
  [--hop-mode physical|filter] [--dry-run]
```

`--help` prints the full usage. Options accept `--opt value` and `--opt=value`.

Requirements: bash (macOS `/bin/bash` 3.2, bash 4/5 on Linux, Git Bash on Windows), Android platform-tools
`adb` (or `ADB=/path/to/adb`), Node >= 18 (or `NODE=/path/to/node`). `--dry-run` needs neither adb nor
node.

## prepare-devices.sh

1. Validates `--config` like the app's parser (`ExperimentConfigParser`, debug build): a JSON object
   with `"v":1` (without it the app rejects the file and uses defaults, with a `missing "v"` error on the Experiment tools screen and in logcat), hop filters as integer arrays 0..5,
   `synthetic.ratePerMin` 1..60, `durationMin` 1..120, `sessions` 1..8, `ttl` 0..15, `hop` 0..5 (not both 0),
   `ratePerMin` not too fast for `sessions` (60000 / rate >= sessions x 1000 ms), `bodies` 1..8 entries
   (`headcount` 1..255, `battery` 0..100, `healthAll` boolean), and `relayConfig` within the `RelayConfig`
   ranges (`hopLimit` 3..5, `retransmissions` 1..5, `txWindowMs` 500..5000, 0 <= `jitterMinMs` <=
   `jitterMaxMs` <= 5000, `scanMode` LOW_POWER / BALANCED / LOW_LATENCY). Unknown keys only warn.
   Every number in the file must be a plain integer (`-?\d+`): `3.0`, `1e1` or `1.0` are refused, because
   `JSON.parse` would accept them as integers while the app's parser (`intOrNull`) rejects the whole file.
2. Checks **every** phone before changing any: `adb -s S get-state` is `device`, and
   `adb -s S shell "run-as com.connect.mobile true"` works.
   - Output contains "not debuggable": prints `S: release build -- use debug build`, changes no phone,
     exit 3.
   - "unknown package" / "is unknown": `S: app not installed`, exit 1, no phone changed.
   - Anything else unexpected: the raw message, exit 1, no phone changed.
3. Per phone: pushes the config with
   `adb -s S exec-in "run-as com.connect.mobile sh -c 'mkdir -p files && cat > files/experiment_config.json'" < config.json`
   (`exec-in`, not `shell`: the end of stdin always reaches the device, so the copy cannot hang waiting for EOF),
   reads it back with `adb exec-out` and compares the JSON, then deletes exactly these files (no globs):

```
files/broadcast_log.jsonl      files/broadcast_log.jsonl.1
files/relay_log.jsonl          files/relay_log.jsonl.1
files/synthetic_log.jsonl
files/rescuer_logs/observations.csv   files/rescuer_logs/observations.csv.prev
```

Note on rotated names: the broadcast and relay logs rotate to `.1` (`JsonlBroadcastLogWriter`,
`JsonlRelayLog`), but the rescuer observation log rotates to **`observations.csv.prev`**
(`FileObservationLogSink`), not `.1`. The scripts use the real names, so the rescuer's previous file is
deleted and collected too. S6-10 should read `observations.csv.prev` before `observations.csv`.

If a push, read-back or delete fails on a phone, the script stops with exit 1 and prints which phones were
already prepared and which were not (the failing one may be half done); run the same command again for
all phones.

Exit codes: 0 done, 1 runtime error, 2 usage error, 3 refused (release build; no phone changed).

## collect-logs.sh

Per device, in `--roles` order (folder letters A, B, C, ...; a device already in `run.json` keeps its
letter):

1. `get-state` and the same run-as check as above (a failing device is noted, the others are collected).
2. `getprop ro.product.brand`, `ro.product.model`, `ro.build.version.release`, `ro.build.version.sdk`.
3. Clock: the first device command that works, in this order: `date +%s%3N` (13 digits, 1 ms),
   `echo $EPOCHREALTIME` (seconds with decimals, 1 ms), `date +%s` (1000 ms). Then 5 timed samples
   with it. Host time: bash's `$EPOCHREALTIME` on bash >= 5, otherwise `node` (`O6_HOST_CLOCK=node` forces
   node).
4. Per file (the 7 log files above plus `experiment_config.json`): size query, then
   `adb -s S exec-out "run-as com.connect.mobile cat files/<f>" > <run>/<dir>/<f>` (byte-exact, via a
   `.part` file). A file not on the phone is recorded in `missing` (and noted, unless it is a rotated
   file) and a stale local copy is removed. A copy that fails (non-zero adb status) or stays shorter than
   the size after one retry is an error (device fails, exit 1) and is never saved; a longer copy is kept
   with a note (the app was still logging). On a later collect of the same run (e.g. `--battery end`), a
   copy from an earlier collect is kept and listed again, with a note, when the file is now missing on the
   phone or its new copy fails.
   Rotation check: if a log rotated between the copy of the current file and the copy of its rotated
   file (`.1` / `.prev`), the rotated copy starts with the copied current file and the same records would
   be counted twice. When the copied rotated file begins with the whole (non-empty) copied current file,
   the device fails with `error: <rotated> holds the copied <current> (log rotated during copy ...)`:
   stop logging in the app (PROTOCOL.md section 8) and collect again.
5. `--battery start|end`: `adb -s S shell "dumpsys battery"` > `<dir>/battery_start.txt` / `battery_end.txt`.
   An output without a `level:` line (e.g. an error text with adb exit status 0) is an error: nothing is
   saved, the device fails (exit 1).
6. `run.json` is created or updated (atomically) by `lib/run-json.mjs`. One `collect-logs.sh` at a time
   per run folder: a lock directory `<run>/.collect.lock` is created first (before `run.json` is even
   checked) and removed on exit; if
   it already exists the script stops with exit 1 (remove it by hand only if no other collect is
   running, e.g. after a crash).

Exit codes: 0 every device collected (missing files are only noted), 1 a device failed (not connected,
release build, no clock, copy error, rotation during copy, no battery level), adb / node missing or the
run folder is locked by another collect, 2 usage error or `run.json` conflict
(unparsable, other `--env`, other `--run-type` / `--hop-mode`, a serial with another role); on exit 2
`run.json` is not changed.

## Run folder (section 6.7 layout)

```
o6-runs/<run id>/
  run.json
  A/                                  one folder per device, letters in --roles order
    broadcast_log.jsonl   broadcast_log.jsonl.1
    relay_log.jsonl       relay_log.jsonl.1
    synthetic_log.jsonl
    rescuer_logs/observations.csv     rescuer_logs/observations.csv.prev
    experiment_config.json
    battery_start.txt     battery_end.txt     (with --battery)
    batterystats.txt                          (manual, PROTOCOL.md Appendix A)
  B/ ...
```

Only files that exist on the phone are present. Raw logs are never committed (`o6-runs/` is git-ignored).

## run.json contract v1 (proposal)

"Section 6.7 contract v1 (proposal)": no field-level schema existed before OSP-110, so this is the
proposal that S6-10 (OSP-109) consumes; changes need the S6-10 owner's agreement and a new `v`.

```json
{
  "v": 1,
  "runId": "20270111_basement_R-DEL_1",
  "env": "basement",
  "runType": "R-DEL",
  "hopMode": "physical",
  "package": "com.connect.mobile",
  "tool": "collect-logs.sh (OSP-110)",
  "createdAt": "2027-01-11T09:30:00.000Z",
  "updatedAt": "2027-01-11T09:31:12.000Z",
  "notes": [],
  "devices": [
    {
      "dir": "A",
      "role": "victim",
      "serial": "R58N12ABCDE",
      "brand": "samsung",
      "model": "SM-A536B",
      "androidRelease": "13",
      "sdk": 33,
      "clockOffsetMs": -812,
      "offsetUncertaintyMs": 21,
      "clock": {
        "method": "date +%s%3N",
        "resolutionMs": 1,
        "measuredAt": "2027-01-11T09:30:05.120Z",
        "samples": [{ "hostBeforeMs": 1799659805100, "hostAfterMs": 1799659805140, "deviceMs": 1799659804308 }]
      },
      "clockHistory": [],
      "files": [{ "name": "broadcast_log.jsonl", "bytes": 48213 }],
      "missing": ["broadcast_log.jsonl.1"],
      "battery": { "start": null, "end": null },
      "notes": []
    }
  ]
}
```

(`samples` always has 5 entries and `clockHistory` holds every `clock` measured for the device, the
latest last; shortened here.)

| Field | Type | Meaning |
|---|---|---|
| `v` | integer | contract version, `1` |
| `runId` | string | name of the run folder |
| `env` | string | `open_area`, `light_wall`, `concrete_wall`, `basement`, `stairwell`, `lab` |
| `runType` | string or null | `R-DEL`, `R-THR`, `R-BAT`, `R-CONSENT`, `R-DUP`, `R-COMP` |
| `hopMode` | string or null | `physical` or `filter` |
| `package`, `tool` | string | `com.connect.mobile`, `collect-logs.sh (OSP-110)` |
| `createdAt`, `updatedAt` | string | ISO 8601 UTC (first and latest collect) |
| `notes` | string[] | run-level notes, e.g. a device that could not be collected |
| `devices[].dir` | string | device folder (`A`...) |
| `devices[].role` | string | `victim`, `relay`, `rescuer` |
| `devices[].serial`, `brand`, `model` | string | adb serial, `ro.product.brand`, `ro.product.model` |
| `devices[].androidRelease` | string | `ro.build.version.release` (string: e.g. "8.1") |
| `devices[].sdk` | integer or null | `ro.build.version.sdk` (< 29 is noted: NFR-COMP-01) |
| `devices[].clockOffsetMs` | integer | deviceClock - hostClock (ms); corrected time = device time - offset |
| `devices[].offsetUncertaintyMs` | integer | ceil(half round trip of the shortest-round-trip sample) + resolution; > 500 makes AC-06 low confidence in S6-10 |
| `devices[].clock` | object | latest measurement: `method`, `resolutionMs`, `measuredAt`, 5 `samples` (`hostBeforeMs`, `hostAfterMs`, `deviceMs`) |
| `devices[].clockHistory` | object[] | every measurement of this device in this run (start / end of battery runs show drift) |
| `devices[].files` | object[] | copied files: `name` (relative to the device folder), `bytes` |
| `devices[].missing` | string[] | files that were not on the phone |
| `devices[].battery` | object | `start` / `end`: null or `{file, level, usbPowered, collectedAt}` |
| `devices[].notes` | string[] | device notes of every collect of this run (missing files, copy problems, Android < 10); each `clockHistory` entry has the `notes` of its own collect |

Clock offset per sample: `deviceMs - (hostBeforeMs + hostAfterMs) / 2`, error bound
`(hostAfterMs - hostBeforeMs) / 2`. The sample with the shortest round trip (smallest error bound; the
earliest on a tie) gives `clockOffsetMs` (rounded) and `offsetUncertaintyMs`, as in NTP: its offset has the
tightest bound, while every sample's adb process start adds asymmetric delay. With `date +%s` the device time is
`seconds x 1000` and the resolution adds 1000 ms.

Merge rules when `collect-logs.sh` runs again on the same folder (e.g. `--battery end`): devices are
matched by serial and keep their letter; `createdAt` is kept, `updatedAt` set; `clock` is replaced and
appended to `clockHistory`; `files` and `missing` describe the latest collect (plus kept earlier copies), `notes` accumulate; `battery.start` /
`battery.end` change only with the matching `--battery`; devices not named in `--roles` are not touched.

## Portability

- Works with macOS `/bin/bash` 3.2, bash 5 on Linux and Git Bash on Windows: no bash 4+ features, no
  GNU-only flags (`sed -i`, `grep -P`, `readlink -f`, `stat`, `timeout`, `mktemp`, `date +%N` on the
  host).
- On macOS, bash 5 is recommended (`brew install bash`, then run the scripts with that `bash`): bash 3.2
  has no `$EPOCHREALTIME`, so every clock sample starts `node` for the host time. The result stays
  correct (the delay is inside the uncertainty), but `offsetUncertaintyMs` grows by node's start time.
- adb needs `exec-in` (Android platform-tools from 2016 on) for the config push of `prepare-devices.sh`.
- Device commands are passed to adb as one argument with relative paths (`files/...`), so Git Bash path
  conversion does not rewrite them; do not set `MSYS_NO_PATHCONV`.
- `--dry-run` prints the same command list on every platform (T-11.7): compare the output of the same
  command on Windows Git Bash and on macOS / Linux, e.g. with `diff`.
- `.gitattributes` keeps the scripts LF-only on Windows checkouts.

## Tests

`npm test` runs `tests/osp110-*.test.ts`: the scripts against a fake adb
(`tests/fixtures/osp110/fake-adb.sh`, canned device answers from `tests/fixtures/osp110/devices/`, every
call recorded), static portability checks and checks of `PROTOCOL.md`. They are skipped where no bash is
available (Windows without Git Bash). Real phones are first used in S7.

#!/usr/bin/env bash
# OSP-110 (S6-11): collect the O6 experiment logs of every phone into one run folder (section 6.7 layout,
# run.json contract v1, see README.md next to this script).
#
# Per device (in --roles order, directory letters A, B, C, ...): connection and debug-build check, device
# metadata (getprop), clock offset against the host (shortest round trip of 5 samples), byte-exact copy of the log files
# with "adb exec-out run-as ... cat", optional "dumpsys battery", then run.json is created or updated.
# A device that fails is noted in run.json and the other devices are still collected.
#
# Exit codes: 0 every device collected (files that do not exist on a phone are only noted);
# 1 at least one device failed, or adb / node missing; 2 usage error or run.json conflict.

set -u -o pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib/common.sh
. "$SCRIPT_DIR/lib/common.sh"
RUN_JSON_JS="$SCRIPT_DIR/lib/run-json.mjs"

ENVS="open_area light_wall concrete_wall basement stairwell lab"
RUN_TYPES="R-DEL R-THR R-BAT R-CONSENT R-DUP R-COMP"
HOP_MODES="physical filter"
# Copied when present (relative to files/ on the phone and to the device folder on the host).
COLLECT_FILES="broadcast_log.jsonl broadcast_log.jsonl.1 relay_log.jsonl relay_log.jsonl.1 synthetic_log.jsonl rescuer_logs/observations.csv rescuer_logs/observations.csv.prev experiment_config.json"
# Device clock commands, tried in this order; the first that works is used (one adb shell argument each).
CLOCK_M1='date +%s%3N'
CLOCK_M2='echo $EPOCHREALTIME'
CLOCK_M3='date +%s'
CLOCK_SAMPLES=5
RE_MS='^[0-9]{13}$'
RE_EPOCHREALTIME='^[0-9]{10}[.,][0-9]{1,9}$'
RE_SECONDS='^[0-9]{10}$'
RE_BYTES='^[0-9]+$'

usage() {
  cat <<'EOF'
Usage: bash collect-logs.sh --run <dir> --env <name> --roles <S1=role,S2=role,...>
                            [--battery start|end] [--run-type <type>] [--hop-mode physical|filter]
                            [--dry-run]

Collects the O6 logs of each phone into <dir>/<A|B|C...>/ and writes <dir>/run.json.

Options:
  --run <dir>         run folder, e.g. o6-runs/20270111_basement_R-DEL_1 (created if missing; an existing
                      run.json is updated, e.g. for --battery end)
  --env <name>        open_area | light_wall | concrete_wall | basement | stairwell | lab
  --roles <list>      serial=role pairs, role is victim | relay | rescuer; folder letters follow this order
  --battery <when>    also save "dumpsys battery" as battery_start.txt or battery_end.txt
  --run-type <type>   R-DEL | R-THR | R-BAT | R-CONSENT | R-DUP | R-COMP (stored in run.json)
  --hop-mode <mode>   physical | filter (stored in run.json)
  --dry-run           print the adb commands only; no adb call, nothing written
  -h, --help          show this help

Environment: ADB (default: adb), NODE (default: node), O6_HOST_CLOCK=node (always read the host clock with
node, also when bash provides $EPOCHREALTIME).
Exit codes: 0 all devices collected, 1 a device failed or adb / node missing, 2 usage error.
EOF
}

in_list() {
  case " $2 " in *" $1 "*) return 0 ;; esac
  return 1
}

RUN=''
ENV_NAME=''
ROLES=''
BATTERY=''
RUN_TYPE=''
HOP_MODE=''
DRY_RUN=0

while [ $# -gt 0 ]; do
  opt=$1
  case "$opt" in
    --run=*) RUN=${opt#*=} ;;
    --env=*) ENV_NAME=${opt#*=} ;;
    --roles=*) ROLES=${opt#*=} ;;
    --battery=*) BATTERY=${opt#*=} ;;
    --run-type=*) RUN_TYPE=${opt#*=} ;;
    --hop-mode=*) HOP_MODE=${opt#*=} ;;
    --run | --env | --roles | --battery | --run-type | --hop-mode)
      [ $# -ge 2 ] || die_usage "$opt needs a value"
      case "$opt" in
        --run) RUN=$2 ;;
        --env) ENV_NAME=$2 ;;
        --roles) ROLES=$2 ;;
        --battery) BATTERY=$2 ;;
        --run-type) RUN_TYPE=$2 ;;
        --hop-mode) HOP_MODE=$2 ;;
      esac
      shift
      ;;
    --dry-run) DRY_RUN=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) die_usage "unknown option: $opt" ;;
  esac
  shift
done

[ -n "$RUN" ] || die_usage "--run is required"
[ -n "$ENV_NAME" ] || die_usage "--env is required"
[ -n "$ROLES" ] || die_usage "--roles is required"
in_list "$ENV_NAME" "$ENVS" || die_usage "--env must be one of: $ENVS"
[ -z "$BATTERY" ] || in_list "$BATTERY" "start end" || die_usage "--battery must be start or end"
[ -z "$RUN_TYPE" ] || in_list "$RUN_TYPE" "$RUN_TYPES" || die_usage "--run-type must be one of: $RUN_TYPES"
[ -z "$HOP_MODE" ] || in_list "$HOP_MODE" "$HOP_MODES" || die_usage "--hop-mode must be one of: $HOP_MODES"
case "$RUN" in
  */) RUN=${RUN%/} ;;
esac
[ -n "$RUN" ] || die_usage "--run must not be /"
if [ -e "$RUN" ] && [ ! -d "$RUN" ]; then
  die_usage "--run exists and is not a folder: $RUN"
fi

split_csv --roles "$ROLES"
SERIALS=()
DEV_ROLES=()
seen=' '
for item in "${SPLIT_ITEMS[@]}"; do
  case "$item" in
    *=*) ;;
    *) die_usage "--roles item must be serial=role: $item" ;;
  esac
  s=$(trim "${item%%=*}")
  r=$(trim "${item#*=}")
  valid_serial "$s" || die_usage "invalid serial: $s"
  in_list "$r" "victim relay rescuer" || die_usage "role must be victim, relay or rescuer: $item"
  case "$seen" in *" $s "*) die_usage "duplicate serial: $s" ;; esac
  seen="$seen$s "
  SERIALS[${#SERIALS[@]}]=$s
  DEV_ROLES[${#DEV_ROLES[@]}]=$r
done
[ "${#SERIALS[@]}" -le 26 ] || die_usage "at most 26 devices per run"
NORM_ROLES=''
i=0
while [ "$i" -lt "${#SERIALS[@]}" ]; do
  NORM_ROLES="$NORM_ROLES${NORM_ROLES:+,}${SERIALS[$i]}=${DEV_ROLES[$i]}"
  i=$((i + 1))
done

RUN_JSON="$RUN/run.json"
COMMON_ARGS=(--run-json "$RUN_JSON" --run-dir "$RUN" --env "$ENV_NAME" --roles "$NORM_ROLES")
[ -z "$RUN_TYPE" ] || COMMON_ARGS[${#COMMON_ARGS[@]}]=--run-type
[ -z "$RUN_TYPE" ] || COMMON_ARGS[${#COMMON_ARGS[@]}]=$RUN_TYPE
[ -z "$HOP_MODE" ] || COMMON_ARGS[${#COMMON_ARGS[@]}]=--hop-mode
[ -z "$HOP_MODE" ] || COMMON_ARGS[${#COMMON_ARGS[@]}]=$HOP_MODE

# Directory letters: A, B, C, ... in --roles order; a device already in run.json keeps its letter.
LETTERS=ABCDEFGHIJKLMNOPQRSTUVWXYZ
DIRS=()
i=0
while [ "$i" -lt "${#SERIALS[@]}" ]; do
  DIRS[$i]=${LETTERS:$i:1}
  i=$((i + 1))
done
# One collect at a time per run folder (run.json is read, merged and written without a lock otherwise).
# A real run takes it first, before run.json is even checked, so a second collect that starts before the
# first one has written run.json cannot skip "assign". A dry run changes nothing and takes no lock.
LOCK="$RUN/.collect.lock"
LOCKED=0
take_lock() {
  [ "$LOCKED" = 1 ] && return 0
  mkdir "$LOCK" 2>/dev/null ||
    die "another collect-logs.sh is running on $RUN (lock $LOCK exists; remove it only if no collect is running)"
  LOCKED=1
  trap 'rmdir "$LOCK" 2>/dev/null' EXIT
  trap 'exit 130' INT TERM
}
if [ "$DRY_RUN" != 1 ]; then
  require_adb
  require_node
  mkdir -p "$RUN" || die "cannot create run folder: $RUN"
  take_lock
fi
if [ -f "$RUN_JSON" ]; then
  if have_node; then
    assigned=$("$NODE" "$RUN_JSON_JS" assign "${COMMON_ARGS[@]}")
    rc=$?
    [ "$rc" = 0 ] || exit "$rc"
    i=0
    while [ "$i" -lt "${#SERIALS[@]}" ]; do
      while read -r a_serial a_dir; do
        [ "$a_serial" = "${SERIALS[$i]}" ] && DIRS[$i]=$a_dir
      done <<<"$assigned"
      i=$((i + 1))
    done
  elif [ "$DRY_RUN" = 1 ]; then
    err "warning: node not found; folder letters shown in --roles order, run.json not checked"
  else
    require_node
  fi
fi

# ---------------------------------------------------------------------------------------------------------
# Dry run: print the commands in the order a real run issues them. No adb, no node, no files.

if [ "$DRY_RUN" = 1 ]; then
  echo "# collect-logs.sh dry run: no adb calls, nothing written"
  echo "# run folder: $(quote_arg "$RUN")  env: $ENV_NAME${BATTERY:+  battery: $BATTERY}"
  i=0
  while [ "$i" -lt "${#SERIALS[@]}" ]; do
    s=${SERIALS[$i]}
    d=${DIRS[$i]}
    echo "# device $d role=${DEV_ROLES[$i]} serial=$s"
    print_cmd adb -s "$s" get-state
    print_cmd adb -s "$s" shell "$CMD_CHECK"
    for p in ro.product.brand ro.product.model ro.build.version.release ro.build.version.sdk; do
      print_cmd adb -s "$s" shell "getprop $p"
    done
    echo "# device clock: first method that works, then $CLOCK_SAMPLES timed samples with it"
    for m in "$CLOCK_M1" "$CLOCK_M2" "$CLOCK_M3"; do
      print_cmd adb -s "$s" shell "$m"
    done
    for f in $COLLECT_FILES; do
      print_cmd adb -s "$s" shell "run-as $PKG sh -c 'if [ -f files/$f ]; then wc -c < files/$f; else echo MISSING; fi'"
      printf '%s > %s\n' "$(print_cmd adb -s "$s" exec-out "run-as $PKG cat files/$f")" "$(quote_arg "$RUN/$d/$f")"
    done
    if [ -n "$BATTERY" ]; then
      printf '%s > %s\n' "$(print_cmd adb -s "$s" shell "dumpsys battery")" "$(quote_arg "$RUN/$d/battery_$BATTERY.txt")"
    fi
    i=$((i + 1))
  done
  echo "# write $(quote_arg "$RUN_JSON")"
  exit 0
fi

# Host clock in ms. bash >= 5 has $EPOCHREALTIME (no process start); bash 3.2 falls back to node.
host_ms() {
  local t
  if [ -n "${EPOCHREALTIME:-}" ] && [ "${O6_HOST_CLOCK:-}" != node ]; then
    t=${EPOCHREALTIME//[.,]/}
    HOST_MS=$((10#$t / 1000))
  else
    HOST_MS=$("$NODE" "$RUN_JSON_JS" now-ms)
  fi
}

# parse_device_time METHOD OUTPUT : sets DEV_MS and DEV_RES on success.
parse_device_time() {
  local m=$1 v=$2 sec frac n
  case "$m" in
    "$CLOCK_M1")
      [[ $v =~ $RE_MS ]] || return 1
      DEV_MS=$((10#$v))
      DEV_RES=1
      ;;
    "$CLOCK_M2")
      [[ $v =~ $RE_EPOCHREALTIME ]] || return 1
      sec=${v%%[.,]*}
      frac=${v#*[.,]}
      n=${#frac}
      frac="${frac}000"
      frac=${frac:0:3}
      DEV_MS=$((10#$sec * 1000 + 10#$frac))
      if [ "$n" -ge 3 ]; then DEV_RES=1; elif [ "$n" = 2 ]; then DEV_RES=10; else DEV_RES=100; fi
      ;;
    "$CLOCK_M3")
      [[ $v =~ $RE_SECONDS ]] || return 1
      DEV_MS=$((10#$v * 1000))
      DEV_RES=1000
      ;;
    *) return 1 ;;
  esac
  return 0
}

# measure_clock SERIAL : sets CLOCK_METHOD, CLOCK_RES, SAMPLE_ARGS (--sample h0:dev:h1 ...), or CLOCK_ERR.
measure_clock() {
  local s=$1 m out h0 h1 k probe=''
  CLOCK_METHOD=''
  CLOCK_ERR=''
  SAMPLE_ARGS=()
  for m in "$CLOCK_M1" "$CLOCK_M2" "$CLOCK_M3"; do
    adb_out "$s" shell "$m"
    probe="$probe${probe:+; }$m -> \"$ADB_OUT\""
    if parse_device_time "$m" "$ADB_OUT"; then
      CLOCK_METHOD=$m
      CLOCK_RES=$DEV_RES
      break
    fi
  done
  if [ -z "$CLOCK_METHOD" ]; then
    CLOCK_ERR="no device clock method works ($probe)"
    return 1
  fi
  k=0
  while [ "$k" -lt "$CLOCK_SAMPLES" ]; do
    host_ms
    h0=$HOST_MS
    out=$("$ADB" -s "$s" shell "$CLOCK_METHOD" </dev/null 2>&1)
    host_ms
    h1=$HOST_MS
    out=$(trim "$out")
    if ! parse_device_time "$CLOCK_METHOD" "$out"; then
      CLOCK_ERR="clock sample $((k + 1)) unparsable ($CLOCK_METHOD -> \"$out\")"
      return 1
    fi
    SAMPLE_ARGS[${#SAMPLE_ARGS[@]}]=--sample
    SAMPLE_ARGS[${#SAMPLE_ARGS[@]}]="$h0:$DEV_MS:$h1"
    k=$((k + 1))
  done
  return 0
}

add_note() {
  NOTE_ARGS[${#NOTE_ARGS[@]}]=--note
  NOTE_ARGS[${#NOTE_ARGS[@]}]=$1
}

add_file() {
  FILE_ARGS[${#FILE_ARGS[@]}]=--file
  FILE_ARGS[${#FILE_ARGS[@]}]="$1:$2"
}

# keep_prior DST NAME REASON : if an earlier collection of this run copied NAME (listed in run.json) and the
# local copy still exists, keep it and list it again. Returns 1 when there is no earlier copy.
keep_prior() {
  in_list "$2" "$PRIOR_FILES" && [ -f "$1" ] || return 1
  add_file "$2" "$(file_bytes "$1")"
  add_note "kept copy from earlier collection: $2 ($3)"
  return 0
}

# copy_file SERIAL LOCAL_DIR NAME : copies files/NAME; appends to FILE_ARGS / MISSING_ARGS / NOTE_ARGS.
# Sets COPY_FAILED=1 on a copy error.
copy_file() {
  local s=$1 ddir=$2 f=$3 dst part n m rc attempt
  dst="$ddir/$f"
  adb_out "$s" shell "run-as $PKG sh -c 'if [ -f files/$f ]; then wc -c < files/$f; else echo MISSING; fi'"
  if [ "$ADB_OUT" = MISSING ]; then
    keep_prior "$dst" "$f" "missing on device now" && return 0
    MISSING_ARGS[${#MISSING_ARGS[@]}]=--missing
    MISSING_ARGS[${#MISSING_ARGS[@]}]=$f
    case "$f" in
      *.1 | *.prev) ;; # no rotation happened yet: normal
      *) add_note "$f not found on device" ;;
    esac
    rm -f "$dst" # stale copy not recorded in run.json
    return 0
  fi
  if ! [[ $ADB_OUT =~ $RE_BYTES ]]; then
    add_note "error: $f: unexpected size query output: $ADB_OUT"
    keep_prior "$dst" "$f" "size query failed" || true
    COPY_FAILED=1
    return 0
  fi
  n=$ADB_OUT
  mkdir -p "$(dirname "$dst")" || die "cannot create $(dirname "$dst")"
  part="$dst.part.$$"
  attempt=1
  while :; do
    "$ADB" -s "$s" exec-out "run-as $PKG cat files/$f" </dev/null >"$part"
    rc=$?
    m=$(file_bytes "$part")
    if [ "$rc" = 0 ] && [ "$m" -ge "$n" ]; then break; fi
    [ "$attempt" -ge 2 ] && break
    attempt=$((attempt + 1))
  done
  if [ "$rc" != 0 ]; then
    rm -f "$part"
    add_note "error: $f: copy failed (adb exit status $rc)"
    keep_prior "$dst" "$f" "copy failed now" || true
    COPY_FAILED=1
    return 0
  fi
  if [ "$m" -lt "$n" ]; then
    rm -f "$part"
    add_note "error: $f: truncated copy ($m of $n bytes; or the log rotated during copy: stop logging in the app and collect again)"
    keep_prior "$dst" "$f" "truncated copy now" || true
    COPY_FAILED=1
    return 0
  fi
  mv -f "$part" "$dst" || die "cannot write $dst"
  [ "$m" -gt "$n" ] && add_note "$f grew during copy ($n -> $m bytes; app still logging)"
  add_file "$f" "$m"
  COPIED_NOW="$COPIED_NOW $f"
  return 0
}

# check_rotation LOCAL_DIR CURRENT ROTATED : the app rotates by renaming CURRENT to ROTATED. If that happened
# between the two copies, the copied ROTATED starts with the whole copied CURRENT (records counted twice).
# Only files copied in this collect are compared. Sets COPY_FAILED=1 on a hit.
check_rotation() {
  local cur="$1/$2" rot="$1/$3" n
  in_list "$2" "$COPIED_NOW" && in_list "$3" "$COPIED_NOW" || return 0
  n=$(file_bytes "$cur")
  [ "$n" -gt 0 ] && [ "$(file_bytes "$rot")" -ge "$n" ] || return 0
  if head -c "$n" "$rot" | cmp -s - "$cur"; then
    add_note "error: $3 holds the copied $2 (log rotated during copy; stop logging in the app and collect again)"
    COPY_FAILED=1
  fi
  return 0
}

FAILED=0

# fail_device DIR SERIAL ROLE MESSAGE : report, add a run-level note, continue with the next device.
fail_device() {
  local msg="$1 ($2, $3): $4; nothing collected"
  err "error: $msg"
  "$NODE" "$RUN_JSON_JS" run-note "${COMMON_ARGS[@]}" --text "$msg" >/dev/null || exit $?
  FAILED=1
}

collect_device() {
  local d=$1 s=$2 r=$3 ddir brand model release sdk f battery_args
  ddir="$RUN/$d"
  device_state "$s"
  if [ "$DEVICE_STATE" != device ]; then
    fail_device "$d" "$s" "$r" "not connected (state: $DEVICE_STATE)"
    return
  fi
  check_debuggable "$s"
  case "$RUNAS_STATUS" in
    ok) ;;
    release) fail_device "$d" "$s" "$r" "release build -- use debug build"; return ;;
    notinstalled) fail_device "$d" "$s" "$r" "app not installed ($PKG)"; return ;;
    *) fail_device "$d" "$s" "$r" "run-as check failed: $RUNAS_MSG"; return ;;
  esac
  adb_out "$s" shell "getprop ro.product.brand"
  brand=$ADB_OUT
  adb_out "$s" shell "getprop ro.product.model"
  model=$ADB_OUT
  adb_out "$s" shell "getprop ro.build.version.release"
  release=$ADB_OUT
  adb_out "$s" shell "getprop ro.build.version.sdk"
  sdk=$ADB_OUT
  if ! measure_clock "$s"; then
    fail_device "$d" "$s" "$r" "$CLOCK_ERR"
    return
  fi
  mkdir -p "$ddir" || die "cannot create $ddir"
  FILE_ARGS=()
  MISSING_ARGS=()
  NOTE_ARGS=()
  COPY_FAILED=0
  COPIED_NOW=''
  PRIOR_FILES=''
  if [ -f "$RUN_JSON" ]; then
    PRIOR_FILES=$("$NODE" "$RUN_JSON_JS" prior-files --run-json "$RUN_JSON" --serial "$s" | tr '\n' ' ') || exit $?
  fi
  for f in $COLLECT_FILES; do
    copy_file "$s" "$ddir" "$f"
  done
  check_rotation "$ddir" broadcast_log.jsonl broadcast_log.jsonl.1
  check_rotation "$ddir" relay_log.jsonl relay_log.jsonl.1
  check_rotation "$ddir" rescuer_logs/observations.csv rescuer_logs/observations.csv.prev
  battery_args=()
  if [ -n "$BATTERY" ]; then
    # Old adb versions return status 0 even when the device command fails: also require a "level:" line.
    if "$ADB" -s "$s" shell "dumpsys battery" </dev/null >"$ddir/battery_$BATTERY.txt.part.$$" &&
      grep -q '^[[:space:]]*level:' "$ddir/battery_$BATTERY.txt.part.$$" &&
      mv -f "$ddir/battery_$BATTERY.txt.part.$$" "$ddir/battery_$BATTERY.txt"; then
      battery_args=(--battery "$BATTERY" --battery-file "$ddir/battery_$BATTERY.txt")
    else
      rm -f "$ddir/battery_$BATTERY.txt.part.$$"
      add_note "error: dumpsys battery failed (no battery level read)"
      COPY_FAILED=1
    fi
  fi
  "$NODE" "$RUN_JSON_JS" merge-device "${COMMON_ARGS[@]}" \
    --dir "$d" --role "$r" --serial "$s" \
    --brand "$brand" --model "$model" --release "$release" --sdk "$sdk" \
    --method "$CLOCK_METHOD" --resolution "$CLOCK_RES" \
    "${SAMPLE_ARGS[@]}" \
    ${FILE_ARGS[@]+"${FILE_ARGS[@]}"} \
    ${MISSING_ARGS[@]+"${MISSING_ARGS[@]}"} \
    ${NOTE_ARGS[@]+"${NOTE_ARGS[@]}"} \
    ${battery_args[@]+"${battery_args[@]}"} || exit $?
  if [ "$COPY_FAILED" = 1 ]; then
    err "error: $d ($s, $r): some files could not be copied; see notes in $RUN_JSON"
    FAILED=1
  fi
}

i=0
while [ "$i" -lt "${#SERIALS[@]}" ]; do
  collect_device "${DIRS[$i]}" "${SERIALS[$i]}" "${DEV_ROLES[$i]}"
  i=$((i + 1))
done

if [ "$FAILED" = 1 ]; then
  err "Run folder $RUN is incomplete: at least one device failed (see above and run.json notes)."
  exit 1
fi
echo "Run folder $RUN complete (${#SERIALS[@]} device(s)); next: verify sizes, then run S6-10."
exit 0

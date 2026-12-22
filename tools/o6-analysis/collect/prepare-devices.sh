#!/usr/bin/env bash
# OSP-110 (S6-11): prepare phones for an O6 run (PROTOCOL.md section 6).
#
# For every serial: check that the installed app is a debug build (run-as works), push
# experiment_config.json into the app's files/ dir, read it back to verify, and delete ONLY the app's
# experiment log files (see LOG_FILES in lib/common.sh). All devices are checked before any device is
# changed: if one phone has a release build, nothing is pushed or deleted anywhere.
#
# Exit codes: 0 done; 1 runtime error (adb, device, node); 2 usage error (bad option, bad config);
# 3 refused because of a release build (no device was changed).

set -u -o pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib/common.sh
. "$SCRIPT_DIR/lib/common.sh"
RUN_JSON_JS="$SCRIPT_DIR/lib/run-json.mjs"

CMD_PUSH="run-as $PKG sh -c 'mkdir -p files && cat > files/experiment_config.json'"
CMD_READBACK="run-as $PKG cat files/experiment_config.json"
CMD_CLEAR="run-as $PKG sh -c 'rm -f $LOG_FILES'"

usage() {
  cat <<'EOF'
Usage: bash prepare-devices.sh --config <experiment_config.json> --serials <S1,S2,...> [--dry-run]

Prepares each phone for an O6 run (debug build of com.connect.mobile required):
  1. checks every phone first: connected, and "adb -s S shell run-as com.connect.mobile true" works
     (a release build is refused: "release build -- use debug build", and NO phone is changed);
  2. pushes the config to files/experiment_config.json and reads it back to verify;
  3. deletes only the experiment logs: files/broadcast_log.jsonl(.1), files/relay_log.jsonl(.1),
     files/synthetic_log.jsonl, files/rescuer_logs/observations.csv(.prev).

Options:
  --config <file>     experiment_config.json to push (must contain "v":1)
  --serials <list>    comma-separated adb serials (see "adb devices")
  --dry-run           print the adb commands only; no adb call, nothing changed
  -h, --help          show this help

Environment: ADB (default: adb), NODE (default: node).
Exit codes: 0 done, 1 runtime error, 2 usage error, 3 refused (release build, nothing changed).
EOF
}

CONFIG=''
SERIALS=''
DRY_RUN=0

while [ $# -gt 0 ]; do
  opt=$1
  case "$opt" in
    --config=*) CONFIG=${opt#*=} ;;
    --serials=*) SERIALS=${opt#*=} ;;
    --config | --serials)
      [ $# -ge 2 ] || die_usage "$opt needs a value"
      case "$opt" in
        --config) CONFIG=$2 ;;
        --serials) SERIALS=$2 ;;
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

[ -n "$CONFIG" ] || die_usage "--config is required"
[ -n "$SERIALS" ] || die_usage "--serials is required"
[ -f "$CONFIG" ] || die_usage "config file not found: $CONFIG"

split_csv --serials "$SERIALS"
SERIAL_LIST=(${SPLIT_ITEMS[@]+"${SPLIT_ITEMS[@]}"})
seen=' '
for s in "${SERIAL_LIST[@]}"; do
  valid_serial "$s" || die_usage "invalid serial: $s"
  case "$seen" in *" $s "*) die_usage "duplicate serial: $s" ;; esac
  seen="$seen$s "
done

# Config check (same rules as the app's parser). Dry-run works without node (warning only).
if have_node; then
  "$NODE" "$RUN_JSON_JS" validate-config "$CONFIG" || exit 2
elif [ "$DRY_RUN" = 1 ]; then
  err "warning: node not found; config not validated (a real run needs node)"
else
  require_node
fi

if [ "$DRY_RUN" = 1 ]; then
  echo "# prepare-devices.sh dry run: no adb calls, no changes"
  echo "# 1. check every device before any change"
  for s in "${SERIAL_LIST[@]}"; do
    print_cmd adb -s "$s" get-state
    print_cmd adb -s "$s" shell "$CMD_CHECK"
  done
  echo "# 2. per device: push config, read it back (compared with $(quote_arg "$CONFIG")), delete the logs"
  for s in "${SERIAL_LIST[@]}"; do
    printf '%s < %s\n' "$(print_cmd adb -s "$s" exec-in "$CMD_PUSH")" "$(quote_arg "$CONFIG")"
    print_cmd adb -s "$s" exec-out "$CMD_READBACK"
    print_cmd adb -s "$s" shell "$CMD_CLEAR"
  done
  exit 0
fi

require_adb

# 1. Pre-flight on every device; nothing is changed until all pass.
refused=0
for s in "${SERIAL_LIST[@]}"; do
  device_state "$s"
  if [ "$DEVICE_STATE" != device ]; then
    die "$s: not connected (state: $DEVICE_STATE); no device was changed"
  fi
  check_debuggable "$s"
  case "$RUNAS_STATUS" in
    ok) ;;
    release)
      echo "$s: release build -- use debug build"
      refused=1
      ;;
    notinstalled) die "$s: app not installed ($PKG); no device was changed" ;;
    *) die "$s: run-as check failed: $RUNAS_MSG; no device was changed" ;;
  esac
done
if [ "$refused" = 1 ]; then
  echo "No device was changed (no config pushed, no logs deleted)."
  exit 3
fi

# 2. Push, verify, clear. A failure here leaves the earlier phones prepared and the rest unchanged (or, for
# the failing phone, possibly half done): die_partial says which, so the operator can repeat the command.
PREPARED=''
# die_partial SERIAL MESSAGE : exit 1 with the list of prepared / not prepared phones.
die_partial() {
  local failed=$1 rest='' x seen_failed=0
  for x in "${SERIAL_LIST[@]}"; do
    [ "$x" = "$failed" ] && seen_failed=1
    [ "$seen_failed" = 1 ] && rest="$rest${rest:+,}$x"
  done
  err "error: $failed: $2"
  err "prepared: ${PREPARED:-none}; not prepared: $rest ($failed may be half done)"
  err "Fix the problem and run the same command again for all phones."
  exit 1
}
bytes=$(file_bytes "$CONFIG")
for s in "${SERIAL_LIST[@]}"; do
  # exec-in, not shell: a raw stdin stream whose end (EOF) always reaches the device, so "cat" ends even
  # without adb's shell protocol v2. The read-back below verifies the result either way.
  out=$("$ADB" -s "$s" exec-in "$CMD_PUSH" <"$CONFIG" 2>&1)
  rc=$?
  out=$(trim "$out")
  if [ "$rc" != 0 ] || [ -n "$out" ]; then
    die_partial "$s" "config push failed: ${out:-exit status $rc}"
  fi
  back=$("$ADB" -s "$s" exec-out "$CMD_READBACK" </dev/null 2>&1)
  if ! printf '%s' "$back" | "$NODE" "$RUN_JSON_JS" same-json --expected "$CONFIG"; then
    die_partial "$s" "config push failed (read-back does not match $CONFIG)"
  fi
  adb_out "$s" shell "$CMD_CLEAR"
  if [ "$ADB_RC" != 0 ] || [ -n "$ADB_OUT" ]; then
    die_partial "$s" "clearing logs failed: ${ADB_OUT:-exit status $ADB_RC}"
  fi
  PREPARED="$PREPARED${PREPARED:+,}$s"
  echo "$s: config pushed ($bytes bytes, verified), logs cleared"
done
echo "Done: ${#SERIAL_LIST[@]} device(s) prepared."

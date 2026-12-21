# shellcheck shell=bash
# OSP-110 (S6-11): helpers shared by prepare-devices.sh and collect-logs.sh.
#
# Portability rules (macOS /bin/bash 3.2, bash 5 on Linux, Git Bash on Windows):
#   - no associative arrays, mapfile/readarray, ${x,,}, [[ -v ]], printf %q, echo -e
#   - empty arrays are expanded as ${a[@]+"${a[@]}"} (bash 3.2 + set -u)
#   - no GNU-only host tools (sed -i, grep -P, readlink -f, realpath, stat, timeout, mktemp, date %N)
#   - device commands are passed to adb as ONE argument, never start with "/" and contain no
#     "=/", " /" or ":/" so that MSYS (Git Bash) path conversion leaves them alone

PKG=com.connect.mobile
ADB=${ADB:-adb}
NODE=${NODE:-node}

# Log files written by the app (relative to the app data dir). Rotated names are the real ones used by the
# app: JsonlBroadcastLogWriter / JsonlRelayLog rotate to ".1", FileObservationLogSink rotates to ".prev".
LOG_FILES="files/broadcast_log.jsonl files/broadcast_log.jsonl.1 files/relay_log.jsonl files/relay_log.jsonl.1 files/synthetic_log.jsonl files/rescuer_logs/observations.csv files/rescuer_logs/observations.csv.prev"

# Device commands (each is ONE adb shell / exec-out argument).
CMD_CHECK="run-as $PKG true"

SERIAL_RE='^[A-Za-z0-9._:-]+$'

err() { printf '%s\n' "$*" >&2; }

# Usage / validation error: exit 2.
die_usage() {
  err "error: $*"
  err "Run with --help for usage."
  exit 2
}

# Runtime error (adb, node, device): exit 1.
die() {
  err "error: $*"
  exit 1
}

# Remove every CR and leading / trailing blanks (adb shell output may end with CRLF).
trim() {
  local v
  v=$(printf '%s' "$1" | tr -d '\r')
  while :; do
    case "$v" in
      [[:space:]]*) v=${v#?} ;;
      *[[:space:]]) v=${v%?} ;;
      *) break ;;
    esac
  done
  printf '%s' "$v"
}

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# Quote one word for display so that the printed line can be pasted into bash.
quote_arg() {
  case "$1" in
    '') printf "''" ;;
    *[!A-Za-z0-9_./=:,+%@-]*)
      case "$1" in
        *\'*)
          case "$1" in
            *[\"\$\`\\!]*) printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" ;;
            *) printf '"%s"' "$1" ;;
          esac
          ;;
        *) printf "'%s'" "$1" ;;
      esac
      ;;
    *) printf '%s' "$1" ;;
  esac
}

# print_cmd WORD... : print a command line, every word quoted with quote_arg.
print_cmd() {
  local first=1 w
  for w in "$@"; do
    if [ "$first" = 1 ]; then first=0; else printf ' '; fi
    quote_arg "$w"
  done
  printf '\n'
}

# Split a comma-separated list into SPLIT_ITEMS (trimmed). Empty items are a usage error.
split_csv() {
  local name=$1 value=$2 raw item
  SPLIT_ITEMS=()
  case "$value" in
    '' | ,* | *, | *,,*) die_usage "$name must be a comma-separated list without empty items" ;;
  esac
  IFS=, read -r -a raw <<<"$value"
  for item in ${raw[@]+"${raw[@]}"}; do
    item=$(trim "$item")
    [ -n "$item" ] || die_usage "$name must be a comma-separated list without empty items"
    SPLIT_ITEMS[${#SPLIT_ITEMS[@]}]=$item
  done
}

valid_serial() {
  [[ $1 =~ $SERIAL_RE ]]
}

# Fail (exit 1) unless the adb binary can be found.
require_adb() {
  command -v "$ADB" >/dev/null 2>&1 || die "adb not found on PATH (set ADB=/path/to/adb)"
}

# Fail (exit 1) unless node can be found.
require_node() {
  command -v "$NODE" >/dev/null 2>&1 || die "node not found on PATH (Node >= 18 is needed; set NODE=/path/to/node)"
}

have_node() {
  command -v "$NODE" >/dev/null 2>&1
}

# adb_out SERIAL ARG... : run adb with stdin from /dev/null, stdout+stderr in ADB_OUT (trimmed), status in
# ADB_RC.
adb_out() {
  local serial=$1
  shift
  ADB_OUT=$("$ADB" -s "$serial" "$@" </dev/null 2>&1)
  ADB_RC=$?
  ADB_OUT=$(trim "$ADB_OUT")
}

# device_state SERIAL : sets DEVICE_STATE ("device" when usable).
device_state() {
  adb_out "$1" get-state
  if [ "$ADB_RC" = 0 ]; then
    DEVICE_STATE=$ADB_OUT
  else
    DEVICE_STATE=${ADB_OUT:-unknown}
  fi
}

# check_debuggable SERIAL : sets RUNAS_STATUS to ok | release | notinstalled | error and RUNAS_MSG.
# The text is classified before the exit status: older adb versions always exit 0.
check_debuggable() {
  local text
  adb_out "$1" shell "$CMD_CHECK"
  RUNAS_MSG=$ADB_OUT
  text=$(lower "$ADB_OUT")
  case "$text" in
    *"not debuggable"*) RUNAS_STATUS=release ;;
    *"unknown package"* | *"is unknown"*) RUNAS_STATUS=notinstalled ;;
    *)
      if [ "$ADB_RC" = 0 ] && [ -z "$text" ]; then
        RUNAS_STATUS=ok
      else
        RUNAS_STATUS=error
        [ -n "$RUNAS_MSG" ] || RUNAS_MSG="run-as exited with status $ADB_RC"
      fi
      ;;
  esac
}

# file_bytes PATH : byte count of a local file (portable, no stat).
file_bytes() {
  wc -c <"$1" | tr -d ' \t\r'
}

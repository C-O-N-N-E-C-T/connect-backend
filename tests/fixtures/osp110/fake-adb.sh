#!/usr/bin/env bash
# OSP-110 (S6-11): fake adb for tests/osp110-*.test.ts. Answers only the commands that
# prepare-devices.sh and collect-logs.sh issue, from a fixture tree, and records every call.
#
#   FAKE_ADB_DIR  fixture root: devices/<serial>/{props,time_ms,time_mode,state,runas,battery.txt,
#                 unreadable,truncate,files/...}
#   FAKE_ADB_LOG  file that receives one line per call: the arguments separated by \037
#
# Unknown commands exit 99 so that a script change that issues a new command fails the tests.

set -u
PKG=com.connect.mobile

if [ -n "${FAKE_ADB_LOG:-}" ]; then
  {
    printf '%s\037' "$@"
    printf '\n'
  } >>"$FAKE_ADB_LOG"
fi

if [ "${1:-}" != -s ] || [ $# -lt 3 ]; then
  echo "fake-adb: expected -s SERIAL COMMAND, got: $*" >&2
  exit 99
fi
serial=$2
shift 2
D="${FAKE_ADB_DIR:?FAKE_ADB_DIR not set}/devices/$serial"
if [ ! -d "$D" ]; then
  echo "error: device '$serial' not found" >&2
  exit 1
fi
state=device
[ -f "$D/state" ] && state=$(cat "$D/state")

read_or() { if [ -f "$1" ]; then cat "$1"; else printf '%s' "$2"; fi; }

# A device that is not "device" answers nothing but get-state.
if [ "$1" != get-state ] && [ "$state" != device ]; then
  echo "error: device offline" >&2
  exit 1
fi

# runas: debuggable (default) | not-debuggable (release build) | not-installed
runas_mode=$(read_or "$D/runas" debuggable)

runas_ok() {
  [ "$runas_mode" = debuggable ]
}

runas_refuse() {
  case "$runas_mode" in
    not-installed) echo "run-as: unknown package: $PKG" >&2 ;;
    *) echo "run-as: package not debuggable: $PKG" >&2 ;;
  esac
  exit 1
}

prop() {
  # props lines: key=value (a value may end with CR to mimic adb shell output)
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$1="*) printf '%s\n' "${line#*=}"; return 0 ;; esac
  done <"$D/props"
  printf '\n'
}

time_ms=$(read_or "$D/time_ms" 1700000000123)
time_mode=$(read_or "$D/time_mode" ms)
secs=${time_ms%???}
millis=${time_ms#$secs}

cmd=$1
shift
case "$cmd" in
  get-state)
    if [ "$state" = device ]; then echo device; else echo "error: device offline" >&2; exit 1; fi
    ;;
  shell)
    line="$*"
    case "$line" in
      "run-as $PKG true")
        runas_ok || runas_refuse
        ;;
      "getprop "*)
        prop "${line#getprop }"
        ;;
      'date +%s%3N')
        case "$time_mode" in
          ms) echo "$time_ms" ;;
          broken) echo "garbage" ;;
          *) echo "${secs}%3N" ;;
        esac
        ;;
      'echo $EPOCHREALTIME')
        case "$time_mode" in
          epoch) echo "$secs.${millis}456" ;;
          broken) echo '$EPOCHREALTIME' ;;
          *) echo "" ;;
        esac
        ;;
      'date +%s')
        case "$time_mode" in
          broken) echo "date: bad format" ;;
          *) echo "$secs" ;;
        esac
        ;;
      "run-as $PKG sh -c 'if [ -f files/"*)
        runas_ok || runas_refuse
        f=${line#"run-as $PKG sh -c 'if [ -f files/"}
        f=${f%% ]*}
        if [ -f "$D/files/$f" ]; then wc -c <"$D/files/$f" | tr -d ' '; else echo MISSING; fi
        ;;
      "run-as $PKG sh -c 'rm -f "*"'")
        runas_ok || runas_refuse
        list=${line#"run-as $PKG sh -c 'rm -f "}
        list=${list%\'}
        set -f
        for tok in $list; do
          case "$tok" in
            files/*) rm -f "$D/$tok" ;;
            *) echo "fake-adb: rm outside files/: $tok" >&2; exit 98 ;;
          esac
        done
        set +f
        ;;
      'dumpsys battery')
        cat "$D/battery.txt"
        ;;
      *)
        echo "fake-adb: unhandled shell command: $line" >&2
        exit 99
        ;;
    esac
    ;;
  exec-in)
    line="$*"
    case "$line" in
      "run-as $PKG sh -c 'mkdir -p files && cat > files/experiment_config.json'")
        runas_ok || runas_refuse
        mkdir -p "$D/files"
        cat >"$D/files/experiment_config.json"
        ;;
      *)
        echo "fake-adb: unhandled exec-in command: $line" >&2
        exit 99
        ;;
    esac
    ;;
  exec-out)
    line="$*"
    case "$line" in
      "run-as $PKG cat files/"*)
        runas_ok || runas_refuse
        f=${line#"run-as $PKG cat files/"}
        # $D/unreadable and $D/truncate list file names (one per line) whose copy fails / comes back short.
        if [ -f "$D/unreadable" ] && grep -qx "$f" "$D/unreadable"; then
          echo "run-as: couldn't stat files/$f: Permission denied"
          exit 1
        elif [ -f "$D/truncate" ] && grep -qx "$f" "$D/truncate"; then
          head -c 5 "$D/files/$f"
        elif [ -f "$D/files/$f" ]; then
          cat "$D/files/$f"
        else
          echo "cat: files/$f: No such file or directory"
          exit 1
        fi
        ;;
      *)
        echo "fake-adb: unhandled exec-out command: $line" >&2
        exit 99
        ;;
    esac
    ;;
  *)
    echo "fake-adb: unhandled: $cmd $*" >&2
    exit 99
    ;;
esac
exit 0

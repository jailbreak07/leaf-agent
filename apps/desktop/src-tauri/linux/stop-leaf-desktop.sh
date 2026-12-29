#!/bin/sh
# Gracefully coordinate running /usr/bin/leaf-desktop processes during .deb
# install, upgrade, or removal:
# - preinst upgrade: do not interrupt active tasks before files are unpacked.
# - postinst configure: signal only unlinked old `/usr/bin/leaf-desktop (deleted)`
#   processes via SIGUSR1 when the process handles it (exits cleanly when idle,
#   or prompts via QuitGuard instead of force-killing active Agent turns),
#   falling back to SIGTERM for legacy binaries.
# - prerm remove/purge: gracefully stop running `/usr/bin/leaf-desktop` via SIGTERM.
#
# Must remain idempotent and always exit 0 so dpkg/apt never fails.

ACTION="${1:-}"
case "$ACTION" in
  abort-upgrade|abort-remove|abort-deconfigure|failed-upgrade|upgrade)
    exit 0
    ;;
esac

TARGET_BIN="/usr/bin/leaf-desktop"
TARGET_BIN_DELETED="/usr/bin/leaf-desktop (deleted)"

find_leaf_desktop_pids() {
  mode="$1"
  pids=""
  if [ -d /proc ] && command -v readlink >/dev/null 2>&1; then
    for proc_dir in /proc/[0-9]*; do
      [ -d "$proc_dir" ] || continue
      pid="${proc_dir#/proc/}"
      [ "$pid" = "$$" ] && continue
      exe="$(readlink "$proc_dir/exe" 2>/dev/null || true)"
      if [ "$mode" = "deleted-only" ]; then
        case "$exe" in
          "$TARGET_BIN_DELETED")
            pids="$pids $pid"
            ;;
        esac
      else
        case "$exe" in
          "$TARGET_BIN"|"$TARGET_BIN_DELETED")
            pids="$pids $pid"
            ;;
        esac
      fi
    done
  elif [ "$mode" != "deleted-only" ] && command -v pgrep >/dev/null 2>&1; then
    for pid in $(pgrep -x leaf-desktop 2>/dev/null || true); do
      [ "$pid" = "$$" ] && continue
      pids="$pids $pid"
    done
  fi
  printf '%s\n' "$pids"
}

# Pure POSIX /proc/$pid/status SigCgt check (works even with empty PATH).
# SIGUSR1 is signal 10 (bit 9, 0x200) on Linux x86_64/aarch64 -> 3rd hex digit from right has bit 1.
pid_catches_usr1() {
  pid="$1"
  [ -r "/proc/$pid/status" ] || return 1
  sigcgt=""
  while IFS= read -r line; do
    case "$line" in
      SigCgt:*)
        set -- $line
        sigcgt="${2:-}"
        break
        ;;
    esac
  done < "/proc/$pid/status"
  [ -n "$sigcgt" ] || return 1
  case "$sigcgt" in
    *[2367aAbBeEfF][0-9a-fA-F][0-9a-fA-F]) return 0 ;;
    *) return 1 ;;
  esac
}

if [ "$ACTION" = "configure" ]; then
  PIDS="$(find_leaf_desktop_pids deleted-only)"
else
  PIDS="$(find_leaf_desktop_pids all)"
fi

if [ -z "$PIDS" ]; then
  exit 0
fi

# During configure (in-place upgrade), prefer SIGUSR1 so active tasks are protected by QuitGuard;
# during remove/purge (or legacy binaries without SIGUSR1), signal SIGTERM for bounded graceful shutdown.
WAIT_PIDS=""
for pid in $PIDS; do
  if [ "$ACTION" = "configure" ] && pid_catches_usr1 "$pid"; then
    kill -USR1 "$pid" 2>/dev/null || true
  else
    kill -TERM "$pid" 2>/dev/null || true
    WAIT_PIDS="$WAIT_PIDS $pid"
  fi
done

if [ -z "$WAIT_PIDS" ]; then
  exit 0
fi

# Brief bounded wait (up to 5s) so legacy/removed processes exit cleanly before dpkg completes.
wait_sec=0
while [ "$wait_sec" -lt 5 ]; do
  remaining=""
  for pid in $WAIT_PIDS; do
    if kill -0 "$pid" 2>/dev/null; then
      remaining="$remaining $pid"
    fi
  done
  [ -z "$remaining" ] && break
  WAIT_PIDS="$remaining"
  sleep 1 2>/dev/null || break
  wait_sec=$((wait_sec + 1))
done

exit 0

#!/bin/bash
# LeadJin backup freshness check (L10.5) — operator-runnable, read-only.
#
# Prints the newest backup's age, size, integrity verdict and core row
# counts (users, leads, sessions). Exits non-zero when:
#   exit 1  no backup matching the strict pattern exists in BACKUP_DIR
#   exit 2  newest backup is older than MAX_AGE_HOURS hours (default 2)
#   exit 3  newest backup fails PRAGMA integrity_check
# Exit 0 only when a fresh, integrity-ok backup exists.
#
# A backup job that has stopped running is indistinguishable from a
# healthy one inside its own log; this check answers from the artifact.
#
# Environment overrides:
#   LEADJIN_BACKUP_DIR        backup dir (default: work/leadjin/backups)
#   LEADJIN_BACKUP_MAX_AGE_HOURS  stale threshold (default: 2)
set -uo pipefail

BACKUP_DIR="${LEADJIN_BACKUP_DIR:-/home/euphoria/euphoria-v2/work/leadjin/backups}"
MAX_AGE_HOURS="${LEADJIN_BACKUP_MAX_AGE_HOURS:-2}"
CORE_TABLES="users leads sessions"

case "$MAX_AGE_HOURS" in (*[!0-9]*|'') echo "FAIL bad-max-age-hours MAX_AGE_HOURS=$MAX_AGE_HOURS" >&2; exit 4;; esac

is_backup_name() {
  [[ "$1" =~ ^leadjin-[0-9]{8}T[0-9]{6}(-[0-9]+)?\.db$ ]]
}

NEWEST="" NEWEST_MTIME=0
shopt -s nullglob
for f in "$BACKUP_DIR"/leadjin-*.db; do
  [ -f "$f" ] || continue
  [ -L "$f" ] && continue
  is_backup_name "$(basename "$f")" || continue
  m=$(stat -c %Y "$f")
  if [ "$m" -gt "$NEWEST_MTIME" ]; then NEWEST_MTIME=$m; NEWEST="$f"; fi
done

if [ -z "$NEWEST" ]; then
  echo "FAIL no_backup_found dir=$BACKUP_DIR pattern=leadjin-YYYYMMDDTHHMMSS.db"
  exit 1
fi

NOW=$(date +%s)
AGE=$((NOW - NEWEST_MTIME))
BYTES=$(stat -c %s "$NEWEST")
SHA=$(sha256sum "$NEWEST" | cut -d' ' -f1)

INTEGRITY=$(sqlite3 "file:$NEWEST?mode=ro" "PRAGMA integrity_check;" 2>/dev/null)
INT_RC=$?
[ "$INT_RC" -ne 0 ] && INTEGRITY="error_rc=$INT_RC"

COUNTS=""
for t in $CORE_TABLES; do
  exists=$(sqlite3 "file:$NEWEST?mode=ro" "select count(*) from sqlite_master where type='table' and name='$t';" 2>/dev/null || echo 0)
  if [ "$exists" = "1" ]; then
    c=$(sqlite3 "file:$NEWEST?mode=ro" "select count(*) from \"$t\";" 2>/dev/null || echo 0)
  else
    c=0
  fi
  case "$c" in (*[!0-9]*|'') c=0;; esac
  COUNTS="$COUNTS $t=$c"
done
COUNTS="${COUNTS# }"

echo "newest_backup=$NEWEST age_seconds=$AGE age_hours=$((AGE / 3600)) max_age_hours=$MAX_AGE_HOURS bytes=$BYTES sha256=$SHA integrity=$INTEGRITY $COUNTS"

if [ "$INTEGRITY" != "ok" ]; then
  echo "FAIL integrity_check_failed file=$(basename "$NEWEST") integrity=$INTEGRITY"
  exit 3
fi
if [ "$AGE" -gt $((MAX_AGE_HOURS * 3600)) ]; then
  echo "FAIL stale_backup file=$(basename "$NEWEST") age_seconds=$AGE max_age_seconds=$((MAX_AGE_HOURS * 3600))"
  exit 2
fi
echo "OK fresh_backup age_seconds=$AGE integrity=ok $COUNTS"
exit 0

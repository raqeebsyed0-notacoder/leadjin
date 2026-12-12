#!/bin/bash
# LeadJin self-verifying backup wrapper (L10.5).
#
# Every run: takes the copy with `sqlite3 .backup` (never a plain cp of the
# live DB / WAL), runs PRAGMA integrity_check on the result, records byte
# size and sha256, counts the core tables (users, leads, sessions), and
# writes exactly one verdict line to the run log.
#
# Loud failure — the three silent-failure classes, each named in the log
# and each with its own non-zero exit code; the rejected copy is removed
# so it can never be mistaken for (or retained as) a good backup:
#   exit 1  FAIL integrity_check_failed  copy fails PRAGMA integrity_check
#   exit 2  FAIL size_delta_exceeded     size moved >threshold vs previous OK
#   exit 3  FAIL core_rows_zero          a core count dropped to 0 where the
#                                        previous OK run (or the source) had rows
#   exit 4  FAIL <other>                  source missing, .backup failed, usage
#
# Retention: keep the newest KEEP backups (default 72 = 72 hourly runs,
# ~3 days). Prune deletes only regular files whose names match the strict
# backup pattern leadjin-YYYYMMDDTHHMMSS[-N].db inside DEST_DIR, oldest
# first, and never the source DB itself. No wildcard rm, no directories.
#
# Environment overrides (fixtures / operator use; defaults are production):
#   LEADJIN_BACKUP_SRC          source DB   (default: live DATABASE_PATH DB)
#   LEADJIN_BACKUP_DIR          dest dir    (default: work/leadjin/backups)
#   LEADJIN_BACKUP_LOG          run log     (default: $DEST_DIR/backup.log)
#   LEADJIN_BACKUP_KEEP         retained N  (default: 72)
#   LEADJIN_BACKUP_SIZE_DELTA_PCT  size-delta threshold % (default: 50)
#   LEADJIN_BACKUP_MIRROR_DIR   if set, also .backup the verified copy there
#   LEADJIN_BACKUP_KEEP_MIRROR  mirror retention N (default: 14)
#
# Usage:
#   backup-wrapper.sh            one verified backup + prune + one log line
#   backup-wrapper.sh --prune-only   prune only (still prints removed count)
set -uo pipefail

SRC="${LEADJIN_BACKUP_SRC:-/home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db}"
DEST_DIR="${LEADJIN_BACKUP_DIR:-/home/euphoria/euphoria-v2/work/leadjin/backups}"
LOG="${LEADJIN_BACKUP_LOG:-$DEST_DIR/backup.log}"
KEEP="${LEADJIN_BACKUP_KEEP:-72}"
SIZE_DELTA_PCT="${LEADJIN_BACKUP_SIZE_DELTA_PCT:-50}"
MIRROR_DIR="${LEADJIN_BACKUP_MIRROR_DIR:-}"
KEEP_MIRROR="${LEADJIN_BACKUP_KEEP_MIRROR:-14}"
CORE_TABLES="users leads sessions"

case "$KEEP" in (*[!0-9]*|'') echo "FAIL bad-keep KEEP=$KEEP" >&2; exit 4;; esac
case "$SIZE_DELTA_PCT" in (*[!0-9]*|'') echo "FAIL bad-size-delta-pct SIZE_DELTA_PCT=$SIZE_DELTA_PCT" >&2; exit 4;; esac
if [ -z "$DEST_DIR" ] || [ "$DEST_DIR" = "/" ]; then
  echo "FAIL bad-dest-dir DEST_DIR=$DEST_DIR" >&2; exit 4
fi

# Strict backup-name pattern. Shared shape with backup-freshness.sh.
is_backup_name() {
  case "$1" in *[!A-Za-z0-9._-]*|*/*) return 1;; esac
  [[ "$1" =~ ^leadjin-[0-9]{8}T[0-9]{6}(-[0-9]+)?\.db$ ]]
}

count_core() { # $1=db -> prints "users=N leads=N sessions=N"
  local db="$1" t c out="" exists
  for t in $CORE_TABLES; do
    exists=$(sqlite3 "file:$db?mode=ro" "select count(*) from sqlite_master where type='table' and name='$t';" 2>/dev/null || echo 0)
    if [ "$exists" = "1" ]; then
      c=$(sqlite3 "file:$db?mode=ro" "select count(*) from \"$t\";" 2>/dev/null || echo 0)
    else
      c=0
    fi
    case "$c" in (*[!0-9]*|'') c=0;; esac
    out="$out $t=$c"
  done
  echo "${out# }"
}

get_count() { # $1="users=3 leads=1" $2=users -> 3
  local pair
  for pair in $1; do case "$pair" in "$2="*) echo "${pair#*=}"; return 0;; esac; done
  echo 0
}

# Previous OK verdict values from the run log (last OK line), or empty.
prev_field() { # $1=field name -> value from last OK line in $LOG
  [ -f "$LOG" ] || return 0
  grep -E ' OK ' "$LOG" 2>/dev/null | tail -n 1 | tr ' ' '\n' | sed -n "s/^$1=//p" | head -n 1
}

prune_dir() { # $1=dir $2=keep -> prints "removed=N kept=K", deletes only pattern regular files past newest K
  local dir="$1" keep="$2" f base mtime
  mkdir -p "$dir"
  local -a entries=()
  for f in "$dir"/leadjin-*.db; do
    [ -f "$f" ] || continue          # files only; glob never expands if none
    [ -L "$f" ] && continue          # no symlinks
    base=$(basename "$f")
    is_backup_name "$base" || continue
    # Never delete the live/source DB, even if it somehow matched the pattern.
    if [ -e "$SRC" ] && [ "$f" -ef "$SRC" ]; then continue; fi
    mtime=$(stat -c %Y "$f")
    entries+=("$mtime $f")
  done
  local total=${#entries[@]} removed=0 kept=0
  if [ "$total" -eq 0 ]; then echo "removed=0 kept=0"; return 0; fi
  # Newest first by mtime; keep the first KEEP, delete the rest by exact path.
  local line path idx=0
  while IFS= read -r line; do
    path="${line#* }"
    idx=$((idx + 1))
    if [ "$idx" -gt "$keep" ]; then
      rm -f -- "$path"
      removed=$((removed + 1))
    else
      kept=$((kept + 1))
    fi
  done < <(printf '%s\n' "${entries[@]}" | sort -rn | head -n "$total")
  echo "removed=$removed kept=$kept"
}

log_line() { # $1=line -> append to $LOG and echo to stdout+stderr copy
  mkdir -p "$(dirname "$LOG")"
  echo "$1" | tee -a "$LOG"
}

fail() { # $1=exit-code $2=reason-token $3=extra-fields ; removes $BADFILE if set
  local code="$1" reason="$2" extra="${3:-}"
  local bf=""
  if [ -n "${BADFILE:-}" ] && [ -f "${BADFILE:-}" ]; then
    local bsz bsha
    bsz=$(stat -c %s "$BADFILE" 2>/dev/null || echo 0)
    bsha=$(sha256sum "$BADFILE" 2>/dev/null | cut -d' ' -f1)
    bf=" rejected_file=$(basename "$BADFILE") rejected_bytes=$bsz rejected_sha256=$bsha"
    rm -f -- "$BADFILE"
  fi
  log_line "$(date -Iseconds) FAIL $reason$bf $extra" >&2
  exit "$code"
}

if [ "${1:-}" = "--prune-only" ]; then
  mkdir -p "$DEST_DIR"
  echo "PRUNE dir=$DEST_DIR keep=$KEEP $(prune_dir "$DEST_DIR" "$KEEP")"
  if [ -n "$MIRROR_DIR" ]; then
    echo "PRUNE dir=$MIRROR_DIR keep=$KEEP_MIRROR $(prune_dir "$MIRROR_DIR" "$KEEP_MIRROR")"
  fi
  exit 0
fi
if [ $# -gt 0 ]; then echo "usage: $0 [--prune-only]" >&2; exit 4; fi

mkdir -p "$DEST_DIR"
chmod 700 "$DEST_DIR" 2>/dev/null || true
if [ ! -f "$SRC" ]; then
  BADFILE=""
  fail 4 "source_missing" "src=$SRC"
fi

PREV_BYTES=$(prev_field bytes);        case "$PREV_BYTES" in (*[!0-9]*|'') PREV_BYTES="";; esac
PREV_COUNTS="users=$(prev_field users) leads=$(prev_field leads) sessions=$(prev_field sessions)"
for _v in "$PREV_COUNTS"; do :; done

STAMP=$(date +%Y%m%dT%H%M%S)
NAME="leadjin-$STAMP.db"
n=0
while [ -e "$DEST_DIR/$NAME" ]; do n=$((n + 1)); NAME="leadjin-$STAMP-$n.db"; done
DEST="$DEST_DIR/$NAME"
BADFILE="$DEST"

# 1. Online consistent copy. Never a plain cp of the live DB/WAL.
if ! sqlite3 "$SRC" ".timeout 20000" ".backup '$DEST'" 2>/tmp/leadjin-backup-wrapper.err; then
  fail 4 "backup_command_failed" "file=$NAME err=$(head -c 200 /tmp/leadjin-backup-wrapper.err | tr ' \n' '__')"
fi
chmod 600 "$DEST" 2>/dev/null || true

# 2. Integrity of the copy (stdout and exit status both must say ok).
INTEGRITY=$(sqlite3 "file:$DEST?mode=ro" "PRAGMA integrity_check;" 2>&1)
INT_RC=$?
if [ "$INT_RC" -ne 0 ] || [ "$INTEGRITY" != "ok" ]; then
  BADFILE="$DEST"
  fail 1 "integrity_check_failed" "file=$NAME integrity=$(echo "$INTEGRITY" | head -c 120 | tr ' \n' '__') rc=$INT_RC"
fi

BYTES=$(stat -c %s "$DEST")
SHA=$(sha256sum "$DEST" | cut -d' ' -f1)
COUNTS=$(count_core "$DEST")
SRC_COUNTS=$(count_core "$SRC")

# 3a. Size-delta vs previous OK run (silent truncation / stub-copy class).
if [ -n "$PREV_BYTES" ] && [ "$PREV_BYTES" -gt 0 ]; then
  DELTA_PCT=$(( (BYTES - PREV_BYTES) * 100 / PREV_BYTES ))
  [ "$DELTA_PCT" -lt 0 ] && DELTA_PCT=$(( -DELTA_PCT ))
  if [ "$DELTA_PCT" -gt "$SIZE_DELTA_PCT" ]; then
    BADFILE="$DEST"
    fail 2 "size_delta_exceeded" "file=$NAME bytes=$BYTES prev_bytes=$PREV_BYTES delta_pct=$DELTA_PCT threshold_pct=$SIZE_DELTA_PCT sha256=$SHA counts=$COUNTS"
  fi
fi

# 3b. Core counts dropping to zero where rows previously existed
#     (previous OK run, or the source itself). Silent-empty class.
for t in $CORE_TABLES; do
  now_c=$(get_count "$COUNTS" "$t")
  prev_c=$(get_count "$PREV_COUNTS" "$t"); case "$prev_c" in (*[!0-9]*|'') prev_c=0;; esac
  src_c=$(get_count "$SRC_COUNTS" "$t")
  if [ "$now_c" -eq 0 ] && { [ "$prev_c" -gt 0 ] || [ "$src_c" -gt 0 ]; }; then
    BADFILE="$DEST"
    fail 3 "core_rows_zero" "file=$NAME table=$t now=0 prev=$prev_c src=$src_c bytes=$BYTES sha256=$SHA counts=$COUNTS prev_counts=$PREV_COUNTS src_counts=$SRC_COUNTS"
  fi
done

BADFILE=""
# Optional mirror: a fresh .backup of the verified copy (still not a cp).
if [ -n "$MIRROR_DIR" ]; then
  mkdir -p "$MIRROR_DIR"; chmod 700 "$MIRROR_DIR" 2>/dev/null || true
  sqlite3 "$DEST" ".backup '$MIRROR_DIR/$NAME'" && chmod 600 "$MIRROR_DIR/$NAME" 2>/dev/null || true
fi

PRUNE_RESULT=$(prune_dir "$DEST_DIR" "$KEEP")
MIRROR_RESULT=""
if [ -n "$MIRROR_DIR" ]; then MIRROR_RESULT=" mirror_$(prune_dir "$MIRROR_DIR" "$KEEP_MIRROR")"; fi

log_line "$(date -Iseconds) OK file=$NAME bytes=$BYTES sha256=$SHA integrity=ok $COUNTS prev_bytes=${PREV_BYTES:-none} prune=$PRUNE_RESULT$MIRROR_RESULT"
exit 0

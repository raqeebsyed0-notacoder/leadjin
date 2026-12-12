#!/usr/bin/env bash
#
# backup/restore-drill.sh — LeadJin restore drill (lane L14.3)
#
# Restores the newest verified LeadJin SQLite backup into a throwaway temporary
# directory, checks that the restored copy is intact, has the same table/row
# counts as the backup, and clears the documented floor. Appends one receipt
# line to docs/transformation/evidence/L14.3/drill-receipts.jsonl.
#
# Safety:
#   * Never writes to the live database. The restore destination is a fresh
#     mktemp -d directory (or an explicitly passed --backup source only).
#   * Refuses to run when the selected backup is the live database, when the
#     restore destination would be the live database, or when the temporary
#     directory would be inside the live application directory.
#   * Never starts, stops, or restarts the live service and never touches
#     port 3001.
#
# Exit codes:
#   0  PASS (receipt appended)
#   1  FAIL (receipt appended with reasons)
#   2  REFUSED / usage error (receipt appended with the refusal reason)
#
# Dependencies: bash, sqlite3, sha256sum, stat, jq.
#
set -euo pipefail

for dep in bash sqlite3 sha256sum stat jq; do
  command -v "$dep" >/dev/null 2>&1 || { echo "missing dependency: $dep" >&2; exit 2; }
done

SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_PATH")"
if REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null)"; then
  :
else
  REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
fi

LIVE_DB="${LIVE_DB:-/home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db}"
BACKUP_DIR="${BACKUP_DIR:-}"
RECEIPT="${RECEIPT:-$REPO_ROOT/docs/transformation/evidence/L14.3/drill-receipts.jsonl}"

# Documented floor. The absolute floor rejects empty/quarantine/4 KiB files.
# The relative floor is the backup unit's floor: the restored copy must keep
# every non-sqlite table and at least 90% of the source rows.
MIN_TABLES_ALL="${MIN_TABLES_ALL:-10}"
MIN_TABLES_APP="${MIN_TABLES_APP:-10}"
MIN_ROWS_ALL="${MIN_ROWS_ALL:-100}"
ROW_RATIO_NUM="${ROW_RATIO_NUM:-9}"
ROW_RATIO_DEN="${ROW_RATIO_DEN:-10}"

KEEP_RESTORED="${KEEP_RESTORED:-0}"
BACKUP_FILE="${BACKUP:-}"
LIST_ONLY=0

usage() {
  cat <<'EOF'
Usage: backup/restore-drill.sh [options]

Restores the newest LeadJin SQLite backup into a throwaway temporary directory
and writes a PASS/FAIL receipt line.

Options:
  --backup FILE          Drill this backup instead of the newest one.
  --backup-dir DIR       Read backups from DIR (default: sibling ../backups
                        when it exists, otherwise <repo>/backups).
  --receipt FILE         Receipt JSONL path
                        (default: docs/transformation/evidence/L14.3/drill-receipts.jsonl).
  --keep-restored        Keep the temporary restored database instead of
                        deleting it (default: delete; the directory is throwaway).
  --list                 List candidate backups with counts/integrity/log status.
  -h, --help             Show this help.

Environment overrides:
  LIVE_DB                Live database path (default: the LeadJin runtime DB).
  MIN_TABLES_ALL         Minimum table objects including sqlite_ (default 10).
  MIN_TABLES_APP         Minimum non-sqlite tables (default 10).
  MIN_ROWS_ALL           Minimum total rows including sqlite_sequence (default 100).
  ROW_RATIO_NUM/DEN      Relative row floor (default 9/10).

The script never writes to LIVE_DB and never starts/stops/restarts a service.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --backup)       BACKUP_FILE="${2:?--backup requires a file}"; shift 2 ;;
    --backup=*)     BACKUP_FILE="${1#*=}"; shift ;;
    --backup-dir)   BACKUP_DIR="${2:?--backup-dir requires a directory}"; shift 2 ;;
    --backup-dir=*) BACKUP_DIR="${1#*=}"; shift ;;
    --receipt)      RECEIPT="${2:?--receipt requires a file}"; shift 2 ;;
    --receipt=*)    RECEIPT="${1#*=}"; shift ;;
    --keep-restored) KEEP_RESTORED=1; shift ;;
    --list)         LIST_ONLY=1; shift ;;
    -h|--help)      usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -z "$BACKUP_DIR" ]; then
  SIBLING_BACKUPS="$(cd "$REPO_ROOT/.." && pwd)/backups"
  if [ -d "$SIBLING_BACKUPS" ]; then
    BACKUP_DIR="$SIBLING_BACKUPS"
  else
    BACKUP_DIR="$REPO_ROOT/backups"
  fi
fi

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
LIVE_REAL="$(readlink -f "$LIVE_DB" 2>/dev/null || printf '%s' "$LIVE_DB")"
LIVE_DIR="$(dirname "$LIVE_REAL")"

WORK_DIR=""
RESTORED_PATH=""
RESTORED_KEPT=0
RESULT="FAIL"
FAIL_REASONS=()
WARNINGS=()

BACKUP_PATH=""
BACKUP_NAME=""
BACKUP_BYTES=0
BACKUP_SHA256=""
SOURCE_INTEGRITY="not-run"
SOURCE_TABLES_ALL=0
SOURCE_TABLES_APP=0
SOURCE_ROWS_ALL=0
SOURCE_ROWS_APP=0
SOURCE_LEADS=0
SOURCE_USERS=0
SOURCE_MIN_ROWS_ALL=0

RESTORED_INTEGRITY="not-run"
RESTORED_TABLES_ALL=0
RESTORED_TABLES_APP=0
RESTORED_ROWS_ALL=0
RESTORED_ROWS_APP=0
RESTORED_LEADS=0
RESTORED_USERS=0

INTEGRITY_OK=false
COUNTS_MATCH=false
FLOOR_OK=false
LOG_MATCH="missing"
LOG_LINE=""
LOG_JSON='null'

# ---------- receipt ----------

emit_receipt() {
  local checks_json floor_json reasons_json warnings_json json
  checks_json="$(jq -n \
    --argjson integrity "$INTEGRITY_OK" \
    --argjson counts "$COUNTS_MATCH" \
    --argjson floor "$FLOOR_OK" \
    --arg log "$LOG_MATCH" \
    '{
      integrity_ok: $integrity,
      counts_match_backup: $counts,
      floor_ok: $floor,
      log_match: (if $log == "missing" then "missing" else ($log == "true") end)
    }')"
  floor_json="$(jq -n \
    --argjson min_tables_all "$MIN_TABLES_ALL" \
    --argjson min_tables_app "$MIN_TABLES_APP" \
    --argjson min_rows_all "$MIN_ROWS_ALL" \
    --argjson ratio_num "$ROW_RATIO_NUM" \
    --argjson ratio_den "$ROW_RATIO_DEN" \
    --argjson source_tables_app "$SOURCE_TABLES_APP" \
    --argjson source_rows_all "$SOURCE_ROWS_ALL" \
    --argjson restored_tables_app "$RESTORED_TABLES_APP" \
    --argjson restored_rows_all "$RESTORED_ROWS_ALL" \
    '{
      min_tables_all: $min_tables_all,
      min_tables_app: $min_tables_app,
      min_rows_all: $min_rows_all,
      row_ratio: "\($ratio_num)/\($ratio_den)",
      source_tables_app: $source_tables_app,
      source_rows_all: $source_rows_all,
      restored_tables_app: $restored_tables_app,
      restored_rows_all: $restored_rows_all
    }')"
  if [ "${#FAIL_REASONS[@]}" -gt 0 ]; then
    reasons_json="$(printf '%s\n' "${FAIL_REASONS[@]}" | jq -R . | jq -s .)"
  else
    reasons_json='[]'
  fi
  if [ "${#WARNINGS[@]}" -gt 0 ]; then
    warnings_json="$(printf '%s\n' "${WARNINGS[@]}" | jq -R . | jq -s .)"
  else
    warnings_json='[]'
  fi

  json="$(jq -c -n \
    --arg ts "$NOW" \
    --arg lane "L14.3" \
    --arg result "$RESULT" \
    --arg backup_path "$BACKUP_PATH" \
    --arg backup_name "$BACKUP_NAME" \
    --argjson backup_bytes "$BACKUP_BYTES" \
    --arg backup_sha256 "$BACKUP_SHA256" \
    --argjson source_tables_all "$SOURCE_TABLES_ALL" \
    --argjson source_tables_app "$SOURCE_TABLES_APP" \
    --argjson source_rows_all "$SOURCE_ROWS_ALL" \
    --argjson source_rows_app "$SOURCE_ROWS_APP" \
    --argjson source_leads "$SOURCE_LEADS" \
    --argjson source_users "$SOURCE_USERS" \
    --arg restored_path "$RESTORED_PATH" \
    --argjson restored_kept "$RESTORED_KEPT" \
    --arg restored_integrity "$RESTORED_INTEGRITY" \
    --argjson restored_tables_all "$RESTORED_TABLES_ALL" \
    --argjson restored_tables_app "$RESTORED_TABLES_APP" \
    --argjson restored_rows_all "$RESTORED_ROWS_ALL" \
    --argjson restored_rows_app "$RESTORED_ROWS_APP" \
    --argjson restored_leads "$RESTORED_LEADS" \
    --argjson restored_users "$RESTORED_USERS" \
    --argjson checks "$checks_json" \
    --argjson floor "$floor_json" \
    --argjson log "$LOG_JSON" \
    --argjson fail_reasons "$reasons_json" \
    --argjson warnings "$warnings_json" \
    '{
      ts: $ts,
      lane: $lane,
      result: $result,
      backup: {
        path: $backup_path,
        name: $backup_name,
        bytes: $backup_bytes,
        sha256: $backup_sha256
      },
      source_counts: {
        tables_all: $source_tables_all,
        tables_app: $source_tables_app,
        rows_all: $source_rows_all,
        rows_app: $source_rows_app,
        leads: $source_leads,
        users: $source_users
      },
      restored: {
        path: $restored_path,
        kept: $restored_kept,
        integrity_check: $restored_integrity,
        tables_all: $restored_tables_all,
        tables_app: $restored_tables_app,
        rows_all: $restored_rows_all,
        rows_app: $restored_rows_app,
        leads: $restored_leads,
        users: $restored_users
      },
      floor: $floor,
      checks: $checks,
      log: $log,
      fail_reasons: $fail_reasons,
      warnings: $warnings
    }')"

  mkdir -p "$(dirname "$RECEIPT")"
  printf '%s\n' "$json" >> "$RECEIPT"
  printf '%s\n' "$json"
}

finish() {
  local code="$1"
  emit_receipt
  exit "$code"
}

fail() {
  RESULT="FAIL"
  FAIL_REASONS+=("$1")
  finish 1
}

refuse() {
  RESULT="FAIL"
  FAIL_REASONS+=("$1")
  finish 2
}

cleanup() {
  if [ -n "$WORK_DIR" ] && [ "$KEEP_RESTORED" != "1" ]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

# ---------- helpers ----------

probe_counts() {
  local db="$1" t c tables_all tables_app total_all total_app leads users
  tables_all="$(sqlite3 "$db" "select count(*) from sqlite_master where type='table';" 2>/dev/null || echo 0)"
  tables_app="$(sqlite3 "$db" "select count(*) from sqlite_master where type='table' and name not like 'sqlite_%';" 2>/dev/null || echo 0)"
  total_all=0
  total_app=0
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    c="$(sqlite3 "$db" "select count(*) from \"$t\";" 2>/dev/null || echo 0)"
    total_all=$((total_all + c))
    case "$t" in
      sqlite_*) ;;
      *) total_app=$((total_app + c)) ;;
    esac
  done < <(sqlite3 "$db" "select name from sqlite_master where type='table';" 2>/dev/null || true)
  leads="$(sqlite3 "$db" "select count(*) from leads;" 2>/dev/null || echo 0)"
  users="$(sqlite3 "$db" "select count(*) from users;" 2>/dev/null || echo 0)"
  printf '%s %s %s %s %s %s\n' "$tables_all" "$tables_app" "$total_all" "$total_app" "$leads" "$users"
}

log_field() {
  printf '%s\n' "$LOG_LINE" | grep -o "[[:space:]]$1=[^[:space:]]*" | head -1 | cut -d= -f2-
}

# ---------- --list ----------

if [ "$LIST_ONLY" = "1" ]; then
  if [ ! -d "$BACKUP_DIR" ]; then
    echo "backup directory not found: $BACKUP_DIR" >&2
    exit 1
  fi
  printf 'BACKUP_DIR=%s\nLIVE_DB=%s\n' "$BACKUP_DIR" "$LIVE_DB"
  find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.db' \
    ! -name '*rejected*' ! -name '*damaged*' ! -name '*corrupt*' \
    -printf '%T@\t%p\n' | sort -nr | cut -f2- |
  while IFS= read -r candidate; do
    candidate_real="$(readlink -f "$candidate" 2>/dev/null || printf '%s' "$candidate")"
    [ "$candidate_real" = "$LIVE_REAL" ] && continue
    [ -r "$candidate" ] || continue
    integrity="$(sqlite3 "$candidate" "PRAGMA integrity_check;" 2>/dev/null || echo error)"
    read -r ta tp ra rl lu us < <(probe_counts "$candidate")
    log_line_for_candidate=""
    if [ -f "$BACKUP_DIR/backup.log" ]; then
      log_line_for_candidate="$(grep -F "file=$(basename "$candidate") " "$BACKUP_DIR/backup.log" | grep -F ' OK ' | tail -n 1 || true)"
    fi
    log_note="no-log"
    if [ -n "$log_line_for_candidate" ]; then
      log_note="log-ok"
    fi
    printf '%s\t%s\t%s\ttables=%s/%s\trows=%s/%s\tleads=%s\tusers=%s\tintegrity=%s\t%s\n' \
      "$candidate" "$(stat -c %s "$candidate")" \
      "$(sha256sum "$candidate" | cut -d' ' -f1)" \
      "$ta" "$tp" "$ra" "$rl" "$lu" "$us" "$integrity" "$log_note"
  done
  exit 0
fi

# ---------- select the backup ----------

if [ -n "$BACKUP_FILE" ]; then
  [ -f "$BACKUP_FILE" ] || fail "backup-not-found: $BACKUP_FILE"
  BACKUP_PATH="$BACKUP_FILE"
else
  if [ ! -d "$BACKUP_DIR" ]; then
    fail "backup-dir-not-found: $BACKUP_DIR"
  fi
  BACKUP_PATH="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name '*.db' \
    ! -name '*rejected*' ! -name '*damaged*' ! -name '*corrupt*' \
    -printf '%T@\t%p\n' | sort -nr | cut -f2- |
  while IFS= read -r candidate; do
    candidate_real="$(readlink -f "$candidate" 2>/dev/null || printf '%s' "$candidate")"
    [ "$candidate_real" = "$LIVE_REAL" ] && continue
    printf '%s\n' "$candidate"
    break
  done)"
  if [ -z "$BACKUP_PATH" ]; then
    fail "no-backup-found (newest candidate is the live DB or the directory is empty)"
  fi
fi

BACKUP_NAME="$(basename "$BACKUP_PATH")"
BACKUP_REAL="$(readlink -f "$BACKUP_PATH" 2>/dev/null || printf '%s' "$BACKUP_PATH")"

# Refuse to run against the live database path.
if [ "$BACKUP_REAL" = "$LIVE_REAL" ]; then
  refuse "backup-is-live-db: $BACKUP_PATH"
fi
if [ ! -f "$BACKUP_PATH" ] || [ ! -r "$BACKUP_PATH" ]; then
  fail "backup-unreadable: $BACKUP_PATH"
fi
if [ "$(stat -c %s "$BACKUP_PATH")" -lt 1 ]; then
  fail "backup-empty: $BACKUP_PATH"
fi
BACKUP_BYTES="$(stat -c %s "$BACKUP_PATH")"
BACKUP_SHA256="$(sha256sum "$BACKUP_PATH" | cut -d' ' -f1)"

# Preflight the backup itself before spending time on a restore.
SOURCE_INTEGRITY="$(sqlite3 "$BACKUP_PATH" "PRAGMA integrity_check;" 2>/dev/null || echo error)"
if [ "$SOURCE_INTEGRITY" != "ok" ]; then
  fail "source-integrity-fail: $SOURCE_INTEGRITY ($BACKUP_PATH)"
fi
read -r SOURCE_TABLES_ALL SOURCE_TABLES_APP SOURCE_ROWS_ALL SOURCE_ROWS_APP SOURCE_LEADS SOURCE_USERS \
  < <(probe_counts "$BACKUP_PATH")
SOURCE_MIN_ROWS_ALL=$(( SOURCE_ROWS_ALL * ROW_RATIO_NUM / ROW_RATIO_DEN ))

if [ "$SOURCE_TABLES_ALL" -lt "$MIN_TABLES_ALL" ] ||
   [ "$SOURCE_TABLES_APP" -lt "$MIN_TABLES_APP" ] ||
   [ "$SOURCE_ROWS_ALL" -lt "$MIN_ROWS_ALL" ]; then
  fail "source-below-floor: tables_all=$SOURCE_TABLES_ALL tables_app=$SOURCE_TABLES_APP rows_all=$SOURCE_ROWS_ALL"
fi

# Corroborate against the backup log when an OK line exists.
LOG_LINE=""
if [ -f "$BACKUP_DIR/backup.log" ]; then
  LOG_LINE="$(grep -F "file=$BACKUP_NAME " "$BACKUP_DIR/backup.log" | grep -F ' OK ' | tail -n 1 || true)"
fi
if [ -n "$LOG_LINE" ]; then
  log_sha="$(log_field sha256)"
  log_bytes="$(log_field bytes)"
  log_tables="$(log_field tables)"
  log_rows="$(log_field rows)"
  if [ "$log_sha" = "$BACKUP_SHA256" ] &&
     [ "$log_bytes" = "$BACKUP_BYTES" ] &&
     [ "$log_tables" = "$SOURCE_TABLES_ALL" ] &&
     [ "$log_rows" = "$SOURCE_ROWS_ALL" ]; then
    LOG_MATCH="true"
  else
    LOG_MATCH="false"
    FAIL_REASONS+=("log-mismatch: log sha=${log_sha:-none} bytes=${log_bytes:-none} tables=${log_tables:-none} rows=${log_rows:-none}; file sha=$BACKUP_SHA256 bytes=$BACKUP_BYTES tables=$SOURCE_TABLES_ALL rows=$SOURCE_ROWS_ALL")
  fi
  LOG_JSON="$(jq -n \
    --arg line "$LOG_LINE" \
    --argjson tables "${log_tables:-0}" \
    --argjson rows "${log_rows:-0}" \
    --arg sha "${log_sha:-}" \
    --argjson bytes "${log_bytes:-0}" \
    --argjson match "$LOG_MATCH" \
    '{line: $line, tables: $tables, rows: $rows, sha256: $sha, bytes: $bytes, match: $match}')"
else
  LOG_MATCH="missing"
  WARNINGS+=("no backup.log OK line for $BACKUP_NAME; log correlation skipped")
  LOG_JSON='null'
fi

# ---------- restore into a throwaway directory ----------

# Refuse before creating anything when the temporary directory would land in
# the live application directory.
TMP_PARENT="$(readlink -f "${TMPDIR:-/tmp}" 2>/dev/null || printf '%s' "${TMPDIR:-/tmp}")"
case "$TMP_PARENT" in
  "$LIVE_DIR"|"$LIVE_DIR"/*) refuse "tmpdir-inside-live-app: $TMP_PARENT" ;;
esac

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/leadjin-restore.XXXXXX")"
RESTORED_PATH="$WORK_DIR/leadjin_restored.db"

# Refuse to write into the live application directory or onto the live DB.
case "$WORK_DIR" in
  "$LIVE_DIR"|"$LIVE_DIR"/*) refuse "temp-dir-inside-live-app: $WORK_DIR" ;;
esac
if [ "$(readlink -f "$RESTORED_PATH" 2>/dev/null || printf '%s' "$RESTORED_PATH")" = "$LIVE_REAL" ]; then
  refuse "restore-dest-is-live-db: $RESTORED_PATH"
fi
if [ -e "$RESTORED_PATH" ]; then
  refuse "restore-dest-exists: $RESTORED_PATH"
fi

if ! sqlite3 "$BACKUP_PATH" ".backup '$RESTORED_PATH'"; then
  fail "restore-command-failed: sqlite3 .backup $BACKUP_PATH -> $RESTORED_PATH"
fi
RESTORED_INTEGRITY="$(sqlite3 "$RESTORED_PATH" "PRAGMA integrity_check;" 2>/dev/null || echo error)"
read -r RESTORED_TABLES_ALL RESTORED_TABLES_APP RESTORED_ROWS_ALL RESTORED_ROWS_APP RESTORED_LEADS RESTORED_USERS \
  < <(probe_counts "$RESTORED_PATH")

INTEGRITY_OK=false
[ "$RESTORED_INTEGRITY" = "ok" ] && INTEGRITY_OK=true

COUNTS_MATCH=false
if [ "$RESTORED_TABLES_ALL" = "$SOURCE_TABLES_ALL" ] &&
   [ "$RESTORED_TABLES_APP" = "$SOURCE_TABLES_APP" ] &&
   [ "$RESTORED_ROWS_ALL" = "$SOURCE_ROWS_ALL" ] &&
   [ "$RESTORED_ROWS_APP" = "$SOURCE_ROWS_APP" ] &&
   [ "$RESTORED_LEADS" = "$SOURCE_LEADS" ] &&
   [ "$RESTORED_USERS" = "$SOURCE_USERS" ]; then
  COUNTS_MATCH=true
fi

FLOOR_OK=false
if [ "$RESTORED_TABLES_ALL" -ge "$MIN_TABLES_ALL" ] &&
   [ "$RESTORED_TABLES_APP" -ge "$MIN_TABLES_APP" ] &&
   [ "$RESTORED_ROWS_ALL" -ge "$MIN_ROWS_ALL" ] &&
   [ "$RESTORED_TABLES_APP" -ge "$SOURCE_TABLES_APP" ] &&
   [ "$RESTORED_ROWS_ALL" -ge "$SOURCE_MIN_ROWS_ALL" ]; then
  FLOOR_OK=true
fi

if [ "$INTEGRITY_OK" != "true" ]; then
  FAIL_REASONS+=("restored-integrity-fail: $RESTORED_INTEGRITY")
fi
if [ "$COUNTS_MATCH" != "true" ]; then
  FAIL_REASONS+=("counts-do-not-match-backup: source tables_all/app=$SOURCE_TABLES_ALL/$SOURCE_TABLES_APP rows_all/app=$SOURCE_ROWS_ALL/$SOURCE_ROWS_APP leads/users=$SOURCE_LEADS/$SOURCE_USERS; restored tables_all/app=$RESTORED_TABLES_ALL/$RESTORED_TABLES_APP rows_all/app=$RESTORED_ROWS_ALL/$RESTORED_ROWS_APP leads/users=$RESTORED_LEADS/$RESTORED_USERS")
fi
if [ "$FLOOR_OK" != "true" ]; then
  FAIL_REASONS+=("below-floor: restored tables_all/app=$RESTORED_TABLES_ALL/$RESTORED_TABLES_APP rows_all=$RESTORED_ROWS_ALL; floor min_tables_all=$MIN_TABLES_ALL min_tables_app=$MIN_TABLES_APP min_rows_all=$MIN_ROWS_ALL relative=${ROW_RATIO_NUM}/${ROW_RATIO_DEN} (source tables_app=$SOURCE_TABLES_APP source_rows_all=$SOURCE_ROWS_ALL)")
fi
if [ "$LOG_MATCH" = "false" ]; then
  # The log mismatch was already added above; keep the result FAIL.
  :
fi

if [ "$INTEGRITY_OK" = "true" ] && [ "$COUNTS_MATCH" = "true" ] &&
   [ "$FLOOR_OK" = "true" ] && [ "$LOG_MATCH" != "false" ]; then
  RESULT="PASS"
else
  RESULT="FAIL"
fi

if [ "$KEEP_RESTORED" = "1" ]; then
  RESTORED_KEPT=1
else
  rm -rf "$WORK_DIR"
  WORK_DIR=""
  RESTORED_KEPT=0
fi

if [ "$RESULT" = "PASS" ]; then
  finish 0
else
  finish 1
fi
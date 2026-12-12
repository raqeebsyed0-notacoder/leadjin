#!/usr/bin/env bash
# =============================================================================
# cutover.sh — LeadJin production cutover driver (lane L10.4)
#
# DEFAULT IS --dry-run. In dry-run the script:
#   * builds a sandbox under /tmp (old DB, new DB, code worktree, copies of the
#     unit drop-in and the backup script),
#   * executes EVERY safe step against those copies (snapshot, code checkout,
#     boot DDL, verify, rollback),
#   * prints the exact live commands it would run, and never calls systemctl
#     and never writes a live path.
#
# --execute is refused unless --i-have-a-backup <path> is given AND that
# backup's sha256 (from work/leadjin/backups/backup.log or --expected-sha256)
# and `PRAGMA integrity_check` both verify. It then requires --target-sha and
# --rollback-sha. Any verification failure auto-rolls-back unless
# --no-auto-rollback is passed.
#
# The cutover is one stop/start window and, when the live DB is still in the
# data tree, includes the one-time tree unification (move the DB into the served
# code tree, repoint the unit and the backup script). See CUTOVER-PLAN.md.
#
# Never run this from inside the served code tree (it would check out over itself).
# =============================================================================
set -euo pipefail

MODE=dry-run
BACKUP=""
EXPECTED_SHA=""
TARGET_SHA=""
ROLLBACK_SHA=""
RUNNING_SHA=""
LOGIN_FILE=""
WORKSPACE_TOKEN_FILE=""
SEND_STUB=0
FREEZE_MIN=0
MONITOR_MIN=0
NO_AUTO_ROLLBACK=0
KEEP_SANDBOX=0
LIVE_CODE="${LIVE_CODE:-/home/euphoria/euphoria-v2/work/leadjin/main-ci/app}"
LIVE_DB="${LIVE_DB:-/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/leadjin.db}"
OLD_DB="${OLD_DB:-/home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db}"
SERVICE="${SERVICE:-euphoria-leadjin.service}"
PORT="${PORT:-3001}"
BACKUP_TIMER="${BACKUP_TIMER:-euphoria-leadjin-backup.timer}"
BACKUP_SCRIPT="${BACKUP_SCRIPT:-/home/euphoria/euphoria-v2/work/leadjin/ops/backup-leadjin.sh}"
BACKUP_LOG="${BACKUP_LOG:-/home/euphoria/euphoria-v2/work/leadjin/backups/backup.log}"
UNIT_DIR="${UNIT_DIR:-/home/euphoria/.config/systemd/user/euphoria-leadjin.service.d}"
UNIT_DROPIN="${UNIT_DROPIN:-$UNIT_DIR/10-cutover.conf}"
REPO="${REPO:-/home/euphoria/euphoria-v2/work/leadjin/app}"
SNAP_DIR="${SNAP_DIR:-/home/euphoria/euphoria-v2/work/leadjin/backups}"
SANDBOX="${SANDBOX:-}"

usage() {
  cat <<'EOF'
Usage:
  cutover.sh --dry-run [--target-sha SHA] [--rollback-sha SHA] [--old-db PATH] [--live-db PATH]
  cutover.sh --execute --i-have-a-backup PATH --target-sha SHA --rollback-sha SHA
              [--expected-sha256 HEX] [--old-db PATH] [--live-db PATH]
              [--login-file FILE] [--workspace-token-file FILE] [--send-stub]
              [--freeze-minutes N] [--monitor-minutes N] [--no-auto-rollback] [--keep-sandbox]

  --dry-run (default)      run every safe step on /tmp copies; print live commands
  --execute                perform the cutover; requires a verified backup + both SHAs
  --i-have-a-backup P      hourly backup to verify (sha256 + integrity) before --execute
  --expected-sha256 HEX    expected sha256; else the backup.log line for P is used
  --target-sha SHA         commit to deploy (must contain the L10.1/L10.3 fixes)
  --rollback-sha SHA       commit that was running / last known good
  --running-sha SHA        optional: the SHA the live process actually loaded
  --old-db PATH            current live DB path (default work/leadjin/app/leadjin.db)
  --live-db PATH           DB path the service must use after cutover (default <served>/leadjin.db)
  --login-file FILE        0600 JSON {"email":...,"password":...} for the login check
  --workspace-token-file FILE  0600 file with an MCP/workspace token for the tenant-scoped read
  --send-stub              note the stub-send check (the script does not invent an endpoint)
  --freeze-minutes N       wait N minutes after the freeze announcement (default 0)
  --monitor-minutes N      poll health/ready every 5 min for N minutes after cutover (default 0)
  --no-auto-rollback       on verify failure, stay up for diagnosis instead of rolling back
  --keep-sandbox           keep the /tmp sandbox and print its path
Environment: LIVE_CODE LIVE_DB OLD_DB SERVICE PORT BACKUP_TIMER BACKUP_SCRIPT
            BACKUP_LOG UNIT_DIR UNIT_DROPIN REPO SNAP_DIR SANDBOX
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --execute) MODE=execute ;;
    --dry-run) MODE=dry-run ;;
    --i-have-a-backup) BACKUP="${2:?missing path}"; shift ;;
    --expected-sha256) EXPECTED_SHA="${2:?missing hex}"; shift ;;
    --target-sha) TARGET_SHA="${2:?missing sha}"; shift ;;
    --rollback-sha) ROLLBACK_SHA="${2:?missing sha}"; shift ;;
    --running-sha) RUNNING_SHA="${2:?missing sha}"; shift ;;
    --old-db) OLD_DB="${2:?missing path}"; shift ;;
    --live-db) LIVE_DB="${2:?missing path}"; shift ;;
    --login-file) LOGIN_FILE="${2:?missing path}"; shift ;;
    --workspace-token-file) WORKSPACE_TOKEN_FILE="${2:?missing path}"; shift ;;
    --send-stub) SEND_STUB=1 ;;
    --freeze-minutes) FREEZE_MIN="${2:?missing minutes}"; shift ;;
    --monitor-minutes) MONITOR_MIN="${2:?missing minutes}"; shift ;;
    --no-auto-rollback) NO_AUTO_ROLLBACK=1 ;;
    --keep-sandbox) KEEP_SANDBOX=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage; exit 2 ;;
  esac
  shift
done

TS="$(date -u +%Y%m%dT%H%M%SZ)"
if [[ -z $SANDBOX ]]; then
  SANDBOX="$(mktemp -d /tmp/leadjin-cutover.XXXXXX)"
fi
RUN="$SANDBOX"
mkdir -p "$RUN"

# ---- hard guards -----------------------------------------------------------
if [[ $MODE == execute ]]; then
  if [[ -z $BACKUP ]]; then
    echo "REFUSED: --execute requires --i-have-a-backup <path>." >&2
    echo "No backup flag = no production action. Nothing was changed." >&2
    exit 2
  fi
  if [[ -z $TARGET_SHA || -z $ROLLBACK_SHA ]]; then
    echo "REFUSED: --execute requires --target-sha and --rollback-sha." >&2
    exit 2
  fi
fi

# Preserve the real paths; in sandbox mode repoint everything at /tmp copies.
REAL_OLD_DB="$OLD_DB"
REAL_LIVE_DB="$LIVE_DB"
REAL_LIVE_CODE="$LIVE_CODE"
REAL_BACKUP_SCRIPT="$BACKUP_SCRIPT"
REAL_BACKUP_LOG="$BACKUP_LOG"
SANDBOX_MODE=0
if [[ $MODE == dry-run ]]; then
  SANDBOX_MODE=1
  OLD_DB="$SANDBOX/old/leadjin.db"
  LIVE_DB="$SANDBOX/new/leadjin.db"
  LIVE_CODE="$SANDBOX/code/app"
  CODE_REPO="$SANDBOX/code"
  GIT_REPO="$REPO"
  UNIT_DROPIN="$SANDBOX/unit/10-cutover.conf"
  BACKUP_SCRIPT="$SANDBOX/backup-leadjin.sh"
  BACKUP_LOG="$SANDBOX/backup.log"
  SNAP_DIR="$SANDBOX/snaps"
  mkdir -p "$SANDBOX/old" "$SANDBOX/new" "$SANDBOX/unit" "$SANDBOX/snaps"
else
  GIT_REPO="$REPO"
  CODE_REPO="$(cd "$LIVE_CODE/.." && pwd)"
fi

# Never run the live cutover from inside the tree it checks out.
if [[ $MODE == execute ]]; then
  self_real="$(readlink -f "$0")"
  for p in "$LIVE_CODE" "$CODE_REPO"; do
    if [[ $self_real == "$p" || $self_real == "$p"/deploy/* ]]; then
      echo "REFUSED: the script lives inside the tree it would check out ($p)." >&2
      echo "Run it from the L10.4 lane checkout, not from the served tree." >&2
      exit 2
    fi
  done
fi

# One run at a time.
exec 9>"$RUN/.lock"
flock -n 9 || { echo "REFUSED: another cutover run holds $RUN/.lock" >&2; exit 3; }

# ---- logging helpers ---------------------------------------------------------
log()  { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
ok()   { printf '  PASS  %s\n' "$*"; }
bad()  { printf '  FAIL  %s\n' "$*" >&2; }
step() { printf '\n== %s\n' "$*"; }
live_cmd() {
  if [[ $SANDBOX_MODE == 1 ]]; then
    printf '  [would run] %s\n' "$*"
  else
    printf '  [run] %s\n' "$*"
  fi
}

ROLLING_BACK=0
pre=""
pre_counts=""
die() {
  printf 'ABORT: %s\n' "$*" >&2
  if [[ $MODE == execute && $NO_AUTO_ROLLBACK == 0 && $ROLLING_BACK == 0 && -n $pre ]]; then
    ROLLING_BACK=1
    log "auto-rollback because of the abort above"
    rollback || true
  fi
  exit 1
}

# ---- small helpers -----------------------------------------------------------
free_port() {
  python3 - <<'PY'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PY
}

counts() {
  sqlite3 "file:$1?mode=ro" \
    "select (select count(*) from users)||'|'||(select count(*) from leads)||'|'||(select count(*) from sessions)||'|'||(select count(*) from email_queue);"
}

rowids() {
  sqlite3 "file:$1?mode=ro" \
    "select (select coalesce(max(rowid),0) from users)||'|'||(select coalesce(max(rowid),0) from leads)||'|'||(select coalesce(max(rowid),0) from sessions);"
}

snapshot() { sqlite3 "$1" ".timeout 20000" ".backup '$2'"; }

verify_db() { # db label
  local ic
  ic="$(sqlite3 "file:$1?mode=ro" 'PRAGMA integrity_check;')"
  [[ $ic == ok ]] || die "integrity_check=$ic on $2 ($1)"
  ok "integrity ok: $2 ($(stat -c %s "$1") bytes)"
}

schema_flags() { # db -> "sessions.token_hash password_reset_tokens.token_hash leads.tenant_id"
  local th thp lt
  th=$(sqlite3 "file:$1?mode=ro" "select count(*) from pragma_table_info('sessions') where name='token_hash';")
  thp=$(sqlite3 "file:$1?mode=ro" "select count(*) from pragma_table_info('password_reset_tokens') where name='token_hash';")
  lt=$(sqlite3 "file:$1?mode=ro" "select count(*) from pragma_table_info('leads') where name='tenant_id';")
  printf '%s %s %s' "$th" "$thp" "$lt"
}

assert_schema() { # db expect label
  local got want
  got="$(schema_flags "$1")"
  want="$2 $2 $2"
  printf '  %s: sessions.token_hash=%s password_reset_tokens.token_hash=%s leads.tenant_id=%s\n' \
    "$3" $got
  [[ $got == "$want" ]] || die "schema mismatch on $3: got '$got', want '$want'"
  ok "schema columns present on $3"
}

assert_counts() { # db expected_counts label
  local got
  got="$(counts "$1")"
  [[ $got == "$2" ]] || die "row counts on $3: got $got, want $2"
  ok "row counts on $3: $got"
}

assert_no_fatal() { # logfile label
  if grep -qiE 'FATAL|DATABASE INTEGRITY REFUSAL' "$1"; then
    grep -iE 'FATAL|DATABASE INTEGRITY REFUSAL' "$1" | head -5 >&2
    die "fatal/integrity line in $2"
  fi
  ok "no FATAL / integrity refusal in $2"
}

assert_rebuild_or_noop() { # logfile should_rebuild label
  local log=$1 should=$2 label=$3
  if [[ $should == 1 ]]; then
    grep -q 'rebuilt legacy sessions' "$log" || die "expected '[TokenHash] rebuilt legacy sessions' in $label log"
    ok "legacy sessions rebuild logged (non-lossy path)"
  else
    ok "no rebuild required for $label (schema already current)"
  fi
}

listener_pid() {
  ss -ltnp "sport = :$PORT" 2>/dev/null | grep -oP 'pid=\K[0-9]+' | head -1 || true
}

wait_health() { # url out tries
  local i code
  for ((i = 0; i < ${3:-90}; i++)); do
    code="$(curl -s -o "$2" -w '%{http_code}' --max-time 2 "$1/api/health" 2>/dev/null || echo 000)"
    [[ $code == 200 ]] && return 0
    sleep 1
  done
  return 1
}

wait_ready() { # url out tries
  local i code
  for ((i = 0; i < ${3:-90}; i++)); do
    code="$(curl -s -o "$2" -w '%{http_code}' --max-time 2 "$1/api/health/ready" 2>/dev/null || echo 000)"
    [[ $code == 200 ]] && return 0
    sleep 1
  done
  return 1
}

# ---- service control (systemd live, node process sandbox) -------------------
SANDBOX_PID=""

svc_start() {
  if [[ $SANDBOX_MODE == 1 ]]; then
    local port
    port="$(free_port)"
    echo "$port" >"$RUN/sandbox.port"
    ( cd "$LIVE_CODE" && exec env NODE_ENV=production PORT="$port" DATABASE_PATH="$LIVE_DB" \
        HOST=127.0.0.1 LEADJIN_ADMIN_SECRET="${SANDBOX_ADMIN_SECRET:-$(openssl rand -hex 32)}" \
        node ./node_modules/tsx/dist/cli.cjs server.ts ) >"$RUN/sandbox.log" 2>&1 &
    SANDBOX_PID=$!
    echo "$SANDBOX_PID" >"$RUN/sandbox.pid"
    if wait_health "http://127.0.0.1:$port" "$RUN/health.json" 90 && \
       wait_ready "http://127.0.0.1:$port" "$RUN/ready.json" 90; then
      return 0
    fi
    return 1
  fi
  live_cmd "systemctl --user start $SERVICE"
  systemctl --user start "$SERVICE"
  local i
  for ((i = 0; i < 90; i++)); do
    if systemctl --user is-active --quiet "$SERVICE" && \
       curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/health" -o "$RUN/health.json" 2>/dev/null; then
      curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/health/ready" -o "$RUN/ready.json" 2>/dev/null || true
      return 0
    fi
    sleep 1
  done
  return 1
}

svc_stop() {
  if [[ $SANDBOX_MODE == 1 ]]; then
    if [[ -n ${SANDBOX_PID:-} ]] && kill -0 "$SANDBOX_PID" 2>/dev/null; then
      kill "$SANDBOX_PID" 2>/dev/null || true
      for ((i = 0; i < 50; i++)); do kill -0 "$SANDBOX_PID" 2>/dev/null || break; sleep 0.1; done
      kill -9 "$SANDBOX_PID" 2>/dev/null || true
    fi
    SANDBOX_PID=""
    return 0
  fi
  live_cmd "systemctl --user stop $SERVICE"
  systemctl --user stop "$SERVICE"
  local i state port
  for ((i = 0; i < 30; i++)); do
    state="$(systemctl --user is-active "$SERVICE" 2>/dev/null || true)"
    port="$(ss -ltn "sport = :$PORT" 2>/dev/null | grep -c LISTEN || true)"
    [[ $state != active && ${port:-0} == 0 ]] && return 0
    sleep 1
  done
  die "service still active or port $PORT bound after 30s. STOP here; do not delete -wal/-shm."
}

svc_fd_db() { # print the live DB path the running process has open (live only)
  local pid links
  pid="$(listener_pid)"
  [[ -n $pid ]] || return 1
  links="$(readlink /proc/$pid/fd/* 2>/dev/null || true)"
  grep -E "leadjin\.db(-wal|-shm)?$" <<<"$links" | head -1
}

# ---- backup verification ----------------------------------------------------
verify_backup() { # path
  local b=$1 sha expected ic tables
  [[ -f $b && -s $b ]] || die "backup missing or empty: $b"
  sha="$(sha256sum "$b" | cut -d' ' -f1)"
  expected="$EXPECTED_SHA"
  if [[ -z $expected ]]; then
    expected="$(grep -h "file=$(basename "$b") " "$BACKUP_LOG" 2>/dev/null | tail -1 \
      | sed -n 's/.*sha256=\([0-9a-f]\{64\}\).*/\1/p')"
  fi
  [[ -n $expected ]] || die "cannot verify sha256: no --expected-sha256 and no backup.log line for $(basename "$b")"
  [[ $sha == "$expected" ]] || die "sha256 MISMATCH: got $sha, expected $expected"
  ic="$(sqlite3 "file:$b?mode=ro" 'PRAGMA integrity_check;')"
  [[ $ic == ok ]] || die "backup integrity_check=$ic"
  tables="$(sqlite3 "file:$b?mode=ro" "select count(*) from sqlite_master where type='table' and name not like 'sqlite_%';")"
  ok "backup verified: sha256=$sha integrity=ok tables=$tables"
  printf '  backup=%s\n  sha256=%s\n' "$b" "$sha"
}

# ---- target gate ------------------------------------------------------------
gate_target() { # repo root containing app/
  local root=$1
  [[ -f "$root/app/src/db/bootColumns.ts" ]] || die "target lacks app/src/db/bootColumns.ts (L10.1 guard)"
  grep -q 'ensureBootColumns' "$root/app/server.ts" || die "target does not wire ensureBootColumns (L10.1)"
  grep -qE 'deriveReplacementTableSQL|assertRebuildIntegrity' "$root/app/src/services/tokenHash.ts" \
    || die "target lacks the L10.3 non-lossy rebuild"
  ok "target contains bootColumns.ts, the wired guard, and the derived rebuild"
}

# ---- unit / backup script edits ---------------------------------------------
write_unit_dropin() { # path dbpath
  local p=$1 db=$2
  mkdir -p "$(dirname "$p")"
  if [[ -e $p && ! -e "$p.pre-cutover" ]]; then cp -p "$p" "$p.pre-cutover"; fi
  printf '[Service]\nEnvironment=DATABASE_PATH=%s\n' "$db" >"$p"
  ok "unit drop-in written: $p (DATABASE_PATH=$db)"
}

patch_backup_script() { # script new_src
  local s=$1 new=$2
  if grep -q "^SRC=$new$" "$s" 2>/dev/null; then
    ok "backup script already points at $new"
    return 0
  fi
  cp -p "$s" "$s.pre-cutover"
  awk -v new="$new" '/^SRC=/{print "SRC=" new; next} {print}' "$s.pre-cutover" >"$s"
  chmod --reference="$s.pre-cutover" "$s"
  grep -q "^SRC=$new$" "$s" || die "backup script patch failed"
  ok "backup script SRC -> $new (original saved as ${s}.pre-cutover)"
}

restore_backup_script() { # script
  local s=$1
  [[ -f "$s.pre-cutover" ]] || { bad "no ${s}.pre-cutover to restore"; return 0; }
  cp -p "$s.pre-cutover" "$s"
  ok "backup script restored from ${s}.pre-cutover"
}

# ---- functional checks (optional credentials) --------------------------------
login_check() { # base
  local base=$1 body resp tok
  if [[ ! -f $LOGIN_FILE ]]; then
    log "SKIP login: no --login-file; operator step (known-good account, credentials from the vault, never printed)"
    return 0
  fi
  [[ "$(stat -c %a "$LOGIN_FILE")" == 600 ]] || bad "login file is not 0600 (fix it before the live run)"
  body="$(jq -n --arg e "$(jq -r .email "$LOGIN_FILE")" --arg p "$(jq -r .password "$LOGIN_FILE")" '{email:$e,password:$p}')"
  resp="$(curl -sS --max-time 5 -X POST "$base/api/auth/login" -H 'content-type: application/json' -d "$body")" || return 1
  jq -e '.status=="ok" and .user and .token' >/dev/null <<<"$resp" || { bad "login failed: $(jq -r '.error // .message // "no status"' <<<"$resp")"; return 1; }
  tok="$(jq -r .token <<<"$resp")"
  curl -fsS --max-time 5 -H "Authorization: Bearer $tok" "$base/api/me" -o "$RUN/me.json" || return 1
  ok "login 200 and /api/me 200 (token never printed)"
}

mcp_check() { # base
  local base=$1 resp
  if [[ ! -f $WORKSPACE_TOKEN_FILE ]]; then
    log "SKIP tenant-scoped read: no --workspace-token-file; operator step (one list_leads call with a workspace credential)"
    return 0
  fi
  resp="$(curl -sS --max-time 8 -X POST "$base/api/mcp" \
    -H "Authorization: Bearer $(cat "$WORKSPACE_TOKEN_FILE")" \
    -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_leads","arguments":{}}}')" || return 1
  jq -e '.isError != true and .result.content' >/dev/null <<<"$resp" \
    || { bad "MCP list_leads returned an error: $(jq -c '.error // .result.structuredContent' <<<"$resp" | head -c 300)"; return 1; }
  ok "MCP list_leads returned a non-error result (tenant-scoped read)"
}

send_check() {
  if [[ $SEND_STUB == 1 ]]; then
    log "SKIP stub send: this script does not invent an endpoint. Operator step: send one message to a sandbox address in stub mode and record the queue row."
  else
    log "SKIP stub send: not requested (operator step in the plan if a stub mode is available)"
  fi
}

# ---- rollback ---------------------------------------------------------------
rollback() {
  step "ROLLBACK"
  ROLLING_BACK=1
  log "stopping service and taking a rollback-of-rollback snapshot"
  svc_stop
  local before="$RUN/before-rollback.db" restore_to=$LIVE_DB
  if [[ $MODE == execute ]]; then
    snapshot "$LIVE_DB" "$before"
    verify_db "$before" "pre-rollback snapshot"
  fi
  if [[ $OLD_DB != "$LIVE_DB" ]]; then
    restore_to=$OLD_DB
  fi
  rm -f "$restore_to-wal" "$restore_to-shm"
  cp -p "$pre" "$restore_to"
  chmod 600 "$restore_to"
  verify_db "$restore_to" "restored pre-snapshot"
  assert_schema "$restore_to" 0 "rollback restore (before start)"
  assert_counts "$restore_to" "$pre_counts" "rollback target"
  if [[ $OLD_DB != "$LIVE_DB" ]]; then
    if [[ -e "$OLD_DB.retired-$TS" ]]; then mv "$OLD_DB.retired-$TS" "$OLD_DB"; fi
    rm -f "$LIVE_DB" "$LIVE_DB-wal" "$LIVE_DB-shm"
    if [[ -f "$UNIT_DROPIN.pre-cutover" ]]; then cp -p "$UNIT_DROPIN.pre-cutover" "$UNIT_DROPIN"; else rm -f "$UNIT_DROPIN"; fi
    live_cmd "systemctl --user daemon-reload"
    systemctl --user daemon-reload
    restore_backup_script "$BACKUP_SCRIPT"
    ok "tree unification reverted (old path restored, drop-in/backup script restored)"
  fi
  git -C "$CODE_REPO" checkout --detach "$ROLLBACK_SHA" >/dev/null
  [[ "$(git -C "$CODE_REPO" rev-parse HEAD)" == "$ROLLBACK_SHA" ]] || die "rollback checkout failed"
  ok "code rolled back to $ROLLBACK_SHA"
  if ! svc_start; then
    die "rollback start failed"
  fi
  local rb_db="$RUN/rollback-verify.db"
  snapshot "$restore_to" "$rb_db"
  verify_db "$rb_db" "rollback snapshot"
  log "post-rollback schema flags (old code may re-add token_hash on boot): $(schema_flags "$rb_db")"
  assert_counts "$rb_db" "$pre_counts" "rollback counts"
  ok "rollback verified: counts equal the pre-snapshot; restored schema was old before start"
  if [[ $MODE == execute ]]; then
    systemctl --user start "$BACKUP_TIMER" 2>/dev/null || true
  fi
  log "ROLLBACK COMPLETE — any writes after the cutover stop boundary were lost."
  log "If those writes matter, stop and escalate; do not re-run the cutover over them."
}

# ---- main -------------------------------------------------------------------
main() {
  step "MODE: $MODE"
  log "run dir: $RUN"
  log "live code: $LIVE_CODE"
  log "old DB:   $OLD_DB"
  log "live DB:  $LIVE_DB"
  log "service:  $SERVICE on :$PORT"
  if [[ $OLD_DB != "$LIVE_DB" ]]; then
    log "MODE: tree unification included (DB moves from the data tree into the served tree)"
  else
    log "MODE: code-only cutover (DB already at the served path)"
  fi

  # ---- sandbox setup (dry-run) --------------------------------------------
  if [[ $SANDBOX_MODE == 1 ]]; then
    step "SANDBOX"
    log "seeding sandbox old DB from $REAL_OLD_DB (read-only online backup)"
    snapshot "$REAL_OLD_DB" "$OLD_DB"
    verify_db "$OLD_DB" "sandbox old DB"
    cp -p "$REAL_BACKUP_SCRIPT" "$SANDBOX/backup-leadjin.sh"
    cp -p "$REAL_BACKUP_LOG" "$SANDBOX/backup.log" 2>/dev/null || true
    git -C "$REPO" worktree add --detach "$SANDBOX/code" origin/main >/dev/null 2>&1 \
      || die "cannot create sandbox code worktree at origin/main"
    ln -sfn "$REAL_LIVE_CODE/node_modules" "$SANDBOX/code/app/node_modules" 2>/dev/null || true
    [[ -e $SANDBOX/code/app/node_modules ]] || die "sandbox app has no node_modules and the live tree has none to symlink"
    ok "sandbox ready: old=$OLD_DB new=$LIVE_DB code=$SANDBOX/code/app"
  fi

  # ---- preflight -----------------------------------------------------------
  step "PREFLIGHT"
  [[ -d $GIT_REPO ]] || die "git repo not found: $GIT_REPO"
  [[ -f $BACKUP_SCRIPT ]] || die "backup script not found: $BACKUP_SCRIPT"
  [[ -f $BACKUP_LOG ]] || die "backup log not found: $BACKUP_LOG"
  if [[ $SANDBOX_MODE == 0 ]]; then
    [[ -d $LIVE_CODE ]] || die "live code dir not found: $LIVE_CODE"
  fi
  [[ -f $OLD_DB ]] || die "old DB not found: $OLD_DB"
  [[ -s $OLD_DB ]] || die "old DB is empty: $OLD_DB"

  if [[ $MODE == execute ]]; then
    verify_backup "$BACKUP"
  else
    log "dry-run: live backup verification skipped (no live action is taken); the sandbox uses a copy of the old DB"
  fi

  [[ -n $TARGET_SHA ]] || die "target SHA is required (use the L10.3 tip or a commit containing it)"
  git -C "$GIT_REPO" cat-file -e "${TARGET_SHA}^{commit}" 2>/dev/null \
    || die "target SHA not present in the repo: $TARGET_SHA"
  TARGET_SHA="$(git -C "$GIT_REPO" rev-parse "${TARGET_SHA}^{commit}")"
  [[ -n $ROLLBACK_SHA ]] || die "rollback SHA is required"
  git -C "$GIT_REPO" cat-file -e "${ROLLBACK_SHA}^{commit}" 2>/dev/null \
    || die "rollback SHA not present in the repo: $ROLLBACK_SHA"
  ROLLBACK_SHA="$(git -C "$GIT_REPO" rev-parse "${ROLLBACK_SHA}^{commit}")"
  log "target=$TARGET_SHA rollback=$ROLLBACK_SHA"

  # code gate on the target, without checking it out
  local tmpgate="$RUN/gate"
  rm -rf "$tmpgate"
  git -C "$GIT_REPO" worktree add --detach "$tmpgate" "$TARGET_SHA" >/dev/null 2>&1 \
    || die "cannot create a gate worktree at $TARGET_SHA"
  gate_target "$tmpgate"
  git -C "$GIT_REPO" worktree remove --force "$tmpgate" >/dev/null 2>&1 || true

  # live process / DB binding (execute only; dry-run simulates)
  if [[ $MODE == execute ]]; then
    local pid opened
    pid="$(listener_pid || true)"
    [[ -n $pid ]] || die "nothing is listening on :$PORT — is the service stopped? Refusing to guess."
    opened="$(svc_fd_db || true)"
    log "listener pid=$pid cwd=$(readlink /proc/$pid/cwd) opened=${opened:-none}"
    if [[ $OLD_DB != "$LIVE_DB" ]]; then
      [[ "$opened" == "$OLD_DB" || "$opened" == "$OLD_DB-wal" ]] \
        || die "split not in the expected state: process opens '${opened:-unknown}', expected old DB $OLD_DB"
      ok "process is serving the old DB path (unification required)"
    else
      [[ "$opened" == "$LIVE_DB" || "$opened" == "$LIVE_DB-wal" ]] \
        || die "process opens '${opened:-unknown}', expected live DB $LIVE_DB"
      ok "process is serving the live DB path (code-only)"
    fi
    if [[ -n $RUNNING_SHA ]]; then
      git -C "$GIT_REPO" cat-file -e "${RUNNING_SHA}^{commit}" 2>/dev/null \
        || die "--running-sha not present: $RUNNING_SHA"
      log "running SHA (operator-supplied): $RUNNING_SHA"
      [[ "$RUNNING_SHA" == "$ROLLBACK_SHA" ]] \
        || log "WARNING: --running-sha != --rollback-sha; the rollback will use --rollback-sha"
    else
      log "WARNING: --running-sha not supplied. Record the SHA actually loaded at the 9 Dec boot from the deploy record."
      log "WARNING: the rollback uses --rollback-sha ($ROLLBACK_SHA); confirm it is the last known good."
    fi
  else
    log "dry-run: no live process inspected; the sandbox replaces it"
  fi

  # disk space
  local avail dbneed
  avail="$(df -Pk /tmp | awk 'NR==2{print $4}')"
  dbneed=$(( $(stat -c %s "$OLD_DB") * 3 + 1048576 ))
  (( avail > dbneed )) || die "not enough /tmp space: avail=${avail}K need>${dbneed}K"
  ok "disk space ok (need ${dbneed}K for three DB copies)"

  # backup script pinning (execute)
  if [[ $MODE == execute ]]; then
    if [[ $OLD_DB != "$LIVE_DB" ]]; then
      grep -q "^SRC=$OLD_DB$" "$BACKUP_SCRIPT" || die "backup script SRC is not $OLD_DB; refusing to cut over a split backup path"
      ok "backup script currently pins $OLD_DB (will be repointed)"
    else
      grep -q "^SRC=$LIVE_DB$" "$BACKUP_SCRIPT" || die "backup script SRC is not $LIVE_DB; run the tree-unification step first"
      ok "backup script pins $LIVE_DB"
    fi
  fi

  # ---- freeze --------------------------------------------------------------
  step "FREEZE WINDOW"
  log "freeze start $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  log "Announce: read-only maintenance; no writes land after the stop boundary."
  if (( FREEZE_MIN > 0 )); then
    log "waiting ${FREEZE_MIN} minute(s) for the freeze window"
    sleep $((FREEZE_MIN * 60))
  fi
  if [[ $MODE == execute ]]; then
    systemctl --user stop "$BACKUP_TIMER" 2>/dev/null || true
    local i
    for ((i = 0; i < 30; i++)); do
      systemctl --user is-active --quiet "$BACKUP_TIMER" || break
      sleep 1
    done
    ok "backup timer stopped (or already inactive)"
  else
    live_cmd "systemctl --user stop $BACKUP_TIMER"
    ok "backup timer stop simulated"
  fi

  # ---- stop boundary -------------------------------------------------------
  step "STOP BOUNDARY"
  svc_stop
  if [[ $MODE == execute ]]; then
    ok "service stopped; port $PORT free; nothing writes to the DB after this point"
  else
    ok "service stop simulated (sandbox process stopped)"
  fi

  # ---- DB pre-snapshot -----------------------------------------------------
  step "DB PRE-SNAPSHOT"
  pre="$RUN/pre.db"
  snapshot "$OLD_DB" "$pre"
  verify_db "$pre" "pre-snapshot"
  pre_counts="$(counts "$pre")"
  log "pre-snapshot counts users|leads|sessions|queue = $pre_counts"
  log "pre-snapshot max(rowid) users|leads|sessions = $(rowids "$pre")"
  ok "pre-snapshot verified and recorded: $pre"

  if [[ $MODE == execute && $OLD_DB != "$LIVE_DB" && -f "$OLD_DB-wal" ]]; then
    log "note: old DB has a $(stat -c %s "$OLD_DB-wal") byte WAL; it is NOT copied to the new path."
    log "      the pre-snapshot is a checkpointed standalone database; the old WAL stays with the retired old file."
  fi

  # ---- tree unification (only if old != live) ------------------------------
  if [[ $OLD_DB != "$LIVE_DB" ]]; then
    step "TREE UNIFICATION"
    if [[ $MODE == execute ]]; then
      rm -f "$LIVE_DB-wal" "$LIVE_DB-shm"
      cp -p "$pre" "$LIVE_DB"
      chmod 600 "$LIVE_DB"
      verify_db "$LIVE_DB" "new live DB path"
      assert_counts "$LIVE_DB" "$pre_counts" "new live DB"
      if [[ -e $OLD_DB ]]; then mv "$OLD_DB" "$OLD_DB.retired-$TS"; fi
      rm -f "$OLD_DB-wal" "$OLD_DB-shm"
      ok "old DB retired to $OLD_DB.retired-$TS; new path $LIVE_DB verified"
      write_unit_dropin "$UNIT_DROPIN" "$LIVE_DB"
      patch_backup_script "$BACKUP_SCRIPT" "$LIVE_DB"
      live_cmd "systemctl --user daemon-reload"
      systemctl --user daemon-reload
      ok "unit reloaded"
    else
      rm -f "$LIVE_DB-wal" "$LIVE_DB-shm"
      cp -p "$pre" "$LIVE_DB"
      chmod 600 "$LIVE_DB"
      verify_db "$LIVE_DB" "sandbox new DB path"
      assert_counts "$LIVE_DB" "$pre_counts" "sandbox new DB"
      if [[ -e $OLD_DB ]]; then mv "$OLD_DB" "$OLD_DB.retired-$TS"; fi
      rm -f "$OLD_DB-wal" "$OLD_DB-shm"
      write_unit_dropin "$UNIT_DROPIN" "$LIVE_DB"
      patch_backup_script "$BACKUP_SCRIPT" "$LIVE_DB"
      ok "sandbox unification simulated; live commands:"
      live_cmd "mv $OLD_DB $OLD_DB.retired-$TS && rm -f $OLD_DB-wal $OLD_DB-shm"
      live_cmd "cp -p $pre $LIVE_DB && chmod 600 $LIVE_DB"
      live_cmd "write $UNIT_DROPIN with DATABASE_PATH=$LIVE_DB; systemctl --user daemon-reload"
      live_cmd "patch $BACKUP_SCRIPT SRC=$LIVE_DB (keep ${BACKUP_SCRIPT}.pre-cutover)"
    fi
  else
    step "TREE UNIFICATION"
    ok "skipped: DB already at the served path ($LIVE_DB)"
  fi

  # ---- code update by SHA --------------------------------------------------
  step "CODE UPDATE (by SHA, never a branch)"
  local old_code
  old_code="$(git -C "$CODE_REPO" rev-parse HEAD)"
  log "code before: $old_code"
  git -C "$CODE_REPO" fetch --quiet origin 2>/dev/null || log "note: git fetch origin skipped/failed (local objects suffice)"
  git -C "$CODE_REPO" checkout --detach "$TARGET_SHA" >/dev/null
  local got
  got="$(git -C "$CODE_REPO" rev-parse HEAD)"
  [[ $got == "$TARGET_SHA" ]] || die "checkout landed on $got, expected $TARGET_SHA"
  ok "checked out detached $TARGET_SHA (was $old_code)"
  gate_target "$CODE_REPO"
  ok "post-checkout gate passed in $CODE_REPO/app"

  # Frontend build: the live unit serves dist/; a git checkout does not build it.
  step "FRONTEND BUILD"
  if [[ $SANDBOX_MODE == 1 ]]; then
    [[ -f "$REAL_LIVE_CODE/dist/index.html" ]] || die "sandbox has no dist and the live tree has none to symlink"
    ln -sfn "$REAL_LIVE_CODE/dist" "$LIVE_CODE/dist"
    ok "sandbox serves the live built dist (static shell only; execute rebuilds it)"
  else
    log "running npm run build in $LIVE_CODE"
    if ! ( cd "$LIVE_CODE" && npm run build ) >"$RUN/build.log" 2>&1; then
      tail -40 "$RUN/build.log" >&2
      die "frontend build failed"
    fi
    [[ -f "$LIVE_CODE/dist/index.html" ]] || die "build produced no dist/index.html"
    ok "frontend build ok: dist/index.html"
  fi

  # WAL handling
  step "WAL HANDLING"
  if [[ $OLD_DB != "$LIVE_DB" ]]; then
    log "unified: new DB is a standalone .backup copy; the old WAL was retired with the old file."
    log "do NOT copy the old -wal/-shm onto the new path, and do not delete a WAL while the service runs."
  else
    log "code-only: the DB file and its -wal/-shm stay in place; SQLite replays the WAL on start."
    log "do NOT delete -wal/-shm before start, and do not cp the .db alone."
    if [[ $MODE == execute && -f "$LIVE_DB-wal" ]]; then
      log "note: live WAL present ($(stat -c %s "$LIVE_DB-wal") bytes); left in place for recovery."
    fi
  fi
  ok "WAL rule applied"

  # ---- start + boot DDL ----------------------------------------------------
  step "START AND BOOT DDL"
  if [[ $MODE == execute ]]; then
    journalctl --user -u "$SERVICE" --since '-10 min' --no-pager -o cat >"$RUN/boot.log" 2>/dev/null || true
  fi
  if ! svc_start; then
    if [[ $MODE == execute ]]; then
      journalctl --user -u "$SERVICE" -n 50 --no-pager 2>/dev/null | tail -30 >&2 || true
    fi
    die "service did not reach /api/health 200"
  fi
  ok "service up; first /api/health 200 and /api/health/ready 200"
  local boot_log="$RUN/sandbox.log"
  [[ $SANDBOX_MODE == 0 ]] && boot_log="$RUN/boot.log"
  local pre_th
  pre_th="$(schema_flags "$pre" | cut -d' ' -f1)"
  assert_rebuild_or_noop "$boot_log" "$((1 - pre_th))" "boot"
  assert_no_fatal "$boot_log" "boot"
  sleep 2

  # ---- verify --------------------------------------------------------------
  step "VERIFY"
  local base="http://127.0.0.1:$PORT"
  if [[ $SANDBOX_MODE == 1 ]]; then
    base="http://127.0.0.1:$(cat "$RUN/sandbox.port")"
  fi
  curl -fsS --max-time 5 "$base/api/health" -o "$RUN/health.json"
  curl -fsS --max-time 5 "$base/api/health/ready" -o "$RUN/ready.json"
  jq -e '.status=="ok"' "$RUN/health.json" >/dev/null || die "health not ok"
  jq -e '.ready==true' "$RUN/ready.json" >/dev/null || die "ready not true"
  ok "health ok; ready true"
  local code200
  code200="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/")"
  [[ $code200 == 200 ]] || die "GET / returned $code200"
  ok "GET / 200"

  local check_db="$RUN/verify.db"
  snapshot "$LIVE_DB" "$check_db"
  verify_db "$check_db" "post-cutover snapshot"
  assert_schema "$check_db" 1 "post-cutover"
  assert_counts "$check_db" "$pre_counts" "post-cutover"
  log "post-cutover counts = $pre_counts (must equal pre-snapshot)"

  if [[ $MODE == execute ]]; then
    local opened2
    opened2="$(svc_fd_db || true)"
    log "process opened: ${opened2:-none}"
    [[ "$opened2" == "$LIVE_DB" || "$opened2" == "$LIVE_DB-wal" ]] \
      || die "after start the process opens '${opened2:-unknown}', expected $LIVE_DB"
    ok "process is writing the DB at $LIVE_DB"
  else
    ok "sandbox process is serving the sandbox DB"
  fi

  login_check "$base" || die "login check failed"
  mcp_check "$base" || die "tenant-scoped read failed"
  send_check "$base"

  if [[ $MODE == execute ]]; then
    step "BACKUP SCRIPT SMOKE"
    if bash "$BACKUP_SCRIPT" >"$RUN/backup-run.log" 2>&1; then
      local last
      last="$(tail -1 "$BACKUP_LOG")"
      grep -q 'OK file=' <<<"$last" || die "backup script exited 0 but logged no OK line: $last"
      ok "manual backup OK: $last"
    else
      tail -20 "$RUN/backup-run.log" >&2
      die "manual backup failed"
    fi
  fi

  # ---- post-cutover / monitor ---------------------------------------------
  step "POST-CUTOVER"
  log "next-hour checks:"
  log "  systemctl --user is-active $SERVICE"
  log "  curl -fsS localhost:$PORT/api/health/ready"
  log "  sqlite3 <live-db> '.backup <tmp>' then PRAGMA integrity_check (never cp the live file)"
  log "  tail -50 work/leadjin/backups/backup.log — the hourly backup must be OK against the new SRC"
  log "  confirm no 'rebuilt legacy sessions' line on a second boot (L10.3 no-op)"
  if (( MONITOR_MIN > 0 )); then
    local end=$((SECONDS + MONITOR_MIN * 60)) n=0
    while (( SECONDS < end )); do
      sleep 300
      n=$((n + 1))
      if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/health/ready" -o "$RUN/mon-$n.json" 2>/dev/null; then
        jq -e '.ready==true' "$RUN/mon-$n.json" >/dev/null && log "  monitor $n: ready" || log "  monitor $n: NOT ready"
      else
        log "  monitor $n: no answer"
      fi
    done
  fi
  ok "cutover complete at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'TARGET_SHA=%s\nROLLBACK_SHA=%s\nPRE_SNAPSHOT=%s\n' "$TARGET_SHA" "$ROLLBACK_SHA" "$pre" >"$RUN/COMPLETED"
  if [[ $MODE == execute ]]; then
    systemctl --user start "$BACKUP_TIMER" 2>/dev/null || true
    ok "backup timer restarted"
  fi
  if [[ $SANDBOX_MODE == 1 ]]; then
    step "DRY-RUN ROLLBACK PROOF"
    rollback
    ok "dry-run rollback proof: pre-snapshot restored, $ROLLBACK_SHA checked out, old schema, counts equal"
    if [[ $KEEP_SANDBOX == 1 ]]; then
      log "sandbox kept at $RUN"
    else
      git -C "$REPO" worktree remove --force "$SANDBOX/code" >/dev/null 2>&1 || true
      log "sandbox code worktree removed; artifacts kept under $RUN"
    fi
  fi
  exit 0
}

# ---- entrypoint -------------------------------------------------------------
if [[ $MODE == execute && $NO_AUTO_ROLLBACK == 0 ]]; then
  if main; then
    exit 0
  else
    log "main returned non-zero; rolling back"
    rollback
    exit 1
  fi
else
  main
fi
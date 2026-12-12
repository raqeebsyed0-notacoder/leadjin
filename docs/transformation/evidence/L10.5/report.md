# L10.5 — Self-verifying LeadJin production backup

**Branch:** `transform/L10.5` (base `origin/transform/L10.3` @ 553483c) · **Worktree:** `work/leadjin/lane-L10.5`
**Implementation commit:** `3e550a07523a4cc9b5c2d796213ba51e0ede3489` (this report is committed on top; see `git log -1`)
**Push:** owed to parent — not pushed.
**Host rule honoured:** live DB, live service and live units untouched. No unit installed or restarted. All fixture work under `/tmp`. No secret in this report.

## What was wrong

The hourly unit `euphoria-leadjin-backup` ran `ops/backup-leadjin.sh`, which did take a `sqlite3 .backup`, check `integrity_check`, record size/sha256 and prune to 72 — but it counted only total tables/rows, had **no size-drift check against the previous run**, **no per-core-table (users/leads/sessions) zero-drop check**, and **no operator freshness probe**. A silently truncating, stub-copying or stopped backup was indistinguishable from a healthy one in the run log until restore day.

## Deliverables (in-repo)

| Path | What |
|---|---|
| `backup/backup-wrapper.sh` (100755) | The verifying wrapper the unit will run. `.backup` copy (never plain `cp` of the live DB/WAL) → `PRAGMA integrity_check` on the copy → bytes + sha256 → core counts (`users`, `leads`, `sessions`) → one verdict line in the run log → by-pattern retention prune. Optional mirror is a second `.backup`, still not a `cp`. `--prune-only` mode for operators/tests. Env overrides `LEADJIN_BACKUP_SRC/_DIR/_LOG/_KEEP/_SIZE_DELTA_PCT/_MIRROR_DIR` default to the production paths (`work/leadjin/app/leadjin.db`, `work/leadjin/backups`, keep 72, delta 50%). |
| `backup/backup-freshness.sh` (100755) | Operator freshness check. Read-only (`?mode=ro`). Prints newest backup's age, size, sha256, integrity verdict and core counts; exits non-zero if none exists, if integrity fails, or if age > 2h (`LEADJIN_BACKUP_MAX_AGE_HOURS`, default 2). |
| `docs/transformation/ops/euphoria-leadjin-backup.service` | Repo copy of the installed unit, differing only in `ExecStart` (see §f). **Not installed.** |

Language choice: bash + `sqlite3` CLI, because the installed unit already execs bash, the work is process/filesystem/SQLite plumbing, and it adds no Node dependency to a host path that must run when the app is down.

## The three silent-failure classes and how each is caught

Every run writes exactly one verdict line to the run log (`DEST_DIR/backup.log`) and the rejected copy is deleted (its bytes/sha256 are recorded in the FAIL line first), so a bad copy can never be retained or picked as "newest".

| # | Class | Catch | Log token | Exit |
|---|---|---|---|---|
| 1 | Silent truncation / corruption — copy passes `.backup` but the file is malformed | `PRAGMA integrity_check` on the copy must print `ok` **and** exit 0; sqlite's stderr is captured into the line | `FAIL integrity_check_failed … rc=11` | 1 |
| 2 | Stub / truncated copy that is internally valid but a fraction of the real DB | Byte size vs the last `OK` line's `bytes=` in the run log; move >50% either direction (`LEADJIN_BACKUP_SIZE_DELTA_PCT`) fails. First run ever (no previous OK) skips this check and says `prev_bytes=none` | `FAIL size_delta_exceeded … delta_pct=97 threshold_pct=50` | 2 |
| 3 | Schema-valid empty snapshot — core tables at zero rows | `users`/`leads`/`sessions` counted on the copy; a count of 0 fails when the previous OK run **or the source** had rows in that table. (Fallback to source counts matters on day one: the old script's log lines carry no per-table counts.) | `FAIL core_rows_zero table=users now=0 prev=3 src=0 …` | 3 |

Other failures (source missing, `.backup` command failure, usage) exit 4 with a named `FAIL <token>` line. Stopped-job class is covered by the freshness check: no fresh artifact ⇒ non-zero even though the dead job writes nothing.

**Retention (documented N=72):** keep the newest 72 hourly backups (≈3 days), mirror keep 14 if `LEADJIN_BACKUP_MIRROR_DIR` is set. Prune enumerates only regular, non-symlink files in the destination dir whose names match the strict pattern `leadjin-YYYYMMDDTHHMMSS[-N].db`, sorts by mtime newest-first, deletes by exact path only those past the newest 72, and skips the source DB even if it somehow matched. No wildcard `rm`, no directories, no recursion — the live DB (`leadjin.db`) and any same-glob directory are structurally out of reach.

## Gate proofs (all fixtures under `/tmp`; quoted)

### (a) Wrapper and freshness check exist with executable bits

```
-rwxrwxr-x 1 euphoria euphoria 2768 … backup/backup-freshness.sh
-rwxrwxr-x 1 euphoria euphoria 9099 … backup/backup-wrapper.sh
100755 8844da886a37aca44d51d1afde4678691fc58fbf 0    backup/backup-freshness.sh
100755 49e103d343e4b81d7e2058f9043e7130f55fde7d 0    backup/backup-wrapper.sh
```
No plain-`cp` DB copy anywhere: the only `.backup` invocations are the source copy and the optional mirror; `grep 'cp '` matches comments only.

### (b) Wrapper on a copy fixture — healthy, corrupted, zero-count (+ stub-size for class 2)

Healthy fixture: users=3, leads=2, sessions=4 (+3000 padding rows in a misc table, 634,880 bytes):

```
2026-12-12T11:20:04+03:00 OK file=leadjin-20261212T112004.db bytes=634880 sha256=05307d29e4443789339c93fd59ad5376b0a850972d458f7df3b0b92a0b309317 integrity=ok users=3 leads=2 sessions=4 prev_bytes=none prune=removed=0 kept=1
exit=0
```

Deliberately corrupted copy (bytes 100–139 flipped in the fixture source; `.backup` itself exits 0, integrity is what catches it):

```
2026-12-12T11:20:05+03:00 FAIL integrity_check_failed rejected_file=leadjin-20261212T112005.db rejected_bytes=634880 … integrity=Error:_in_prepare,_database_disk_image_is_malformed_(11)_ rc=11
exit=1
```

Zero-count copy (same size, core tables empty, previous OK had rows):

```
2026-12-12T11:20:06+03:00 FAIL core_rows_zero … table=users now=0 prev=3 src=0 bytes=634880 … counts=users=0 leads=0 sessions=0 prev_counts=users=3 leads=2 sessions=4 src_counts=users=0 leads=0 sessions=0
exit=3
```

Stub-size copy (valid, core rows present, 16,384 bytes vs previous OK 634,880):

```
2026-12-12T11:20:07+03:00 FAIL size_delta_exceeded … bytes=16384 prev_bytes=634880 delta_pct=97 threshold_pct=50 … counts=users=3 leads=2 sessions=4
exit=2
```

After all four runs the destination held only `backup.log` and the one healthy backup — every rejected copy was removed. Run log quoted in full in the harness output (`/tmp/l105-gate-output.txt` this session).

### (c) Retention arithmetic — 80 old files + live DB present

Fixture dir: 80 pattern files with staggered mtimes, a live DB named `leadjin.db`, a directory literally named `leadjin-99999999T999999.db`, and `keepme.txt`. File-only pattern count before/after:

```
before_pattern_files=80 live=present
PRUNE dir=/tmp/l105-retention keep=72 removed=8 kept=72
exit=0
after_pattern_files=72 live_db=present decoy_dir=present keepme=present
newest_kept=1700004740.0000000000 leadjin-20200101T000079.db
oldest_kept=1700000480.0000000000 leadjin-20200101T000008.db
removed_names_check_oldest8_gone: gone 00 … gone 07   (the 8 oldest, and only those)
```

Arithmetic: 80 − 72 = **8 removed**, exactly the 8 oldest; live DB, decoy directory and unrelated file untouched.

### (d) Freshness check bites

Fresh fixture backup (mtime = now):

```
newest_backup=/tmp/l105-fresh/leadjin-20261212T120000.db age_seconds=0 … bytes=634880 … integrity=ok users=3 leads=2 sessions=4
OK fresh_backup age_seconds=0 integrity=ok users=3 leads=2 sessions=4
fresh_exit=0
```

Same file with mtime set 3 hours back (`touch -d '3 hours ago'`):

```
newest_backup=/tmp/l105-fresh/leadjin-20261212T120000.db age_seconds=10800 age_hours=3 max_age_hours=2 …
FAIL stale_backup file=leadjin-20261212T120000.db age_seconds=10800 max_age_seconds=7200
stale_exit=2
```

Also run read-only against the real backup dir (artifact only, live DB untouched) — the currently-newest production backup is fresh and the core tables the wrapper counts all exist there:

```
newest_backup=/home/euphoria/euphoria-v2/work/leadjin/backups/leadjin-20261212T110003.db age_seconds=1212 … bytes=794624 … integrity=ok users=220 leads=13 sessions=227
OK fresh_backup age_seconds=1212 integrity=ok users=220 leads=13 sessions=227
fresh_default_exit=0
```

### (e) TypeScript

No TS touched — the deliverables are bash + sqlite3 CLI (rationale above), and `git status` for this lane shows only the two scripts, the unit file and this report. `npx tsc --noEmit` is therefore not applicable; no TS file was modified to escape it.

### (f) Unit diff and exact owner install command

Installed unit (`systemctl --user cat euphoria-leadjin-backup.service`, quoted):

```
# /home/euphoria/.config/systemd/user/euphoria-leadjin-backup.service
[Unit]
Description=LeadJin runtime DB backup (sqlite3 .backup, verified, retained)
Documentation=file:///home/euphoria/euphoria-v2/work/leadjin/ops/backup-leadjin.sh

[Service]
Type=oneshot
ExecStart=/bin/bash /home/euphoria/euphoria-v2/work/leadjin/ops/backup-leadjin.sh
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
```

Repo copy vs installed (sole differing line, `diff -u`):

```
-ExecStart=/bin/bash /home/euphoria/euphoria-v2/work/leadjin/ops/backup-leadjin.sh
+ExecStart=/bin/bash /home/euphoria/euphoria-v2/work/leadjin/main-ci/backup/backup-wrapper.sh
```

**Exact install command for the owner** (run only after this branch is merged into the `main-ci` checkout, from which `ExecStart` resolves; the lane worktree path must never be installed — it disappears):

```sh
install -m 644 /home/euphoria/euphoria-v2/work/leadjin/main-ci/docs/transformation/ops/euphoria-leadjin-backup.service /home/euphoria/.config/systemd/user/euphoria-leadjin-backup.service
systemctl --user daemon-reload
```

No timer change and no service restart are needed: the oneshot is picked up at the next hourly tick. (Optionally trigger one immediate run with `systemctl --user start euphoria-leadjin-backup.service` — owner’s call, deliberately not part of the install.)

Day-one behaviour after install: the wrapper reads the previous OK line written by the old script for `bytes=` (size-delta works immediately) and falls back to source counts for the zero-drop check (old log lines carry no per-table counts); from the second run on, both checks are purely log-relative.

## Not done / owed

- Unit **not** installed, nothing restarted on the host (by instruction).
- Branch `transform/L10.5` committed locally, **not pushed** — push owed to parent.
- The old `ops/backup-leadjin.sh` remains the live script until the owner runs the install command above.

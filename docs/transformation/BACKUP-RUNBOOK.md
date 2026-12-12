# LeadJin — Scheduled Backups and Restore Drills (L14.3)

**Lane:** L14.3 · Plan row: "Scheduled backups and restore drills" (size M; jobs + runbook)
**Branch:** `transform/L14.3` · Base: `a12d867`
**Status:** delivered 2026-12-12; one real drill PASS; refusal/FAIL tests recorded
**Companion evidence:** `docs/transformation/evidence/L14.3/drill-receipts.jsonl` (append-only), `docs/transformation/evidence/L14.3/report.md`

---

## 1. Scope and safety boundaries

This lane covers the missing half of the backup/restore story: a restore-drill script, the retention policy, and a runbook with a real monthly drill receipt. The backup systemd unit and its floor check already existed; this lane does not change them.

In scope:

- `backup/restore-drill.sh` — restores the newest verified backup into a throwaway temporary directory, verifies it, and appends a PASS/FAIL receipt line.
- This runbook — schedule, retention policy, drill procedure, live-restore procedure, and FAIL handling.
- `docs/transformation/evidence/L14.3/drill-receipts.jsonl` — the real drill receipt line(s).

Out of scope / never done by this lane:

- No write, restart, or restore against the live database, the live service on port 3001, or the systemd backup unit. The live DB, service, and unit are read-only references.
- No automated live restore. A live restore is a separate, owner-approved operation (section 6).
- No test/dev server on this host. The drill runs entirely offline against backup files and a temporary directory.
- No secrets in the script, runbook, receipt, or commit. The script prints paths, counts, and SHA-256 values only.

The live references used for verification:

| Item | Path / value |
|---|---|
| Live database (read-only reference) | `/home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db` |
| Backup unit | `euphoria-leadjin-backup.service` / `.timer` (user systemd) |
| Backup script | `/home/euphoria/euphoria-v2/work/leadjin/ops/backup-leadjin.sh` |
| Backup log | `/home/euphoria/euphoria-v2/work/leadjin/backups/backup.log` |
| Local backup tree | `/home/euphoria/euphoria-v2/work/leadjin/backups` |
| Mirror backup tree | `/home/euphoria/euphoria-v2/work/backups/leadjin` |
| Quarantine | `/home/euphoria/euphoria-v2/work/leadjin/backups/_corrupt-20261209` |
| Live service | `euphoria-leadjin.service` on port 3001 (not touched) |

---

## 2. What already exists (and this lane adds)

The backup unit is a user-systemd oneshot triggered hourly:

- `/home/euphoria/.config/systemd/user/euphoria-leadjin-backup.timer` — `OnCalendar=hourly`, `AccuracySec=1min`, `Persistent=true`, `Unit=euphoria-leadjin-backup.service`.
- `/home/euphoria/.config/systemd/user/euphoria-leadjin-backup.service` — `Type=oneshot`, runs `/bin/bash /home/euphoria/euphoria-v2/work/leadjin/ops/backup-leadjin.sh` as the `euphoria` user.
- `ops/backup-leadjin.sh` — takes an online `sqlite3 .backup` of the live DB, runs `PRAGMA integrity_check`, enforces the floor, mirrors the file, prunes retention, and appends one `OK`/`FAIL` line to `backups/backup.log`.

The floor in the backup script is **source-relative**, not a fixed tiny number:

- The copy must have at least the source's non-`sqlite_` table count.
- The copy must have at least 90% of the source's total rows.
- `PRAGMA integrity_check` must be `ok`.
- A fixed `10 tables / 100 rows` floor existed before 2026-12-09 and was rejected in review (O-F02) because it is far below the live schema; it was replaced by the source-relative check above. The drill still applies an absolute sanity floor (10 table objects, 10 non-sqlite tables, 100 total rows) so an empty/quarantine/4 KiB file cannot pass, but the meaningful floor is the source-relative one plus exact count equality with the backup.

This lane adds:

- `backup/restore-drill.sh` — the restore-side drill and receipt.
- This runbook — the retention policy and the operating procedure.
- The real drill receipt line.

---

## 3. Schedule

| Job | Trigger | Cadence | Effect |
|---|---|---|---|
| Backup | `euphoria-leadjin-backup.timer` → `euphoria-leadjin-backup.service` → `ops/backup-leadjin.sh` | Hourly (`OnCalendar=hourly`, `Persistent=true`, `AccuracySec=1min`) | Online `.backup` of the live DB, integrity/floor check, mirror, prune, `OK`/`FAIL` log line. The app is not stopped. |
| Restore drill | Manual, owner/operator-triggered | Monthly, after the monthly backup is verified; also after any backup/restore incident, schema migration, or restore-to-live | Restores the newest verified backup to a temp dir, verifies, appends a receipt line. No service impact. |

The backup is automated; the drill is a deliberate human/owner-triggered job because it is evidence and because a live restore decision must never be automated. The monthly receipt is the lane's VERIFY artifact.

Recommended operating rhythm:

1. The hourly backup runs unattended. Read `backup.log` for `OK`/`FAIL` after any incident.
2. Once a month (and after any relevant event), run the drill (section 4).
3. Confirm the newest receipt line is `PASS` and the backup/log counts match.
4. If the drill is `FAIL`, follow section 7 before treating the backup set as healthy.

---

## 4. Retention policy

Retention is enforced by the backup job for snapshots; the drill is read-only and does not prune anything.

| Asset | Location | Retention | Mechanism / notes |
|---|---|---|---|
| Local snapshots | `/home/euphoria/euphoria-v2/work/leadjin/backups` | 72 newest `leadjin-*.db` (≈ 3 days at hourly cadence) | `ops/backup-leadjin.sh` keeps the newest 72 by mtime and deletes the rest (`KEEP_LOCAL=72`). Receipts/log/quarantine are not matched by the `leadjin-*.db` prune. |
| Mirror snapshots | `/home/euphoria/euphoria-v2/work/backups/leadjin` | 14 newest `leadjin-*.db` (≈ 14 hours at hourly cadence) | Same script, `KEEP_MIRROR=14`. The mirror is a secondary copy, not a long-term archive. |
| Quarantine / rejected files | `.../backups/_corrupt-YYYYMMDD/` and any `*.rejected-*` | Retained for the incident/evidence window, then per owner/Founder decision | The backup script deletes its own failed output; historical 0-byte/4 KiB corrupt files are quarantined, never selected by the drill. Do not delete the only evidence copy without owner approval. |
| Backup log | `.../backups/backup.log` | Append-only; retained with the local backup tree | The script appends `OK`/`FAIL` lines; it does not rotate/truncate the log. Retention follows the backup tree/owner policy. |
| Drill receipts | `docs/transformation/evidence/L14.3/drill-receipts.jsonl` | Append-only; one JSON object per line; never pruned automatically | Retain all receipts for the life of the lane and at least 180 days after the lane closes (or per the Founder's evidence policy). The receipt is the audit trail; a missing receipt is not a drill. |
| Temporary restored copies | `/tmp/leadjin-restore.XXXXXX/` | Deleted by the script on exit by default (`KEEP_RESTORED=0`) | Set `KEEP_RESTORED=1` only for deliberate debugging; delete the directory after review. The temp dir is throwaway and never the live path. |

Rules:

- Prune by count, newest first, and never prune the newest snapshot, the last known-good snapshot, the mirror's only copy, the log, or any receipt.
- A failed backup is deleted/quarantined by the backup script; a drill must not delete backups. If a backup is suspect, move it to quarantine (rename) rather than delete it, so the incident has evidence.
- Retention does not cure a bad backup: the floor and the drill decide whether a snapshot is usable. Keep enough old copies that a failed newest does not leave the estate with no known-good backup.

---

## 5. Restore-drill procedure (throwaway, no live impact)

### 5.1 Prerequisites

- `bash`, `sqlite3`, `sha256sum`, `stat`, `jq` on the `PATH`.
- Read access to the backup directory and the chosen backup file.
- Write access to the receipt path (default: `docs/transformation/evidence/L14.3/drill-receipts.jsonl` in the lane worktree).
- The script never starts/stops/restarts a service and never touches port 3001.

### 5.2 Run the drill

From the lane worktree (or any checkout of `transform/L14.3`):

```sh
cd /home/euphoria/euphoria-v2/work/leadjin/lane-L14.3-app
./backup/restore-drill.sh
```

Defaults:

- `BACKUP_DIR`: the sibling `../backups` when it exists (the live backup tree for this repo layout), otherwise `<repo>/backups`.
- `LIVE_DB`: `/home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db` (used only for refusal checks; never written).
- Receipt: `docs/transformation/evidence/L14.3/drill-receipts.jsonl`.
- Temp restore dir: a fresh `mktemp -d /tmp/leadjin-restore.XXXXXX`, removed on exit by default.

Useful variants:

```sh
# Inspect candidates with counts/integrity/log status
./backup/restore-drill.sh --list

# Drill a specific backup (e.g. the previous good one when the newest is suspect)
./backup/restore-drill.sh --backup /home/euphoria/euphoria-v2/work/leadjin/backups/leadjin-20261211T230003.db

# Explicit backup directory / receipt path
BACKUP_DIR=/home/euphoria/euphoria-v2/work/leadjin/backups \
  ./backup/restore-drill.sh --receipt /tmp/drill-receipt.jsonl

# Keep the restored copy for debugging (then delete it after review)
./backup/restore-drill.sh --keep-restored
```

The script selects the newest `*.db` in `BACKUP_DIR` (maxdepth 1), excluding the live DB by realpath and names containing `rejected`, `damaged`, or `corrupt`. It does not select from subdirectories such as `_corrupt-YYYYMMDD`. With `--backup`, that file is used directly (still refused if it is the live DB).

### 5.3 What the script does, step by step

1. Refuse before writing if the selected backup is the live DB, if the temp parent is inside the live application directory, or if the restore destination would be the live DB / already exists. Exit 2 with a FAIL receipt reason.
2. Preflight the backup: exists/readable, non-empty, `PRAGMA integrity_check` = `ok`, non-sqlite table count and total-row counts, and the absolute floor (≥10 table objects, ≥10 non-sqlite tables, ≥100 total rows). A source below the floor is a FAIL, not a restore.
3. Corroborate against `backup.log` when an `OK` line exists for that exact filename: the log's SHA-256, bytes, table count, and row count must match the file. A mismatch is a FAIL (`log-mismatch`). No log line is a warning (`log_match: "missing"`), not an automatic fail, but the receipt says so.
4. Restore with `sqlite3 "$BACKUP" ".backup '$RESTORED'"` into the fresh temp directory.
5. Run `PRAGMA integrity_check` on the restored copy.
6. Count tables (all objects and non-`sqlite_`) and rows (all tables and non-`sqlite_`), plus `leads` and `users`, on both the backup and the restored copy.
7. Require: restored integrity `ok`; restored counts exactly equal the backup counts (tables_all/app, rows_all/app, leads, users); the restored copy clears the absolute floor and the source-relative floor (non-sqlite tables ≥ source, total rows ≥ 90% of source rows); and the log match is not false.
8. Append one compact JSON object to the receipt JSONL and print it. Exit 0 on PASS, 1 on FAIL, 2 on refusal/usage error. The temp directory is removed by default; the receipt records the path that was used and `kept: 0`.

### 5.4 Receipt format

One line per run, compact JSON, appended to `docs/transformation/evidence/L14.3/drill-receipts.jsonl`. Key fields:

- `ts` — UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
- `lane` — `L14.3`.
- `result` — `PASS` or `FAIL`.
- `backup` — selected file path, name, bytes, SHA-256.
- `source_counts` — tables_all/app, rows_all/app, leads, users measured on the backup.
- `restored` — temp path, `kept`, integrity_check, and the same counts measured on the restored copy.
- `floor` — absolute thresholds, the 9/10 row ratio, and the source/restored app-table and total-row values used by the relative check.
- `checks` — `integrity_ok`, `counts_match_backup`, `floor_ok`, `log_match` (or `"missing"`).
- `log` — the matching `OK` line, its parsed tables/rows/SHA/bytes, and `match` (or `null`).
- `fail_reasons` / `warnings` — human-readable reasons.

The real receipt line from 2026-12-12 (paste exactly; it is the monthly drill evidence):

```
{"ts":"2026-12-12T02:06:09Z","lane":"L14.3","result":"PASS","backup":{"path":"/home/euphoria/euphoria-v2/work/leadjin/backups/leadjin-20261212T050003.db","name":"leadjin-20261212T050003.db","bytes":675840,"sha256":"29b2199e7036651f84f79e477165776bbf932593fe5cf4275c2d1424ab83d92c"},"source_counts":{"tables_all":54,"tables_app":53,"rows_all":243,"rows_app":223,"leads":8,"users":69},"restored":{"path":"/tmp/leadjin-restore.1c8pbY/leadjin_restored.db","kept":0,"integrity_check":"ok","tables_all":54,"tables_app":53,"rows_all":243,"rows_app":223,"leads":8,"users":69},"floor":{"min_tables_all":10,"min_tables_app":10,"min_rows_all":100,"row_ratio":"9/10","source_tables_app":53,"source_rows_all":243,"restored_tables_app":53,"restored_rows_all":243},"checks":{"integrity_ok":true,"counts_match_backup":true,"floor_ok":true,"log_match":true},"log":{"line":"2026-12-12T05:00:03+03:00 OK file=leadjin-20261212T050003.db bytes=675840 sha256=29b2199e7036651f84f79e477165776bbf932593fe5cf4275c2d1424ab83d92c integrity=ok tables=54 rows=243","tables":54,"rows":243,"sha256":"29b2199e7036651f84f79e477165776bbf932593fe5cf4275c2d1424ab83d92c","bytes":675840,"match":true},"fail_reasons":[],"warnings":[]}
```

Exit codes: `0` PASS, `1` FAIL, `2` REFUSED/usage. A `FAIL` or refusal still appends a receipt line so the event is auditable; a missing/unwritable receipt is itself an operational defect (treat as unknown/FAIL and fix before recording the month as drilled).

### 5.5 Negative tests (run these when the script changes)

| Scenario | Invocation | Expected | Observed |
|---|---|---|---|
| Selected backup is the live DB | `BACKUP=/home/.../app/leadjin.db ./backup/restore-drill.sh` | exit 2, no restore | exit 2, `backup-is-live-db` |
| Temp parent inside the live app dir | `TMPDIR=/home/.../app ./backup/restore-drill.sh` | exit 2, no temp created | exit 2, `tmpdir-inside-live-app` |
| 0-byte quarantined backup | `--backup .../_corrupt-20261209/leadjin-20261208T200003.db` | exit 1, no restore | exit 1, `backup-empty` |
| 4 KiB quarantined backup (0 tables) | `--backup .../_corrupt-20261209/leadjin-20261209T000003.db` | exit 1, no restore | exit 1, `source-below-floor: tables_all=0 ...` |

These tests write to a separate `--receipt` file (e.g. `/tmp/...`), not the monthly receipt, unless the operator deliberately wants the failure in the audit log.

---

## 6. Live restore procedure (owner-approved, never automated)

The drill is not a live restore and must not be pointed at the live database. A live restore overwrites the live database and is a separate, incident-driven operation with explicit owner/Founder approval for anything touching client data. Follow `docs/RESTORE.md` section 4 for the full commands; the summary is:

1. **Decide.** Code-only regression → revert/restart, no data restore. Collapsed/truncated/corrupt DB → restore from a verified backup. Bad deploy with schema/data changes → restore the pre-deploy backup and revert the code to the version that was live when that backup was taken.
2. **Stop the app** so no writes are in flight: `systemctl --user stop euphoria-leadjin.service` and confirm it is inactive.
3. **Pre-restore snapshot** (the rollback of the rollback): with the service stopped, `sqlite3 <live db> ".backup '$PRE'"`, `chmod 600`, and verify `PRAGMA integrity_check` = `ok`. Keep the pre-restore snapshot until the restore is verified and the incident closes.
4. **Choose the candidate** by sha256/log line, size, table count, key counts, and intent (pre-reset vs post-reset). Do not restore a post-reset empty backup if the intended state is the pre-reset data; decide with the incident owner. Never select from `_corrupt` or a `rejected` file.
5. **Replace the database**: remove stale `-wal`/`-shm` next to the live DB, copy the verified snapshot to the live path, `chmod 600`, and ensure ownership is the service user (`euphoria`).
6. **Start and verify**: start `euphoria-leadjin.service`, wait for `/api/health` with `db: connected`, run `PRAGMA integrity_check` and the key counts on the live DB, check logs for `[FATAL]`/`DATABASE INTEGRITY REFUSAL`/migration errors. Pass criteria: active/running, health connected, integrity ok, counts equal the intended state, no fatal errors.
7. **Refresh backups** and keep the pre-restore snapshot until the next good backup is verified.
8. **Record** the candidate, time, pre-restore snapshot, approval reference, post-restore counts, and result on the Hermes board and in the lane evidence.

Rollback: if the app fails to boot or counts are wrong, stop it, restore the pre-restore snapshot (remove stale `-wal`/`-shm`, copy back, chmod, start), and if that also fails, stop and escalate — do not loop restarts. Never leave a bad file named `leadjin.db`; move failed candidates to `.rejected-<timestamp>` rather than deleting them.

A restored older database runs the app's additive safe migrations; a migration failure is stop-and-escalate, not a restart loop. Do not mix a newer backup with older code unless the incident owner decides the pair is consistent.

---

## 7. What to do on FAIL

Treat a drill FAIL or refusal as a real finding: do not deploy, do not restart the service, and do not restore over the live database. Read the receipt's `result`, `fail_reasons`, `checks`, `floor`, `log`, and `backup` fields, then use the table:

| Receipt signal | Likely cause | Action | Escalation |
|---|---|---|---|
| `backup-is-live-db`, `tmpdir-inside-live-app`, `restore-dest-is-live-db` | The invocation pointed at the live DB or a temp dir inside the live app | Fix the invocation. Do not bypass the guard. Re-run with a real backup file/dir and a temp dir under `/tmp`. | None if corrected; log the refusal. |
| `backup-empty`, `source-integrity-fail`, `source-below-floor`, `below-floor`, `restored-integrity-fail` | Corrupt/empty/0-table/4 KiB backup, failed `.backup`, disk-full/interrupted restore, or a bad source | Move the file to quarantine (rename `.rejected-<timestamp>` or into `_corrupt-YYYYMMDD`); keep evidence. Check `backup.log` for the matching `OK`/`FAIL` line. Run `--list`. If the newest is bad, drill the previous good backup with `--backup`. If no good backup passes, escalate. | Founder/incident owner; phobia (reliability seat) for the backup pipeline. Consider the mirror/last known-good. |
| `counts-do-not-match-backup` | Restore copy differs from the backup (disk full, interrupted copy, bad backup) | Check `df -h` and free space; re-run. If it persists, treat the backup as suspect, quarantine it, and drill the previous good backup. | Founder/incident owner if the good backup also fails. |
| `log-mismatch` | The file is not the logged backup (stray/replaced file, truncated/corrupt replacement) | Quarantine the file; use the logged backup from `backup.log`. If no matching OK line exists, escalate; do not invent a receipt. | phobia/Founder if the log and the file cannot be reconciled. |
| Missing/unwritable receipt | Drill did not produce evidence; path/permissions problem | Treat as FAIL/unknown. Fix the receipt path/permissions and re-run. Do not mark the month as drilled without a receipt line. | Operator; Founder if the receipt cannot be written. |

Additional rules:

- A PASS is for the backup that was drilled. If the newest backup is bad and the drill used an older good backup via `--backup`, record both the FAIL for the newest and the PASS for the older; the backup pipeline issue is separate and must be reported.
- If the drill PASSes but the live DB is bad, the backup is good; the live DB may have changed/reset after the backup. Preserve the live DB, take a pre-restore snapshot, decide with the incident owner, and restore only with approval per section 6.
- If the newest backup fails but an older good backup exists, the monthly drill can be completed on the newest good backup and the FAIL recorded; do not silently pretend the newest passed.
- Never delete the only good backup or the only receipt to make a check pass. Move suspect files aside; keep the evidence.
- After any FAIL, re-run the drill after the backup/restore situation is corrected; the receipt JSONL keeps the history, including the FAIL.

---

## 8. Verification and acceptance

- Real drill: 2026-12-12T02:06:09Z, backup `leadjin-20261212T050003.db` (675,840 bytes, SHA-256 `29b2199e...d92c`), restored 54/53 tables, 243/223 rows, 8 leads/69 users, integrity `ok`, log match, PASS, exit 0. The temp copy was removed (`kept: 0`).
- Negative tests: live-DB backup refusal (exit 2), temp-inside-live refusal (exit 2), 0-byte quarantine FAIL (exit 1), 4 KiB/0-table quarantine FAIL (exit 1).
- The receipt JSONL contains the real PASS line; the test FAIL/refusal lines were written to a separate `/tmp` receipt so the monthly receipt stays clean.
- CI: see `docs/transformation/evidence/L14.3/report.md` for the pushed SHA, remote SHA, and CI run id/conclusion. Note: `app/.github/workflows/ci.yml` triggers on `push: branches: [main]` and `pull_request`; a branch push alone does not create a workflow run. If no run is present, the conclusion is "not triggered" and the PR/merge path is what runs CI.

---

## 9. References

- `docs/RESTORE.md` — live restore/rollback procedure, RPO/RTO, failure modes.
- `docs/RUNBOOK.md` — service/deploy operations, backup log reading.
- `work/leadjin/ops/backup-leadjin.sh` — the backup unit's script (floor, mirror, retention, log).
- `docs/transformation/evidence/L14.3/report.md` — lane report, receipt, push/CI record.
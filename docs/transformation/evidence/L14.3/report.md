# L14.3 — Scheduled Backups and Restore Drills: Lane Report

**Lane:** L14.3 · Plan row: "Scheduled backups and restore drills" (size M; jobs + runbook)
**Branch:** `transform/L14.3` (rebased onto `origin/transform/main` @ `2106bbd`)
**Base:** task-specified `a12d867` (now 30 commits behind the integration tip; see "Rebase" below)
**Status:** deliverables and real drill complete locally; **push/CI blocked in this delegated child by the OMH PR-delivery gate** — parent session must push. No remote SHA or CI run exists yet.
**Date:** 2026-12-12 (+03)

---

## 1. Outcome

- `backup/restore-drill.sh` — restores the newest verified backup into a throwaway `/tmp` directory, checks integrity, exact counts, and the documented floor, and appends one compact JSON receipt line to `docs/transformation/evidence/L14.3/drill-receipts.jsonl`. It refuses the live DB / a temp dir inside the live app directory and never writes to or restarts the live service.
- `docs/transformation/BACKUP-RUNBOOK.md` — schedule, retention policy (72 local / 14 mirror), drill procedure, receipt schema, live-restore procedure (owner-approved, never automated), and a FAIL decision table.
- `docs/transformation/evidence/L14.3/drill-receipts.jsonl` — one real PASS line from the 2026-12-12 drill (the test FAIL/refusal lines were written to a separate `/tmp` receipt so the monthly receipt stays clean).
- `docs/transformation/evidence/L14.3/report.md` — this report.

Real drill: **PASS**, exit 0, on `leadjin-20261212T050003.db` (675,840 bytes, SHA-256 `29b2199e7036651f84f79e477165776bbf932593fe5cf4275c2d1424ab83d92c`). Restored copy: 54/53 tables, 243/223 rows, 8 leads, 69 users, `integrity_check=ok`, exact count match, log match, floor ok. The temp copy was removed (`kept: 0`).

Negative tests: live-DB backup refusal (exit 2), temp-inside-live refusal (exit 2), 0-byte quarantine FAIL (exit 1), 4 KiB/0-table quarantine FAIL (exit 1).

**Push/CI:** blocked. This is a delegated child; the OMH PR-delivery gate refuses the push and states: "A delegated child does not carry the PR delivery grant: return the prepared branch and commits to the parent session, which pushes and opens the pull request." No push ran, so there is no remote SHA and no CI run id/conclusion. See section 6.

---

## 2. Real drill receipt (paste exactly)

The line below is the single line in `docs/transformation/evidence/L14.3/drill-receipts.jsonl` at the time of writing:

```
{"ts":"2026-12-12T02:06:09Z","lane":"L14.3","result":"PASS","backup":{"path":"/home/euphoria/euphoria-v2/work/leadjin/backups/leadjin-20261212T050003.db","name":"leadjin-20261212T050003.db","bytes":675840,"sha256":"29b2199e7036651f84f79e477165776bbf932593fe5cf4275c2d1424ab83d92c"},"source_counts":{"tables_all":54,"tables_app":53,"rows_all":243,"rows_app":223,"leads":8,"users":69},"restored":{"path":"/tmp/leadjin-restore.1c8pbY/leadjin_restored.db","kept":0,"integrity_check":"ok","tables_all":54,"tables_app":53,"rows_all":243,"rows_app":223,"leads":8,"users":69},"floor":{"min_tables_all":10,"min_tables_app":10,"min_rows_all":100,"row_ratio":"9/10","source_tables_app":53,"source_rows_all":243,"restored_tables_app":53,"restored_rows_all":243},"checks":{"integrity_ok":true,"counts_match_backup":true,"floor_ok":true,"log_match":true},"log":{"line":"2026-12-12T05:00:03+03:00 OK file=leadjin-20261212T050003.db bytes=675840 sha256=29b2199e7036651f84f79e477165776bbf932593fe5cf4275c2d1424ab83d92c integrity=ok tables=54 rows=243","tables":54,"rows":243,"sha256":"29b2199e7036651f84f79e477165776bbf932593fe5cf4275c2d1424ab83d92c","bytes":675840,"match":true},"fail_reasons":[],"warnings":[]}
```

Key values: 54 table objects / 53 non-sqlite tables; 243 total rows / 223 non-`sqlite_` rows; leads 8; users 69; backup and restored counts identical; log line `OK ... tables=54 rows=243` matches the file's SHA/bytes; PASS.

The drill command was:

```sh
cd /home/euphoria/euphoria-v2/work/leadjin/lane-L14.3-app
./backup/restore-drill.sh
```

Defaults resolved to the sibling live backup tree (`../backups`) and the lane receipt path. The temp dir was `/tmp/leadjin-restore.1c8pbY` and was deleted on exit.

---

## 3. Negative / refusal tests (separate `/tmp` receipts)

| Scenario | Invocation | Exit | Receipt reason |
|---|---|---|---|
| Selected backup is the live DB | `BACKUP=/home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db ./backup/restore-drill.sh --receipt /tmp/l143-tests2.jsonl` | 2 | `backup-is-live-db: .../app/leadjin.db` |
| Temp parent inside the live app dir | `TMPDIR=/home/euphoria/euphoria-v2/work/leadjin/app ./backup/restore-drill.sh --receipt /tmp/l143-tests2.jsonl` | 2 | `tmpdir-inside-live-app: .../app` |
| 0-byte quarantined backup | `--backup .../backups/_corrupt-20261209/leadjin-20261208T200003.db` | 1 | `backup-empty: ...` |
| 4 KiB quarantined backup (0 tables) | `--backup .../backups/_corrupt-20261209/leadjin-20261209T000003.db` | 1 | `source-below-floor: tables_all=0 tables_app=0 rows_all=0` |

These prove the two required refusals (live DB path; no write into the live app/live DB path) and the FAIL path for empty/0-table backups. The main monthly receipt contains only the real PASS line.

---

## 4. Retention and schedule (summary; full policy in the runbook)

- Backup: hourly via `euphoria-leadjin-backup.timer` (`OnCalendar=hourly`, `Persistent=true`, `AccuracySec=1min`) → `euphoria-leadjin-backup.service` → `ops/backup-leadjin.sh`. The app is not stopped.
- Local retention: 72 newest `leadjin-*.db` (≈ 3 days). Mirror: 14 newest (≈ 14 hours). Prune by count, newest first; never prune the newest, the last known-good, the log, or any receipt.
- Floor: source-relative (copy ≥ source non-sqlite tables, ≥ 90% of source rows) plus an absolute sanity floor (≥10 table objects, ≥10 non-sqlite tables, ≥100 rows). The old fixed 10/100 floor was replaced after review O-F02 because it was below the live schema.
- Drill receipts: append-only JSONL, one line per run, never pruned automatically; retain for the lane and at least 180 days after closure (or per the Founder's evidence policy). Temp restore dirs are deleted by the script by default.
- Drill cadence: manual monthly after the monthly backup is verified, plus event-driven after incidents/schema changes/restore-to-live.

---

## 5. Rebase / base note

The task specified base `a12d867`. The local `transform/L14.3` branch was pre-created at `a12d867`, which is 30 commits behind `origin/transform/main` (`2106bbd` as of 2026-12-12). The first push attempt was blocked by the pre-push Foreman gate, which saw the later test files (`app/tests/harness-health.ts`, `app/tests/harness-signal-selftest.test.ts`, `app/tests/l1-5-token-hashing.test.ts`, `app/tests/l1-6-security.test.ts`) as deletions relative to the integration tip. The fix was to rebase the lane onto the current integration tip, not to bypass the gate:

```
git fetch origin transform/main
git rebase origin/transform/main
```

The branch is now `2106bbd` + one commit (`d3a8b38`, the script/runbook/receipt), ahead 1. The task-specified base is recorded here for audit; the rebase is required for a clean push/CI against the current integration branch.

---

## 6. Push and CI status — blocked, not done

**Prepared branch:** `transform/L14.3`, local commits:
- `d3a8b38` — L14.3: add restore drill, retention runbook, and real drill receipt (script, runbook, receipt JSONL).
- `0d057d7` — this report commit; a metadata-only follow-up may replace this self-reference placeholder without changing the report content.

**Push attempt:** `git push -u origin transform/L14.3` was blocked by the OMH PR-delivery gate in this delegated child:

```
[OMH PR delivery] Nobody can answer a confirmation in this session, so OMH did not run a push to anything but a branch under the bot's prefix on origin. That is never run without a person, whatever the PR delivery grant says (state: off). Hand it to a person's turn with the evidence. A blocked call did not run.
```

The gate's specific guidance: a delegated child does not carry the PR delivery grant; return the prepared branch and commits to the parent session, which pushes and opens the pull request.

- **Pushed SHA:** none — the push did not run.
- **Remote SHA:** none — `origin/transform/L14.3` does not exist (the push was blocked before any ref update).
- **CI run id / conclusion:** none — no workflow run. `app/.github/workflows/ci.yml` triggers on `push: branches: [main]` and `pull_request`; a branch push alone does not create a run, and no PR exists yet.

**Next action (parent session):** under its own PR-delivery/attended rules, run one `git push -u origin transform/L14.3` from this branch (or a worktree of it), then open a PR to `transform/main` if CI is required. After the push, record the pushed SHA, remote SHA, and CI run id/conclusion here; do not force-push. If the parent prefers a person's turn, hand off the prepared branch/commits with this report. The code/runbook/receipt are complete and committed locally; only the publication step is blocked by the delegated-child gate.

---

## 7. Scope, limits, and what was not checked

- The live database, live service on port 3001, and systemd backup unit were read-only references. No write, restart, restore-over-live, or test server was performed. The drill used a backup file and a `/tmp` directory only.
- No live restore was attempted or claimed. The runbook's live-restore section is a procedure for a separate, owner-approved operation.
- No secrets were printed or committed. The diff contains the script, runbook, receipt JSONL, and this report; no `.env`, key, or credential material.
- Not done: push to origin (blocked by the delegated-child gate), remote SHA, CI run id/conclusion, PR creation (blocked by the same gate), live restore test, service restart.
- Worktree path: the requested `/home/euphoria/euphoria-v2/work/leadjin/lane-L14.3` was occupied by a stale worktree of the monorepo `euphoria-v2` repo (branch `transform/L14.3`, commit `3f6d5c0`, 2026-12-10). This lane worktree is `/home/euphoria/euphoria-v2/work/leadjin/lane-L14.3-app` on `app` branch `transform/L14.3`. The branch and commit are what matter for the parent's push; the path difference is a workspace collision, not a content difference.
- The script's default backup dir is the sibling `../backups` when it exists (the live backup tree for this repo layout), otherwise `<repo>/backups`. The real drill used the live backup tree read-only.

---

## 8. Commands run (evidence)

- `git -C app worktree add .../lane-L14.3-app transform/L14.3` (the exact `lane-L14.3` path was occupied; used `lane-L14.3-app`).
- `./backup/restore-drill.sh --list` — newest backup `leadjin-20261212T050003.db`, 54/53 tables, 243/223 rows, leads 8/users 69, integrity ok, log-ok.
- `./backup/restore-drill.sh` — exit 0, PASS, receipt line in section 2.
- Refusal/FAIL tests with `--receipt /tmp/l143-tests2.jsonl` / `/tmp/l143-tests3.jsonl` — exits 2/2/1/1 as in section 3.
- `git fetch origin transform/main && git rebase origin/transform/main` — clean rebase onto `2106bbd`.
- `git commit` — `d3a8b38` (code/runbook/receipt); this report is a follow-up commit.
- `git push -u origin transform/L14.3` — blocked by the OMH PR-delivery gate; no ref update, no CI run.
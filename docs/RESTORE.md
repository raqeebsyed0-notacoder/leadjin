---
product: leadjin
type: runbook
updated: 2026-12-21
---

# RESTORE — LeadJin database restore and cutover

Scope: restoring the LeadJin runtime database from an hourly backup, and the cutover that goes
with it. This page is the restore half of the deploy/rollback runbook (`RUNBOOK.md`); it does not
replace the deploy or rollback sections.

A restore is a file operation plus a verified cutover. A restored file that has never been opened
and counted proves nothing, so every restore ends with counts and hashes against its source.

## When this applies

- Bad or corrupted deploy wrote data that must be undone.
- A backup is the only known-good copy after data loss or corruption.
- The owner asks for a rollback to a previous data state.

A restore is **not** the first move for a bad code release: revert the commit first
(`RUNBOOK.md` §4) and only restore data if the code and schema cannot work with the current data.
A destructive migration is not reversed by a revert.

## Pre-checks (do these before touching anything)

1. Identify the source: the runtime DB is `work/leadjin/app/leadjin.db` (`DATABASE_PATH` in
   `euphoria-leadjin.service`). Backups live in `work/leadjin/backups/`.
2. Take a snapshot of whatever is live now, before overwriting it:
   `sqlite3 "file:<current>?mode=ro" ".backup '<snapshot>'"`.
3. Check the candidate backup:
   - `PRAGMA integrity_check;` → `ok`
   - table count and row count are at least the source's table count and 90% of its rows.
     The backup script enforces this floor and deletes a backup that fails it (this is what
     stopped the empty backups behind defect D-6).
4. Confirm the backup is from a code version compatible with the deployed code. A schema older or
   newer than the running build may need migrations; do not guess.

## Offline restore (scratch path, no service impact)

Use this to prove a backup is complete before any cutover.

```sh
RUN=/tmp/restore-drill
SRC=/home/euphoria/euphoria-v2/work/leadjin/app/leadjin.db
mkdir -p "$RUN/source" "$RUN/restore"

# consistent snapshot of the live DB, read-only, WAL included
sqlite3 "file:$SRC?mode=ro" ".timeout 20000" ".backup '$RUN/source/leadjin.db'"

# restore the candidate backup (or the snapshot) to a fresh path
cp -p "$CANDIDATE.db" "$RUN/restore/leadjin.db"
rm -f "$RUN/restore/leadjin.db-wal" "$RUN/restore/leadjin.db-shm"

# verify the copy opens standalone and matches its source
sqlite3 "$RUN/restore/leadjin.db" "PRAGMA integrity_check;"
sqlite3 "$RUN/restore/leadjin.db" ".schema" | sha256sum
sqlite3 "$RUN/restore/leadjin.db" ".dump"  | sha256sum
# per-table counts must be identical source vs copy; diff the two count files
```

A restored copy is only accepted when: table set identical, every per-table count identical,
`integrity_check` ok, and `.schema`/`.dump` sha256 identical to the source. See
`ops/restore-receipt-2026-12-21.md` for a passed drill.

## Live cutover (owner-approved)

The host rule forbids starting servers from this seat. A cutover is run by the owner or an
approved operator:

1. Stop the service (`systemctl --user stop euphoria-leadjin.service`).
2. Move the current DB aside (do not delete): `mv leadjin.db leadjin.db.pre-restore-<timestamp>`.
   Also move any `-wal`/`-shm` beside it.
3. Copy the verified restored file to `leadjin.db`, mode 600, with no `-wal`/`-shm`.
4. Start the service and check `/api/health/ready` (dependency check, not just liveness).
5. Spot-check the counts you verified before the cutover, and one business query per critical
   table (leads, users, email_queue).
6. If anything is wrong, stop and restore the pre-restore snapshot. Record both paths.

The restored file must be paired with the code version that wrote it. If the code is newer, run
the normal migration path and re-verify; a restore does not downgrade the schema.

## Failure modes

- **Backup smaller than the source or with fewer tables:** refuse it. This was the D-6 failure —
  a 4 KB file passed `integrity_check` with 0 tables while the log claimed 53. The floor check
  now rejects it; the file is deleted, not kept.
- **Restored copy opens but has zero rows in a table that must be non-empty:** compare against the
  source, not against a fixed number. A freshly reset database legitimately has zero rows in
  content tables; the floor scales with the source.
- **Stale WAL:** remove `-wal`/`-shm` only after the copy is verified standalone; a stale WAL
  beside a restored file can replay old pages.
- **Cutover fails to boot:** stop, restore the pre-restore snapshot, and record why. Do not loop
  restarts.

## Drill record — 2026-12-21 (O3)

**PASS.** Source `work/leadjin/app/leadjin.db` and backup `leadjin-20261221T130003.db`; both
restored to scratch paths.

| Stage | Source tables → restored | Source rows → restored | Counts diff | integrity | schema sha256 | dump sha256 |
|---|---|---|---|---|---|---|
| A — live runtime DB | 68 → 68 | 1,527 → 1,527 | empty | ok | `0eb6bd14915af431f0edff289b3b1133303a1104235fba6364b5fdbd1baf139d` | `686e4f17da01421873fcad0bda6d8893bca4684d4dad2ff5ae7d238d29873dc2` |
| B — backup control | 68 → 68 | 1,527 → 1,527 | empty | ok | same | same |

Live runtime DB main file: 1,126,400 bytes, sha256 `577e9c967d5b85c4fa75c9f9efdf6a7cf03f474ba090e5494c9cbceaa8906b38`
before and after (unchanged). Receipt: `ops/restore-receipt-2026-12-21.md`.

What this proves: the current backup restores completely and standalone; a restore is not a restore
of nothing. What it does not prove: no live cutover was run, so boot compatibility and RPO/RTO for
a cutover remain unmeasured.
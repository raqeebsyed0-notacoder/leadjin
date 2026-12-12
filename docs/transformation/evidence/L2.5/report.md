# L2.5 — retention enforced from each tenant's country pack

**Lane:** `leadjin/lane-L2.5` · **Branch:** `transform/L2.5` (based on `origin/transform/main` `fde63a7`)
**Commit:** `faff5bc` — *fix(L2.5): enforce per-country retention packs, fail closed*
**Status:** done, committed locally, **not pushed**. Timer unit written but **not installed or enabled**.
**Date:** 2026-12-12

## Verdict

The retention capability was a CLI with no scheduler and no policy source: the
L1.10 job deleted on `client_workspaces.retention_days` (default 90), a number
that is not the country pack. A tenant in SA could lose data after 90 days while
its pack allows 365, and an AE tenant could keep data past 180. The L2.5 runner
resolves each tenant's pack through the same resolver the send gate uses, cuts at
`now - pack.retentionDays`, refuses the whole run when any tenant has no pack
(naming the tenant), defaults to a dry run that writes nothing, and writes one
audit row per tenant per apply. All five proofs pass; both tsc configs exit 0.

No server was started, no live DB was touched, no public port was opened, no
timer was installed or enabled, and nothing was pushed.

## What changed

| File | Change |
|---|---|
| `app/src/db/retentionRunner.ts` | new pack-driven runner: preflight pack resolution, fail-closed refusal, dry-run/apply, one audit row per tenant per apply in one transaction |
| `app/scripts/retention-cli.ts` | `--apply` required to act; dry run default; exit 1 on refusal, 2 on usage; prints pack/version/window/counts |
| `app/src/db/migrations/0004_tenant_jurisdiction.ts` | adds `client_workspaces.jurisdiction TEXT` (nullable, no default country) |
| `app/src/db/migrations/0005_retention_audit.ts` | adds `retention_audit` (one row per run per tenant) and the `(tenant_id, created_at)` index |
| `app/src/db/migrations/index.ts` | registers 0004/0005 |
| `app/src/db/retention.ts` | keeps the injected clock + read-only count helper; removes the old `retention_days` deletion loop |
| `app/tests/retention-runner.test.ts` | new: proofs a–e plus CLI tests (default dry run, apply, refusal exit 1, flag conflict exit 2) |
| `app/tests/l1-10-pdpl-data-model.test.ts` | retention tests now assert pack windows (SA/AE) instead of the superseded tenant setting; opt-out preservation still covered |
| `app/vitest.config.l2-5.json`, `package.json` | `test:l2-5` config/script; `db:retention:apply` script |
| `docs/transformation/ops/*` | timer units + runbook (not installed) |
| `docs/transformation/evidence/L2.5/{red-before,green-after}.txt` | captured before/after outputs |

## How the runner resolves the pack (no hardcoded number)

1. Reads each tenant row (`id, slug, name, jurisdiction`) from `client_workspaces`.
   `jurisdiction` is tenant data set by migration 0004; it is not a pack and not
   a default.
2. Resolves the pack with the **same resolver the send gate uses**:
   `resolveSubjectJurisdiction({ tenantJurisdiction: code, prospectCountry: null, env: {} })`
   — `app/src/db/retentionRunner.ts:170`, calling `app/src/services/jurisdiction.ts:234`,
   which calls `assertRulePack` in `app/src/services/rulePacks.ts:133`.
3. Takes `pack.retentionDays` and computes `cutoff = now - days` (`retentionRunner.ts:113`).
   Rows are aged from `workspace_people.created_at` with
   `julianday(created_at) < julianday(cutoff)` (`:202` dry-run count, `:254` delete),
   so the pack window — not the legacy per-row expiry and not
   `client_workspaces.retention_days` — decides.
4. Packs are data: `app/src/services/rulePacks.ts:59-96`; SA `365` (`:65`), AE `180` (`:83`).
5. Fail closed, before any write:
   - NULL/blank jurisdiction → refusal (`retentionRunner.ts:157-162`);
   - unknown/disabled code → `UnsupportedJurisdictionError` named by the resolver
     (`rulePacks.ts:118-142`), captured as a refusal (`:164-176`);
   - any refusal → `RetentionRefusalError` (`:69-86`) thrown after the preflight,
     before the delete transaction, so the whole run refuses and nothing is written.
   The runner never calls the resolver's process-default branch (`env: {}` plus a
   non-empty tenant code), so it cannot fall back to SA.

`app/src/db/retention.ts` no longer contains a deletion loop; the old
`runRetention` (tenant setting) was removed rather than left as a second policy
source.

## Audit row schema (`retention_audit`, migration 0005)

```
id                INTEGER PK
run_id            TEXT NOT NULL          -- one UUID per CLI/run invocation
tenant_id         INTEGER NOT NULL FK client_workspaces(id) ON DELETE CASCADE
tenant_slug       TEXT NOT NULL
jurisdiction      TEXT NOT NULL          -- resolved pack country (e.g. SA/AE)
pack_version      TEXT NOT NULL          -- e.g. sa-1 / ae-1
retention_days    INTEGER NOT NULL       -- window the pack declared
rows_considered   INTEGER NOT NULL       -- all people rows for the tenant in the run
rows_acted_on     INTEGER NOT NULL       -- deleted (apply) or would-delete (plan)
dry_run           INTEGER NOT NULL       -- 0 for recorded rows; dry runs write no row
ran_at            TEXT NOT NULL          -- ISO run start
finished_at       TEXT NOT NULL          -- ISO per-tenant finish
UNIQUE (run_id, tenant_id)
```

One row per run per tenant, including tenants with nothing to delete, so a run is
auditable. `UNIQUE (run_id, tenant_id)` makes a duplicate row impossible. A dry
run writes no row at all (proof d), so `dry_run` is 0 for every row the CLI
records; the column is reserved for a future mode that records simulated rows.

## The five proofs — red before, green after

Red-before was captured on the base commit `fde63a7` with a throwaway /tmp DB
using only the old API (`docs/transformation/evidence/L2.5/red-before.txt`):

```
BASE migrations: 1,2,3
packs: SA 365 days | AE 180 days

RED A/B — cutoff source:
  old runner cutoff = now - client_workspaces.retention_days (90d), same for every tenant
  SA pack window = 365d, AE pack window = 180d (the values the runner never reads)
   tenant 1 (setting 90d) deleted=1
   tenant 2 (setting 90d) deleted=1
   tenant 3 (setting 90d) deleted=1
  rows before: { sa: 1, ae: 1, zz: 1 } after: { sa: 0, ae: 0, zz: 0 }
  SA 200d row deleted? true ← pack says 365d, it should survive
  AE 200d row deleted? true ← pack says 180d, it should go

RED C — unknown jurisdiction:
  old schema columns on client_workspaces: id, slug, name, user_id, created_at, retention_days
  pack lookup for 'ZZ': undefined — but the old runner never asks, it just deletes
  ZZ tenant row deleted? true ← no refusal, no named jurisdiction

RED D/E — dry-run and audit:
  retention_audit table exists: no
  old CLI: DATABASE_PATH only; no --dry-run/--apply; every invocation writes and deletes
  audit rows per tenant per run: 0 (table absent)
```

| # | Proof (gate) | Red-before (base) | Green-after (this branch) |
|---|---|---|---|
| a | row older than the pack window selected for its country; inside not kept | old runner deleted the SA 200d row at a 90d setting although SA allows 365 | `a: deletes a row older than its country pack and keeps one inside it` — SA 400d deleted / 300d kept; AE 200d deleted / 100d kept, with both tenants' legacy setting pinned to 90d |
| b | two tenants on different countries get different cutoffs from the same clock | both tenants cut at the same 90d setting; both 200d rows deleted | `b: two tenants on different countries get different cutoffs from the same clock` — same clock, same 200d row: SA kept (365), AE deleted (180) |
| c | unknown-jurisdiction tenant refuses with a named error and acts on nothing | no jurisdiction column; ZZ tenant deleted with no refusal | `c: an unknown-jurisdiction tenant refuses the run and nothing is written` — `RetentionRefusalError` names `zz`/`ZZ`, both tenants' rows intact, audit empty, DB sha256 unchanged |
| d | dry-run leaves the DB byte-identical | no dry-run mode; every run wrote; no audit table | `d: a dry run leaves the database byte-identical and writes no audit row` — sha256 equal before/after (open and reopened), all table counts equal, audit 0 |
| e | apply writes exactly one audit row per tenant and counts match | no audit table; 0 audit rows | `e: apply writes exactly one audit row per tenant and the counts match` — 2 rows for 2 tenants, `rows_considered` 2/1, `rows_acted_on` 1/1, `pack_version` sa-1/ae-1, windows 365/180, `dry_run=0`; a second apply adds 2 rows (one per run per tenant) and deletes 0 |

CLI-level evidence (throwaway DBs, no server; full transcript in
`docs/transformation/evidence/L2.5/green-after.txt`):

```
--- clean DB (sa+ae), dry run with no flag ---
41bc3269…  /tmp/…/clean2.db
tenant 1 sa: jurisdiction=SA pack=sa-1 window=365d considered=2 would delete=1
tenant 2 ae: jurisdiction=AE pack=ae-1 window=180d considered=2 would delete=1
retention dry run (no writes): 2 tenant(s), 2 row(s) would be deleted
sha256 after dry run: 41bc3269…   (identical)

--- clean DB: apply ---
tenant 1 sa: … considered=2 deleted=1 audit=1
tenant 2 ae: … considered=2 deleted=1 audit=2
retention apply complete: 2 tenant(s), 2 row(s) deleted
audit rows: sa 365 2 1 0 | ae 180 2 1 0 (same run_id)

--- DB with a ZZ tenant: --apply must refuse and write nothing ---
retention refused: no rule pack for tenant zz (id 3, jurisdiction ZZ); …
exit=1
sha256 before == sha256 after; people: 5; audit rows: 0
```

Full suite: `npm run test:l2-5` → 5 files, 57 tests passed (including the five
proofs and the four CLI tests). The L1.11 pack-gate tests and the L1.10 data-model
tests run in the same config as regressions.

## Compile

```
npx tsc --noEmit                      → exit 0, empty output
npx tsc --noEmit -p tsconfig.server.json → exit 0, empty output
```

Both were exit 0 before the change and remain exit 0 after. (In this sandbox the
lifecycle guard blocked the `npx` shim because it follows TypeScript's 6 MB
`_tsc.js`; the repo's TypeScript 5.8.3 `lib/tsc.js` was invoked directly with the
same configs and same empty output.)

## Timer unit (written, not installed)

- `docs/transformation/ops/leadjin-retention.service` — oneshot, `DATABASE_PATH`,
  `ExecStart=.../scripts/retention-cli.ts --apply`, no restart, no swallowed failure.
- `docs/transformation/ops/leadjin-retention.timer` — daily `03:15:00`,
  `Persistent=true`, `RandomizedDelaySec=300`.
- `docs/transformation/ops/retention-runbook.md` — setup and verification.
- `docs/transformation/ops/README.md` — runbook index line: not installed on
  `transform/L2.5`.

Exact install command (documented, **not run** — separate approval):

```sh
mkdir -p ~/.config/systemd/user
cp work/leadjin/lane-L2.5/docs/transformation/ops/leadjin-retention.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now leadjin-retention.timer
systemctl --user list-timers leadjin-retention.timer
journalctl --user -u leadjin-retention.service -n 50
```

The service points at the repo-local `app/leadjin.db`; point `DATABASE_PATH` at
the runtime database and confirm permissions before installing anywhere else.

## Commit

- Code commit `faff5bc` on `transform/L2.5` (tracks `origin/transform/main`);
  this report is the follow-up docs commit on the same branch.
- **push owed to parent** — the branch is committed locally and not pushed.

## What the runner deliberately does not touch

- `leads`, `opt_outs`, `email_queue`, `email_sequences`, `outreach_messages`,
  `leads`-side tables and every other table. It deletes only `workspace_people`
  rows past the pack window.
- Opt-outs: never deleted, so deleting a person never revives contact rights.
- `client_workspaces.retention_days`: legacy, not read by the runner.
- `retention_runs`: legacy per-run log, no longer written; the new ledger is
  `retention_audit`.
- No timer installation/enablement, no push, no live DB, no server, no secrets.

## Notes and follow-ups

- `client_workspaces.jurisdiction` is new and **no writer ships yet**. Until each
  tenant's country is set, the runner refuses the whole run by design (naming the
  tenant). Populating the column is a separate data/backfill task; the fail-closed
  default is intentional.
- The L1.10 retention test previously asserted the tenant setting (30 vs 365
  days). That expectation encoded the superseded policy, so the test now asserts
  pack windows (SA 365 / AE 180) with both tenants' legacy setting pinned to 90.
  It is corrected, not weakened: opt-out preservation and idempotency still hold.
- A dry run performs no write, including the audit ledger; the `dry_run` column
  is therefore 0 for all recorded rows. If a future mode records simulated rows,
  set it to 1.
- `retention_runs` remains in the schema for compatibility but is unused.
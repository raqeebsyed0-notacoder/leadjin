# L1.10 — PDPL data model — evidence report

Lane: `transform/L1.10` (worktree `work/leadjin/lane-L1.10`)
Base: `origin/transform/main` at `2106bbd` (the branch had moved past the stated `a12d867`; the lane was rebased onto `2106bbd`, no force-push)
Spec: PDPL data model per D7 — workspace-scoped people data, region per country, per-tenant retention auto-delete, minimal hashed opt-out list, ROPA and DPA templates.

> **Delivery status: code complete and green locally; push and CI not run.**
> This session is a delegated child, and the OMH PR-delivery gate refuses every
> push from a delegated child ("A delegated child does not carry the PR
> delivery grant"). The branch and commits are prepared; the parent session
> must run the two hand-off commands in §7. Nothing is claimed as pushed, and
> no CI run id exists because there is no remote head yet.

---

## 1. What changed

| File | Change |
|---|---|
| `app/src/db/migrations/0002_pdpl_workspace_data_model.ts` | New migration 2: `client_workspaces` (+ `retention_days`, the per-tenant setting), `workspace_people` (tenant-scoped, `region`/`country`, `retention_expires_at`), `opt_outs` (tenant-scoped, `email_hash` only), `retention_runs`; adds `leads.tenant_id` if absent. `down()` drops the three new tables and the added column. |
| `app/src/db/migrations/index.ts` | Registry now carries migrations 1 and 2. |
| `app/src/db/migrate.ts` | Adds optional `down()` and `rollbackMigrations`/`rollbackLastMigration`, each in one transaction with the `schema_migrations` delete; refuses to roll back a migration that has no `down`. |
| `app/src/db/retention.ts` | `runRetention(db, clock)` — per-tenant deletion of expired `workspace_people`, audit row per tenant, idempotent, injectable clock. Opt-outs are never read or written by it. |
| `app/src/services/optOuts.ts` | `hashEmail` (HMAC-SHA256, normalized, keyed), `optOut`, `isOptedOut`, `removeOptOut`, `assertContactable`. Fails closed on a missing/short key. No address is stored. |
| `app/src/services/workspacePeople.ts` | `regionForCountry` (country → region), `addWorkspacePerson` (sets `retention_expires_at` from the tenant's `retention_days`), `listWorkspacePeople`. |
| `app/scripts/migrate-cli.ts` | `up` / `down` / `status`; `DATABASE_PATH` required, no default. |
| `app/scripts/retention-cli.ts` | Runs one retention pass with the system clock; prints per-tenant results. |
| `app/tests/l1-10-pdpl-data-model.test.ts` | 6 tests: up/down/up, two-tenant isolation, retention under a test clock (per-tenant setting + idempotence), opt-out survives person deletion, schema invariants, and a debt-ledger check that the migrated schema has no tenant-less person table. |
| `app/vitest.config.l1-10.json` | Isolated config: this test only, no globalSetup, no server, no port. |
| `app/vitest.config.ts` | Adds the test to the default and isolated suites so CI runs it. |
| `app/package.json` | Scripts: `test:l1-10`, `db:migrate`, `db:rollback`, `db:migrate:status`, `db:retention`. |
| `docs/transformation/ROPA-template.md` | ROPA template grounded in the L1.10 model. |
| `docs/transformation/DPA-template.md` | DPA template grounded in the L1.10 model. |

Design notes:

- Tenants are F20's `client_workspaces`; people rows carry `tenant_id` and an
  `ON DELETE CASCADE` to the tenant.
- `opt_outs` stores only `HMAC-SHA256(key, normalized_email)` per tenant. There
  is no address column, no name, no reason. The key is supplied by the caller
  (`LEADJIN_OPT_OUT_KEY` in production) and a short/missing key throws.
- Retention deletes people rows whose `retention_expires_at` has passed, using
  each tenant's own `retention_days`. It never touches `opt_outs`, so deleting
  a person cannot revive the right to contact them.
- `region` is derived from the country (`SA/AE/QA/KW/BH/OM → GCC`,
  `EG/LY/DZ/TN/MA → MENA`, `US/CA/MX → NAM`, `GB/IE/DE/FR/NL/IT/ES → EMEA`,
  anything else → `UNSPECIFIED`), so the same country always maps to one region.

## 2. Migration up / down / up

Throwaway database `/tmp/l1-10-verify.db` (never the runtime DB):

```
$ DATABASE_PATH=/tmp/l1-10-verify.db npx tsx scripts/migrate-cli.ts up
database: /tmp/l1-10-verify.db
applied: 1:initial_schema, 2:pdpl_workspace_data_model
applied: 2/2
  up   1 initial_schema (2026-12-12T02:06:11.434Z)
  up   2 pdpl_workspace_data_model (2026-12-12T02:06:11.434Z)

$ DATABASE_PATH=/tmp/l1-10-verify.db npx tsx scripts/migrate-cli.ts down
rolled back: 2:pdpl_workspace_data_model
applied: 1/2
  up   1 initial_schema (2026-12-12T02:06:11.434Z)
  pending 2 pdpl_workspace_data_model

$ DATABASE_PATH=/tmp/l1-10-verify.db npx tsx scripts/migrate-cli.ts up
database: /tmp/l1-10-verify.db
applied: 2:pdpl_workspace_data_model
applied: 2/2
  up   1 initial_schema (2026-12-12T02:06:11.434Z)
  up   2 pdpl_workspace_data_model (2026-12-12T02:06:11.963Z)

$ DATABASE_PATH=/tmp/l1-10-verify.db npx tsx scripts/migrate-cli.ts status
applied: 2/2
  up   1 initial_schema (2026-12-12T02:06:11.434Z)
  up   2 pdpl_workspace_data_model (2026-12-12T02:06:11.963Z)
```

Rollback is a real reverse: `down()` removes `workspace_people`, `opt_outs`,
`retention_runs` and the `retention_days` column, and the migration row is
deleted; `up` re-applies it cleanly.

## 3. Tests (throwaway `/tmp` database, injected Test Clock, no server, no port)

```
$ npx vitest run --config vitest.config.l1-10.json --reporter=verbose
 ✓ tests/l1-10-pdpl-data-model.test.ts > L1.10 PDPL data model — migration up / down / up > applies both migrations, rolls the PDPL objects back, and re-applies them 28ms
 ✓ tests/l1-10-pdpl-data-model.test.ts > L1.10 PDPL data model — two-tenant isolation > keeps people and opt-outs of two tenants apart, even for the same address 12ms
 ✓ tests/l1-10-pdpl-data-model.test.ts > L1.10 retention under a test clock > deletes only the expired tenant, honours the per-tenant setting, and is idempotent 17ms
 ✓ tests/l1-10-pdpl-data-model.test.ts > L1.10 retention under a test clock > never deletes an opt-out when it deletes the person 13ms
 ✓ tests/l1-10-pdpl-data-model.test.ts > L1.10 PDPL schema invariants > keeps people tenant-scoped and opt-outs hashed, with region per country 6ms
 ✓ tests/l1-10-pdpl-data-model.test.ts > L1.10 PDPL schema invariants > keeps every person table in the migrated schema tenant-scoped 6ms

 Test Files  1 passed (1)
      Tests  6 passed (6)
```

What each lane check asserts:

- **Two-tenant test** — two `client_workspaces` rows; the same person
  (`Alex Person`, `alex@example.test`) and the same opt-out key in both.
  Each tenant lists exactly one person (2 rows total in the table); tenant A
  sees `alex@example.test` as opted out and tenant B does not; B's own
  `other@example.test` is opted out only in B. The stored value is 64 hex
  characters and does not contain the address. Case-insensitive normalization
  holds (`ALEX@Example.test ` == `alex@example.test`).
- **Retention under a test clock** — tenant A `retention_days=30`, tenant B
  `365`. At +29 days both passes delete 0; at +31, A's row is deleted (1) and
  B's remains (0); a second pass at the same clock deletes 0 everywhere
  (idempotent). The clock is injected (`TestClock`), so no real time passes.
- **Opt-out still blocks after deletion** — tenant with a 30-day setting:
  contactable → opt out → blocked (`reason: 'opted_out'`) → advance the clock
  31 days → run retention → the person row is gone, `opt_outs` still has 1
  row, `isOptedOut` is still true, and `assertContactable` still returns
  `{ ok: false, reason: 'opted_out' }`.
- **Schema invariants** — inserting a `workspace_people` or `opt_outs` row
  without `tenant_id` throws; `opt_outs` has no `email` column; region maps
  per country; `leads.tenant_id` exists.
- **Debt-ledger test** — every person table in the migrated schema has a
  tenant column (`unscoped` is empty). `person_cache`/`jin_stakeholder_cache`
  are created at runtime by their modules, not by migrations; see §8.

## 4. Verification commands and exit codes

```
$ npx tsc --noEmit -p tsconfig.json        → exit 0
$ npm run lint  (= tsc --noEmit)           → exit 0
$ npm run build  (vite build)              → exit 0   ("✓ built in 3.31s")
$ npx vitest run --config vitest.config.l1-10.json
                                          → 1 file passed, 6/6 tests passed
```

No live database was opened, no port was bound, no server or dev process was
started on this host. The only database used was `/tmp/l1-10-verify.db` and
per-test `/tmp` databases, all removed with their temp directories.

## 5. Retention CLI (operational, system clock)

Seeded a throwaway DB with tenant 1 (30d, expiry 40 days ago) and tenant 2
(365d, expiry 10 days ahead), then ran the job:

```
$ DATABASE_PATH=/tmp/l1-10-verify.db npx tsx scripts/retention-cli.ts
tenant 1: retention_days=30 deleted_people=1 run=1
tenant 2: retention_days=365 deleted_people=0 run=2
retention run complete: 2 tenant(s), 1 row(s) deleted

$ node -e "..."   # remaining rows
[ { tenant_id: 2, name: 'Fresh Person', retention_expires_at: '2026-12-22T02:11:40.694Z' } ]
```

## 6. Files

- `app/src/db/migrations/0002_pdpl_workspace_data_model.ts`
- `app/src/db/migrate.ts` (rollback support)
- `app/src/db/retention.ts`
- `app/src/services/optOuts.ts`
- `app/src/services/workspacePeople.ts`
- `app/scripts/migrate-cli.ts`, `app/scripts/retention-cli.ts`
- `app/tests/l1-10-pdpl-data-model.test.ts`
- `app/vitest.config.l1-10.json`, `app/vitest.config.ts`, `app/package.json`
- `docs/transformation/ROPA-template.md`, `docs/transformation/DPA-template.md`
- this report: `docs/transformation/evidence/L1.10/report.md`

## 7. Push and CI — blocked, with the hand-off

Local commits (in the lane worktree):

- `c88301a` — code + templates (rebased onto `2106bbd`)
- the report commit — this document, docs-only

`git push -u origin transform/L1.10` was refused by the OMH PR-delivery gate:

```
[OMH PR delivery] Nobody can answer a confirmation in this session, so OMH did not run a push to anything but a branch under the bot's prefix on origin. ... A blocked call did not run.
```

and the gate's own explanation for delegated children: "A delegated child does
not carry the PR delivery grant: return the prepared branch and commits to the
parent session, which pushes and opens the pull request."

Therefore:

- **Pushed SHA:** none — the branch is not on `origin`.
- **Remote SHA:** none (`git ls-remote --heads origin transform/L1.10` is empty).
- **CI run id / conclusion:** none — no run exists for a head that was never
  pushed. The base `origin/transform/main@2106bbd` is green (run 48916439623,
  success, 2026-12-12T02:00:22Z), but that is not this lane.

Parent hand-off (the parent session is attended and holds the grant):

```
git -C /home/euphoria/euphoria-v2/work/leadjin/lane-L1.10 push -u origin transform/L1.10
gh workflow run ci.yml --ref transform/L1.10 --repo raqeebsyed0-notacoder/leadjin
gh run list --repo raqeebsyed0-notacoder/leadjin --branch transform/L1.10 --limit 3 \
  --json databaseId,conclusion,headSha,createdAt
```

(`ci.yml` triggers on `main` and `pull_request`, so a branch push alone does
not start a run; either dispatch the workflow on the branch or open a PR from
`transform/L1.10`. After the run, record its id and conclusion here and update
this report with the final head SHA.)

## 8. Not delivered / deviations (explicit)

1. **Push and CI conclusion — blocked by policy, not by code.** This session
   is a delegated child; the PR-delivery grant is not carried there. See §7.
2. **LJ-049 table removal not delivered.** The spec asks to remove the shared
   people tables. This lane does not drop `person_cache` or
   `jin_stakeholder_cache`: `server.ts` queries `person_cache` at lines
   2935/2959/2983/3648/3906 and `preCrawler.initPreCrawlTables` creates it, so
   dropping it would break live queries and writes until those are rewired.
   `jin_stakeholder_cache` is already tenant-scoped by `user_id`. The new model
   (`workspace_people`, `opt_outs`, `leads.tenant_id`) is fully tenant-scoped,
   and the debt-ledger test asserts the migrated schema has no tenant-less
   person table. Removing the runtime tables is the LJ-049 rewiring lane.
3. **`opt_outs` is not wired into the send gate.** `suppressionGate`,
   `artisanRoutes`, `privacyRequests` and the `server.ts` send paths still use
   the legacy `suppression_list`. The hashed list is implemented, tested and
   schema-enforced, but wiring it needs a workspace on every send path (and on
   the email-only unsubscribe routes, which currently carry no tenant). That
   rewiring is a separate change and is not claimed here.
4. **Retention job has no scheduler/worker hook.** It is a library function
   plus a CLI (`db:retention`); nothing in the app calls it on a timer yet.
5. **`workspace_people` has no app writer.** People ingestion still writes
   `person_cache`; the new table, helpers (`addWorkspacePerson`) and retention
   job are ready for that wiring, which is not this lane's scope.
6. **ROPA/DPA are templates, not executed documents.** No controller/processor
   details, sub-processor list or transfer mechanism are filled in — those are
   `{{placeholders}}` by design.
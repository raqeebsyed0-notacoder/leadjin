# L4.2 — per-user model usage ledger, plan budgets and caller attribution

Lane: `work/leadjin/lane-L4.2` (branch `transform/L4.2`)
Base: `b7082a3` (fast-forwarded to include L1.10's `0002_pdpl_workspace_data_model`)
Commit: `46280896145ead63e2b6bfed469ee278847a00d5` — `feat(l4.2): per-user model usage ledger, plan budgets and caller attribution`
Push: **owed to parent** (no push performed; lane is still `behind 11` on `origin/transform/main`, whose 11 commits are L3.2/L7.2 and touch none of the L4.2 files).

## 1. Migration number: 0003, and why

`app/src/db/migrations/0003_model_usage.ts` — `version: 3`, name `model_usage_ledger_and_plan_budgets`.

It is version 3, not 2, because `origin/transform/main` already carries L1.10's
`0002_pdpl_workspace_data_model.ts` (`version: 2`, `client_workspaces`/`workspace_people`/`opt_outs`/
`retention_runs`/`leads.tenant_id`). The runner records versions in `schema_migrations` with a
UNIQUE constraint, so a second version-2 migration would be refused
(`UNIQUE constraint failed: schema_migrations.version`) and half the ledger would never install.

Registry is now `[initial, pdplWorkspaceDataModel, modelUsage]` → versions `[1, 2, 3]`
(`app/src/db/migrations/index.ts:1-9`, comment `L0.5 / L1.10 / L4.2`).

The migration's `up()` calls `ensureModelUsageSchema(db)` — it creates `model_usage`,
`usage_budgets`, `usage_reservations`, `plan_budgets` **and seeds the five plan caps**
(`basic`/`free`/`founder`/`pro`/`trial`, enabled), so a fresh install is billable with no
second step. `down()` drops the four tables in reverse order (indexes drop with their tables).

## 2. Compile fix: restored `getJinModel` as a thin alias

`app/src/services/userBrainClient.ts` now exports both:

```ts
export function getJinModel(userApiKey?: string): JinModelClient {
  return createJinModelClient(userApiKey);
}
```

chosen over rewriting call sites because ~13 call sites across `leadGeneration.ts`,
`suggestionEnrich.ts`, `intelligenceHub.ts`, `jinBrain.ts`, `waterfallEnrichment.ts`,
`intentSignals.ts`, `preCrawler.ts`, `enrichmentEngine.ts`, `contactEnrichment.ts`,
`reply-manager.ts`, `protocolManager.ts`, `jinVoiceOutreach.ts`, `socialIntelligence.ts`,
`visionStrategist.ts`, `jinCompleteRoutes.ts`, `huntOrchestrator.ts` and two verify scripts
construct clients through the old name. The alias preserves their contract and the accounting
wrapper is installed inside `createJinModelClient`, so every one of them is budgeted too.

The other compile break was not a call-site problem: `withUsageAccounting` was already
defined in `userBrainClient.ts` and applied at both return sites, but it did not forward the
caller tenant. It now passes `tenantId: identity.tenantId` to `tracker.settle()` for both the
non-streaming and streaming paths, so the ledger row carries the workspace tenant.

Verified after the fix: `tsc --noEmit -p tsconfig.json` → exit 0; `tsc --noEmit -p tsconfig.server.json` → exit 0.

Fixed en route (would have failed at runtime, not compile time):

- `ensureBudgetRow` mixed `?` placeholders with a named `@now` and passed positional args —
  better-sqlite3 threw `RangeError: Too many parameter values were provided` on the first
  reservation. Now fully named (`@user_id/@scope/@period/@plan/@cap_micro_usd/@now`).
- The default plan resolver selected a non-existent `users.plan` column; the real schema has
  `subscription_plan` and `tier`. It now reads `subscription_plan || tier` and throws
  `UnknownPlanError` when the value is not one of the seeded plans (fail closed, no silent
  under-budgeting).
- `0003_model_usage.up()` used `db.exec(MODEL_USAGE_SCHEMA)`, leaving `plan_budgets` empty on
  a fresh install; it now calls `ensureModelUsageSchema`, which seeds the caps.

## 3. ALS wiring in `server.ts`

- `app/server.ts:1180` — `installModelUsage(db);` installs the tracker on the real app database
  with the default resolver, before routes/listen. Every `userBrainClient` call in the process is
  budgeted and recorded; no tracker means passthrough (ledger off, not silently attributed).
- `app/server.ts:2304-2327` — per-request middleware (registered after the user-preferences
  middleware, before any route) that:
  1. resolves the caller with `getUserFromTokenCached(req)`;
  2. reads the tenant with a plain `SELECT id FROM client_workspaces WHERE user_id = ? ORDER BY id LIMIT 1`
     — it never creates a workspace as a side effect; a missing table or user falls back to
     `tenantId: null` (safety net for a pre-migration-2 handle);
  3. wraps the rest of the request in `runWithCallerContext({ userId, tenantId })`, publishing
     `{ userId: null, tenantId: null }` for anonymous requests so a model call inside them is
     rejected rather than attributed to a default user;
  4. clears the context on `res.on('finish')`.

Tests exercise the same context object (`runWithCallerContext`) directly, including the
anonymous context, so the wiring point is proven to be the one the client reads.

## 4. Proofs — offline, no server, stubbed HTTP

Command: `cd app && node node_modules/vitest/vitest.mjs run --config vitest.config.l4.2.json`
(`vitest.config.l4.2.json` + `tests/l4-2-offline.setup.ts`; the setup pins `LEADJIN_PROVIDER=openrouter`
and a dummy key before module load; `global.fetch` is stubbed, so no provider call can spend money).

```
 ✓ src/db/migrations.test.ts (3 tests)  — baseline schema, append-only migration, L4.2 cycle
 ✓ tests/l4-2-usage-ledger.test.ts (7 tests)
 Test Files  2 passed (2)
      Tests  10 passed (10)
```

| # | Test | What it proves |
|---|------|----------------|
| a | 50 parallel reservations → 50 settles | exactly 50 `model_usage` rows, all `recorded` with a reservation id; summed tokens and cost equal the sum of the 50 per-call values (integers, no drift); daily and monthly `spent_micro_usd` equal that total with `reserved_micro_usd` back to 0 — no lost updates |
| a2 | 50 concurrent reservations against a cap admitting 10 | exactly 10 admitted, 40 rejected with `BudgetExceededError`; `spent + reserved <= cap`; the conditional UPDATE is race-safe |
| b | tracker-level denial | over-budget `reserve()` throws `BudgetExceededError` with `code: 'budget_exceeded'`, `scope: 'daily'`; no usage row, no `failed` row, and the transaction leaves no budget row (nothing reserved, nothing spent) |
| b2 | client-level denial | a call whose estimate exceeds the cap rejects with `{ code: 'budget_exceeded' }` **before dispatch** (`fetch` not called), no usage row, no budget row |
| c | no caller context | outside a request context and in the anonymous context, the call rejects with `unattributed_call` / `UnattributedCallError`; no usage row — never attributed to a default user |
| c2 | attribution | a successful call writes exactly 1 row with `user_id: 7`, `tenant_id: 'ws-7'`, the stubbed tokens (11/7/18), cost matching, `status: 'recorded'` |
| e | default resolver | with the real `users` shape (`subscription_plan`, `tier`, no `plan` column) and default caps, a call budgets on plan `pro`, the daily cap equals the seeded cap, and `spent_micro_usd` equals the row cost |
| f | unlimited vs capped | `trial`/`founder` (cap `-1`) admit a 1,000,000µ reservation and record the exact cost with cap `-1`; a capped `pro` plan allows exactly-at-cap and denies one micro-USD over with `BudgetExceededError` |
| d | migration cycle | up → versions `[1,2,3]`, zero pending, four tables + seeded caps; `rollbackLastMigration` rolls back only v3 (tables gone, `[1,2]`, one pending again — the rolled-back migration); re-up applies exactly `[3]` and the ledger returns; re-run → zero pending, nothing applied, zero pending |

## 5. Files changed (commit `4628089`)

Modified: `app/server.ts` (+43 net, tracker install + caller middleware), `app/src/services/userBrainClient.ts`
(withUsageAccounting tenant forwarding + `getJinModel` alias), `app/src/db/migrations/index.ts`
(3-entry registry), `app/src/db/migrations.test.ts` (plan-cap/coverage assertions + L4.2 cycle test).
New: `app/src/services/modelUsage.ts` (757 lines — ledger, budgets, reservations, caps, errors,
schema, singleton), `app/src/db/migrations/0003_model_usage.ts`, `app/tests/l4-2-usage-ledger.test.ts`
(328 lines), `app/tests/l4-2-offline.setup.ts`, `app/vitest.config.l4.2.json`.

`git show --stat --oneline HEAD`: 9 files changed, 1467 insertions(+), 9 deletions(-).

## 6. Not verified / risks

- No HTTP end-to-end run: the host rule forbids starting a server, so the middleware is proven
  only through the same context object the client reads (`runWithCallerContext`), not through
  a real request/response cycle. The tenant SELECT is a one-line lookup; if it ever fails the
  request still runs with `tenantId: null` and per-user attribution (no 500).
- An unrecognised `users.subscription_plan` value throws `UnknownPlanError` on the first call
  (fail closed). If production has plans outside the five seeded caps, they need a
  `plan_budgets` row — that is intentional, not an oversight.
- The lane is 11 commits behind `origin/transform/main`; the parent must merge it before
  pushing. Those commits (L3.2 MCP, L7.2) do not touch any L4.2 file, so the merge is clean
  by inspection, but it has not been run here.
- No paid provider call, no live DB, no server, no secrets: all proofs run against `:memory:`
  SQLite with a stubbed `fetch`.

## 7. Re-verification record (2026-12-12 07:17, including the unlimited-plan fix)

Final tree (`b04db23` + report commits), no edits between the check and the runs:

```
$ node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json          → exit 0
$ node node_modules/typescript/bin/tsc --noEmit -p tsconfig.server.json   → exit 0
$ node node_modules/vitest/vitest.mjs run --config vitest.config.l4.2.json
  Test Files  2 passed (2)
       Tests  11 passed (11)
$ node node_modules/vitest/vitest.mjs run --config vitest.config.l4.2.json --reporter=verbose
  ✓ migrations: baseline / append-only / L4.2 up-down-up cycle           3 passed
  ✓ ledger: (a) 50 parallel sum, (a2) 50-vs-cap-10, (b) tracker denial,
           (b2) pre-dispatch denial, (c) anonymous rejection, (c2) attribution,
           (e) default resolver on the real users columns,
           (f) unlimited vs capped boundary                               8 passed
$ vitest run ... src/db/migrations.test.ts                                → 3/3
$ vitest run ... tests/l4-2-usage-ledger.test.ts                          → 8/8
```

Red-green evidence that the tests are live, not vacuous. Each mutation was applied, run, and
reverted; the tree was clean (`git status` empty) and back to green afterwards:

| mutation | expected detection | observed |
|---|---|---|
| `ensureBudgetRow` back to mixed `?`/`@now` + positional args | the historical `RangeError` returns | 6 of the 7 ledger tests present then failed with `RangeError: Too many parameter values were provided`; (b)/(b2) failed to throw `BudgetExceededError` |
| default resolver back to `SELECT plan, subscription_plan` | the non-existent column returns | (e) failed with `SqliteError: no such column: plan` |
| unlimited predicate removed (`OR cap_micro_usd < 0`) | trial/founder deny again | (f) failed with `BudgetExceededError: ... cap=-1µ ... requested=1000000µ` |

One test bug found and fixed while writing (f): the cap was updated before the tracker created
`plan_budgets`, giving `no such table: plan_budgets`; the update now runs after
`installModelUsage`. Not an implementation issue.

No test is skipped or filtered; each of the four required proofs is its own named test
((a), (b), (c), (d)) plus (a2)/(b2)/(c2)/(e)/(f). Commits: `4628089` (ledger/ALS/wiring),
`b04db23` (unlimited-plan fix + test f), report commits `c8ca24c`/`3cf1e13`.
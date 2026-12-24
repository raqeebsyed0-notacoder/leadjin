# L4.6 — pre-crawl tenant scope, per-tenant caps, server-key entitlement

Lane: `work/leadjin/lane-L4.6` (branch `transform/L4.6`)
Base: `fde63a7` (`origin/transform/main`, L4.2 ledger merge)
Code commit: `32fc612` — `fix(L4.6): tenant-scope and cap pre-crawl start/verify/harvest, route server-key spend through L4.2 budget`
Push: **owed to parent** (no push performed, per lane rules).

## 1. The defect, verified in current code before fixing

At audit time the routes were ~`server.ts:3139` / `3222-3240`; at base `fde63a7` they had moved and partially hardened (LJ-042 admin gate + batch cap on start), but the core defect stood:

| Route | Before (`fde63a7`) | Problem |
|---|---|---|
| `POST /api/precrawl/start` | `app/server.ts:3763` | Admin+secret gated, batch ≤ `PRECRAWL_MAX_JOBS` (50), but: no per-tenant daily ceiling, no concurrency cap, jobs written to a **global** `crawl_jobs` table (`UNIQUE(city, industry)`, `preCrawler.ts:216`), background batch dispatched with `setImmediate` and no explicit caller identity, so server-key spend was not reliably attributed to / budgeted against the caller. |
| `POST /api/precrawl/verify` | `app/server.ts:3819` | **Any authenticated caller**, unbounded `batch_size`, ran a global verification over all cached people and mutated global rows. No job, no tenant, no cap. |
| `GET /api/precrawl/harvest` | `app/server.ts:3835` | **Any authenticated caller** read the whole global crawl cache; no job scope. |

`crawl_jobs` had no tenant column at all (`preCrawler.ts:206-217` at base), so "belongs to the caller" was not even expressible.

## 2. What changed

### Tenant scope (all three operations)

- `crawl_jobs` gains `tenant_id INTEGER NOT NULL DEFAULT 0` and `user_id INTEGER` (`preCrawler.ts:216` ff.). Legacy rows migrate to tenant `0` (platform/perpetual crawl) via a table rebuild that drops the legacy global `UNIQUE(city, industry)`; uniqueness is now `idx_crawl_jobs_tenant_city_industry_uq ON (tenant_id, city, industry)`, so two tenants can own the same city×industry as distinct rows and row ids stay stable on re-crawl (LJ-021 behaviour preserved per tenant).
- `ownedCrawlJob(db, jobId, tenantId)` (`preCrawler.ts:349`) is the single lookup: `WHERE id = ? AND tenant_id = ?`. A foreign id and a missing id return the same `undefined` → the routes answer the same `404 {error:"not found"}` with an identical body (asserted byte-equal in test (a)).
- Verify now requires `job_id`, verifies ownership first, and scopes `runDailyVerification` to that job's city×industry (`preCrawler.ts` `opts.job`). Harvest now requires `job_id` and restricts both queries to the owned job's city/industry. `crawlCityIndustry` / `runPreCrawlBatch` take an optional `PreCrawlScope` and write/update only the owning tenant's row; the internal perpetual crawl passes no scope → tenant 0, unchanged.
- Caller tenant resolution (`precrawlCallerTenantId`, `server.ts:3778`): the tenant is the session user's workspace, never request input. It deliberately does **not** use `resolveWorkspace`: its shared `'default'` slug is globally UNIQUE, so the second user to resolve would land in the first creator's workspace and distinct callers would merge into one tenant (caught by the red/green cycle — see §5). A user with no workspace gets a per-user default (`u<userId>-default`).

### Caps — counter used, and why not a new spend counter

Two layers, both read before any write or dispatch:

1. **Per-tenant daily ceiling + concurrency (job-count layer)** — new `precrawl_ops` table (`preCrawler.ts:225`): one row per *admitted* operation, inserted **synchronously at admission** (`beginPreCrawlOp`, `preCrawler.ts:379`), `units` = crawl jobs for a start, 1 for a verify, `status` running→done/failed (`finishPreCrawlOp`). The daily ceiling reads `SUM(units)` for the tenant today (`tenantDailyUnits`, :359); concurrency reads running ops (`tenantRunningOps`, :370). Because admission+insert happen in one synchronous handler section, a burst cannot both observe headroom and spend it (same principle as the L4.2 conditional UPDATE, at operation granularity). Config, read at module load like the existing `PRECRAWL_MAX_JOBS`:
   - `PRECRAWL_DAILY_TENANT_JOB_CEILING` — default **10** units/tenant/day (`server.ts:3759`)
   - `PRECRAWL_MAX_CONCURRENT_PER_TENANT` — default **1** (`server.ts:3763`)
   - `PRECRAWL_MAX_VERIFY_BATCH_SIZE` — default **100** (`server.ts:3767`); an oversized verify batch is refused `400 PRECRAWL_BATCH_TOO_LARGE`, never silently clamped.
   Refusals use the product quota shape — HTTP 429 `{error, used, limit}` (mirroring the monthly-search quota at `server.ts:3275` at base) with codes `PRECRAWL_QUOTA_EXCEEDED` / `PRECRAWL_CONCURRENCY_EXCEEDED`. Order at the route: concurrency → daily ceiling → budget pre-flight → ops-row insert. Every refusal therefore writes **no** `precrawl_ops` row, **no** `crawl_jobs` row, and spends nothing.
2. **Spend layer — the existing L4.2 ledger, not a second counter.** Model spend (µUSD) continues to be modelled by `ModelUsageTracker` (`model_usage` / `usage_budgets` / plan caps, per-user budget with `tenant_id` attribution on every row). No new spend counter was invented; see §3.

### Server-key entitlement — decision: **route through the budget path** (admin gate retained as the entitlement)

The server's provider key may only be spent by a caller entitled to it, and entitled spend goes through the L4.2 budget path rather than around it:

- `POST /api/precrawl/start` spends the server key, so it stays behind `requireAdmin` (admin session + `LEADJIN_ADMIN_SECRET` header): a non-admin — with or without the secret — is refused `403 ADMIN_REQUIRED` before any tenant/counter work. That gate is the entitlement definition; test (c) proves a plain authenticated caller is refused and spends/writes nothing.
- For an entitled caller, the background batch now **re-enters the caller's identity explicitly** via `runWithCallerContext({userId, tenantId})` around `runPreCrawlBatch` (`server.ts` start route). Every `userBrainClient` call therefore hits `withUsageAccounting`: `reserve()` against the caller's plan daily/monthly µUSD caps before dispatch, `settle()` with provider-measured tokens after. Before the fix the `setImmediate` batch relied on ambient async context and the tenant was typically `null` (red test (d): usage rows existed but `tenant_id` was null).
- Pre-flight: `precrawlBudgetRefusal` (`server.ts:3817`) reads `tracker.getBudgetStatus(userId)` — read-only, writes no usage row — and refuses `429 {error:"budget_exceeded", code:"budget_exceeded", used, limit}` when the caller's daily/monthly plan budget is already exhausted, or `403 unknown_user/unknown_plan` when the caller cannot be budgeted at all. Fail-closed: no tracker → `503 budget_unavailable`.
- Verify spends no provider key (SMTP/wa.me/LinkedIn checks only), so it has no budget pre-flight; its caps are the batch ceiling, concurrency, daily units, and ownership. Harvest is a read; its cap is the existing `limit ≤ 100` plus job ownership.

Why route rather than refuse-all: the L4.2 ledger already attributes per-tenant spend and denies over-budget calls exactly once per model call (`userBrainClient.ts` accounting wrapper); refusing entitled admins outright would break the operator crawl the product relies on, while routing makes the spend visible, capped, and attributable without a second money counter. The remaining pre-L4.6 `/api/leads/harvest` server-key fallback (`server.ts` ~3279 at base) is untouched — out of this lane's scope.

Out of scope, unchanged: `/api/precrawl/stats|search|company/:domain` (reads of the shared cache, not job operations; the defect brief names start/verify/harvest), and the internal perpetual crawl / scheduled verification (no caller, tenant 0).

## 3. Routes before → after

| Route | Before | After |
|---|---|---|
| `POST /api/precrawl/start` | `server.ts:3763` | `server.ts:3858` — admin entitlement, tenant resolution, batch cap (unchanged), concurrency → daily-ceiling → budget pre-flight, synchronous ops-row admission, background batch under explicit caller context, tenant-scoped job rows. Response adds `jobs_requested`, `tenant_id`. |
| `POST /api/precrawl/verify` | `server.ts:3819` | `server.ts:3961` — `job_id` required, ownership 404, batch ceiling 400, concurrency/daily admission, job-scoped verification, ops row. |
| `GET /api/precrawl/harvest` | `server.ts:3835` | `server.ts:4029` — `job_id` required, ownership 404, results restricted to the owned job's city×industry. |
| `preCrawler.ts` | `crawlCityIndustry:332`, `runPreCrawlBatch:514`, `runDailyVerification:807`, global `UNIQUE(city, industry):216` | tenant columns + `precrawl_ops` (`:216`, `:225`), rebuild migration for legacy tables, `ownedCrawlJob:349`, `tenantDailyUnits:359`, `tenantRunningOps:370`, `beginPreCrawlOp:379`, `finishPreCrawlOp:399`; crawl/batch/verify accept scope and write only the owner's rows. |

## 4. Proofs — red before, green after

Harness: `app/tests/l4-6-precrawl-scope.test.ts` (in-process supertest on a temp DB, global `fetch` stubbed at the provider boundary, caps set in `app/tests/l4-6-offline.setup.ts`: daily ceiling 3, concurrency 1, verify batch 100; run via `app/vitest.config.l4.6.json`). No server, no live DB, no real provider call, no secret in code/tests/logs (dummy key strings only).

**Red before** (`npx vitest run --config vitest.config.l4.6.json` at `fde63a7` + test files only) — 5 failed:

```
AssertionError: B verify foreign -> 200: expected 200 to be 404            (a)
AssertionError: expected false to be true                                   (d) usage tenant_id null
AssertionError: over-ceiling start -> 200 {"status":"started",...}: expected 200 to be 429   (b)
AssertionError: expected [ …(3) ] to have a length of 1 but got 3           (e)
AssertionError: C verify foreign -> 200: expected 200 to be 404            (c, verify leg)
```

**Green after** — 5 passed:

```
 Test Files  1 passed (1)
      Tests  5 passed (5)
```

- **(a)** Tenant B verify + harvest on tenant A's job → `404` with body byte-identical to a missing job (`999999`); job row, `model_usage` count, and provider-call count unchanged. Owner verify/harvest → `200` and harvest returns the job's people. Oversized verify batch (101 > 100) → `400`.
- **(d)** Positive control: tenant B's 1×1 crawl under the ceiling starts, job reaches `done` with `companies_found ≥ 1`, provider stub called, and a `model_usage` row is recorded with `user_id = B`, non-null `tenant_id`, `status = recorded` — server-key spend through the L4.2 budget path.
- **(b)** Tenant A at ceiling (start + verify + start = 3 units): next start → `429 {error:"precrawl quota exceeded", used:3, limit:3}`; `crawl_jobs` count unchanged, no row for the refused city, no usage row, no provider call.
- **(e)** Burst of 3 concurrent starts for tenant B with a delayed provider stub: exactly 1 admitted (`200`), 2 refused `429` (concurrency), exactly 1 crawl row written.
- **(c)** Non-admin tenant C: start → `403` (with and without admin secret), verify on tenant A's job → `404`; no crawl/usage rows, no provider calls. (The start leg already refused before this lane via LJ-042; the verify leg was served `200` before and is refused now — see red.)

Neighbouring suites re-run green: `tests/l1-2-admin-gate.test.ts` + `tests/upsert-id-stability.test.ts` (6 passed) and the L4.2 config `vitest.config.l4.2.json` (11 passed).

## 5. Notes / gotchas found en route

- First green attempt failed because `resolveWorkspace`'s shared `'default'` slug merged all fresh users into one workspace — tenant resolution for caller-facing pre-crawl now mints a per-user default workspace (`u<userId>-default`). Other `resolveWorkspace` callers keep their existing behaviour; this lane only changed the pre-crawl tenant resolution.
- A tenant-scoped `SELECT` on `client_workspaces` must ensure the schema first on fresh DBs (`ensureTenantSchema` is idempotent and now called in `precrawlCallerTenantId`).

## 6. Typecheck

```
$ npx tsc --noEmit                              # tsconfig.json
exit 0
$ npx tsc --noEmit -p tsconfig.server.json
exit 0
```

## 7. Diff summary

- `app/server.ts` — caps config + refusal helpers + budget pre-flight; start/verify/harvest rewired (tenant resolution, admission order, ops-row lifecycle, caller-context re-entry, job-scoped harvest SQL).
- `app/src/services/preCrawler.ts` — `crawl_jobs` tenant columns + legacy rebuild, `precrawl_ops` counter table, scope helpers, tenant-scoped crawl/batch/verify.
- `app/tests/l4-6-precrawl-scope.test.ts`, `app/tests/l4-6-offline.setup.ts`, `app/vitest.config.l4.6.json` — the five-gate proof harness.

Push owed to parent.

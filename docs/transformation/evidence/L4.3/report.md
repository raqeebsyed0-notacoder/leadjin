# L4.3 — HTTP proof for the L4.2 usage ledger and tenant wiring

Date: 2026-12-12 (Asia/Riyadh)
Branch: `transform/L4.3`, base `origin/transform/main` (`fde63a7`)
Commit: `ceb395b` — "fix(L4.3): propagate typed budget/attribution denials over HTTP and refuse unresolvable tenants"
Push: **owed to parent** (no push performed; branch is local only)

## Result

| Check | Result |
|---|---|
| L4.3 HTTP proofs (`npx vitest run --config vitest.config.l4.3.json`) | **3/3 passed** |
| `npx tsc --noEmit -p tsconfig.json` | exit **0** |
| `npx tsc --noEmit -p tsconfig.server.json` | exit **0** |
| L4.2 suite (`npx vitest run --config vitest.config.l4.2.json`, lane-L4.2) | **11/11 passed**, 2 files |
| Commit | `ceb395b` (not pushed) |

The async-local-storage wiring **held under a real request**: (a) passes with a
12-call mix, including a 10-way parallel burst, and every row is tagged with its
own caller's workspace. Two defects were found and fixed, neither of them ALS
leakage:

1. `discoverLinkedIn` caught `UsageError` and converted it into a null result —
   the ledger correctly denied the call, but the HTTP layer returned `200
   { linkedin: null }` with no row. The denial was invisible to the client.
2. The caller-context middleware published `{ userId, tenantId: null }` for an
   authenticated user with no `client_workspaces` row, and the free/provider
   path recorded a ledger row with `tenant_id: NULL` and `plan: 'trial'`
   instead of refusing. That is a "defaulted to a plan" violation.

## ALS path (file:line)

Request → tenant → ledger, all in-process:

| Step | File:line | What happens |
|---|---|---|
| Caller resolution | `app/server.ts:2360-2390` | Auth middleware loads the user, selects the user's first `client_workspaces` row. If the row exists, publishes `{ userId: user.id, tenantId: "<workspace id>" }`. If the row is missing (or the tenant table is unavailable), publishes `{ userId: null, tenantId: null }` — anonymous, so a later call refuses instead of writing a null tenant. (`:2367` `tenantResolvable`, `:2387` `const context = ...`, `:2390` `runWithCallerContext(`) |
| Context publish | `app/src/services/userBrainClient.ts:811-825` | `callerContextStore` is an `AsyncLocalStorage<CallerContext | undefined>`; `runWithCallerContext` runs the request handler inside `store.run(context, fn)`; `getCallerContext()` reads it; `requireCallerIdentity()` throws `UnattributedCallError` when the store is absent or has no `userId`/`tenantId`. |
| Accounting | `app/src/services/userBrainClient.ts:987` and `:1025` | `withUsageAccounting` calls `requireCallerIdentity()`, reserves, dispatches to the provider, settles the row with the reserved `tenantId`/`userId`, and passes the tenant through to the ledger insert. |
| Ledger write | `app/src/services/modelUsage.ts` | `recordUsage` inserts into `model_usage` with `user_id`, `tenant_id`, `plan`, `status='recorded'`, and the usage budget row for the day/month. |

The tenant in the ledger row therefore comes from the ALS store that the
middleware published for that request, not from a module-level variable. (a)
proves this under concurrency: 5 A + 5 B in parallel produced 6 A rows tagged
`a-acme`'s workspace and 6 B rows tagged `b-delta`'s, with no null and no
cross-tag rows.

## Red-before

Before the fix, with the current suite and `server.ts` stashed to `fde63a7`:

```
Test Files  1 failed (1)
      Tests  2 failed | 1 passed (3)
AssertionError: expected 200 to be 402 // Object.is equality
      at tests/l4-3-http-tenancy.test.ts:159   (b)
AssertionError: expected 200 to be 402 // Object.is equality
      at tests/l4-3-http-tenancy.test.ts:179   (c)
```

The mechanism, from the diagnostic probe on the pre-fix build (same requests,
same temp DB, fetch stubbed):

- **(b)** first call `200 { lead_id:'lead-a1', linkedin:'https://linkedin.com/in/alice' }`;
  second call `200 { lead_id:'lead-a2', linkedin:null }`. Ledger had exactly
  1 row (`cost_micro_usd: 28`, prompt 120, completion 40,
  `reservation_id:'577ab7ab-3af2-4408-ab81-2778543f13fb'`, `tenant_id:'1'`,
  `plan:'pro'`). The daily budget row showed `cap_micro_usd:100000000,
  spent_micro_usd:28, reserved_micro_usd:0`. The denial was real but logged:
  `[LinkedIn Discovery] Failed: budget_exceeded: daily cap for 2026-12-12 would
  be exceeded (cap=9µ, spent=28µ, reserved=0µ, requested=9µ)`.
- **(c)** `200 { lead_id:'lead-d1', linkedin:'https://linkedin.com/in/alice' }`,
  one ledger row with `tenant_id: null` and `plan: 'trial'` — an authenticated
  request with no tenant was attributed and billed anyway.

## Green-after

Same suite, same assertions, `server.ts` at `ceb395b`:

```
Test Files  1 passed (1)
      Tests  3 passed (3)
```

- tsc `tsconfig.json` exit 0; tsc `tsconfig.server.json` exit 0.
- L4.2 suite: 2 files, 11 tests passed.

## Proofs

### (a) Tenant attribution over real HTTP — no bleed

Request (per call, 12 total): `POST /api/leads/enrich-linkedin`
`Authorization: Bearer <token>`, body `{ lead_id, name, company }`.
Two tenants, each registered and seated via `POST /api/workspaces` (`a-acme`,
`b-delta`). Two sequential calls first (A then B), then a 5-way parallel burst
per tenant, all against the stubbed provider (`fetch` returns
`choices[0].message.content = "https://linkedin.com/in/alice"`,
`usage.prompt_tokens=120`, `usage.completion_tokens=40`).

Asserted responses: every enrichment returns `200` with the stubbed LinkedIn URL.

Asserted DB state:

- `model_usage` has exactly 12 rows, all `status='recorded'`, 6 per user.
- Every A row has `tenant_id = <a workspace id>`; every B row has
  `tenant_id = <b workspace id>`; no row has `tenant_id = NULL`; no A row
  carries B's tenant and vice versa.
- The burst did not bleed: a module-level tenant variable would have produced
  cross-tagged rows or missing/extra rows.

### (b) Budget exhaustion over real HTTP — typed denial, no row

Request 1: `POST /api/leads/enrich-linkedin` for `a@example.com` (plan `pro`),
body `{ lead_id:'lead-a1', name:'Alice A', company:'Acme' }` → `200` with the
stubbed URL; one ledger row, daily budget `spent_micro_usd > 0`.

Test setup: read the reservation the first call made and set the `pro` daily
cap to exactly that estimate (`UPDATE plan_budgets SET daily_cap_micro_usd =
<estimate> WHERE plan='pro'`), so the next call is refused while the first
stays admitted.

Request 2: same endpoint, same tenant, body `{ lead_id:'lead-a2', name:'Alice A2',
company:'Acme2' }`.

Asserted response: `402` with body `{ error: <message containing
'budget_exceeded'>, code: 'budget_exceeded' }`.

Asserted DB state: still exactly 1 row for the user; `usage_budgets` daily row
`spent_micro_usd` unchanged from before request 2 and `reserved_micro_usd = 0`
(the denied reservation rolls back, it does not charge).

### (c) No resolvable tenant over real HTTP — typed refusal, no default plan

Setup: register `d@example.com`, do **not** create a workspace.

Request: `POST /api/leads/enrich-linkedin`
`Authorization: Bearer <d token>`, body `{ lead_id:'lead-d1', name:'Dana D',
company:'Delta' }`.

Asserted response: `402` with body `{ error: <message containing
'unattributed_call'>, code: 'unattributed_call' }` — the same typed
`UnattributedCallError` the service layer uses, mapped by `classifyApiError`
(`server.ts:9540`) and the route guard (`server.ts:4421`).

Asserted DB state: zero rows for `d@example.com`, and `model_usage` is empty
(no row with a null tenant, no row attributed to a default plan or user).

## Fixes in `server.ts`

- `server.ts:2367-2390` — tenant resolution now records whether a tenant was
  actually found; the published context is anonymous when it was not, so the
  ledger refuses with `UnattributedCallError` instead of writing `tenant_id
  NULL`. (This is the (c) fix; it also covers a missing tenant table.)
- `server.ts:2962` — `discoverLinkedIn` rethrows `UsageError` instead of
  swallowing it into `null`, so a budget/attribution refusal reaches the route
  instead of becoming a successful "no LinkedIn found".
- `server.ts:4421-4423` — the `/api/leads/enrich-linkedin` catch returns `402
  { error, code }` for `UsageError`.
- `server.ts:258-262` — `providerErrorResponse` returns `402` for `UsageError`
  (suggest-price paths that use it).
- `server.ts:9540-9542` — `classifyApiError` returns `402` for `UsageError`,
  which is the single mapping used by the global error handler.

## How to run

```
cd work/leadjin/lane-L4.3/app
npx vitest run --config vitest.config.l4.3.json
npx tsc --noEmit -p tsconfig.json
npx tsc --noEmit -p tsconfig.server.json
cd ../lane-L4.2/app && npx vitest run --config vitest.config.l4.2.json
```

The suite uses a temp SQLite file migrated `0001→0003`, resets tables between
tests, stubs `global fetch` (no provider calls, no network), and lets supertest
bind an ephemeral port per request. No long-lived server, no live DB, no
secrets.

## Residual gaps (not part of this acceptance)

- Bulk enrichment endpoints (`/api/leads/enrich`, `/api/leads/enrich-bulk`,
  `/api/leads/enrich-v2*`) have their own per-item error handling and were not
  exercised here; a denial inside those paths may still be aggregated rather
  than surfaced as one `402`.
- The free-provider path intentionally does not enforce a plan cap (L4.2's
  `FREE_SERVERLESS_ROUTING`); the (b) proof uses the cloud path, which enforces
  it.
- The middleware change is deliberate: an authenticated user with no workspace
  now gets `402 unattributed_call` on model routes instead of being billed
  with a null tenant.
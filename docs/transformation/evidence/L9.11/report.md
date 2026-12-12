# L9.11 — billing / credit invariant suite (money path)

**Branch:** `transform/L9.11` (base `origin/main` @ `e18d069`)
**Suite:** `app/tests/billing-invariants.test.ts` (10 tests) + `app/tests/billing-invariants.helper.ts` (AST reflection) + `app/tests/billing-runtime-harness.ts` (stubbed provider, temp DB, ephemeral port)
**Config:** `app/vitest.billing-invariants.config.ts` · **Script:** `npm run test:billing-invariants`
**Commit:** `28096a6` (suite) — this report is a follow-up docs commit.
**Push:** owed to parent (not pushed; scope says no push).

## Why this suite

L9.9 guards route security. This guards the class that produced this month's worst
incidents: money and credit accounting. Three defects were found in that area this
month — a cap denial swallowed into a 200, a ledger row with a null tenant, and
bulk endpoints bypassing the single-endpoint budget. The suite pins those shapes
and fails when they appear or grow.

Where a property cannot be proven statically, the suite drives the **real service**
against a **temp SQLite file** with a **stubbed provider** (`globalThis.fetch` is
replaced; no live DB, no port 3001, no real provider call, no secret in output).

## The money path (what the checks read)

Ledger module: `src/enrichmentCredits.ts`

| symbol | line | what it does |
|---|---|---|
| `checkEnrichmentCredits(userId, needed)` | 71 | balance = `enrichment_credits - enrichment_credits_used`; returns `hasCredits` |
| `debitEnrichmentCredits(userId, amount, …)` | 130 | inserts a negative row with `balance_after`; idempotent per reference |
| `grantEnrichmentCredits(userId, amount, …)` | 145 | inserts a positive row |
| `refundEnrichmentCredits(userId, amount, …)` | 160 | reverses a debit; **positive** row, namespaced reference, single transaction |
| `debitEnrichmentBatch(userId, items, batchId)` | 190 | per-item debit with its own insert |

The three `credit_transactions` INSERTs (all bind `user_id` as `?`):

- `src/enrichmentCredits.ts:119` — debit (`user_id, amount, balance_after, type, description, reference_id`)
- `src/enrichmentCredits.ts:149` — grant
- `src/enrichmentCredits.ts:171` — refund (positive, namespaced reference)

Server-side call sites (all pass a user identifier, none `undefined`/`null`/optional-chain):

- `server.ts:1972` grant (trial on register)
- `server.ts:3404`, `server.ts:3422` debit (`/api/leads/enrich`)
- `server.ts:3430` refund (`/api/leads/enrich` catch)
- `server.ts:5186` grant (Google OAuth trial)
- `server.ts:7173` grant (admin)

Route inventory: **219 routes** scanned. Enrich-capable families (**6**, all covered):

| family | route(s) | budget entry point found |
|---|---|---|
| `leads.enrich.single` | `POST /api/leads/enrich` (3367) | `checkEnrichmentCredits` + `debitEnrichmentCredits` |
| `leads.enrich-waterfall.single` | `POST /api/leads/enrich-waterfall` (3437) | `checkEnrichmentCredits` + `debitEnrichmentBatch` |
| `leads.enrich-bulk.waterfall` | `POST /api/leads/enrich-bulk` (3499) | `checkEnrichmentCredits` + `debitEnrichmentBatch` |
| `leads.enrich-v2.single` | `POST /api/leads/enrich-v2` (3584) | `checkEnrichmentCredits` + `debitEnrichmentBatch` |
| `leads.enrich-v2.bulk.engine` | `POST /api/leads/enrich-v2/bulk` (3669) | `checkEnrichmentCredits` + `debitEnrichmentBatch` |
| `leads.upload-csv.confirm` | `POST /api/leads/upload-csv/confirm` (4178) | `checkEnrichmentCredits` + `debitEnrichmentBatch` |

## Check 1 — every ledger write carries a non-null tenant

**Static.** Every call site of `debitEnrichmentCredits` / `grantEnrichmentCredits` /
`refundEnrichmentCredits` in the money files is parsed with the TypeScript compiler
API; the first argument is classified. `undefined`, `null`, and optional chains
(`user?.id`) are failures naming `file:line`. Result: **6/6 call sites safe**, and
**3/3 ledger INSERTs** in `src/enrichmentCredits.ts` bind `user_id` as a parameter.

**Runtime.** After driving four users (drained to 0, three at 1 credit), the suite
queries the temp DB directly: `credit_transactions` with `user_id IS NULL` = **0**,
rows with no matching user = **0**, and every user satisfies
`enrichment_credits - enrichment_credits_used == SUM(amount)`.

Honest limit: the static check covers writes expressed as a call to a known ledger
function or an INSERT/UPDATE/DELETE literal/template on `credit_transactions`. A
write built through a dynamically assembled statement would not be seen statically;
the runtime query is the compensating control for the exercised paths, and such a
write would also have to appear as a new ledger-function call to be reachable.

## Check 2 — a debit settles or releases on throw

**Static.** Each debit call site is checked for an enclosing construct that
refunds/releases on throw (try/finally, a catch that refunds, or a rethrow). A
debit in a construct whose catch neither rethrows, responds 4xx/5xx, nor refunds
is a failure naming `file:line`. **1 found:** `server.ts:3404` — the debit sits in
the nested waterfall try (3395–3412) whose catch only logs and falls back to
Gemini; the outer catch refunds only when the whole request fails.

**Runtime.** The harness stubs the provider with HTTP 502 and drives
`POST /api/leads/enrich` with a user holding exactly 1 credit. Observed: HTTP 200
with `email_source: "pattern_guess"` and **one debit posted** (balance 1→0, rows
+1). That is a real violation of "a throw must not leave a charge", so it is
pinned in the ratchet, not passed. The test asserts the invariant in the honest
form: any debit after a throw must be pinned, must be exactly one, and the
response must not claim the address was verified.

## Check 3 — a denial is never converted into a success response

**Static.** A `catch` that wraps a debit and answers 200 (no rethrow, no 4xx/5xx,
no refund) is a failure naming `file:line`. **1 found:** `server.ts:3395` — the
outer try of `/api/leads/enrich`; its catch is reachable as 200 with the pattern
guess when the fallback succeeds. Credit denials themselves are returned before
the try (402), which the runtime check proves.

**Runtime.** A user drained to 0 credits gets **402** with
`{ error: "Insufficient enrichment credits", balance: 0, needed: 1 }` on both
`POST /api/leads/enrich` and `POST /api/leads/enrich-bulk`, and no email in the
body. The engine bulk endpoint (`/api/leads/enrich-v2/bulk`) also returns 402 in
this build — the earlier suspicion that it bypassed the budget was not borne out.

**Bite (3).** In a scratch copy, the 402 return in `/api/leads/enrich` was changed
to `if (false) return …`. The suite then failed exactly one test, naming the
route and the status:

```
AssertionError: zero-credit /api/leads/enrich must be denied (402), not 200: expected 500 to be 402
```

The scratch was deleted; the real tree was never modified.

## Check 4 — every enrich-capable family is budget-gated

All **6/6** families have `checkEnrichmentCredits` **and** a debit entry point
(direct or `debitEnrichmentBatch`); `missing` is empty for every family. The
suite fails if a family has no budget entry point. Note the guard walks the whole
handler subtree (not just a shallow expansion) because debits sit in loops and
nested try blocks.

## Bite (1) — tenantless ledger write

In a scratch copy, `grantEnrichmentCredits(undefined, 1, …)` was inserted at the
top of `/api/leads/enrich`. The suite failed, naming the finding:

```
tenant:server.ts:3380 at server.ts:3380: ledger write with unsafe tenant argument: undefined
AssertionError: ledger write with an undefined/null tenant
```

The scratch was deleted.

## Final counts

| metric | value |
|---|---|
| routes scanned | 219 |
| enrich-capable families | 6 (6 covered, 0 missing) |
| ledger write call sites checked | 6 (all tenant-safe) |
| ledger INSERT/UPDATE/DELETE sites checked | 3 (all `user_id` bound) |
| static settlement (leak) findings | 1 (pinned) |
| static denial (swallow) findings | 1 (pinned) |
| runtime findings | 1 (pinned: guess-and-debit after a provider throw) |
| ratchet entries | 3 (2 static + 1 runtime) |
| suite result | 10/10 passed |
| `npx tsc --noEmit` | exit 0 |
| bite demonstrations | (1) and (3) both fail named, then scratch removed |

## Known violations (ratcheted, `app/tests/billing-invariants.ratchet.json`)

1. `leak:server.ts:3404` — debit inside the nested waterfall try; a throw there is
   not refunded and the request continues to a second debit path. Fix: move the
   debit after the fallback succeeds, or refund in the inner catch.
2. `swallow:server.ts:3395` — the outer try of `/api/leads/enrich` can answer 200
   with a guess. Fix: return 502 when no verified address was produced and refund
   any debit.
3. `runtime:error-as-guess-debit:POST /api/leads/enrich` — provider throw →
   pattern guess → 200 + one debit (observed balance 1→0, rows 50→51). Fix: same
   as 2; the runtime check will then pass without the pin.

The ratchet fails if a new finding appears (list grew) or if an entry no longer
matches (stale — fix landed, delete the entry).

## How to run

```
cd work/leadjin/lane-L9.11/app
npx tsc --noEmit                     # exit 0
npx vitest run --config vitest.billing-invariants.config.ts   # 10/10
```

The runtime suite spawns the real server with a temp SQLite file, an ephemeral
port (never 3001), a generated admin secret (never printed), and a stubbed
`fetch` (mode file: `ok` / `ok-phone` / `throw` / `empty`). It does not touch the
live DB or a real provider.
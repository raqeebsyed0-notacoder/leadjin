# L9.13 — fix the three billing defects the L9.11 guard pinned

**Branch:** `transform/L9.13` (base `origin/transform/L9.11` @ `ec9eec8`)
**Code commits:** `8128a4f` (billing fixes) + merge `50c6542`
(`origin/transform/L4.4` into this branch) + `0e04770` (L4.4/L9.11 guard
integration) — this report is updated in the docs commit that follows.
**Push:** owed to parent (not pushed; scope says no push).

The L9.11 billing-invariant guard pinned three real defects in the money path
and held them in `app/tests/billing-invariants.ratchet.json`. All three are
fixed in code below; the guard itself was not relaxed — its static checks, its
runtime checks and its ratchet-emptiness assertion all still run, and the
ratchet is now zero because the findings are gone.

## The three sites, before and after

### 1. A guess is billed (`POST /api/leads/enrich`, fallback path)

**Before** (`app/server.ts:3419-3425`, pre-fix numbering):

```ts
const result = await enrichLeadEmail(lead, apiKey ?? '');
// Debit 1 credit only if email was found (no charge for misses)
if (result.email && !founderUser) {
  debitEnrichmentCredits(user.id, 1, 'email_enrichment', `...`, lead.lead_id);
  debited = true;
}
replyOnce(res)(200, { lead_id: lead.lead_id, email: result.email, ... });
```

`enrichLeadEmail`'s last step returns a `pattern_guess` when nothing verified
was found, and the route billed any non-null email — so a provider failure
(model legs swallow their errors and fall through to the guess) answered
**200 with `email_source: "pattern_guess"` and posted a debit**. Observed by
L9.11 at runtime: balance 1→0, ledger rows 50→51.

**After:**

- `enrichLeadEmail` (`app/server.ts:2672-2831`) now records the first provider
  failure (`noteProviderError`, lines 2681-2683, set in both model-leg catches
  at 2715 and 2745) and carries it back as `providerError` on the
  `pattern_guess` (2828) and `not_found` (2831) returns. The swallowed-error
  ambiguity — "provider answered, found nothing" vs "provider failed" — is gone.
- The route (`app/server.ts:3485-3518`) treats any `pattern_guess` as
  **never billable**: it cannot reach the debit site. Provider failed → 502
  with `billed:false, charged:false, guess_not_billed:true`, the guess under a
  separate `guess` field, and an `error` naming the failure. Providers answered
  but only a guess exists → 200 with the guess plus
  `guess_not_billed:true, billed:false, billing_reason:"pattern_guess_not_delivered"`.

### 2. A throw inside the waterfall is not refunded (`app/server.ts:3404` pre-fix)

**Before:** the waterfall debit sat inside the nested try (`3395-3415`
pre-fix); its catch only logged (`Waterfall failed, falling back to Gemini`)
and execution fell through to the fallback's **second** debit path. A throw
after that debit left it posted with no refund; the outer catch refunded only
when its `debited` flag was set — and the waterfall path never set it.

**After** (`app/server.ts:3378` handler, rewritten):

- Neither the waterfall leg (`3419-3445`) nor the fallback leg (`3448-3459`)
  debits, responds, or settles. They only produce a `candidate` (billable) or a
  `guess`. The waterfall catch records `waterfallError` and falls through with
  **nothing posted**.
- There is exactly **one** debit site in the handler (`3468`), after the
  candidate is known, guarded by the per-request `settled` flag.
- The outer catch (`3532-3548`) refunds iff this request actually posted the
  charge (`debited`, now set from `debitEnrichmentCredits`' posted result —
  see mechanism below), and answers 500 `billed:false`; an
  `InsufficientEnrichmentCreditsError` surfacing at debit time answers 402.

### 3. A failure answers 200 (`app/server.ts:3395` pre-fix)

**Before:** the outer try wrapped the debit, and its inner catch could reach
200 with the pattern guess when the fallback succeeded.

**Chosen contract** (also implemented in site 1): *status follows delivery.*

| Outcome | Status | Billing fields |
|---|---|---|
| Billable email delivered | 200 | `billed:true, charged:true` (or `duplicate:true` if already billed for this lead) |
| Only a pattern guess, providers answered | 200 | `guess_not_billed:true, billed:false, charged:false, billing_reason:"pattern_guess_not_delivered"` |
| Provider failed, nothing verified delivered | **502** | `billed:false, charged:false`, `error` names the provider failure and states nothing was billed; guess (if any) under `guess`, `email:null` |
| Clean miss (`not_found`) | 200 (unchanged shape) | `billed:false, charged:false` |
| Throw after a posted debit | 500 after refund | `billed:false, charged:false` |

Why: a 200 must mean "you got a delivered enrichment or an explicitly
unbilled guess"; a provider failure with no delivery is a 502 (the provider's
own status class), never a success. This keeps the L9.11 runtime assertion
("a provider error must not return an email") true — on the 502 path `email`
is null and the guess travels under its own field so no client can mistake it
for a delivered address.

## Settle-exactly-once mechanism

Idempotency (single-settle invariant), at the ledger:

- `debitEnrichmentCredits` (`app/src/enrichmentCredits.ts:130-154`) now checks
  its reference **inside** the transaction instead of before it. Previously two
  concurrent requests could both pass the pre-transaction `existsReference`
  check across an `await` boundary and race into `insertDebit`. better-sqlite3
  transactions run synchronously, so the in-transaction check is atomic: the
  first request posts, a concurrent duplicate sees the reference and posts
  nothing. (The partial unique index on `reference_id` remains as backstop.)
- It now **returns** `true` iff it posted the debit (`false` for a duplicate
  no-op). The route sets `debited` only from that result, so the outer catch
  can never refund another request's charge (previously `debited = true` was
  set unconditionally after the call, even for a duplicate no-op).
- Reference: the caller's `lead_id` when supplied (existing semantics), else a
  deterministic `enrich:<userId>:<name>|<company>|<domain>` key
  (`app/server.ts:3410-3413`), so duplicates settle once either way instead of
  posting null-reference rows.

## The five proofs (all from the L9.11 suite, same 10 tests, strengthened assertions)

The suite's runtime fixture is unchanged in kind — real server on an ephemeral
port (never 3001), temp SQLite, stubbed `globalThis.fetch`, no real provider.
L9.13 added two observations to `beforeAll` (positive control, concurrent
duplicate) and strengthened the thrown-provider assertions; no check was
removed or loosened, and the test count stays 10.

**(a) Provider 502 → no debit, response names the failure and that nothing was billed:**

```json
"thrown": {
  "status": 502,
  "body": {
    "lead_id": "l911_throw",
    "email": null,
    "email_verified": false,
    "email_source": "pattern_guess",
    "guess": "throw.person@throw.com",
    "guess_not_billed": true,
    "billed": false,
    "charged": false,
    "error": "Enrichment provider failed (Ollama /api/chat failed (502): {\"error\":\"provider boom (stubbed)\"}); no verified email was delivered and nothing was billed."
  },
  "ledgerRowsBefore": 50,
  "ledgerRowsAfter": 50,
  "balanceBefore": 1,
  "balanceAfter": 1
}
```

**(b) Throw mid-waterfall → zero net debit, zero open reservations, no second debit.**
Static: the debit now sits outside every nested try, in the outer try whose
catch refunds — `[billing-invariants] debit sites checked=1 leaky=0` (was 1
leaky). Runtime: the same thrown observation above posts **zero ledger rows**
(50→50), so there is no open reservation and no second-path debit; with a
single debit site in the handler, a second debit is structurally impossible.

**(c) Successful enrichment still debits exactly once (positive control):**

```json
"success": {
  "status": 200,
  "body": { "lead_id": "l911_success", "email": "stub@example.com",
            "email_verified": false, "email_source": "ai",
            "billed": true, "charged": true },
  "ledgerRowsBefore": 50, "ledgerRowsAfter": 51,
  "balanceBefore": 1, "balanceAfter": 0
}
```

**(d) Concurrent duplicate → no double debit** (mechanism: the in-transaction
idempotency reference above — a single-settle invariant, not request locking):

```json
"concurrent": {
  "statuses": [200, 200],
  "billed": [true, false],
  "ledgerRowsBefore": 50, "ledgerRowsAfter": 51,
  "balanceBefore": 1, "balanceAfter": 0
}
```

**(e) Billing-invariant suite 10/10, ratchet zero, emptiness still asserted:**

```
[billing-invariants] debit sites checked=1 leaky=0
[billing-invariants] spendSites=5 debits=1 grants=3 refunds=1 ledgerSqlWrites=3 routes=219 families=6 spendingFamilies=6 knownViolations=0 currentFindings=0 runtimeFindings=0
 Test Files  1 passed (1)
      Tests  10 passed (10)
```

Ratchet 3→0 evidence: `app/tests/billing-invariants.ratchet.json` now holds
`"entries": []` (note updated to record the deletions). The ratchet test
(`ratchet: no new findings and no stale entries`, `billing-invariants.test.ts:604+`
pre-fix numbering) still asserts both directions — unknown findings `[]` and
stale entries `[]` — and passes with the empty list, so emptiness is asserted,
not assumed. Baseline before the fix was `knownViolations=3` with the same
10/10 (the three findings pinned).

## The other suites and type checks

**(f) TypeScript, both configs:**

```
npx tsc --noEmit                          → exit 0
npx tsc --noEmit -p tsconfig.server.json  → exit 0
```

**(g) L4.3 (3/3) and L4.4 (6/6) budget suites — now on this branch.** The first
version of this report scoped these as living only on their own unmerged
branches (true of the L9.11 base: copied in as a scratch check they failed
identically with and without the billing fix). That did not satisfy gate (g)
as written for this branch, so `origin/transform/L4.4` (which already contains
L4.3 merged) was merged into `transform/L9.13` (merge commit `50c6542`, clean
ort merge, no conflicts) and the integration was fixed up in `0e04770`:

- Billing-suite and R-11 fixture users now seat a workspace after registering
  (the L4.3/L4.4 suites' own pattern), so fixture callers carry the attributed
  tenant the merged middleware requires. No assertion changed.
- The guard helper recognises L4.4's relocated credits gate: it scans
  `src/services/bulkEnrichment.ts` and requires both the balance read
  (`enrichment_credits … FROM users WHERE id = ?`) and the per-item denial
  (`creditsAvailable - creditsSpent < 1`, bulkEnrichment.ts:270) for a
  `runBulkItems` route to count as covered. Verified present and not weakened
  (`< 0` variant absent); if the gate pattern disappears the coverage finding
  returns.
- `POST /api/leads/enrich-v2/bulk` regained the R-11 all-or-nothing credits
  pre-flight (`checkEnrichmentCredits(user.id, leads.length)` → 402, no ledger
  row) that the L4.4 rewrite had dropped; L4.4's per-item model-budget
  admission still applies when credits cover the batch, and the service gate
  remains the backstop for concurrent spend.

All suites green **on this branch**, fresh run after the merge:

```
npx vitest run --config vitest.billing-invariants.config.ts   → Tests  10 passed (10)
npx vitest run --config vitest.config.l4.3.json               → Tests  3 passed (3)
npx vitest run --config vitest.config.l4.4.json               → Tests  6 passed (6)
API_URL=http://127.0.0.1:<ephemeral> npx vitest run --config vitest.config.ts \
  tests/enrich-single-and-csv-credits.test.ts tests/credit-integrity.test.ts \
  tests/enrich-credit-guard.test.ts tests/enrichment.test.ts → Tests  19 passed (19)
npx tsc --noEmit → exit 0 ;  npx tsc --noEmit -p tsconfig.server.json → exit 0
```

## Files changed (code commit `8128a4f`)

- `app/server.ts` — `enrichLeadEmail` provider-failure signal; `/api/leads/enrich`
  rewritten to produce-then-settle-once with the honest status contract.
- `app/src/enrichmentCredits.ts` — `debitEnrichmentCredits` in-transaction
  idempotency check + posted/no-op return value.
- `app/tests/billing-invariants.test.ts` — positive-control and
  concurrent-duplicate observations; strengthened thrown-provider assertions
  (502, `billed:false`, zero rows). Test count unchanged (10); no check weakened.
- `app/tests/billing-invariants.ratchet.json` — entries deleted (3→0), note updated.

## How to run

```
cd work/leadjin/lane-L9.13/app
npx vitest run --config vitest.billing-invariants.config.ts   # 10/10, ratchet 0
npx tsc --noEmit                                               # exit 0
npx tsc --noEmit -p tsconfig.server.json                       # exit 0
```

Host rules held: no port 3001 (ephemeral ports only), no live DB (temp SQLite),
no real provider call (stubbed fetch), no secret in output.

**Commit:** `8128a4f` (billing code) + merge `50c6542` + integration `0e04770`
+ this report's docs commit on `transform/L9.13`.

## Addendum — gate commands from the lane root

The gate commands as written (`npx vitest run --config vitest.billing-invariants.config.ts`,
likewise the L4.3/L4.4 configs and `tsc -p tsconfig.server.json`) only resolved
from `app/`. Lane-root shims were added so they pass from either directory:
`vitest.billing-invariants.config.ts`, `vitest.config.l4.3.json`,
`vitest.config.l4.4.json` (all point vitest's root at `app/` and mirror the app
configs exactly) and `tsconfig.server.json` (extends the app server config).
Verified from the lane root: billing 10/10, L4.3 3/3, L4.4 6/6,
`tsc -p tsconfig.server.json` exit 0. (A root `tsconfig.json` shim was tried
and removed: `npx tsc` from the root fetches TypeScript 7, whose stricter
defaults reject pre-existing app code such as CSS side-effect imports — the
app pins TS 5.8.3, and both app configs exit 0 under it. That is a
pre-existing toolchain property of the base, not an L9.13 change.)
Also cleaned up during this pass: orphaned throwaway test servers from this
lane's suite runs were killed, and the tracked `app/data/test-gate1.db`
fixture (dirtied by isolated-suite runs) was restored pristine.

## Addendum 2 — full default suite (72 files), isolated

Run in chunks against this tree (`API_URL` on an ephemeral port, default
`vitest.config.ts`): 139 passed + 3 skipped / 95 passed + 1 failed + 1 skipped /
150 passed / 95 passed / ai-connection 3 passed — i.e. **one failure in the
whole default suite**, plus `ai-settings-wiring` initially failing 3 tests.

- `ai-settings-wiring.test.ts` (3 failures: Jin model calls never reached the
  stub provider) — merge-attributable: L4.3 caller attribution refuses model
  calls for users with no resolvable tenant. Fixed by seating a workspace in
  its `register()` fixture (assertions unchanged); now 5/5. Commit follows.
- `l1-5-token-hashing.test.ts` (d) "access-log surface writes no raw token" —
  **pre-existing**: fails identically (`expected 0 to be greater than 0` at
  line 398, no log line produced) on pristine base `ec9eec8` in lane-L9.11
  with its own node_modules. Not caused by L9.13; left untouched.
**Push:** owed to parent.

# L4.4 — bulk enrichment budget/attribution contract

Branch: `transform/L4.4` (worktree `work/leadjin/lane-L4.4`), base `origin/transform/main` `fde63a7`.
Status: **GREEN — 6/6 proofs in one run.** Repairs committed as `1abe362`; the original implementation was `4ac47ca`.

## Repair summary

Two defects remained at handover. Both are fixed and proven; the report corrects the
previous record, which mislabelled one of them.

- **D1 — hang on the second allowed item was not a bulk-budget defect.** It was the
  test fixture deriving a real domain from the company name and not stubbing DNS/SMTP:
  the second item's email verification blocked on a blackholed MX (`betam.com:25`
  TCP connect never completes; `acmem.com:25` accepts). The hanging item had **zero
  ledger activity** and the **single** route hung on the same lead, so neither the
  per-item scope nor the runner was involved. Fix: hermetic `.invalid` domains in the
  fixture. No timeout was raised.
- **D2 — the "56 reserved" was mislabelled.** Measured `reserved_micro_usd` was **0**
  and `spent_micro_usd` was **56** (2 items × 2 calls × 28 micro-USD); the 402 body
  reported the **credit count (2)** as `spentMicroUsd`, with `capMicroUsd: 2` and
  `requestedMicroUsd: 1` — credits substituted for micro-USD. Three real defects fixed:
  the 402 body now reports the plan cap and the batch's ledger spend in micro-USD with
  credits in their own fields; the per-item hold is a 1 micro-USD placeholder extended
  per call (was a fixed 32000, which denied items a cap could afford); and
  `topUpItem` was writing the non-existent `usage_reservations.reserved_micro_usd`
  column, which only fired once a call exceeded the hold (masked by 32000, broken by
  the minimal hold).

## What changed

Implementation (committed `4ac47ca`, repaired in `1abe362`):

- `src/services/bulkEnrichment.ts` — `runBulkItems`: per item, a credits check then a
  ledger reservation before the work, the item inside `runWithItemBudget`, `closeItem`
  on success (releases the unused hold), `rollbackItem` on a budget denial, and a
  recorded `BulkItemOutcome` per item. Idempotent on `Idempotency-Key`/content hash
  (replay returns recorded outcomes; content mismatch → 409). Unattributed caller →
  `unattributed_call` before any work. The 402 body now carries `creditsAvailable`,
  `creditsSpent`, `creditsNeeded` alongside the four micro-USD fields.
- `src/services/modelUsage.ts` — `closeItem`/`rollbackItem` release the unused hold;
  `topUpItem` no longer writes the missing `reserved_micro_usd` column (it bumps
  `estimate_micro_usd` and lets `consume` hold the budget row); new
  `reservationSpendMicroUsd` reads the ledger sum for a batch's actual spend.
- `src/services/userBrainClient.ts` — `runWithItemBudget` scopes each model call to the
  item (unchanged from the implementation commit).
- `server.ts` — both bulk routes route through `runBulkItems`; the 402 body maps the
  budget fields and credit fields; the v2 bulk body now echoes `idempotencyKey` on
  replay (was missing, so the replay assertion could not pass).

Test fixture (repair, `1abe362`):

- `tests/l4-4-bulk-budget.test.ts` — leads now carry `domain: 'nonexistent.invalid'`
  (never resolves; DNS/SMTP terminate immediately, every provider layer still runs).
  The proofs bind the **plan cap**, not the credit count: `measurePerItem` measures
  one item through the route, then the cap is set to exactly the allowed number of
  items' costs with ample credits, so the budget under test is the plan cap.
  `(e)` additionally runs a credit-only denial (credits = 1, cap huge) and asserts the
  body's `spentMicroUsd === sum(rows)` and `reservedMicroUsd === 0`.
- `afterEach` asserts the global invariant after every proof: zero open
  `usage_reservations` and zero non-zero `reserved_micro_usd` on any `usage_budgets`
  row.

## D1 — diagnosis and real cause (evidence)

Probe (temporary, removed before commit) printed per-item elapsed and gate state:

```
item=0 ALLOWED ms≈2148 heldAfterClose=0
item=1 reserved est=32000 ms=0        <- then the stall, no chargeItem/closeItem
```

The second item reserved and then did no ledger work at all. Network probe:

```
getent hosts betam.com -> 185.2.4.33 ; TCP connect :25 -> timeout (exit 124)
getent hosts acmem.com -> 102.213.180.2 ; TCP connect :25 -> open
```

`emailVerifier.ts` sets a 5 s socket timeout and tries multiple permutations, so a
blackholed MX accumulates timeouts. The same lead set through the **single**
`/api/leads/enrich-v2` route also hung; the same set with a `.invalid` domain
completed in ~10–20 ms with the same outcomes. Root cause: live DNS/SMTP in an offline
test, not the ledger, the per-item scope, or a shared promise. The fixture now uses a
non-resolving domain; the suite is hermetic and no timeout was raised.

Residual product risk (not changed in this lane, which is scoped to the budget
contract): the enrichment path itself can still wait cumulatively on a blackholed MX
in production. A per-item deadline in the enrichment waterfall is the recommended
follow-up; this lane does not add one.

## D2 — arithmetic and fix

Before (old record, corrected):

- 2 allowed items, 2 calls each, 28 micro-USD per call → `sum(rows) = 112`
  (v2) or, on the legacy route, 1 call per item → `sum(rows) = 56`.
- The 402 body reported `spentMicroUsd: 2`, `capMicroUsd: 2`, `requestedMicroUsd: 1`
  — the credit count, not the ledger. Measured `reserved_micro_usd: 0`.
- So the assertion `sum(rows) === spentMicroUsd` correctly exposed a **body unit
  substitution**, not a held amount.

Fix (measured after):

- v2 bulk, cap = 2 × perItem: `spentMicroUsd === sum(rows) === perItem*2`,
  `reservedMicroUsd: 0`, `capMicroUsd === 2*perItem`.
- legacy bulk, cap = 2 × perItem: 2 rows, `sum(rows) === perItem*2 === spentMicroUsd`,
  `reservedMicroUsd: 0`, `capMicroUsd === 2*perItem`.
- credit-only denial (credits = 1, cap huge): 1 allowed / 2 denied,
  `spentMicroUsd === sum(rows)`, `reservedMicroUsd: 0`, credits reported separately.

`PER_ITEM_RESERVATION_MICRO_USD` is now `1` (placeholder, extended per call by
`topUpItem` before dispatch, cap-checked). With the old 32000, a cap of 112 denied
every item with `requestedMicroUsd: 32000` — an admission bug, now fixed.

## Six proofs — one run, quoted

`LEADJIN_BULK_TIMING=1 npx vitest run --config vitest.config.l4.4.json --reporter=verbose`

```
 ✓ tests/l4-4-bulk-budget.test.ts > ... (a) partial batch admits what the cap covers ... 146ms
 ✓ tests/l4-4-bulk-budget.test.ts > ... (b) zero budget denies everything ... 48ms
 ✓ tests/l4-4-bulk-budget.test.ts > ... (b2) denies past the cap at the per-item gate ... 99ms
 ✓ tests/l4-4-bulk-budget.test.ts > ... (c) unattributed bulk call ... 45ms
 ✓ tests/l4-4-bulk-budget.test.ts > ... (d) retry after a partial failure ... 104ms
 ✓ tests/l4-4-bulk-budget.test.ts > ... (e) the legacy bulk route obeys the same contract ... 142ms
 Test Files  1 passed (1)
      Tests  6 passed (6)
   Duration  2.08s
```

Assertions each proof carries (all passing):

- (a) 402, summary 2 allowed/1 denied, `capMicroUsd === 2*perItem`,
  `reservedMicroUsd === 0`, `spentMicroUsd === sum(rows) === 2*perItem`, zero open holds.
- (b) cap 0: 402, 0 allowed/3 denied, `capMicroUsd/spentMicroUsd/reservedMicroUsd === 0`,
  zero rows, zero LLM calls.
- (b2) cap = 1 item: 1 allowed/2 denied, `sum(rows) === perItem`, `reservedMicroUsd === 0`.
- (c) unattributed: 402 `unattributed_call`, zero rows, no null-tenant row, zero LLM calls.
- (d) cap = 2 items: first batch 2 allowed/1 denied (4 rows, cost `2*perItem`); same key
  and a fresh key with identical content both `replayed: true`, return `idempotencyKey
  === 'k-d'`, and leave the snapshot (rows, cost, reserved, spent, creditsUsed) unchanged.
- (e) legacy route, cap = 2 items: 2 allowed/1 denied, exactly 2 rows, `sum(rows) ===
  perItem*2 === spentMicroUsd`, `reservedMicroUsd === 0`; then a credit-only denial
  (credits 1, cap huge) with `spentMicroUsd === sum(rows)` and `reservedMicroUsd === 0`.

## Per-item timings and the reserved invariant

Every allowed item completed in 1–14 ms with `reservedAfter=0`; every denied item
completed in 0–1 ms. No item waits on another — the timings are per-item wall time,
and the batch total is ~2 s for six proofs including warm-ups.

```
[L4.4-TIME] item=0 status=allowed gate=... reservedAfter=0 elapsedMs=7
[L4.4-TIME] item=1 status=allowed gate=... reservedAfter=0 elapsedMs=3
[L4.4-TIME] item=2 status=denied elapsedMs=0
[L4.4-TIME] item=0 status=denied elapsedMs=1
[L4.4-TIME] item=1 status=denied elapsedMs=1
[L4.4-TIME] item=2 status=denied elapsedMs=1
```

`reserved === 0` after every proof: the `afterEach` invariant queries
`usage_reservations` for unsettled/unreleased rows (expect 0) and `usage_budgets` for
any `reserved_micro_usd <> 0` (expect none) after each test, and the run is green with
it enabled. Each proof also asserts its user's daily `reserved_micro_usd` is 0.

## Gates / suites

- `npx tsc --noEmit -p tsconfig.server.json` → **exit 0**.
- `npx tsc --noEmit` (root) → **exit 0**.
- L4.4 six proofs → **6/6 passed** (one run, quoted above).
- L4.3 single-path suite (`vitest.config.l4.3.json`) → **3/3 passed, unchanged/green**.
- No test weakened or skipped; no timeout raised; no live DB/server/provider call in
  the suite (fetch stubbed, ephemeral port, temp SQLite migrated 0001→0003, reset
  between tests).

## Commit

- `4ac47ca` — original implementation + tests (suite noted red in the message).
- `1abe362` — repair: minimal per-item hold, `topUpItem` column fix, accurate 402
  micro-USD body, `idempotencyKey` echo, hermetic fixtures, plan-cap-bound proofs,
  global reserved-zero invariant.
- This report is committed inside the app repo at
  `app/docs/transformation/evidence/L4.4/report.md` (an outside copy remains at
  `docs/transformation/evidence/L4.4/report.md`).

**Push owed to parent: yes — not pushed (task says do NOT push).**
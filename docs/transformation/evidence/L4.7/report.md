# L4.7 — per-item deadline for the LeadJin enrichment waterfall

**Branch:** `transform/L4.7` (worktree `work/leadjin/lane-L4.7`)
**Base:** `origin/transform/L4.4` @ `1d9fd31`
**Commit:** `df056ff` — `fix(L4.7): per-item deadline for the enrichment waterfall`
**Push:** **not pushed — push owed to parent** (the lane commits; the parent pushes/merges).
**Date:** 2026-12-12

Defect (measured in L4.4): a domain whose MX blackholes made a single enrich and a
three-item batch hang until cumulative socket timeouts expired, holding a credit
reservation and a worker. L4.4 scoped to budgets; this lane bounds the waterfall.

---

## 1. Network-step inventory (before)

Every outbound network step in the enrich/verify path, with its prior bound.
"none" means no timeout of its own; the only bound was the caller's accumulated
socket timeouts.

| # | File:line (before) | Step | Prior bound |
|---|---|---|---|
| 1 | `waterfallEnrichment.ts:143` | MX lookup (`dns.resolveMx`) | none (Node default) |
| 2 | `waterfallEnrichment.ts:231` + `:300` (old `smtpProbe`) | SMTP connect/EHLO/MAIL/RCPT (`net.createConnection(25)`, `socket.setTimeout(5000)`) | 5 s socket only; no item budget |
| 3 | `waterfallEnrichment.ts:289` | MX lookup inside `smtpProbe` | none |
| 4 | `waterfallEnrichment.ts:482` | Apollo `fetch` people/match | **none** (no signal, no timeout) |
| 5 | `waterfallEnrichment.ts:570` | Snov OAuth `fetch` | **none** |
| 6 | `waterfallEnrichment.ts:613` | Snov emails-from-names `fetch` | **none** |
| 7 | `emailVerifier.ts:96-102` (old `dns.resolveMx` in `detectMxProvider`/`smtpProbe`/`detectCatchAll`) | MX lookup | none |
| 8 | `emailVerifier.ts` old `smtpProbe` (~`:200-260`) | SMTP conversation | `socket.setTimeout(5000)` only |
| 9 | `jinHandsVerifier.ts:136` | MX lookup (`verifyEmailSMTP`) | none |
| 10 | `jinHandsVerifier.ts:157-165` | SMTP handshake (`verifyEmailSMTP`) | 10 s socket timeout only |
| 11 | `userBrainClient.ts:191/551/588/732` | LLM/gateway/OpenRouter/fetch | `AbortSignal.timeout(300_000)` (5 min) per call |
| 12 | `socialIntelligence.ts:151` | `mineSocialProfiles` LLM | 60 s controller + 2 retries (2 s backoff) → worst ~126 s |
| 13 | `socialIntelligence.ts:185` | DuckDuckGo LinkedIn fallback | 5 s |
| 14 | `phoneDiscovery.ts:202-210` | phone fetch | per-call `timeoutMs` supplied by caller |
| 15 | `enrichmentEngine.ts` layers 1-4 | orchestration | none — no item budget at all |

Two structural problems: (a) the steps had no shared clock, so N slow steps summed
unboundedly; (b) the LLM provider calls were 300 s per call, so one stalled provider
could hold a worker for minutes.

---

## 2. Mechanism and knob

**One shared deadline per item** (`app/src/services/itemDeadline.ts`, new):

- `ItemDeadline` starts a hard timer for the item budget; every step draws the same
  clock (`remainingMs`), so the sum of all steps cannot exceed the budget.
- `withStep(name, fn)` runs a named step inside the ambient deadline (or opens one)
  and rejects `DeadlineExceeded{step, budgetMs, elapsedMs}` when it expires.
- `runWithItemDeadline(step, fn, budgetMs?)` is the item boundary; `budgetMs`
  defaults to `LEADJIN_ITEM_DEADLINE_MS` (default **8000 ms**). Malformed values
  fall back to 8000 and log.
- Tracked sockets are destroyed by the hard timer (`ctx.trackSocket`), and the
  ambient `AbortController` signal is passed to fetch calls, so a stalled provider
  is aborted, not just outlived.
- Deny-by-default: a timeout maps to `unverified`/`timed_out` with the step name,
  `confidence = 0`, no email and no verification. It is never conflated with
  `no_mx_records` or `smtp_inconclusive`.

**Wiring:**

- `enrichmentEngine.enrichLead` opens one item deadline per item when no ambient
  deadline exists; every layer is a named step (`social_profiles`,
  `email_verification`, `phone_discovery`, `ai_research`). Any error after expiry
  is converted to `DeadlineExceeded` with that step, so an aborted provider fetch
  cannot masquerade as a provider failure. A timeout returns
  `timed_out_output` — nulls for email/phone, `emailSource: 'deadline_exceeded'`,
  `status: 'timed_out'`, `timedOutStep`.
- `/api/leads/enrich-v2` (single): a `timed_out` result is **not persisted and not
  charged** — it returns the honest shape instead of writing
  `email_verified = 0` over a good value.
- `/api/leads/enrich-v2/bulk`: `runBulkItems` receives `isTimedOut` and records
  `outcome.timedOut { step, budgetMs, elapsedMs }`; the gate still closes on every
  path (`closeItem`/`rollbackItem`), so `reserved_micro_usd` returns to 0.
- `emailVerifier.smtpSession` / `jinHandsVerifier` MX+SMTP run inside `withStep`
  (`mx_lookup`, `smtp_connect`) with the remaining budget as the socket timeout;
  the socket is tracked for the hard timer. `smtpSession` takes an optional port
  (default 25) and is exported for the hermetic test.
- `userBrainClient` passes `currentItemSignal() ?? AbortSignal.timeout(300_000)`, so
  the 5-min cap is only the outside fallback; inside an item the item signal wins.
- `waterfallEnrichment` (legacy `/api/leads/enrich-bulk`): `mxCheck`, `smtpProbe`
  and the SMTP session are step-bounded; `enrichContact` opens the item deadline.
  Its Apollo/Snov fetches (lines 482/570/613) still have no per-call timeout but
  are bounded by the item deadline via `enrichContact`.

**Knob:** `LEADJIN_ITEM_DEADLINE_MS` (ms), default `8000`. Per item, not per call;
the batch bound is budget × items by construction (items run sequentially through
`runBulkItems`; the item budget is what stops one slow item).

---

## 3. Proofs

Hermetic fixture: a local `net` server that accepts TCP and never answers (the
blackhole), and stubbed `fetch` for the LLM boundary. No real network, no port
3001, no live DB, ephemeral ports only. The batch test sets
`LEADJIN_ITEM_DEADLINE_MS=1500` to keep the red/green pair fast; production
default is 8000.

### (a) RED before — base `1d9fd31`, no per-item deadline

Command: `npx vitest run --config vitest.config.l4.7.red.json` (same batch, base
code). Result — the request never returned; the 30 s cap fired:

```
❯ tests/l4-7-red.test.ts (1 test | 1 failed) 31171ms
     × a batch with one blackholed item does not return within 30 s without a per-item deadline 30008ms
Error: Test timed out in 30000ms.
```

### (b) GREEN after — one item against the blackholed upstream

Same test on `transform/L4.7`: the slow item returns at ~1500 ms with
`timed_out` and the step that stalled:

```
slow: { status: 'allowed', timedOutStep: 'social_profiles',
        resultStatus: 'timed_out', resultEmail: null }
```

Mechanism: the layer-1 step's abort fires at the item budget; the fetch rejects
and the step converts the post-expiry error to `DeadlineExceeded('social_profiles')`,
which `enrichLead` turns into `timed_out_output`.

### (c) GREEN — 3-item batch with one blackholed host

Measured wall-clock (test writes `/tmp/l47-green.json`):

```
elapsedMs: 1518      boundMs: 4500      itemBudgetMs: 1500
slow:   timedOutStep 'social_profiles', resultStatus 'timed_out', resultEmail null
healthy: ['alice@example.com', 'alice@example.com']
summary: { total: 3, allowed: 3, denied: 0, failed: 0 }
openReservations: 0
chargedSlowCompany: false
```

1518 ms is well inside the gate's bound (per-item budget × items = 4500 ms), and
the two healthy items delivered their real results while the slow one aborted.
The batch total is not the sum of per-item timeouts because the slow item stops
at its own budget and the others finish in parallel-ish/quickly around it.

### (d) GREEN — honesty and money

- Slow result: `email: null`, `emailConfidence: 0`, `status: 'timed_out'` — never
  recorded as verified.
- No ledger row for the slow company (`chargedSlowCompany: false`): the route
  debits only items with an email/phone, and the timed-out item has neither.
- `openReservations: 0` — the per-item gate was closed on the timeout path
  (`settled_at` set; `reserved_micro_usd` back to 0).

### (e) GREEN — no regressions

```
npx tsc --noEmit -p tsconfig.json            exit=0
npx tsc --noEmit -p tsconfig.server.json     exit=0

L4.4 bulk budget      Tests  6 passed (6)     (unmodified test file)
L4.3 http tenancy     Tests  3 passed (3)
L4.7 item deadline    Tests  4 passed (4)
```

The L4.4 summary shape was kept byte-identical (no `timedOut` field added to
`summary`), so the L4.4 deep-equal assertions needed no change; the per-outcome
`timedOut` carries the new information.

---

## 4. Files

New:
- `app/src/services/itemDeadline.ts` — the deadline primitive.
- `app/tests/l4-7-item-deadline.test.ts` — 4 hermetic proofs (mechanism,
  blackholed SMTP, speaking SMTP control, bulk batch).
- `app/vitest.config.l4.7.json` — runs the L4.7 suite.

Modified:
- `app/src/services/enrichmentEngine.ts` — per-item boundary, named layer steps,
  `timed_out` output, single-route persistence/charge guard (in `server.ts`).
- `app/src/services/emailVerifier.ts` — `resolveMxStep`/`smtpSession` inside steps.
- `app/src/services/jinHandsVerifier.ts` — MX/SMTP inside steps.
- `app/src/services/waterfallEnrichment.ts` — MX/SMTP inside steps; `enrichContact`
  item boundary; `FullEnrichmentResult.status`.
- `app/src/services/userBrainClient.ts` — item signal honored.
- `app/src/services/bulkEnrichment.ts` — `isTimedOut` outcome (summary unchanged).
- `app/server.ts` — `isTimedOut` on bulk; single route skips persist/charge.

## 5. Verification commands

```
cd work/leadjin/lane-L4.7/app
npx tsc --noEmit -p tsconfig.json
npx tsc --noEmit -p tsconfig.server.json
npx vitest run --config vitest.config.l4.4.json   # 6/6 (unmodified)
npx vitest run --config vitest.config.l4.3.json   # 3/3
npx vitest run --config vitest.config.l4.7.json   # 4/4
```

## 6. Not verified / limits

- The blackhole is a local listener and a stubbed fetch; no live MX/SMTP provider
  was contacted. Production DNS behavior is unchanged; the deadline bounds it
  when it stalls.
- `waterfallEnrichment`'s Apollo/Snov fetches have no per-call timeout; they are
  bounded by the item deadline in `enrichContact`, but a direct call to those
  provider classes outside an item is still unbounded (pre-existing, out of scope).
- `smtpSession`'s default port remains 25 (production); the test uses an ephemeral
  port via the optional parameter.
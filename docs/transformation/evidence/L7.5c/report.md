# L7.5c — the five pre-existing agentmail test failures on main

Base: `origin/main` @ `f68dfdf9d3053bfc01802b8ef14dea54f1c85add` (branch `transform/L7.5c`).
Fix commit: `2f78d53df8afcb707afb610be6c457704f84e2c8` — "fix(L7.5c): honour DOTENV_CONFIG_PATH so throwaway mail servers cannot reload app/.env" (this report is committed on top of it in a docs commit; `HEAD` of `transform/L7.5c` at delivery). **`push owed to parent`** — nothing was pushed.

## Verdict

**Code bug (primary), test hermeticity gap (secondary). Not a tenant-selection regression.**
The tenant-aware mail resolution (`sendViaAgentMail(db, tenantId, …)` → tenant row first, env system-mail fallback second, incomplete tenant row fails closed) is untouched and correct; its tests pass. The five failures are the two throwaway-server integration files (`agentmail-worker.test.ts`, 2 tests; `agentmail-reply-to.test.ts`, 3 tests) leaking the developer's real mail environment into their child servers:

1. `app/server.ts` called plain `dotenv.config()`, which **ignores `DOTENV_CONFIG_PATH`** (only the `dotenv/config` preload entry honours it). Both test files set `DOTENV_CONFIG_PATH=/nonexistent/…` and document "no real .env … is read" — but the child server, spawned with `cwd: APP`, silently reloaded `app/.env`. In this repo's normal dev tree (`work/leadjin/main-ci/app/.env` → `work/leadjin/app/.env`, real Resend SMTP + real AgentMail keys) the "no transport" and "AgentMail stub" servers were therefore not transport-less/stubbed at all.
2. `agentmail-reply-to.test.ts` spread `process.env` into the child and scrubbed nothing, so a shell that had sourced `.env` (exporting `MAIL_REPLY_TO`, `SMTP_FROM`, `SMTP_SECURE=true`, `AGENTMAIL_*`) leaked all of it in. `SMTP_SECURE=true` made nodemailer speak TLS to the plaintext SMTP sink.
3. `agentmail-worker.test.ts` already scrubbed `AGENTMAIL_*`/`SMTP_HOST|PORT|USER|PASS` from the inherited env, but not `MAIL_REPLY_TO`/`SMTP_FROM`/`SMTP_SECURE`.

On a tree with no `app/.env` and a clean shell env (CI), all 24 agentmail tests pass pre-fix (verified: `Test Files 4 passed (4) / Tests 24 passed (24)` standalone). That is why the same commit was green in CI and red in a populated dev worktree.

The property the tests protect is preserved, and is now actually enforced in a populated tree:

- a tenant with a (complete) mail credential row gets that tenant's mailbox (transport tests + credential-isolation mail tests, unchanged, passing);
- a tenant without one does not silently borrow another's — an existing-but-incomplete row still throws `not_configured` (`resolveMailConfigForTenant`), and system mail with neither transport still fails closed with the 503 path (worker test 1, now genuinely transport-less);
- no test was deleted, skipped, or weakened — every assertion is byte-identical.

## (a) The five failures as reproduced (verbatim)

Reproduction condition (the populated dev tree): a dummy `app/.env` present (fake keys, `SMTP_HOST=127.0.0.1`, `SMTP_PORT=9`, `MAIL_REPLY_TO=dotenvreply@example.test`, `SMTP_FROM=dotenvfrom@example.test` — no real credential, no real send possible) **and** the mail variables exported in the shell (`AGENTMAIL_API_KEY=parent-dummy`, `AGENTMAIL_INBOX_ID=parent-inbox`, `MAIL_REPLY_TO=parentreply@example.test`, `SMTP_FROM=parentfrom@example.test`, `SMTP_SECURE=true`, mirroring a sourced real `.env`). Command:

```
npx vitest run tests/agentmail-reply-to.test.ts tests/agentmail-worker.test.ts
→ Test Files  2 failed (2)   Tests  5 failed (5)
```

With the dummy `.env` present but nothing exported, 4 of the 5 fail the same way (worker ×2, reply-to fallback/absent ×2; the `MAIL_REPLY_TO`-present reply-to case passes because the test sets that variable explicitly). The exported `SMTP_SECURE=true` is what also breaks that fifth case. Verbatim assertions (queue-row JSON in the reply-to messages elided for length — the `expected … to be …` tail is unaltered; the `last_error` TLS text is complete in the test-server log):

```
FAIL  tests/agentmail-reply-to.test.ts > nodemailer reply-to (R-03c) > carries MAIL_REPLY_TO as the reply-to on the system reset message
AssertionError: queue row: {"id":14,"lead_id":"system", […queue row JSON elided…] "status":"FAILED","attempt_count":3,"last_error":"40CDD0C98D750000:error:0A00010B:SSL routines:tls_validate_record_header:wrong version number:../deps/openssl/openssl/ssl/record/methods/tlsany_meth.c:77:\n", […elided…]}: expected 'FAILED' to be 'SENT' // Object.is equality
Expected: "SENT"  Received: "FAILED"
 ❯ tests/agentmail-reply-to.test.ts:337:65  expect(queue.status, …).toBe('SENT')

FAIL  tests/agentmail-reply-to.test.ts > nodemailer reply-to (R-03c) > falls back to SMTP_FROM when MAIL_REPLY_TO is absent
AssertionError: queue row: { […elided…] "status":"FAILED","attempt_count":3,"last_error":"403D6DCEDB770000:error:0A00010B:SSL routines:tls_validate_record_header:wrong version number:../deps/openssl/openssl/ssl/record/methods/tlsany_meth.c:77:\n", […elided…]}: expected 'FAILED' to be 'SENT' // Object.is equality
Expected: "SENT"  Received: "FAILED"
 ❯ tests/agentmail-reply-to.test.ts:346:65

FAIL  tests/agentmail-reply-to.test.ts > nodemailer reply-to (R-03c) > sends no Reply-To at all when neither variable is set
AssertionError: queue row: { […elided…] "status":"FAILED","attempt_count":3,"last_error":"409DFF29A1730000:error:0A00010B:SSL routines:tls_validate_record_header:wrong version number:../deps/openssl/openssl/ssl/record/methods/tlsany_meth.c:77:\n", […elided…]}: expected 'FAILED' to be 'SENT' // Object.is equality
Expected: "SENT"  Received: "FAILED"
 ❯ tests/agentmail-reply-to.test.ts:354:65

FAIL  tests/agentmail-worker.test.ts > R-03b worker transport > fails loudly with the 503 path when neither SMTP nor AgentMail is configured
AssertionError: expected 200 to be 503 // Object.is equality
- Expected 503  + Received 200
 ❯ tests/agentmail-worker.test.ts:262:24  expect(res.status).toBe(503)

FAIL  tests/agentmail-worker.test.ts > R-03b worker transport > turns a 400 validation_error from AgentMail into a FAILED queue row after the real send attempt
AssertionError: expected 'connect ECONNREFUSED 127.0.0.1:9' to match /validation_error/
- Expected: /validation_error/  + Received: "connect ECONNREFUSED 127.0.0.1:9"
 ❯ tests/agentmail-worker.test.ts:284:39  expect(String(failed.last_error)).toMatch(/validation_error/)
```

Reading of the evidence: reply-to ×3 died on TLS (`wrong version number`) — inherited `SMTP_SECURE=true` against the plaintext sink; worker test 1 got HTTP 200 instead of 503 — a transport existed (reloaded from `.env`); worker test 2's `last_error` is a connection to `127.0.0.1:9` — the dummy SMTP endpoint from `.env`, proving the child reloaded `.env` despite the test deleting every mail key and pointing `DOTENV_CONFIG_PATH` at nothing. Under the `.env`-only condition the reply-to leaks also surfaced directly: `expected 'dotenvreply@example.test' to be 'smtpfrom@example.test'` and `expected 'dotenvreply@example.test' to be undefined`.

## (b) Each fix, and why it is a code change vs a test-contract change

1. **CODE — `app/server.ts` (line ~237).** `dotenv.config()` → `dotenv.config(process.env.DOTENV_CONFIG_PATH ? { path: process.env.DOTENV_CONFIG_PATH } : undefined)`, with a comment naming the trap. Root cause: the explicit `config()` call discarded the variable every throwaway-server harness in this repo (`tests/test-utils.ts:77`, worker, reply-to) relies on to keep real credentials out of test children. When the variable is unset (production) behaviour is byte-for-byte the old default `.env` load; when set, the operator's chosen env file is now honoured instead of silently ignored. Nothing in the repo sets `DOTENV_CONFIG_PATH` outside tests (grep: only the three test files), so no deployment path changes.
2. **TEST hermeticity — `app/tests/agentmail-reply-to.test.ts`, `startServer`.** The child env now deletes `AGENTMAIL_API_KEY`, `AGENTMAIL_INBOX_ID`, `AGENTMAIL_BASE_URL`, `MAIL_REPLY_TO`, `SMTP_FROM`, `SMTP_SECURE` inherited from the parent process before applying the test's own env (which still sets `MAIL_REPLY_TO`/`SMTP_FROM` cases explicitly). Fixes the exported-shell leak vector that `.env` handling cannot reach. No assertion changed.
3. **TEST hermeticity — `app/tests/agentmail-worker.test.ts`, `startServer`.** Added `SMTP_FROM`, `SMTP_SECURE`, `MAIL_REPLY_TO` to the existing inherited-env scrub list (which already removed `AGENTMAIL_*` and `SMTP_HOST|PORT|USER|PASS`). No assertion changed.

Not changed: `app/src/services/agentmailTransport.ts`, `integrationCredentials.ts`, `tests/agentmail-transport.test.ts`, `tests/credential-isolation.test.ts` — tenant credential resolution and its contract tests were already correct. No test deleted or skipped (`fileParallelism`/skip counts unchanged: 4 skipped in the full suite both before and after, all pre-existing).

Verification of the fix in the exact reproduction condition (dummy `.env` present **and** variables exported, `SMTP_SECURE=true`):

```
npx vitest run tests/agentmail-reply-to.test.ts tests/agentmail-worker.test.ts \
               tests/agentmail-transport.test.ts tests/credential-isolation.test.ts
→ Test Files  4 passed (4)   Tests  24 passed (24)   EXIT:0
```

## (c) Isolated suite — `npm run test:isolated` from `app/`

Run on the fixed tree, dummy `.env` removed, tracked fixture DB restored to `f68dfdf` state, port 3456 verified free before starting (so the harness spawned this worktree's own throwaway service):

```
 Test Files  7 failed | 66 passed | 1 skipped (74)
      Tests  15 failed | 488 passed | 4 skipped (507)
EXIT:1
```

**Zero agentmail failures remain.** Every remaining failure, named:

- `tests/l1-5-token-hashing.test.ts > L1.5 hashed tokens > d) access-log surface writes no raw token` — expected to remain; out of scope for L7.5c (fixed on `transform/L9.5`, not this lane's to carry).
- The other 14 are **pre-existing on clean `f68dfdf` in this environment**, proven by running the six affected files (`credits`, `credit-integrity`, `enrich-credit-guard`, `enrich-single-and-csv-credits`, `l1-2-admin-gate`, `signals`) on the stashed-clean tree: `Tests 14 failed | 10 passed (24)`, and the sorted failure list is byte-identical (`diff` clean) to the 14 non-l1-5 failures above. They are unrelated to mail selection (the harness server never sets `DOTENV_CONFIG_PATH`, so fix 1 is inert there, and fixes 2–3 only touch agentmail child servers):
  - `tests/credits.test.ts > 4.3 - should have at least 50 credits for new user` — `expected 0 to be greater than or equal to 50` (new-user balance is 0 against the tracked fixture DB).
  - `tests/credit-integrity.test.ts > (b2)…over-budget batch…402…` and `> (c2) a zero-balance caller is refused before enrichment…` (the latter also times out at 5000ms).
  - `tests/enrich-credit-guard.test.ts > 1.…402 even when both leads resolve from precrawl_cache` (`expected 200 to be 402` — "free enrichment was granted"), `> 2. a paid batch debits every delivered item…`, `> 3. a batch that cannot be fully covered is refused with 402…`.
  - `tests/enrich-single-and-csv-credits.test.ts > (a)…`, `> (b1)…1 credit`, `> (b2)…5 credits`, `> (c)…charges nothing and is refused`, `> (d)…charges the whole batch in one transaction` — the same credit-handling family as above.
  - `tests/l1-2-admin-gate.test.ts > POST /api/jin/telegram/send returns 403 ADMIN_REQUIRED…` (`expected 400 to be 403` — `{"error":"chat_id is required"}` reaches an admin/non-admin-confused path; the gate check fires after body validation) and `> POST /api/precrawl/start returns 403 ADMIN_REQUIRED for a non-admin`.
  - `tests/signals.test.ts > 8.3 - should detect signals for a company` — 5001ms timeout under full-suite load.

Note on totals vs the observation that prompted this lane (6 failed | 497 passed): that run evidently executed against a differently-seeded fixture DB / environment (the credit family above is DB-state-sensitive). In this worktree, against the tracked `f68dfdf` fixture, those 14 fail identically with and without this fix; they are reported here rather than silently absorbed, and none is an agentmail failure.

## (d) Typechecks

```
cd app && npx tsc --noEmit -p tsconfig.json          → TSC1_EXIT:0
cd app && npx tsc --noEmit -p tsconfig.server.json   → TSC2_EXIT:0
```

## Host-rule compliance

- Port 3001 never bound by this lane (the live runtime on 3001 belongs to `main-ci` and was left alone). Harness ports: `test:isolated`'s own 3456 (verified free before the run; freed after by exact-pid kill of the orphaned throwaway server — global-setup leaves it detached — `kill -9 <pid>` + parent, confirmed closed), worker test's own 3242/3243/3999, reply-to ephemeral ports; all confirmed closed at the end (`ss` shows no 3456/3242/3243/3999 listener, no `lane-L7.5c` processes).
- No live DB: throwaway/temp DBs and the tracked fixture copy only.
- No real mail sent: reproduction used a dummy `.env` (`SMTP_HOST=127.0.0.1`, `SMTP_PORT=9`, fake keys) and the worker test's local stub AgentMail server; the final full run had no `.env` at all. No secret (real or dummy values beyond the word "dummy") appears in code, tests, or this report.
- No push. No test deleted or skipped.

## Commit

- Fix: `2f78d53df8afcb707afb610be6c457704f84e2c8` on `transform/L7.5c` (`app/server.ts`, `app/tests/agentmail-reply-to.test.ts`, `app/tests/agentmail-worker.test.ts`).
- This report: committed on top of the fix on `transform/L7.5c`.
- **`push owed to parent`**

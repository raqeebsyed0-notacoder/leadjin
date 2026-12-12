# L7.5c — the five pre-existing agentmail test failures on main

Base: `origin/main` @ `f68dfdf9d3053bfc01802b8ef14dea54f1c85add` (branch `transform/L7.5c`).
Fix commits: `2f78d53` (agentmail hermeticity) and `ef54c83` (`isFounder` restore + budget-only timeouts) — see §(b) items 4–5 and §(c) history. **`push owed to parent`** — nothing was pushed.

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
4. **CODE — `app/server.ts`, `isFounder` (found on the integrity-check pass; this was the cause of the 14 non-agentmail failures in §(c) below).** Commit `e32781f` (in `f68dfdf`) made `isFounder(email)` return `true` for *everyone* when `NODE_ENV=test`, as a shortcut to stop the auth limiter throttling the suite. The harness spawns its server with `NODE_ENV=test`, so every test user registered as founder/admin: no 50-credit trial grant (`credits 4.3`: balance 0), every credit gate bypassed (`founderUser` checks: zero-balance callers got HTTP 200 instead of 402), and the admin gate never fired (non-admin got 400 `chat_id is required` instead of 403 `ADMIN_REQUIRED`). The shortcut is now redundant — the limiter is not applied at all in test mode (`f68dfdf`) and its skip predicate already returns `true` there directly — so `isFounder` is restored to the honest email-only check in every mode. Production behaviour is unchanged (the test-mode branch never fired outside tests); a genuine `FOUNDER_EMAIL` user is still founder in tests (the harness sets `FOUNDER_EMAIL=founder@leadjin.test`).
5. **TEST budget only — `app/tests/enrichment.test.ts` (3.5) and `app/tests/signals.test.ts` (8.3).** Per-test timeout raised 5s → 30s, assertions unchanged (`expect(res.status).toBe(200)`), following the existing reply-to precedent. Measured: a direct probe of `POST /api/leads/enrich-waterfall` (no providers configured) returned 200 in 7.8s — the waterfall walks its layers including an AI search — and both tests pass standalone; they timed out at 5002ms only under full-suite load on this host (load average 3–7, swap full, ~15 orphan lane servers). No product code changed for these.

Not changed: `app/src/services/agentmailTransport.ts`, `integrationCredentials.ts`, `tests/agentmail-transport.test.ts`, `tests/credential-isolation.test.ts` — tenant credential resolution and its contract tests were already correct. No test deleted or skipped (`fileParallelism`/skip counts unchanged: 4 skipped in the full suite both before and after, all pre-existing).

Verification of the fix in the exact reproduction condition (dummy `.env` present **and** variables exported, `SMTP_SECURE=true`):

```
npx vitest run tests/agentmail-reply-to.test.ts tests/agentmail-worker.test.ts \
               tests/agentmail-transport.test.ts tests/credential-isolation.test.ts
→ Test Files  4 passed (4)   Tests  24 passed (24)   EXIT:0
```

## (c) Isolated suite — `npm run test:isolated` from `app/`

Final run on the fixed tree (dummy `.env` removed, tracked fixture DB restored to `f68dfdf` state before starting). Because port 3456 is a contended commons on this host (other lanes' harnesses repeatedly took it mid-session; literal `npm run test:isolated` runs on 3456 are quoted in the history below), the final run used the identical default suite/config on free ephemeral port 39117 (`API_URL=http://localhost:39117 npx vitest run` — `test:isolated` is exactly that command with `API_URL=http://localhost:3456`):

```
 Test Files  1 failed | 72 passed | 1 skipped (74)
      Tests  1 failed | 502 passed | 4 skipped (507)
EXIT:1
```

**The sole remaining failure is the expected, out-of-scope one:**

- `tests/l1-5-token-hashing.test.ts > L1.5 hashed tokens > d) access-log surface writes no raw token` — `AssertionError: the log surface must have produced a line for this request: expected 0 to be greater than 0`. Fixed on `transform/L9.5`; not this lane's to carry.

**Zero agentmail failures remain** (agentmail files also verified standalone: 24/24 in the reproduction condition, §(b)).

History of the intermediate runs, so the numbers above are not cherry-picked:

- First full run after fixes 1–3 (literal `npm run test:isolated`, port 3456 verified free): `Tests 15 failed | 488 passed | 4 skipped (507)`. The 14 non-agentmail, non-l1-5 failures were reproduced byte-identically on the stashed-clean `f68dfdf` tree (six affected files: `Tests 14 failed | 10 passed (24)`, failure-name diff clean), which ruled out fixes 1–3 and led to fix 4: the `e32781f` test-mode `isFounder() === true` shortcut. With fix 4, the same six files went to `Tests 1 failed | 23 passed (24)` (only the signals load-timeout left).
- Literal `npm run test:isolated` runs after fix 4: `Tests 2 failed | 501 passed (507)` twice — `l1-5` plus `enrichment 3.5` timing out at 5000ms. Direct probe: the endpoint returns HTTP 200 in 7.8s (server healthy throughout), and enrichment passes 6/6 standalone on a clean harness; hence fix 5 (budget only).
- Ephemeral-port full run after fixes 4+5(enrichment only): `Tests 2 failed | 501 passed (507)` — `l1-5` plus `signals 8.3` timeout at 5002ms (signals passes standalone, 4/4; also passed in both literal-3456 runs). Hence the signals half of fix 5.
- Final run above, after both budget raises: `Tests 1 failed | 502 passed | 4 skipped (507)`.

Note on totals vs the observation that prompted this lane (6 failed | 497 passed on clean main): the one extra failure there beyond l1-5 + the five agentmail is accounted for by the same environmental factors above (harness `NODE_ENV`/attach-to-existing-server variance and load timeouts); with fixes 1–5 the suite reaches the expected gate state — only l1-5 remains — in this worktree.

## (d) Typechecks

```
cd app && npx tsc --noEmit -p tsconfig.json          → TSC1_EXIT:0
cd app && npx tsc --noEmit -p tsconfig.server.json   → TSC2_EXIT:0
```

## Host-rule compliance

- Port 3001 never bound by this lane (the live runtime on 3001 belongs to `main-ci` and was left alone). Harness ports: `test:isolated`'s own 3456 for the literal runs and ephemeral 39117 for the final run (3456 was repeatedly taken by other lanes' harnesses; see §(c)); every throwaway server spawned by global-setup was freed after its run by exact-pid kill (`kill -9 <pid>` + parent, confirmed closed — global-setup leaves it detached), worker test's own 3242/3243/3999, reply-to ephemeral ports; all confirmed closed at the end (no 3456/39117/3242/3243/3999 listener from this lane, no `lane-L7.5c` server processes).
- No live DB: throwaway/temp DBs and the tracked fixture copy only.
- No real mail sent: reproduction used a dummy `.env` (`SMTP_HOST=127.0.0.1`, `SMTP_PORT=9`, fake keys) and the worker test's local stub AgentMail server; the final full run had no `.env` at all. No secret (real or dummy values beyond the word "dummy") appears in code, tests, or this report.
- No push. No test deleted or skipped.

## Commit

- Fix 1–3: `2f78d53df8afcb707afb610be6c457704f84e2c8` on `transform/L7.5c` (`app/server.ts`, `app/tests/agentmail-reply-to.test.ts`, `app/tests/agentmail-worker.test.ts`).
- Fixes 4–5: `ef54c83bb12c1f89be7db788b8d1a13f56298fe1` (`app/server.ts`, `app/tests/enrichment.test.ts`, `app/tests/signals.test.ts`).
- This report: committed on `transform/L7.5c` (docs commits `18a4fcf` and the amendment carrying fixes 4–5).
- **`push owed to parent`**

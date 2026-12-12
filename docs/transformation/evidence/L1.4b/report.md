# L1.4b — unsubscribe/calendar token binding and API-key encryption (D1–D5)

- Lane: `leadjin/lane-L1.4b`, branch `transform/L1.4b`
- Base merged: `origin/transform/main` @ `4cdef9f` (MCP lane, rotating auth, PDPL model)
- Commit: `82c2e44` — `fix(L1.4b): bind unsubscribe/calendar tokens to identity, drop plaintext key fallback`
- Date: 2026-12-12
- **push owed to parent** — nothing was pushed; the branch is local only
- Host rules respected: no app server started, no public port, no live DB
  (in-memory sqlite for the encryption cases; the repo's throwaway harness DB for
  the HTTP case), no real secret in code/tests/logs (test secrets are per-run
  `randomUUID()` values; no real `LEADJIN_ADMIN_SECRET` appears anywhere)

## Result

| | |
|---|---|
| Defects fixed | D1–D5 (all five) |
| New test file | `app/tests/l1-4b-token-and-key-fix.test.ts` — 13 tests |
| New file, red before | 11 failed / 2 passed (`red-before-final.txt`) |
| New file, green after | 13 passed / 13, exit 0 (`green-after-new.txt`) |
| D1 footer test, red before | 1 failed — footer minted `e650787ac285379a` (16 hex) (`d1-red-before.txt`) |
| D1 footer test, green after | 1 passed (`d1-green-after.txt`) |
| `tests/reset-and-unsubscribe.test.ts` | 5 passed / 5, exit 0 (`green-after-reset.txt`), incl. new test e |
| `tsc --noEmit` tsconfig.json | exit 0, no output (`tsc.txt`) |
| `tsc --noEmit` tsconfig.server.json | exit 0, no output (`tsc.txt`) |
| Regression suites | model-connection-test 6/6, security-hardening 7/7 |
| Committed | yes, `82c2e44` on `transform/L1.4b`; not pushed |

**Any unsubscribe link already mailed under D1 is invalid and must be re-sent.**
D1 minted a truncated key shared by every recipient, and D3 was a second verifier
for a different derivation that nothing minted — so links issued before this fix
cannot be accepted by the new single-rule verifier. Tokens are stateless (no token
table to migrate); re-sending the affected campaigns is the remediation.

## Defect → fix map

| ID | Before | After | Covering test |
|----|-------|-------|---------------|
| D1 | `app/server.ts:4740` `deriveHmacKey('unsubscribe', 1).slice(0, 16)` — truncated shared key | `app/src/services/unsubscribeFooter.ts:26` `unsubscribeUrl(base, toEmail)` → `tokenLinks.ts:55` `mintUnsubscribeToken` = full MAC over the normalized address | "the email footer mints a per-address link (D1), not a shared truncated key" |
| D2 | `app/server.ts:5676-5681` two verifiers (`deriveVerify` + legacy fallback) | `app/server.ts:5663` single `verifyUnsubscribeToken(address, token)`; POST route `app/server.ts:6523` same rule | (a) suite; reset test e (swapped address → 400) |
| D3 | `app/server.ts:5679` `createHmac('sha256', ADMIN_SECRET).update(address).digest('hex').slice(0, 16)` | Deleted. No minting site exists (grep: no hits); fresh tokens never need it | (a) suite; reset test e asserts the token is not the retired 16-hex shape |
| D4 | `app/server.ts:6260-6263` `calendarFeedToken` returned `deriveHmacKey('calendar-feed', 1)` — user-blind | `app/src/services/tokenLinks.ts:78-81` signs `calendar-feed` v1 over `String(userId)`; route verifies at `app/server.ts:6263` before any row read | (b) suite |
| D5 | `app/src/services/modelSettingsRoutes.ts:34-56` module-level key, `if (!ADMIN_ENCRYPTION_KEY) return key` plaintext fallback, decrypt threw on non-`:` | `modelSettingsRoutes.ts:73` lazy key, `:81` encrypt (no fallback), `:106` decrypt (typed `LegacyPlaintextKeyError`/`DecryptionError`), `:212` `readStoredApiKey` re-encrypts and persists on read, `:305`/`:377` typed 500 `encryption_key_missing` | (c) suite: c1, c1b, c1c, c2, c3 |

Supporting change (not one of D1–D5): `app/src/services/keyDerivation.ts` now reads
`LEADJIN_ADMIN_SECRET` lazily instead of at import. Extracting the token services
made `server.ts` import them, and an import-time secret requirement broke test
files that load `server.ts` without the secret (verified pre-existing cause, see
"Known unrelated failures"). Startup still requires the secret via
`requireAdminSecret()`.

## D1 — shared truncated unsubscribe key (footer mint)

- Before (`app/server.ts:4740`):
  `const unsubscribeToken = deriveHmacKey('unsubscribe', 1).slice(0, 16);`
  → same 16 hex chars for every recipient; the link was also unverifiable because
  the verifier expected a MAC over the address (D2).
- After (`app/src/services/unsubscribeFooter.ts:21-26`, `app/src/services/tokenLinks.ts:55`):
  the footer builder is a separate module (so it is testable without the app) and
  calls `unsubscribeUrl(base, toEmail)`, which mints
  `sign('unsubscribe', 1, normalizeAddress(address))` — a full 64-hex MAC bound to
  the recipient. `server.ts:4844/4995/5023` call it unchanged (3 send paths).
- Covering test: "the email footer mints a per-address link (D1), not a shared truncated key"
- Red before (`d1-red-before.txt`):
  `AssertionError: footer token must be a full 64-hex MAC, not a truncated key:
   expected 'e650787ac285379a' to match /^[0-9a-f]{64}$/` — 1 failed | 12 skipped
- Green after (`d1-green-after.txt`): 1 passed | 12 skipped

## D2 — two conflicting verifiers / token that can never verify

- Before (`app/server.ts:5676-5681`): `deriveVerify('unsubscribe', 1, address, token)`
  (MAC over the address) followed by a fallback to a different derivation. A token
  minted by the D1 footer could never satisfy the first check, and the fallback
  accepted a different secret derivation.
- After (`app/server.ts:5663-5670`): one rule —
  `if (!verifyUnsubscribeToken(address, token)) return 400`. The POST route
  (`app/server.ts:6523`) uses the same helper. Normalization (trim + lowercase)
  happens inside the verifier, so query-string casing cannot create a second identity.
- Covering tests: (a) suite (A verifies for A, fails for B; tampered/truncated/empty
  tokens rejected; case/whitespace normalization; stable per address) and reset test e
  (own address → 200 + suppression; same token with a different address → 400 and no
  suppression for that address; the other address's own token still works).
- Red before (`red-before-final.txt`): 6 token tests failed with
  `Cannot find module '/src/services/tokenLinks.js'` (the production mint/verify pair
  did not exist pre-fix) and the footer test failed with the same module error.
- Green after (`green-after-new.txt`): 13 passed / 13, exit 0.
- Flake fixed during verification: the tampered-token assertion rewrote the last
  hex digit with `0`, which reproduced the original token when it already ended in
  `0` (so it could pass by not being a tampered token). It now substitutes the
  *other* hex digit; 5 consecutive green runs after the fix.

## D3 — dead legacy verifier

- Before (`app/server.ts:5679`):
  `createHmac('sha256', ADMIN_SECRET).update(address).digest('hex').slice(0, 16)`
  inside the `!verified` fallback.
- After: deleted. No code path mints that value (grep for
  `ADMIN_SECRET).update(address)` returns no hits), so the fallback could only
  reject valid links and never accept a real one. Fresh tokens never need it.
  Pre-fix, the checked-in reset test only passed because it hand-built this exact
  legacy token — i.e. the suite was pinning the dead branch while real links were
  broken. The test now mints with the production helper.
- Proof: `grep -rn "ADMIN_SECRET).update(address)" app/` → no matches; the only
  pre-fix occurrence was the verifier itself.
- Covering tests: (a) suite (a 16-hex token is rejected: `verifyUnsubscribeToken(a, token.slice(0,16)) === false`)
  and reset test e (`not.toHaveLength(16)` + cross-address 400).
- Red before / green after: same runs as D2 (`red-before-final.txt`, `green-after-new.txt`).

## D4 — user-blind calendar feed token

- Before (`app/server.ts:6260-6263`):
  `function calendarFeedToken(userId) { return deriveHmacKey('calendar-feed', 1); }`
  → identical token for every user while `/api/calendar/feed.ics?user_id=...` is
  unauthenticated, so any user's link fed any calendar.
- After (`app/src/services/tokenLinks.ts:78-91`): `calendarFeedToken(userId)` signs
  `calendar-feed` v1 over `String(userId)` and throws `RangeError` for
  non-positive/non-integer ids; `verifyCalendarFeedToken` returns false for those.
  The feed route verifies before the user/row lookup (`app/server.ts:6263`).
  Minting still happens only in the auth-gated `/api/calendar/feed-url`
  (`app/server.ts:6277`).
- Covering tests: (b) suite — user 1 token verifies for 1, fails for 2 (and vice
  versa), tokens differ across users, garbage/empty tokens rejected, non-positive
  ids rejected on both mint and verify.
- Red before (`red-before-final.txt`): 2 (b) tests failed with
  `Cannot find module '/src/services/tokenLinks.js'` (the user-bound pair did not
  exist pre-fix; the old helper was module-local to `server.ts`).
- Green after (`green-after-new.txt`): 13 passed / 13.

## D5 — plaintext key fallback on write, throw on read

- Before (`app/src/services/modelSettingsRoutes.ts:34-56`):
  - module-level `ADMIN_ENCRYPTION_KEY` (`null` when the secret is absent),
  - `encryptApiKey`: `if (!ADMIN_ENCRYPTION_KEY) return key;` — stored the API key
    in plaintext (and returned 200),
  - `decryptApiKey`: threw on any non-`:` value, and the read path caught that and
    returned "no key", so a legacy plaintext value was silently dropped.
- After:
  - `:73` `adminEncryptionKey()` — derived lazily, throws `EncryptionKeyMissingError`
    when the secret is missing (never at import, never cached as "no key");
  - `:81` `encryptApiKey` — no plaintext fallback; a key save without a secret
    returns `500 { error: "encryption_key_missing" }` and writes nothing
    (`:296-315`);
  - `:106` `decryptApiKey` — classifies legacy plaintext
    (`LegacyPlaintextKeyError`) separately from authenticated-but-wrong ciphertext
    (`DecryptionError`);
  - `:212` `readStoredApiKey` — on a legacy plaintext value it re-encrypts and
    updates the `users.preferences` row, then returns the key; a wrong-secret
    ciphertext is treated as unreadable (undefined, no leak, row untouched);
  - `:377` the `/model/test` read path returns the same typed 500 instead of
    throwing or returning plaintext.
- Covering tests: c1 (no secret + key save → 500 typed, no plaintext stored/response),
  c1b (key-free local save still works without a secret), c1c (no secret + legacy
  plaintext read → typed 500, plaintext neither returned nor rewritten),
  c2 (legacy plaintext read → row re-encrypted, decrypts back to the original key),
  c3 (ciphertext under a different secret → unreadable, not treated as plaintext,
  row not rewritten).
- Red before (`red-before-final.txt`):
  - c1: `PUT without a secret must not succeed, got 200 {...,"hasKey":true,...}`
  - c1c: `read without a secret must not succeed, got 400 {"error":"apiKey is required when mode=byok (and none is stored)"}`
  - c2: `read path must not 400 on a legacy key, got 400 {...}` (legacy key unreadable → dropped)
  - (c1b and c3 are controls and passed pre-fix, as expected)
- Green after (`green-after-new.txt`): 13 passed / 13, exit 0.

## tsc — full output (`tsc.txt`)

```
=== tsc --noEmit -p tsconfig.json ===
exit:0

=== tsc --noEmit -p tsconfig.server.json ===
exit:0
```
(no diagnostics on either config; both were also clean at the base commit)

## Test runs

```
new file:  npx vitest run --config vitest.config.l1-4b.json
           Test Files 1 passed (1) / Tests 13 passed (13) / exit 0

reset:     npx vitest run tests/reset-and-unsubscribe.test.ts
           Test Files 1 passed (1) / Tests 5 passed (5) / exit 0
           (a)-(d) unchanged; new test e: production-minted link unsubscribes its own
           address and not another; also switches (b)-(d) to the production mint
           instead of the retired 16-hex D3 token)

red-before: npx vitest run --config vitest.config.l1-4b.json   (pre-fix source)
            Tests 11 failed | 2 passed (13)   [2 controls passed pre-fix]
```

Known unrelated failures (verified by stashing this lane's changes and re-running —
they fail identically pre-existing, so not caused by this work):
- `tests/l1-5-token-hashing.test.ts` "d) access-log surface writes no raw token"
  (fails on the log-file assertion with or without these changes).
- `tests/l1-6-security.test.ts` suite fails to import: it loads `server.ts` without
  `LEADJIN_ADMIN_SECRET`, and `server.ts` calls `requireAdminSecret()` at module
  scope. Pre-existing; not touched by this lane.

## Files

Changed
- `app/server.ts` — footer call site unchanged in signature; single unsubscribe
  verifier (GET + POST); calendar verification via the user-bound helper; removed
  the dead keyDerivation imports and the local calendar/footer implementations.
- `app/src/services/modelSettingsRoutes.ts` — lazy key, typed errors, no plaintext
  write, legacy re-encryption on read, typed read failure.
- `app/src/services/keyDerivation.ts` — lazy root secret (supporting).
- `app/tests/reset-and-unsubscribe.test.ts` — test e added; (b)-(d) mint via the
  production helper (the old helper built the retired D3 token).

New
- `app/src/services/tokenLinks.ts` — single-purpose, identity-bound HMAC links
  (unsubscribe + calendar), URL builder.
- `app/src/services/unsubscribeFooter.ts` — the footer builder, extracted so the
  D1 mint is testable without starting the app.
- `app/tests/l1-4b-token-and-key-fix.test.ts` — 13 tests (a ×4, b ×2, c ×5, plus
  the footer test).
- `app/vitest.config.l1-4b.json` — offline config for the new file (no globalSetup,
  no harness server, in-memory sqlite).
- `docs/transformation/evidence/L1.4b/*` — this report's raw outputs.

## Verification boundaries (stated plainly)

- The full mail→worker→footer→link cycle is not exercised end to end: the footer is
  applied by the email worker at send time, so an offline queued row does not
  contain it, and the host rule forbids starting the app server. What is proven:
  the footer builder mints per-address 64-hex tokens (D1 test), the route accepts
  that mint and rejects cross-address use (reset test e), and the token pair is
  bound to the address (a suite).
- The calendar token is proven at the helper level (b) and the route verifies it
  before reading rows (`server.ts:6263`); an HTTP round-trip through
  `/api/calendar/feed.ics` is not in this lane's tests.
- No live database, no public port, no app server, no real secrets.
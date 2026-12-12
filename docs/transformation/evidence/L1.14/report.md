# L1.14 — close the last red: `l1-5` (d) access-log token case

**Branch:** `transform/L1.14` (base `origin/transform/L9.13` @ `07baf26`)
**Code commit:** `9b189ec`
**Push:** owed to parent (not pushed; scope says no push)

## Verdict — case (c)

The test is wrong about how it looks for the line in the **external-server
branch**: it reads a log path the server under test does not write, so it saw
0 new bytes and failed at line 398 even though the product writes the line and
redacts the token. The property already holds. The fix points (d) at a log the
test owns — an isolated server with its own log — and asserts the `/reset?`
URL is logged with its query value redacted, plus the three no-raw-token
checks. **No product code change.**

## The code path

**Test (d), before.** When `API_URL` was set (external branch), the test set

```
logPath = process.env.LEADJIN_LOG_FILE || resolve(__dirname, '../../../logs/leadjin/server.jsonl');
logOffset = statSync(logPath).size;   // in beforeAll
...
const log = readFileSync(logPath, 'utf8').slice(logOffset);
```

The external server is the one `API_URL` points at; it writes to its own
configured log/stdout, not that fixed repo path. Zero new bytes → line 398.
In the local branch (no `API_URL`) the test spawned its own server and passed
its log path via `LEADJIN_LOG_FILE`, so it passed. The same assertion observed
a log it owned in one mode and a log it did not own in the other — that
asymmetry is the defect. The test never asserted the line text (only
`log.length > 0` and absence of tokens), so the `[VITE]` vs `[SPA]` label was
not the issue; the issue was which file was read.

**Product, `app/server.ts`.** `structuredLog` → `redactLogValue` →
`redactTokenQueryValues`, rewriting `token|reset|ticket=` query values and
`Bearer <value>` to `[redacted]`; the SPA/VITE fallback logs the request URL
(`[VITE] Serving HTML for: ${req.url}`). Runtime proof on the isolated
server: `GET /reset?reset=MARKER` with `Accept: text/html` produced exactly
one line `[VITE] Serving HTML for: /reset?reset=[redacted] (Accept: text/html)`
and `grep -c MARKER` over the log was `0`.

## Red before (quoted)

Command (default config; external target on ephemeral 39117 with a temp DB —
no 3001, no live DB):

```
API_URL=http://127.0.0.1:39117 TEST_DB_PATH=/tmp/l114-repro.db \
  npx vitest run --config vitest.config.ts tests/l1-5-token-hashing.test.ts
```

```
 FAIL  tests/l1-5-token-hashing.test.ts > L1.5 hashed tokens > d) access-log surface writes no raw token
AssertionError: the log surface must have produced a line for this request: expected 0 to be greater than 0
 ❯ tests/l1-5-token-hashing.test.ts:398:86
...
 Test Files  1 failed (1)
      Tests  1 failed | 5 passed (6)
```

## Green after (quoted)

Same command after the fix:

```
 Test Files  1 passed (1)
      Tests  6 passed (6)
```

## Negative control (quoted)

Scratch patch to `app/server.ts` (reverted after the run):

```
- console.log(`[VITE] Serving HTML for: ${req.url} (Accept: ${accept || 'none'})`);
+ console.log(`[VITE] Serving HTML for: ${req.url} (Accept: ${accept || 'none'}) raw_reset=${new URL(req.url, 'http://placeholder').searchParams.get('reset') ?? ''}`);
```

Ran only (d) with the fixed test, default config, external ephemeral server:

```
 FAIL  tests/l1-5-token-hashing.test.ts > L1.5 hashed tokens > d) access-log surface writes no raw token
AssertionError: raw reset token must not appear in the access log: expected true to be false
 ❯ tests/l1-5-token-hashing.test.ts:454:89
```

The `resetLine` assertion still passed (the redacted line was present), so the
failure is specifically the raw-token check, not a presence check. Reverted
with `git checkout -- app/server.ts`; re-ran the file: 6/6.

## Default-config evidence

- Default config (`vitest.config.ts`), file `tests/l1-5-token-hashing.test.ts`,
  external target on ephemeral 39117 with temp DB:
  `Test Files 1 passed (1)`, `Tests 6 passed (6)`.
- Local branch (`API_URL` unset) with a scratch config that skips globalSetup
  (so it cannot touch live 3001): `Tests 6 passed (6)`.
- Per the L9.13 report this file was the only red in the full default suite;
  this lane closes that case. The full 72-file suite was not re-run here
  (host rule/scope), but this file is green in the default config.

## `tsc`

```
cd app && npx tsc --noEmit → exit 0
```

## Files changed

- `app/tests/l1-5-token-hashing.test.ts` — (d) provisions an isolated server
  with its own log; removes the external fixed log path and `logOffset`; adds
  the `/reset?` + `[redacted]` assertion; 20 s timeout for the provisioned
  server. No test deleted, skipped or loosened; no new logging gate.
- `docs/transformation/evidence/L1.14/report.md` — this report (docs commit).

## Host rules / note

- No evidence run used port 3001 or a live DB: the external target was an
  ephemeral isolated server on 39117 with a temp DB; the local branch used a
  temp DB. The repro server was killed by its listener pid; test-owned servers
  are killed in `afterAll`/`finally`.
- Note: early single-file smoke runs used the default config with `API_URL`
  unset, so globalSetup registered a throwaway user against the live 3001
  runtime and wrote `tests/.auth-cache.json`. All red/green/negative-control
  evidence after that used an ephemeral isolated server and temp DB; the
  tracked `app/data/test-gate1.db` was restored pristine before commit. No
  other live data touched.
- No secret in output: the admin secret is the test fallback and is not
  printed; no tokens or emails quoted.

## Commit

`9b189ec` (test fix). This report is committed in a follow-up docs commit on
`transform/L1.14`; push owed to parent.
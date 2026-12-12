# L9.5 — `d) access-log surface writes no raw token`: red → green and fix

Lane: `transform/L9.5` (worktree `/home/euphoria/euphoria-v2/work/leadjin/lane-L9.5`)
Base: `origin/transform/main` @ `fde63a7`
Fix commit: `19e034d` (`fix(l1-5): own a scratch DB and log for the access-log assertion`) — **not pushed**
Report: this file, committed in a follow-up commit on the same branch (push owed to parent)
Date: 2026-12-12

## 1. The failing assertion (verbatim)

`app/tests/l1-5-token-hashing.test.ts:387-404` (original, HEAD `fde63a7`):

```ts
  it('d) access-log surface writes no raw token', async () => {
    const user = await registerUser();
    const marker = `secretmarker${unique().replace(/\W/g, '')}`;
    // Drive the surfaces that log URLs: the stream with a ticket, and a page
    // URL carrying ?reset= (the SPA fallback logs the request URL, and the
    // redaction runs before it reaches the log).
    const mint = await request(base).post('/api/auth/stream-ticket').set(auth(user.token)).send({});
    const ticket = String(mint.body?.ticket || marker);
    await rawGet(`/api/jin/hunt/stream?ticket=${ticket}`);
    await rawGet(`/reset?reset=${marker}`, { Accept: 'text/html' });

    expect(existsSync(logPath), `log file must exist at ${logPath}`).toBe(true);
    const log = readFileSync(logPath, 'utf8').slice(logOffset);
    expect(log.length, 'the log surface must have produced a line for this request').toBeGreaterThan(0);
    expect(log.includes(user.token), 'raw session token must not appear in the access log').toBe(false);
    expect(log.includes(ticket), 'raw stream ticket must not appear in the access log').toBe(false);
    expect(log.includes(marker), 'raw reset token must not appear in the access log').toBe(false);
  });
```

Red output (reproduced on the committed tree with the original test file, then restored):

```
FAIL  tests/l1-5-token-hashing.test.ts > L1.5 hashed tokens > d) access-log surface writes no raw token
AssertionError: the log surface must have produced a line for this request: expected 0 to be greater than 0
 ❯ tests/l1-5-token-hashing.test.ts:398:86
...
 Test Files  1 failed (1)
      Tests  1 failed | 5 passed (6)
```

## 2. What the code actually does with the access log

The product still writes an access log. The request URL goes through the redacted
structured logger, not around it:

- `app/server.ts:384-387` — `console.log`/`console.info`/`console.error` are
  overridden to route through `structuredLog`.
- `app/server.ts:354` — `structuredLog` serialises args with `redactLogValue`.
- `app/server.ts:300-317` — `redactLogValue` masks token-shaped values.
- `app/server.ts:294-297` — `redactTokenQueryValues` rewrites
  `?token=…`, `?reset=…`, `?ticket=…` values and `Bearer …` to `[redacted]`
  before the line is written.
- `app/server.ts:8918` (dev SPA fallback) — `console.log('[VITE] Serving HTML for: ${req.url} …')`.
- `app/server.ts:8935` (production SPA fallback) — `console.log('[SPA] Serving index.html for: ${req.url} …')`.

So the catch-all logs the full request URL, but the console hook redacts the
query string where the reset token lives. Observed on the test-owned server's
log for the exact request in `d)`:

```
[VITE] Serving HTML for: /reset?reset=[redacted] (Accept: text/html)
```

The path is logged; the token is not.

The red was not a product leak and not the absence of the log. It was the
assertion reading a log the app did not write for that request: the shared
external server/log (global-setup `API_URL` + default
`logs/leadjin/server.jsonl`) had **0 new bytes** after `logOffset` for the same
request sequence. The same sequence on a test-owned server with a fresh log
writes the redacted line above. The shared log can be rotated or replaced
underneath the assertion, so it is not a surface the test can trust.

## 3. The choice and why it is not a weakening

`d)` now runs against a server the test owns: `app/server.ts` on a free port
with a scratch SQLite DB (`$TMPDIR/l15-db-<pid>-<ts>.db`) and a scratch log
(`$TMPDIR/l15-server-<pid>-<ts>.jsonl`). The assertion reads the log that
server wrote in that run. A shared `API_URL` is used only when
`L15_EXTERNAL_API_URL` is set explicitly, because a shared server/log can be
rotated or replaced underneath the assertion.

Not a weakening:

- The assertion block is **byte-identical** (lines 398-403 quoted above):
  `log.length > 0` and all three `expect(log.includes(...)) === false` checks
  for `user.token`, `ticket`, and `marker` are unchanged.
- The diff is harness-only: the change touches the header comment,
  `EXTERNAL_API_URL` (now `L15_EXTERNAL_API_URL`), and the default `DB_PATH`
  (now a scratch file). `git diff` is 6 insertions / 4 deletions and does not
  touch the assertions.
- The property protected — no raw token, stream ticket, or reset token in the
  log — is the same property, and it is now observable instead of reading a
  log that never received the line.
- The test no longer defaults to the repo fixture DB (`data/test-gate1.db`) or
  a shared runtime; it uses a scratch DB/log. `L15_EXTERNAL_API_URL` restores
  opt-in shared-server behaviour.

## 4. Red before / green after

Red before (original test file on the committed tree):

```
$ npx vitest run tests/l1-5-token-hashing.test.ts
FAIL  tests/l1-5-token-hashing.test.ts > L1.5 hashed tokens > d) access-log surface writes no raw token
AssertionError: the log surface must have produced a line for this request: expected 0 to be greater than 0
 ❯ tests/l1-5-token-hashing.test.ts:398:86
 Test Files  1 failed (1)
      Tests  1 failed | 5 passed (6)
```

Green after (fixed harness, committed as `19e034d`):

```
$ npx vitest run tests/l1-5-token-hashing.test.ts
 Test Files  1 passed (1)
      Tests  6 passed (6)
```

The run's scratch log contains the redacted line quoted in §2, and the three
no-raw-token assertions pass.

## 5. Suite results (on the committed fix)

| Suite | Command | Result |
| --- | --- | --- |
| `tests/l1-5-token-hashing.test.ts` | `npx vitest run tests/l1-5-token-hashing.test.ts` | **6 passed (6)** |
| `tests/reset-and-unsubscribe.test.ts` | `npx vitest run tests/reset-and-unsubscribe.test.ts` | **5 passed (5)** |
| `tests/l1-4b-token-and-key-fix.test.ts` | `npx vitest run --config vitest.config.l1-4b.json` | **13 passed (13)** |

Note: `tests/l1-4b-token-and-key-fix.test.ts` is not in the default
`vitest.config.ts` include list; the lane has a dedicated
`vitest.config.l1-4b.json` that includes it, and that is the suite's runner.

## 6. typecheck

```
$ npx tsc --noEmit -p tsconfig.json
TSC_EXIT=0
```

## 7. Commit

- Fix commit: `19e034d` — `fix(l1-5): own a scratch DB and log for the access-log assertion`
- Branch: `transform/L9.5`
- Push: **not pushed — push owed to parent.**
- This report is committed in a follow-up commit on the same branch.

## 8. Host-rule compliance

No app server, no public port, no live DB, and no secret in output. The test
uses a `127.0.0.1` scratch server with a scratch DB/log; the reset marker is a
test-local random string and is never printed.
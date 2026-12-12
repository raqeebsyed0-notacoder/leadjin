# L1.4 — repair report: CI Typecheck failures (TS2345 ×3)

**Branch:** `transform/L1.4` · **Fix commit:** `6bf319a2e14f113d2517f4a506d21cdc9fe9e8f3`
**Scope:** lane-L1.4 worktree only. No push, no force-push, no history rewrite.

---

## 1. The three CI errors (verbatim, CI run 48916410208, step `Typecheck`)

```
server.ts(909,44): error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'BinaryLike | KeyObject'.
  Type 'undefined' is not assignable to type 'BinaryLike | KeyObject'.
src/services/keyDerivation.ts(29,31): error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'BinaryLike | KeyObject'.
  Type 'undefined' is not assignable to type 'BinaryLike | KeyObject'.
src/services/keyDerivation.ts(36,31): error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'BinaryLike | KeyObject'.
  Type 'undefined' is not assignable to type 'BinaryLike | KeyObject'.
```

All three are the same defect: `process.env.LEADJIN_ADMIN_SECRET` is typed `string | undefined`
and was passed straight to `createHmac`, which needs `BinaryLike | KeyObject`.

## 2. The command the CI `Typecheck` step actually runs

`.github/workflows/ci.yml` → job `build-and-test`, with job-level
`defaults.run.working-directory: app`. The step literally named **Typecheck** is:

```yaml
- name: Typecheck
  run: npm run build:server
```

`app/package.json`: `"build:server": "tsc --project tsconfig.server.json"`

So the exact reproduced command, run from `app/`, is:

```
npm run build:server        # == npx tsc --project tsconfig.server.json
```

`tsconfig.server.json` sets `"strict": true` and includes `server.ts`, `src/services/**/*`,
`src/types/**/*`, `src/db/**/*`.

**Why the lane's local check passed:** the step above it, `Typecheck (blocking gate)`, runs
`npx tsc --noEmit -p tsconfig.json`. That config has **no `"strict": true`** (strictNullChecks
off), so `string | undefined` is assignable to `BinaryLike` and the gate exits 0. This is a
strictness difference, not a file-scope difference — the same three files are in both programs.
Measured pre-fix on the 641c7b2 tree:

| Command | Pre-fix exit | Post-fix exit |
|---|---|---|
| `npm run build:server` (CI Typecheck, strict) | **2** (3 errors) | **0** |
| `npx tsc --noEmit -p tsconfig.json` (CI blocking gate, non-strict) | 0 | 0 |

## 3. The fix at each site

No non-null assertion (`!`) or cast was used anywhere. Each missing secret now throws
explicitly, at the point where it is read, and the value handed to `createHmac` is a
validated `string`.

### Site 1 — `app/server.ts:891` (call site `:909`)

Before:

```ts
const serviceTokenSecret = () => process.env.LEADJIN_ADMIN_SECRET; // required at startup; no fallback to empty secret
...
return b64urlEncode(createHmac('sha256', serviceTokenSecret()).update(data).digest());
```

After (`app/server.ts:891`, used at `:909`):

```ts
const serviceTokenSecret = (): string => ADMIN_SECRET; // ADMIN_SECRET is validated at startup (requireAdminSecret); no fallback to empty secret
```

`ADMIN_SECRET` is `requireAdminSecret()` (`app/server.ts:517`), which reads
`process.env.LEADJIN_ADMIN_SECRET` and throws `MissingAdminSecretError` when it is empty or
absent, so the process refuses to boot without it. The secret is therefore a validated
`string` before it reaches the HMAC, and the token path can no longer receive `undefined`.

### Sites 2 and 3 — `app/src/services/keyDerivation.ts:28-37` (uses at `:41` and `:48`)

Before:

```ts
const ROOT_SECRET = process.env.LEADGIN_ADMIN_SECRET;
if (!ROOT_SECRET) {
  throw new Error('LEADJIN_ADMIN_SECRET must be set');
}
...
return createHmac('sha256', ROOT_SECRET)   // line 29
...
return createHmac('sha256', ROOT_SECRET)   // line 36
```

The guard narrowed the variable at module scope, but TypeScript did not carry that narrowing
into the function bodies, so `ROOT_SECRET` was still `string | undefined` at both call sites.

After:

```ts
/**
 * Read a required secret from the environment.
 *
 * Returns a narrowed `string`: a missing or empty value throws here instead of
 * surfacing as `string | undefined` further down the call chain, so the HMAC
 * key is never built from an empty string.
 */
function requiredSecret(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} must be set`);
  }
  return value;
}

// No secret — the app will fail at startup; no fallback to plaintext.
const ROOT_SECRET: string = requiredSecret('LEADGIN_ADMIN_SECRET');
```

`requiredSecret` returns `string` by construction (the only non-throwing path returns the
narrowed value), so `deriveKey`/`hmacKey` receive a real key. The original behaviour is
preserved: with no secret the module throws at load and the server refuses to start.

## 4. Verification — commands and exit codes

All commands run from `app/` in `/home/euphoria/euphoria-v2/work/leadjin/lane-L1.4`.

| Check | Command | Exit |
|---|---|---|
| CI Typecheck (reproduced) | `npm run build:server` | **0** |
| CI blocking gate | `npx tsc --noEmit -p tsconfig.json` | **0** |
| Build | `npm run build` | **0** |
| Lint | `npm run lint` (`tsc --noEmit`) | **0** |
| Tests (CI `Tests` step command) | `timeout 600 npx vitest run` | **0** — 65 files, 450 passed, 3 skipped (453), 70.60s |
| Targeted (key derivation / decryption / admin) | `npx vitest run tests/reset-and-unsubscribe.test.ts tests/ai-settings-wiring.test.ts tests/error-middleware.test.ts tests/l1-2-admin-gate.test.ts tests/model-connection-test.test.ts` | **0** — 5 files, 24 passed |

Notes on the test runs:
- The full suite is intermittently red in this host on external-API tests — `enrichment.test.ts`
  3.5 and `signals.test.ts` 8.3 (both 5002 ms timeouts) and once `hunt-orchestrate.test.ts`
  (WATHQ, 15019 ms) — when leaked test servers from previous runs, a stale
  `tests/.auth-cache.json`, or accumulated fixture-DB state were present. Those two files pass
  alone (11/11). After killing the leaked `lane-L1.4` servers, deleting the stale auth cache and
  WAL/SHM sidecars, restoring `app/data/test-gate1.db` to the committed blob (`ffdb0d8…`), and
  running with no parallel load, the full suite passed: 65/65 files, 450/450 tests, exit 0
  (70.60s).
- Vitest prints `close timed out after 10000ms` (the Vite server does not exit) on every run;
  the process still exits 0 and the summary is green. Pre-existing harness behaviour.

### One-off runtime checks (not committed, scratch file removed)

- Missing secret: `env -u LEADGIN_ADMIN_SECRET npx tsx -e "import('./src/services/keyDerivation.ts')"`
  → throws `LEADGIN_ADMIN_SECRET must be set` at module load. No empty-key HMAC is produced.
- Service-token path (in-process, ephemeral port 45367, temp copy of the test fixture — not
  port 3001, not the live DB):
  - `POST /api/service-token/issue` with `x-admin-secret` → **200** (issue status: 200)
  - `GET /api/service/jin/ping` with the issued token → **200**
  - `GET /api/service/jin/ping` with a bogus token → **401**
  - `deriveKey('jin:drive', 1).length` → **32**; `hmacKey(...)` hex length → **64**
  - `sign/verify` roundtrip → **true**; tampered payload → **false**

### Housekeeping

Test runs mutate the tracked `app/data/test-gate1.db`, so it was restored to the committed blob
(`git hash-object` == `HEAD:app/data/test-gate1.db` = `ffdb0d8c9c147c0d740e562902fef3d08642c4cf`,
`integrity_check: ok`, 10 suppression rows) and the branch carries no DB change. Orphaned
test-server processes from earlier runs were killed. The pre-existing untracked
`docs/transformation/evidence/L1.4/report.md` was left untouched.

## 5. Commit

```
6bf319a2e14f113d2517f4a506d21cdc9fe9e8f3
fix: narrow admin secret to string for HMAC typecheck
 app/server.ts                     |  2 +-
 app/src/services/keyDerivation.ts | 20 ++++++++++++++++----
 2 files changed, 17 insertions(+), 5 deletions(-)
```

The fix is committed on `transform/L1.4` (the fix commit; this report is a separate docs
commit on top of it). The environment auto-committed the working tree at 05:07:46; this
session did not run `git commit` and did not run `git push`.

**push owed to parent**
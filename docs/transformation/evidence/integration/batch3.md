# Integration batch 3 — merging transform/L0.3, transform/envelope, transform/L0.7

Worktree: `work/leadjin/integ` (branch `transform/main`)
Starting head: `4b4a7e6` merge(transformation): L14.1 (CI green)
Ending head: `075232d` (plus the batch3.md commit below)

All three merges were `--no-ff`, in the order L0.3 → envelope → L0.7.

## Merge commits (in order)

| # | Merge commit | Parents | Branch merged | Merge base |
|---|---|---|---|---|
| 1 | `010b36a` merge(transformation): L0.3 unsubscribe secret single-source (LJ-040) — integration batch 3 | `4b4a7e6` + `e40f8cd` | `transform/L0.3` | `e85e576` (2 commits: `c71fa69`, `e40f8cd`) |
| 2 | `fc073bf` merge(transformation): envelope error-middleware assertion (LJ-045) — integration batch 3 | `010b36a` + `6cf2b60` | `transform/envelope` | `4b4a7e6` (1 commit: `6cf2b60`) |
| 3 | `14eba14` merge(transformation): L0.7 requireAdmin authenticates first (LJ-0xx) — integration batch 3 | `fc073bf` + `5b9b3ac` | `transform/L0.7` | `99ade06` (3 commits: `102aed9`, `a969417`, `5b9b3ac`) |

`transform/envelope` was based directly on the pre-batch tip (`4b4a7e6`), so its
only content is commit `6cf2b60` (assert the coded fields, tolerate additive
diagnostic keys) plus its evidence doc. It merged with no conflicts.

## Conflict resolution

### Merge 1 — L0.3 (`010b36a`): 2 content conflicts

* `app/tests/agentmail-reply-to.test.ts` — main inlined its own SMTP sink, port
  finder, fixture copy and server launcher; L0.3 replaced them with imports from
  the new `app/tests/test-utils.ts` harness. **Resolved by taking L0.3's
  harness-based version.** The test bodies are byte-identical in intent: 3 cases
  (MAIL_REPLY_TO, SMTP_FROM fallback, neither set), same assertions, same
  30 s budget. Only the helper layer collapses into the shared harness.
* `app/tests/agentmail-worker.test.ts` — same pattern: main had hardcoded ports
  (3242/3243/3999), process-group kills and per-server temp dirs; L0.3 fetches
  ephemeral ports up front and shares one stub. **Resolved by taking L0.3's
  version.** Still 2 cases with the same assertions (503 when neither transport
  is configured; 400 `validation_error` → FAILED queue row after a real send).

Both files were checked before resolution: `it(` counts match main's (3 and 2),
and the assertion text is unchanged. No other file conflicted.

### Merge 3 — L0.7 (`14eba14`): 4 conflict hunks in `app/server.ts`

The L0.7 base (`99ade06`) predates main's L2.1/L14.1 work, so main still had the
old guard. Resolved so L0.7's ordering survives **and** main's contract stays:

* `requireAdmin` now authenticates before consulting the secret:
  1. no `LEADJIN_ADMIN_SECRET` → 503 (main's unconfigured behaviour kept),
  2. no session → 401 `unauthorized` (L0.7),
  3. session without `is_admin` → 403 via `adminDenied(res, "forbidden")`,
  4. wrong/absent `x-admin-secret` → 403 via `adminDenied(res, "forbidden")`.
  `adminDenied` and `ADMIN_ERROR_CODE = "ADMIN_REQUIRED"` are main's and are
  **kept intact** — L0.7 had inlined a bare 403 with no code, which would have
  dropped main's admin-denied contract. Main's old order (secret first, then
  session, anonymous → 403) is replaced only in the ordering the task requires.
* Two comment hunks (`POST /api/precrawl/start`, `POST /api/jin/telegram/send`)
  were combined rather than picked: both statements are true at once —
  "A non-admin gets 403 ADMIN_REQUIRED; anonymous gets 401."

No other file conflicted in merge 3; the new `app/tests/leadjin-route-authorisation.test.ts`
and the `vitest.config.ts` addition came in clean.

### Integration repair (not a merge) — `075232d`

The first typecheck of the merged tree failed with
`TS2440: Import declaration conflicts with local declaration of 'waitForHealth'` in
`app/tests/ai-settings-wiring.test.ts`. L0.3's harness rewrite imported
`waitForHealth` from `test-utils.ts` while the file also defines its own
port-taking helper, which must use the captured un-stubbed `realFetch` (global
fetch is stubbed for the BYOK assertions). Resolved by dropping the unused
import and keeping the local helper. Without this, the merged tree would not
typecheck, so c3 would fail.

## Verification (final tree, executed)

Static/build gate on the final commit:

```
cd app && npx tsc --noEmit -p tsconfig.json   → exit code 0
cd app && npm run build                       → exit code 0 (vite build, 3.31s)
cd app && npm run lint                        → exit code 0
```

Behavioural gate, run against the merged tree with an isolated harness (server on
127.0.0.1:3457, a throwaway copy of `app/data/test-gate1.db` as `DATABASE_PATH`,
`LEADJIN_ADMIN_SECRET=ci-verify-secret-not-real`, no live DB, no push). The
server was stopped and the temp DB/log removed afterwards.

```
API_URL=http://localhost:3457 npx vitest run tests/leadjin-route-authorisation.test.ts
  → 20/20 passed   (c2: anonymous 401 on the 6 admin/operator routes,
                    trial 403 on the 5 operator routes, cross-tenant isolation)

API_URL=http://localhost:3457 npx vitest run tests/l1-2-admin-gate.test.ts
  → 4/4 passed     (authenticated non-admin still 403 with code ADMIN_REQUIRED)

API_URL=http://localhost:3457 npx vitest run tests/reset-and-unsubscribe.test.ts
  → 4/4 passed     (c1: unsubscribe link works end to end)

API_URL=http://localhost:3457 npx vitest run tests/security-hardening.test.ts
  → 7/7 passed
```

All four files exit 0. This supersedes the earlier read-only lane's note that
c2 was unmet at `4b4a7e6`: that verdict predates the three merges. `5b9b3ac`,
`e40f8cd` and `6cf2b60` are all ancestors of the final head, and the merged
`requireAdmin` is the auth-first order above.

## Not done / open

* No push, no live database, no change outside `work/leadjin/integ`.
* The bare command without `API_URL` targets `http://localhost:3001` (main-ci),
  not this build; every run above set `API_URL` explicitly.

Pre-existing untracked file in the worktree, left untouched:
`docs/transformation/evidence/INTEGRATION-20261210.md` (not created by this lane).
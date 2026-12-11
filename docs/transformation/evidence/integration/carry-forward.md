# Carry transform/main forward into the two red lanes

Date: 2026-12-11
Scope: `lane-L7.1` (`transform/L7.1`) and `lane-L1.6` (`transform/L1.6-fix`).
`transform/main` was not modified; no worktrees were created; nothing was pushed.

## Result

| Lane | Pre-merge HEAD | Merge commit | Parents | `tsc` | error-middleware |
|---|---|---|---|---|---|
| `transform/L7.1` | `664517b` | `49c549f9feea89b03814e3561a0dfd73ed5f9fe1` | `664517b` + `3c5fea2` | exit 0 | exit 0, 4/4 passed |
| `transform/L1.6-fix` | `003a1db` | `775d4c9d22165b7f4017fab9e5490dfd17d670b4` | `003a1db` + `3c5fea2` | exit 0 | exit 0, 4/4 passed |

Both merges were `git merge --no-ff transform/main` with `transform/main` at `3c5fea2`.

## Why the lanes were red

`transform/main` carries the L2.1 envelope assertion fix (`6cf2b60`, `fc073bf`): the
helper `assertJsonErrorShape` now requires `code` and `error` to be present and tolerates
additive keys (`detail`, `provider`) instead of deep-equality on the exact key set
(`Object.keys(body).sort()).toEqual(['code', 'error'])`). Both lanes were red on that
inherited assertion. The merge also brings integration batch 3: the L0.3/L0.7/L2.1
evidence, `tests/leadjin-route-authorisation.test.ts`, the `tests/test-utils.ts` refactor,
and the DB-isolated `global-setup.ts`.

## Conflict resolutions — `transform/L7.1`

Five files conflicted, and one semantic duplicate surfaced after resolution and was fixed before committing.

1. `app/tsconfig.json` — union of the two `exclude` lists: L7.1's `_tmp` and `audit` plus
   `transform/main`'s `tests/manual/**` and `tests/agentmail*.test.ts`. `_tmp` stays
   excluded because it holds scratch that imports another lane's `server.ts`.
2. `app/server.ts` — kept L7.1's own fix: `if ('reason' in withdrawal && withdrawal.reason === 'not_found')`
   for the PDPL withdraw 404. `transform/main`'s `withdrawal.ok === false && ...` form was
   dropped in favour of the lane's fix, which is what cleared the lane's typecheck debt.
3. `app/src/landing/contentBits.tsx` — the merge stacked a second `t,` destructuring binding
   and a second `t` prop (`t?: any` from L7.1, `t: any` from `transform/main`), producing
   `TS2300: Duplicate identifier 't'`. Resolved to one optional `t?: any` prop and one
   destructured `t`, preserving L7.1's fix.
4. `app/tests/manual/mentions-watch.check.ts` — kept the 4-argument call
   `saveMentions(db, 'Acme Trading', matched, 1)`. The merged signature in
   `app/src/services/mentionsWatch.ts` still requires `userId`; `transform/main`'s 3-argument
   call is stale (and was excluded from the typecheck via `tests/manual/**`).
5. `app/tests/agentmail-reply-to.test.ts` and `app/tests/agentmail-worker.test.ts` — took
   `transform/main`'s refactor onto the shared `app/tests/test-utils.ts`. L7.1 had inlined
   copies of the same helpers; the shared `createSmtpSink` carries the same block-body
   `acceptCredentials` fix, and the lane's test cases outside the hunk are untouched.

No conflicts in `transform/L1.6-fix`. The lane's own fix survives: the `company_name`
allowlist for `PUT /api/user/preferences` (`327485a`) is present at `app/server.ts:2079`
after the merge, and the merged `tests/error-middleware.test.ts` uses the widened
`toHaveProperty('code')` / `toHaveProperty('error')` assertion.

## Gate results

Commands run from each worktree, with exit codes quoted.

Pre-merge baselines:

- `transform/L1.6-fix` at `003a1db`:
  `TEST_DB_PATH=/tmp/cf-L1.6.db API_URL=http://127.0.0.1:1 npx vitest run tests/error-middleware.test.ts`
  → exit 1. `AssertionError: expected [ 'code', 'detail', 'error', …(1) ] to deeply equal [ 'code', 'error' ]`
  at `tests/error-middleware.test.ts:122` (caller of the helper at line 75).
- `transform/L7.1` at `664517b`: the test file did not exist on the lane (it arrived with
  `transform/main`), so the gate could not run before the merge.

Post-merge, both branches:

```
cd app && npx tsc --noEmit -p tsconfig.json
# transform/L7.1: exit 0
# transform/L1.6-fix: exit 0

cd app && TEST_DB_PATH=/tmp/cf-<lane>.db API_URL=http://127.0.0.1:1 npx vitest run tests/error-middleware.test.ts
# transform/L7.1: exit 0 — Test Files 1 passed (1), Tests 4 passed (4)
# transform/L1.6-fix: exit 0 — Test Files 1 passed (1), Tests 4 passed (4)
```

Both post-merge runs also print a benign `close timed out after 10000ms` notice from the
test's own server teardown; the process exit codes are 0.

## Boundaries

- No push performed; the parent pushes.
- `transform/main` untouched at `3c5fea2`.
- No port 3001 and no live database: the test starts its own throwaway server on `:3762`
  with a temp DB copy, and `TEST_DB_PATH` points at `/tmp/cf-<lane>.db`.
- This file is carried identically on both lane branches so either merge into
  `transform/main` brings it.
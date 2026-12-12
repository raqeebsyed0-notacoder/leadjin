# L1.10b — PDPL data-model test: hardcoded `[1, 2]` → derived from `MIGRATIONS`

## Verbatim failure — old test file with the real L4.2 migration 0003

Scratch copy of the pre-fix file, with its registry replaced by the real
`origin/transform/L4.2` migration object (`0003_model_usage.ts` + its
`modelUsage.ts` dependency), run against the fixed worktree:

```
 FAIL  tests/__l110b-scratch-old.test.ts > L1.10 PDPL data model — migration up / down / up > applies both migrations, rolls the PDPL objects back, and re-applies them
AssertionError: expected [ 1, 2, 3 ] to deeply equal [ 1, 2 ]
 FAIL  tests/__l110b-scratch-old.test.ts > L1.10 PDPL data model — two-tenant isolation > keeps people and opt-outs of two tenants apart, even for the same address
AssertionError: expected [ 1, 2, 3 ] to deeply equal [ 1, 2 ]
 FAIL  tests/__l110b-scratch-old.test.ts > L1.10 retention under a test clock > deletes only the expired tenant, honours the per-tenant setting, and is idempotent
AssertionError: expected [ 1, 2, 3 ] to deeply equal [ 1, 2 ]
 FAIL  tests/__l110b-scratch-old.test.ts > L1.10 retention under a test clock > never deletes an opt-out when it deletes the person
AssertionError: expected [ 1, 2, 3 ] to deeply equal [ 1, 2 ]
 FAIL  tests/__l110b-scratch-old.test.ts > L1.10 PDPL schema invariants > keeps people tenant-scoped and opt-outs hashed, with region per country
AssertionError: expected [ 1, 2, 3 ] to deeply equal [ 1, 2 ]
 FAIL  tests/__l110b-scratch-old.test.ts > L1.10 PDPL schema invariants > keeps every person table in the migrated schema tenant-scoped
AssertionError: expected [ 1, 2, 3 ] to deeply equal [ 1, 2 ]

      Tests  6 failed (6)
```

This is the parent's CI pattern (transform/L4.2 on 4fd9b6d: 6 failed, all
`expected [ 1, 2, 3 ] to deeply equal [ 1, 2 ]`). The schema is correct in
all six; only the expectations are pinned to two versions.

## Base / branch / remote

- LeadJin checkout: `/home/euphoria/euphoria-v2/work/leadjin/app` (the workspace root
  `/home/euphoria/euphoria-v2` is the parent repo; the leadjin worktrees live under
  `work/leadjin/`). `git remote -v` shows
  `origin https://github.com/raqeebsyed0-notacoder/leadjin.git` (fetch and push) —
  confirmed as the parent asked.
- Worktree: `/home/euphoria/euphoria-v2/work/leadjin/lane-L1.10b`, branch
  `transform/L1.10b`, created with
  `git worktree add .../lane-L1.10b -b transform/L1.10b origin/transform/main`.
- Base note: `origin/transform/main` had moved to `12ab999` (the L1.11 merge) since
  the stated base `4cdef9f`; `4cdef9f` is an ancestor of `12ab999`, and
  `git diff --stat 4cdef9f 12ab999 -- app/tests/l1-10-pdpl-data-model.test.ts`
  is empty, so the base test file is identical. The branch starts from the current
  tip so the lane is not stale behind `transform/main`.

## Fix — every replaced assertion (before → after)

Five hardcoded version lists, all now derived from `MIGRATIONS`. No assertion
was removed, skipped, loosened to a length check, or weakened.

| # | Where | Before | After | What it still proves |
|---|-------|--------|-------|----------------------|
| 1 | `migrateUp()` (used by all 6 tests) | `expect(getAppliedVersions(db)).toEqual([1, 2]);` | `expect(getAppliedVersions(db)).toEqual(ALL);` with `const ALL = MIGRATIONS.map((migration) => migration.version);` | Every registered migration is applied and none pending — fails if a migration stops applying. |
| 2 | up/down/up test, after rollback | `expect(rolled.rolledBack.map((m) => m.version)).toEqual([2]);` | `expect(rolled).toEqual(rolledBackVersions);` where `rolledBackVersions` is `MIGRATIONS.slice(pdplIndex).reverse().map(m => m.version)` | The PDPL migration, plus anything added after it, is rolled back newest-first. Today `[2]`. |
| 3 | up/down/up test, after rollback | `expect(getAppliedVersions(db)).toEqual([1]);` | `expect(getAppliedVersions(db)).toEqual(beforePdplVersions);` where `beforePdplVersions` is `MIGRATIONS.slice(0, pdplIndex).map(m => m.version)` | Exactly the migrations before the PDPL one remain. Today `[1]`. |
| 4 | up/down/up test, after re-run | `expect(again.applied.map((m) => m.version)).toEqual([2]);` | `expect(again.applied.map((m) => m.version)).toEqual(pdplTailVersions);` where `pdplTailVersions` is `MIGRATIONS.slice(pdplIndex).map(m => m.version)` | Re-running adds back exactly the PDPL migration and anything after it, in apply order. Today `[2]`. |
| 5 | up/down/up test, after re-run | `expect(getAppliedVersions(db)).toEqual([1, 2]);` | `expect(getAppliedVersions(db)).toEqual(ALL);` | The full registry is applied again. Today `[1, 2]`. |

The four initial schema assertions, the four post-rollback structural assertions
(`workspace_people` / `opt_outs` / `retention_runs` absent, `retention_days`
gone) and the three post-re-apply structural assertions are untouched.

### Why the rollback test targets the PDPL migration, not "the last one"

`rollbackLastMigration(db, MIGRATIONS)` with a 0003 present would roll back the
usage ledger. Its `down()` drops only `usage_*` / `plan_budgets` tables, so
`workspace_people` would survive and the structural assertions would still fail
— a red for the wrong reason. The test's meaning is "the PDPL migration rolls
back and re-applies", so it locates that migration by what it creates:

```ts
function indexOfMigrationCreating(table: string): number {
  const probe = new Database(':memory:');
  try {
    for (let index = 0; index < MIGRATIONS.length; index += 1) {
      runMigrations(probe, MIGRATIONS.slice(0, index + 1));
      const created = probe
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table);
      if (created) return index;
    }
  } finally {
    probe.close();
  }
  throw new Error(`no migration creates ${table}`);
}
```

It then rolls back `MIGRATIONS.slice(pdplIndex)` newest-first (one iteration
today, since the PDPL migration is last) and re-runs the full registry. With the
current two-migration registry every derived list equals the old literal, so the
test behaves exactly as before today.

The test title changed from "applies both migrations" to "applies every
migration" (text only; no assertion removed) so it does not lie once a third
migration exists.

### Evidence that the fix is migration-proof

Scratch copies only — never committed. Each is the fixed test file with its
`MIGRATIONS` import replaced by `[...BASE_MIGRATIONS, <third migration>]`.

1. **Current registry `[1, 2]`** — 6/6 passed.
2. **Throwaway third migration (ledger-shaped stand-in)** creating/dropping
   `model_usage`, `usage_reservations`, `usage_budgets`, `plan_budgets`, which
   does not touch the PDPL objects — 6/6 passed.
3. **Real L4.2 migration 0003 object** (extracted from
   `origin/transform/L4.2:app/src/db/migrations/0003_model_usage.ts` with its
   `modelUsage.ts` dependency, run temporarily and deleted) — fixed file 6/6
   passed; old file 6 failed (verbatim above). This is the actual CI scenario.

First simulation run caught a gap in my own first patch: `migrateUp` still had
the literal `[1, 2]`, so the third-migration run failed there. It was fixed to
`ALL`; the final file has no hardcoded version list —
`grep -n "toEqual(\[1\|toEqual(\[2\]" app/tests/l1-10-pdpl-data-model.test.ts`
returns nothing.

## Gates (on the committed tree, `app/`)

| Command | Exit / result |
|---|---|
| `npx vitest run tests/l1-10-pdpl-data-model.test.ts --config vitest.l1-10b.offline.config.ts` (offline config, no globalSetup, no server) | 0 — `Test Files 1 passed (1)`, `Tests 6 passed (6)` |
| `npx tsc --noEmit -p tsconfig.json` | 0 |
| `npx tsc --noEmit -p tsconfig.server.json` | 0 |
| old file + real 0003 (before) | 1 — `Tests 6 failed (6)` |
| fixed file + real 0003 (after) | 0 — `Tests 6 passed (6)` |
| fixed file + ledger-shaped third migration (after) | 0 — `Tests 6 passed (6)` |

Offline config used for the green run (not committed; delete after use):

```ts
import { defineConfig } from 'vitest/config';

const APP = '/home/euphoria/euphoria-v2/work/leadjin/lane-L1.10b/app';

export default defineConfig({
  resolve: { alias: { '@': APP } },
  test: {
    globals: true,
    fileParallelism: false,
    sequence: { shuffle: false },
    include: ['tests/l1-10-pdpl-data-model.test.ts'],
  },
});
```

It has no `globalSetup`: the test opens its own throwaway SQLite file under
`/tmp` and the PDPL probe uses an in-memory database. No app server, no port,
no live DB was started (host rule).

## Commits

- `a681b96` — `fix(L1.10): derive expected migration versions from the registry`
  (only file: `app/tests/l1-10-pdpl-data-model.test.ts`, +52/−7).
- This report is a docs-only commit on top of `a681b96`; its SHA is the next
  `git log --oneline -1` on `transform/L1.10b`.

Base `12ab999` (contains the stated base `4cdef9f` as an ancestor; the test file
is identical between the two).

## Push owed to parent

- **Not pushed.** Per the task: no push. `git ls-remote origin transform/L1.10b`
  returns empty — the branch does not exist on the remote yet.
- Exact action for the parent/person turn:
  `git -C /home/euphoria/euphoria-v2/work/leadjin/lane-L1.10b push origin transform/L1.10b`
  then `gh run list --repo raqeebsyed0-notacoder/leadjin --branch transform/L1.10b --limit 1`
  to record the run id and conclusion for the pushed head.
- CI was not run (no push). Expected green basis: the head contains green
  `transform/main` `12ab999` plus this test-only fix; the old-file failures
  above are reproduced and the fixed file passes with the real 0003.

## Scope compliance

Only `lane-L1.10b` / `transform/L1.10b` touched. One production test file plus
this report. No production code changed (no migration, no source, no config
committed). No test weakened, skipped, removed or deleted: all 15 assertions in
the up/down/up test are present, and the other five tests are untouched. No
server, port or live DB used. Scratch files and the temporary 0003/`modelUsage.ts`
extracts were deleted; the worktree is clean except the report commit. No force
push, no history rewrite.
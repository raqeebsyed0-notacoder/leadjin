# L1.6 relocation — evidence

## Source tree

- Outside repo: `/home/euphoria/lane-L1.6` (no remote), branch `transform/L1.6`, tip `a6d8309`.
- Target repo: `/home/euphoria/euphoria-v2/work/leadjin/app` (remote `raqeebsyed0-notacoder/leadjin`), branch `transform/L1.6-fix` at `4b4a7e6`.
- Worktree: `/home/euphoria/euphoria-v2/work/leadjin/lane-L1.6` — reused, because `transform/L1.6-fix` was already checked out there; no rival worktree was created.
- `refs/heads/rescue/L1.6` in the target repo was fetched from `/home/euphoria/lane-L1.6` (`transform/L1.6`) and resolves to `a6d8309`.

## Cherry-pick

- Source commit: `a6d8309` — `feat(security): preferences allowlist + signed click tokens (L1.6)`.
- Applied onto `transform/L1.6-fix` (`4b4a7e6`) in `lane-L1.6`.
- `app/server.ts`: the L0.2 entry guard was kept; the `import.meta.main` guard from the cherry-pick was deleted.

## Entry guard

- Survived: the L0.2 guard — `const isEntryModule = ... process.argv[1] ... pathToFileURL(entry).href`, followed by `if (isEntryModule) { startServer(); }`.
- Why: `transform/L1.6-fix` already carried the L0.2 guard. Two entry guards in one file (`import.meta.main` plus `isEntryModule`) is the defect; the L0.2 guard is the one already established on the integration branch and is the correct single entry point.

## Results (quoted)

- `npx tsc --noEmit -p tsconfig.server.json` → exit code `0`; `0` error lines; `app/server.ts` has `0` diagnostics (clean).
- `npx vitest run --config vitest.config.l1-6.tmp.ts tests/l1-6-security.test.ts` → exit code `0`; `Test Files 1 passed (1)`; `Tests 10 passed (10)`. The temporary runner omitted the default `globalSetup` (which registers against `:3001`) and set `DATABASE_PATH=:memory:`, so no server and no database file were used; the runner was deleted after the run.
- Guard grep: `import.meta.main` → `0` matches; `isEntryModule` → one `if (isEntryModule) { startServer(); }` guard (plus its const definition).

## Scope / read-only

- Writes were confined to `/home/euphoria/euphoria-v2/work/leadjin/lane-L1.6`; no push, no server on `:3001`, no suite against `:3001`, no database file writes.
- `/home/euphoria/lane-L1.6` stays read-only for the owner to delete.
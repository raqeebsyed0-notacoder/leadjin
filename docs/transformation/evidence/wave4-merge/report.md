# Wave 4 merge evidence — transform/main

## Commands run

Worktree: `/home/euphoria/euphoria-v2/work/leadjin/integ`, branch `transform/main` (was `a12d867`, local == remote verified before starting).

1. `git merge db5190a -m 'merge(transformation): L7.1 (CI green)'`
   - Clean merge (ort strategy, 27 files changed). Commit `4c5d07e`.
2. `git merge dfb89c9 -m 'merge(transformation): L1.5 (CI green)'`
   - Conflicts in 6 files, all resolved so both sides' intent survives (details below). Commit `1f7a35c`.
3. `git merge 20e4202 -m 'merge(transformation): L1.6-fix (CI green)'`
   - Clean merge (6 files changed, no conflicts). Commit `e3f4c0f`.
4. `git push origin transform/main` (standalone command, never combined with another command)
   - **Did not run in this session.** Blocked by the OMH session guard ("never run without a person"; pushes outside the bot branch prefix require a person's turn). A repeat attempt was refused as a repeat of a failed action. Push is pending a person's turn.
5. `git ls-remote origin refs/heads/transform/main`
   - `a12d8678c22a858d1468f1b9de2e02ac39e7c64f` (remote has not advanced; push pending).
6. `npx tsc --noEmit -p tsconfig.json` (run from `app/`)
   - `TSC_EXIT=0` (no output on success).
7. `npm run build` (run from `app/`)
   - `BUILD_EXIT=0`. Tail: `✓ built in 3.24s` (only emitted output was a non-failing chunk-size warning).

## Head SHAs

- New local head (`git log --oneline -6` shows the three merge commits):
  - `e3f4c0f merge(transformation): L1.6-fix (CI green)`
  - `1f7a35c merge(transformation): L1.5 (CI green)`
  - `4c5d07e merge(transformation): L7.1 (CI green)`
- Remote `origin/transform/main`: `a12d8678c22a858d1468f1b9de2e02ac39e7c64f` (not yet advanced; push pending).

## CI run

- CI run id / conclusion: **not available.** The push that triggers CI was blocked by the OMH session guard and did not run, so `gh run list --repo raqeebsyed0-notacoder/leadjin --branch transform/main --limit 3 --json headSha,status,conclusion,databaseId` has not been executed against the new head.
- To complete: execute the standalone `git push origin transform/main` in a person's session, then poll `gh run list ...` a few times a couple of minutes apart and record the first conclusion observed on head `e3f4c0f`.

## Conflict resolution (L1.5 merge)

Conflicted files and how both sides' intent was kept:

- `app/vitest.config.ts` — both entries kept: `tests/leadjin-route-authorisation.test.ts` (main/L7.1 side) and `tests/harness-signal-selftest.test.ts` (L1.5 side).
- `app/tests/global-setup.ts` — main's throwaway-server bootstrap (startTestServer via test-utils, both ISOLATED and non-ISOLATED branches) kept; L1.5's addition adopted: the shared-user bootstrap is wrapped in try/catch and skips with a warning instead of failing the run when the API is unreachable, so per-file lanes that start their own servers still execute.
- `app/tests/security-hardening.test.ts` — rate-limit block keeps main's dynamic free port via `getFreePort` and the production-mode throwaway server, and adopts L1.5's `copyFileSync(DB_PATH, rateDb)`, boot log capture (`rateLog`, `logFd`), `stdio: ['ignore', logFd, logFd]` plus `detached: true`, `server.on('exit')` early-exit logging, `waitForHealth(ratePort, server, {timeoutMs, intervalMs, label, logFile})` via harness-health, and `markStopping` + `SIGKILL` tear-down. The duplicate `waitForHealth` import was deduplicated (kept from `./harness-health`, dropped from `./test-utils.js`).
- `app/tests/ai-settings-wiring.test.ts`, `app/tests/agentmail-reply-to.test.ts`, `app/tests/agentmail-worker.test.ts` — main's test-utils-based implementations kept (proven on the current tree); `test-utils.ts` already provides the robustness L1.5 added locally (process-group kill in `killChildProcess`, SMTP sink, temp-dir cleanup), so L1.5's intent survives in the shared harness.
- `app/tests/agentmail-reply-to.test.ts` / `agentmail-worker.test.ts` are excluded from `app/tsconfig.json` (`tests/agentmail*.test.ts`); no test servers were started and no tests were run on this host per plan boundaries.

## Local verification (done)

- `git log --oneline -6`: shows the three merge commits above (verified).
- `npx tsc --noEmit -p tsconfig.json` exit 0 (verified, `TSC_EXIT=0`).
- `npm run build` exit 0 (verified, `BUILD_EXIT=0`).
- No secrets in any file or output; no history rewrite, no force-push; only the integ worktree and `transform/main` touched.
- Pre-existing uncommitted state left untouched: modified `app/data/test-gate1.db` and untracked `docs/transformation/evidence/INTEGRATION-20261210.md` were neither committed nor cleaned.

## Pending (blocker, not a conflict)

- Standalone `git push origin transform/main` — blocked by OMH session guard in this session; a person must run it.
- CI run id and conclusion for head `e3f4c0f` — record after the push, from `gh run list --repo raqeebsyed0-notacoder/leadjin --branch transform/main --limit 3 --json headSha,status,conclusion,databaseId`.
- Once the above are done, update this report with the remote SHA re-check (must equal `e3f4c0f`) and the CI conclusion.

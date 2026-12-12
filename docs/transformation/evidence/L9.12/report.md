# L9.12 — every LeadJin guard suite wired into a CI-executing run

- Branch: `transform/L9.12` (worktree `work/leadjin/lane-L9.12`), NOT pushed — `push owed to parent`.
- Base: brief said `origin/transform/integrated` at `cc11a44`; live origin had advanced one commit, so the worktree was created from live origin/transform/integrated = `c8190d8` (child of `cc11a44`: L9.10 test fixes, 2 files). Code commit: `7170c734839363234c5e8ce46f025cb629b509c2`. This report is committed on top of it.
- Host rule honoured: no port 3001 used locally (pre-existing main-ci service on 3001 untouched), no live DB (isolated throwaway DB on 3456; separate suites use own temp/in-memory DBs), ephemeral/loopback test ports only (3456, 3722, 3781), no real send/provider (stubs/dummy env), no secret in output, servers started by runs killed by exact pid (see caveats).

## What CI actually ran before (determination)

`.github/workflows/ci.yml` Tests step (base line 125): `timeout 600 npx vitest run` with `API_URL=http://127.0.0.1:3001` against the service started in the Start-service step — i.e. the DEFAULT config's include list, not `test:isolated`. Plus a separate Harness-signal self-test step. No other vitest invocation existed in CI: every suite reachable only via its own `--config` never ran in CI.

Locally the default-equivalent used here is `npm run test:isolated` (same default config; `API_URL=http://localhost:3456` makes tests/global-setup.ts spawn the throwaway service instead of attaching to 3001).

## (a) Coverage table — counts

- Test files matching `*.test.ts(x)` under `app/` (excl. node_modules/dist): **97**, of which `app/vitest.config.paths.test.ts` is a config file misnamed as a test (its target `tests/appPaths.test.ts` is in the default include; including the config itself as a suite would run zero tests) → **96 actual suites**.
- Reached by default run (`app/vitest.config.ts` default include): **84** (79 pre-existing + 5 added by L9.12).
- Separate but CI-executed (`npm run test:separate`): **12**.
- **Orphaned: 0** (84 + 12 = 96; recount printed `orphans: []`, default files missing on disk: none).
- Configs named in the brief but absent on this branch (searched): `vitest.config.l4.4.json`, `vitest.config.l4.6.json`, `vitest.security-invariants.config.ts` — no such files exist on the base branch; nothing to wire for them. App-root `vitest*` files: 19 after this lane (18 before + new `vitest.contact-email-leg.config.ts`), plus `app/tests/vitest.config.ts`.

| file | reached by default? | mechanism |
|---|---|---|
| `src/db/migrations.test.ts` | yes | default include (pre-existing) |
| `tests/agentmail-reply-to.test.ts` | yes | default include (pre-existing) |
| `tests/agentmail-transport.test.ts` | yes | default include (pre-existing) |
| `tests/agentmail-worker.test.ts` | yes | default include (pre-existing) |
| `tests/ai-connection-settings.test.tsx` | yes | default include (pre-existing) |
| `tests/ai-settings-wiring.test.ts` | yes | default include (pre-existing) |
| `tests/alerts-drill.test.ts` | yes | default include (pre-existing) |
| `tests/appPaths.test.ts` | yes | default include (pre-existing) |
| `tests/artisan-module3.test.ts` | yes | default include (pre-existing) |
| `tests/artisan-module4.test.ts` | yes | default include (pre-existing) |
| `tests/artisan-module5.test.ts` | yes | default include (pre-existing) |
| `tests/artisan-modules-unit.test.ts` | yes | default include (pre-existing) |
| `tests/auth.test.ts` | yes | default include (pre-existing) |
| `tests/autopilot-loop.test.ts` | yes | default include (pre-existing) |
| `tests/brain-slot.test.ts` | yes | default include (pre-existing) |
| `tests/company-dataset.test.ts` | yes | default include (pre-existing) |
| `tests/company-interview.test.ts` | yes | default include (pre-existing) |
| `tests/consent-key-backfill.test.ts` | yes | default include — ADDED by L9.12 |
| `tests/contact-email-leg.test.ts` | no | separate — test:contact-email-leg -> vitest.contact-email-leg.config.ts (own loopback stub port 3781, 30s timeout) |
| `tests/credential-isolation.test.ts` | yes | default include (pre-existing) |
| `tests/credit-integrity.test.ts` | yes | default include (pre-existing) |
| `tests/credits.test.ts` | yes | default include (pre-existing) |
| `tests/csv-upload.test.ts` | yes | default include (pre-existing) |
| `tests/db-guard.test.ts` | yes | default include (pre-existing) |
| `tests/email-ladder.test.ts` | yes | default include (pre-existing) |
| `tests/email-send-gate.test.ts` | yes | default include (pre-existing) |
| `tests/enrich-credit-guard.test.ts` | yes | default include (pre-existing) |
| `tests/enrich-single-and-csv-credits.test.ts` | yes | default include (pre-existing) |
| `tests/enrichment-credits-both.test.ts` | yes | default include (pre-existing) |
| `tests/enrichment.test.ts` | yes | default include (pre-existing) |
| `tests/error-middleware.test.ts` | yes | default include (pre-existing) |
| `tests/harness-signal-selftest.test.ts` | yes | default include (pre-existing) |
| `tests/harvest-async.test.ts` | yes | default include (pre-existing) |
| `tests/hunt-cookie-rejected.test.ts` | yes | default include (pre-existing) |
| `tests/hunt-orchestrate.test.ts` | yes | default include (pre-existing) |
| `tests/jin-chat-provider.test.ts` | yes | default include (pre-existing) |
| `tests/jin-grounding.test.ts` | no | separate — test:jin-grounding -> vitest.jin-grounding.config.ts (own globalSetup service port 3722, stubbed Ollama) |
| `tests/jin-kpi-scope.test.ts` | yes | default include (pre-existing) |
| `tests/jurisdiction.test.ts` | yes | default include (pre-existing) |
| `tests/l1-10-pdpl-data-model.test.ts` | yes | default include (pre-existing) |
| `tests/l1-2-admin-gate.test.ts` | yes | default include (pre-existing) |
| `tests/l1-4b-token-and-key-fix.test.ts` | yes | default include — ADDED by L9.12 |
| `tests/l1-5-token-hashing.test.ts` | yes | default include (pre-existing) |
| `tests/l1-6-security.test.ts` | yes | default include (pre-existing) |
| `tests/l4-2-usage-ledger.test.ts` | no | separate — test:l4-2 -> vitest.config.l4.2.json (setupFiles dummy provider env before module load) |
| `tests/l4-3-http-tenancy.test.ts` | no | separate — test:l4-3 -> vitest.config.l4.3.json (setupFiles env before server import) |
| `tests/l7-2-rotating-refresh-oauth.test.ts` | yes | default include (pre-existing) |
| `tests/l7-3-signout-everywhere.test.ts` | yes | default include (pre-existing) |
| `tests/lead-compliance-panel.test.tsx` | yes | default include (pre-existing) |
| `tests/lead-outcomes.test.ts` | yes | default include (pre-existing) |
| `tests/lead-prioritization.test.ts` | yes | default include (pre-existing) |
| `tests/lead-provenance-rule.test.ts` | yes | default include (pre-existing) |
| `tests/lead-provenance.test.ts` | yes | default include (pre-existing) |
| `tests/leadjin-route-authorisation.test.ts` | yes | default include (pre-existing) |
| `tests/leads.test.ts` | yes | default include (pre-existing) |
| `tests/localModelDetector.test.ts` | no | separate — test:localmodel -> vitest.localmodel.config.ts (timing-budget probes; flaked under shared-server load) |
| `tests/mail-tenant-resolution.test.ts` | yes | default include (pre-existing) |
| `tests/mcp/mcp.admin-hardening.test.ts` | no | separate — test:mcp -> vitest.mcp.config.ts (hermetic own-DB fixture, no globalSetup) |
| `tests/mcp/mcp.cli-revoke.test.ts` | no | separate — test:mcp -> vitest.mcp.config.ts |
| `tests/mcp/mcp.contract.test.ts` | no | separate — test:mcp -> vitest.mcp.config.ts |
| `tests/mcp/mcp.credentials.test.ts` | no | separate — test:mcp -> vitest.mcp.config.ts |
| `tests/mcp/mcp.cross-tenant.test.ts` | no | separate — test:mcp -> vitest.mcp.config.ts |
| `tests/mcp/mcp.cursor-timing.test.ts` | no | separate — test:mcp -> vitest.mcp.config.ts |
| `tests/memory-tiers.test.ts` | yes | default include (pre-existing) |
| `tests/model-connection-test.test.ts` | yes | default include (pre-existing) |
| `tests/observability.test.ts` | yes | default include (pre-existing) |
| `tests/pdpl-gate.test.ts` | yes | default include (pre-existing) |
| `tests/pdpl-reach.test.ts` | yes | default include (pre-existing) |
| `tests/pdpl-rule-packs.test.ts` | yes | default include — ADDED by L9.12 |
| `tests/places-wiring.test.ts` | yes | default include (pre-existing) |
| `tests/privacy-dsar-actions.test.ts` | yes | default include (pre-existing) |
| `tests/privacy-requests.test.ts` | yes | default include (pre-existing) |
| `tests/privacy-tenant-scope.test.ts` | yes | default include (pre-existing) |
| `tests/purpose-gate.test.ts` | yes | default include (pre-existing) |
| `tests/pwa/manifest.test.ts` | yes | default include — ADDED by L9.12 |
| `tests/pwa/service-worker.test.ts` | yes | default include — ADDED by L9.12 |
| `tests/readiness.test.ts` | yes | default include (pre-existing) |
| `tests/reset-and-unsubscribe.test.ts` | yes | default include (pre-existing) |
| `tests/retention-runner.test.ts` | no | separate — test:l2-5 in test:separate -> vitest.config.l2-5.json (spawns tsx CLI subprocess; exceeds default 5s timeout under load) |
| `tests/safe-fetch-canary.test.ts` | yes | default include (pre-existing) |
| `tests/security-hardening.test.ts` | yes | default include (pre-existing) |
| `tests/sending-policy.test.ts` | yes | default include (pre-existing) |
| `tests/sequences.test.ts` | yes | default include (pre-existing) |
| `tests/signals.test.ts` | yes | default include (pre-existing) |
| `tests/subscription.test.ts` | yes | default include (pre-existing) |
| `tests/tenant-isolation-activity.test.ts` | yes | default include (pre-existing) |
| `tests/tenant-isolation-b.test.ts` | yes | default include (pre-existing) |
| `tests/tenant-isolation-jin.test.ts` | yes | default include (pre-existing) |
| `tests/tenant-isolation-status.test.ts` | yes | default include (pre-existing) |
| `tests/tenant-isolation.test.ts` | yes | default include (pre-existing) |
| `tests/tenant-lead-sync.test.ts` | yes | default include (pre-existing) |
| `tests/ui-navigation.test.tsx` | yes | default include (pre-existing) |
| `tests/upsert-id-stability.test.ts` | yes | default include (pre-existing) |
| `tests/wa-sequences.test.ts` | yes | default include (pre-existing) |
| `tests/wathq-optional.test.ts` | yes | default include (pre-existing) |
| `tests/whatsapp.test.ts` | yes | default include (pre-existing) || `vitest.config.paths.test.ts` (not a suite) | no | config for `tests/appPaths.test.ts` (already in default include); run standalone via existing `test:paths` script |

Notes on pre-existing subset configs (`vitest.canary.config.ts`, `vitest.email-ladder.config.ts`, `vitest.gate1.config.ts`, `vitest.harvest-async.config.ts`, `vitest.l1-12.config.ts`, `vitest.lane-l86.config.ts`, `vitest.config.l1-10.json`, `vitest.config.l1-11.json`, `vitest.config.l1-4b.json`, `vitest.pwa.config.ts`): their files were already in the default include (or added by L9.12), so those configs are redundant subsets, not orphans. The `isolatedTestConfig` named export in `vitest.config.ts` is not selected by any npm script (test:isolated uses the default export); its 13-file pre-existing gap vs the default include remains, and the 5 L9.12 additions were mirrored into it.

## (b) npm scripts and CI workflow lines added

`app/package.json`:
- line 26: `"test:mcp": "vitest run --config vitest.mcp.config.ts"`
- line 27: `"test:l4-2": "vitest run --config vitest.config.l4.2.json"`
- line 28: `"test:l4-3": "vitest run --config vitest.config.l4.3.json"`
- line 29: `"test:jin-grounding": "vitest run --config vitest.jin-grounding.config.ts"`
- line 30: `"test:contact-email-leg": "vitest run --config vitest.contact-email-leg.config.ts"` (new config file)
- line 31: `"test:localmodel": "vitest run --config vitest.localmodel.config.ts"`
- line 32: `"test:separate": "npm run test:mcp && npm run test:l4-2 && npm run test:l4-3 && npm run test:jin-grounding && npm run test:contact-email-leg && npm run test:localmodel && npm run test:l2-5"` (retention-runner rides the existing test:l2-5 config)

`.github/workflows/ci.yml` (after the Tests step):
- line 132: `- name: Guard suites (separate configs)`
- line 139: `run: npm run test:separate`

`app/vitest.config.ts` default include additions (lines 111-115; mirrored in isolatedTestConfig lines 208-212): `tests/consent-key-backfill.test.ts`, `tests/l1-4b-token-and-key-fix.test.ts`, `tests/pdpl-rule-packs.test.ts`, `tests/pwa/manifest.test.ts`, `tests/pwa/service-worker.test.ts`.

Why the 12 stay separate (one line each, also in the table above): MCP needs its hermetic no-globalSetup config; l4.2/l4.3 need setupFiles env before module/server import; jin-grounding needs its own globalSetup service (port 3722, stubbed Ollama); contact-email-leg binds its own loopback stub (3781) and its provenance test legitimately runs >5s (17.9s suite duration standalone under load, 5.4s quiet) so it needs the 30s-timeout config; retention-runner spawns a tsx CLI subprocess and timed out at the default 5s under load; localModelDetector's budget-enforcement test flaked under shared-server load in the default run. All 12 now run on every push via CI's `test:separate` step.

### Jin-grounding harness repair (required to wire it at all)

The suite could not run before this lane: the test looked for `../../tmp/jin-gd-*/test-config.json`, which its setup never writes (setup writes `/tmp/jin-gd/test.db|mode.json|capture.ndjson` and `tests/.auth-cache-jin.json`). Minimal alignment, no assertion weakened:
- `app/tests/jin-grounding.test.ts`: config now points at the setup's actual paths (port 3722, `/tmp/jin-gd/*`, auth cache beside the test).
- `app/tests/jin-grounding.setup.ts`: seeds a `client_workspaces` tenant for the throwaway user (since L4.2, model calls require userId+tenantId; a fresh user has no workspace, so every call was refused `unattributed_call` before reaching the stub — 4 of 7 tests failed on exactly that), and teardown now kills the process group (`detached` spawn + group SIGKILL + `fuser -k 3722/tcp`). Caveat: locally the 3722 listener was still observed alive after runs (teardown appears not to run to completion under vitest here); it was killed by exact pid after each run (e.g. pids 244794, 256887, 263066, 267591, 372868, 386928). On a CI runner the job ends regardless; flagged for the parent.

## (c) Runs — default and CI-equivalent (all quoted)

Baseline BEFORE (79 files, `npm run test:isolated`, shell-timed):
`EXIT=1 WALL=125s` — `Test Files 1 failed | 77 passed | 1 skipped (79)`, `Tests 1 failed | 532 passed | 4 skipped (537)`, `Duration 114.84s`. Failure: `tests/enrichment.test.ts > 3.5 should handle enrich-waterfall` — timeout 5000ms (pre-existing).

AFTER, final configuration (84 files, `npm run test:isolated`, shell-timed):
`EXIT=0 WALL=108s` — `Test Files 83 passed | 1 skipped (84)`, `Tests 585 passed | 4 skipped (589)`, `Duration 97.61s`.

CI-equivalent separate component (`npm run test:separate`, shell-timed): `EXIT=0 WALL=40s`, every line printed:
- test:mcp: `Test Files 6 passed (6)`, `Tests 72 passed (72)`
- test:l4-2: `Test Files 2 passed (2)`, `Tests 11 passed (11)` (includes src/db/migrations.test.ts, also in default — duplicate by config design, not double-counted above)
- test:l4-3: `Test Files 1 passed (1)`, `Tests 3 passed (3)`
- test:jin-grounding: `Test Files 1 passed (1)`, `Tests 7 passed (7)`
- test:contact-email-leg: `Test Files 1 passed (1)`, `Tests 12 passed (12)`
- test:localmodel: `Test Files 1 passed (1)`, `Tests 10 passed (10)`
- test:l2-5: `Test Files 5 passed (5)`, `Tests 57 passed (57)` (retention-runner + 4 files also in default)

So a push runs: default 84 files / 589 tests in the Tests step, then test:separate's 7 invocations above in the new CI step. Variance disclosure (shared box, serial 5s-timeout suite): intermediate timed runs of near-final configs ranged WALL 145-165s with timeout flakes in pre-existing `enrichment.test.ts`/`signals.test.ts` (both 5000ms; enrichment also failed at baseline) — the moved-to-separate suites (contact, retention, localmodel) each flaked exactly there, which is why they are separate. One earlier separate-chain attempt also timed out contact-email-leg at 30s under load (11/12 passed); the quiet-machine rerun above is clean. CI runners are dedicated; the flake surface is named here, not hidden.

## (d) Deliberate-break demonstration

Previously-orphaned suite `tests/mcp/mcp.cross-tenant.test.ts`, scratch copy at `/tmp/l912-mcp-cross-tenant.bak` (sha256 before = after revert: `cc35e1549382051bf587e5b7fbf602a6f4af9eb7d3921a509dc5788b157b947d`). One-line break at line 30: `expect(row).toBeDefined()` → `expect(row).toBeUndefined()`.

- `npm run test:mcp` → `EXIT=1`, `FAIL tests/mcp/mcp.cross-tenant.test.ts > L3.2 cross-tenant isolation > fixture contains the mixed-ownership row`, `Test Files 1 failed | 5 passed (6)`, `Tests 1 failed | 71 passed (72)`.
- `npm run test:separate` (the CI step command) → `EXIT=1`, same FAIL line naming the file (the `&&` chain stops at test:mcp).
- Reverted from the scratch copy; diff on the file is empty and sha256 matches the original. The break is not in the commit.

## (e) Typecheck

`npx tsc --noEmit` in `app/` → `TSC_EXIT=0`.

## (4) Default-run cost

Baseline WALL=125s (Duration 114.84s) → final WALL=108s (Duration 97.61s): **-13.6% wall / -15.0% Duration** on the quoted runs, inside the 25% budget. The slow/flaky suites were deliberately kept OUT of the default include: contact-email-leg (suite 5.4-17.9s depending on load, >5s test) and retention-runner (~10s in-suite, subprocess) plus localModelDetector (budget-timing flake under load) — all three run in CI via test:separate instead. Had they stayed in, intermediate walls measured 145-165s.

## Other caveats

- The fixture DB `app/data/test-gate1.db` is mutated by isolated runs; it was reverted and is not in the commit.
- 4 skipped tests / 1 skipped file in the default run are pre-existing (same count at baseline); no test was deleted or skipped by this lane, and no timeout was inflated except the new contact-email-leg config's 30s testTimeout (existing pattern: tests/vitest.config.ts and vitest.harvest-async.config.ts both use 30000).
- Leftover-listener caveat for jin-grounding teardown is noted above; every locally leaked listener was killed by exact pid.

Code commit: `7170c734839363234c5e8ce46f025cb629b509c2` — `push owed to parent`.

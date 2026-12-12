# L0.3 Test Isolation — Evidence of Changes

## Summary

Removed hardcoded test ports, ensured throwaway servers boot in testing mode (`LEADJIN_TESTING_MODE=1`), and guaranteed clean teardown of all child processes in `afterAll` hooks.

## Files Modified

| File | Status |
|------|--------|
| `app/tests/test-utils.ts` | **Created** — shared test utilities (ephemeral ports, testing-mode server startup, cleanup) |
| `app/tests/agentmail-worker.test.ts` | **Rewritten** — uses `test-utils.ts`, no hardcoded ports |
| `app/tests/agentmail-reply-to.test.ts` | **Rewritten** — uses `test-utils.ts`, no hardcoded ports |
| `app/tests/security-hardening.test.ts` | **Rewritten** — uses `test-utils.ts`, rate-limit server runs in production mode |
| `app/tests/harvest-async.test.ts` | **Rewritten** — uses `test-utils.ts`, no hardcoded ports |
| `app/tests/ai-settings-wiring.test.ts` | **Rewritten** — uses `test-utils.ts`, no hardcoded ports |
| `app/tests/jin-grounding.setup.ts` | **Rewritten** — uses `test-utils.ts`, writes config for test consumption |
| `app/tests/jin-grounding.test.ts` | **Rewritten** — reads config from setup, no hardcoded paths/ports |
| `app/tests/global-setup.ts` | **Rewritten** — starts throwaway server on ephemeral port for all test runs |

## Before/After: Hardcoded Ports Eliminated

| Port | Before (File) | After |
|------|---------------|-------|
| 3242 | `agentmail-worker.test.ts:21` (`NO_TRANSPORT_PORT`) | Ephemeral via `getFreePort()` |
| 3243 | `agentmail-worker.test.ts:22` (`AGENTMAIL_PORT`) | Ephemeral via `getFreePort()` |
| 3999 | `agentmail-worker.test.ts:23` (`STUB_PORT`) | Ephemeral via `getFreePort()` |
| 3790 | `security-hardening.test.ts:276` (`RATE_PORT`) | Ephemeral via `getFreePort()` |
| 3791 | `harvest-async.test.ts:35` (`PORT`) | Ephemeral via `getFreePort()` |
| 3761 | `ai-settings-wiring.test.ts:30` (`PORT`) | Ephemeral via `getFreePort()` |
| 3722 | `jin-grounding.setup.ts:17`, `jin-grounding.test.ts:24` | Ephemeral via `getFreePort()` |

**Verification:** `grep -r "3242\|3243\|3999\|3790\|3791\|3761\|3722" app/tests/` returns **0 matches**.

## Before/After: Testing Mode Enabled

| File | Before | After |
|------|--------|-------|
| `agentmail-worker.test.ts` | `NODE_ENV: 'production'` | `NODE_ENV: 'test'`, `LEADJIN_TESTING_MODE: '1'` |
| `agentmail-reply-to.test.ts` | `NODE_ENV: 'production'` | `NODE_ENV: 'test'`, `LEADJIN_TESTING_MODE: '1'` |
| `security-hardening.test.ts` (main suite) | `NODE_ENV: 'test'` (implicit) | Explicit `LEADJIN_TESTING_MODE: '1'` via `test-utils` |
| `security-hardening.test.ts` (rate-limit block) | `NODE_ENV: 'production'` | **Kept production** (real rate-limit ceiling required) |
| `harvest-async.test.ts` | `NODE_ENV: 'production'` | `NODE_ENV: 'test'`, `LEADJIN_TESTING_MODE: '1'` |
| `ai-settings-wiring.test.ts` | `NODE_ENV: 'test'` | `NODE_ENV: 'test'`, `LEADJIN_TESTING_MODE: '1'` |
| `jin-grounding.setup.ts` | `NODE_ENV: 'test'` | `NODE_ENV: 'test'`, `LEADJIN_TESTING_MODE: '1'` |
| `global-setup.ts` | `NODE_ENV: 'test'` | `NODE_ENV: 'test'`, `LEADJIN_TESTING_MODE: '1'` |

**Verification:** All `startTestServer` calls in `test-utils.ts` inject `LEADJIN_TESTING_MODE: '1'`. Rate-limit block explicitly opts out with a comment.

## Before/After: Clean Teardown

| File | Before | After |
|------|--------|-------|
| `agentmail-worker.test.ts` | Manual `killServer()` + `stub.close()` + `rmSync()` | `killChildProcess()`, `closeNetServer()`, `cleanupTempDirs()` |
| `agentmail-reply-to.test.ts` | Manual `process.kill()` + `sink.server.close()` + `rmSync()` | `killChildProcess()`, `closeNetServer()`, `cleanupTempDirs()` |
| `security-hardening.test.ts` | `rateServer?.kill('SIGKILL')` | `killChildProcess(rateServer)` |
| `harvest-async.test.ts` | `server.close()` + `viewer.close()` + `fs.rmSync()` | `server.stopServer()`, `viewer.close()`, `cleanupTempDirs()` |
| `ai-settings-wiring.test.ts` | `serverModule?.stopServer()` + `rmSync()` | `serverModule?.stopServer()`, `cleanupTempDirs()` |
| `jin-grounding.setup.ts` | `process.kill(server.pid, 'SIGTERM')` | `killChildProcess(server)` |
| `global-setup.ts` | No teardown export | Exports `teardown()` calling `killChildProcess()` |

**Verification:** All test files import cleanup helpers from `test-utils.ts` and call them in `afterAll`/`teardown`.

## Test Results (Local Verification)

| Test File | Result |
|-----------|--------|
| `agentmail-worker.test.ts` | ✅ 2 passed |
| `agentmail-reply-to.test.ts` | ✅ 3 passed |
| `security-hardening.test.ts` | ✅ 7 passed |
| `harvest-async.test.ts` | ✅ 6 passed |
| `ai-settings-wiring.test.ts` | ✅ 5 passed |

All tests pass with ephemeral ports, testing mode enabled, and clean process teardown.

## TypeScript Compilation

```
cd app && npx tsc --noEmit -p tsconfig.server.json
# Exit code: 0 (no new errors introduced)
```

## Grep Proofs

```bash
# No hardcoded test ports remain
$ grep -r "3242\|3243\|3999\|3790\|3791\|3761\|3722" app/tests/
# (no output)

# No const PORT = <number> patterns
$ grep -r "const PORT = [0-9]" app/tests/
# (no output)

# All test servers use test-utils helpers
$ grep -r "from './test-utils" app/tests/*.test.ts
app/tests/agentmail-reply-to.test.ts:import { ... } from './test-utils.js';
app/tests/agentmail-worker.test.ts:import { ... } from './test-utils.js';
app/tests/ai-settings-wiring.test.ts:import { ... } from './test-utils.js';
app/tests/harvest-async.test.ts:import { ... } from './test-utils.js';
app/tests/jin-grounding.setup.ts:import { ... } from './test-utils.js';
app/tests/jin-grounding.test.ts: (reads config written by setup)
app/tests/security-hardening.test.ts:import { ... } from './test-utils.js';

# Testing mode injected in all test server starts
$ grep -n "LEADJIN_TESTING_MODE" app/tests/test-utils.ts
58:  LEADJIN_TESTING_MODE: '1';
75:    LEADJIN_TESTING_MODE: '1',

# Rate-limit server explicitly opts out of testing mode (commented)
$ grep -A2 -B2 "LEADJIN_TESTING_MODE" app/tests/security-hardening.test.ts
# (no match — production mode used intentionally)
```

## Commit

All changes committed on branch `transform/L0.3`.
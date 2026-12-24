# L2.2 — LJ-001/LJ-002/LJ-003: Jin chat resolves the caller's provider per request; the stub path is deleted

Branch: `transform/L2.2` · Date: 2026-12-10 · Files: `app/src/services/userBrainClient.ts`, `app/src/services/jinCompleteRoutes.ts`, `app/tests/jin-chat-provider.test.ts`, `app/vitest.config.ts`, `docs/transformation/evidence/L2.2/change.md`

## What changed

`POST /api/jin/chat` now answers from the caller's own configured provider with
the caller's own credential, returns a coded error when no model is
configured, and never leaves a rejection unhandled. The hard-coded
`[STUBBED — no local model configured]` reply paths are deleted.

1. **Per-request provider resolution (LJ-001), `userBrainClient.ts:820`.**
   New exported `resolveCallerProvider()`: a BYOK caller's chosen provider
   wins; otherwise the process default `LEADJIN_PROVIDER` applies.
   `getJinModel()` (`userBrainClient.ts:866`) now derives its provider through this
   one helper instead of an inline duplicate of the same decision, so route
   and dispatch can no longer disagree about who answers.
2. **Configured-refusal pre-check (LJ-001), `userBrainClient.ts:838` +
   `jinCompleteRoutes.ts:812-820`.**
   New exported `isCallerModelConfigured()` reports whether the caller's
   resolved provider can actually serve (BYOK key present, or env key for the
   provider, or an opt-in local model). `/chat` returns
   `409 { error: 'Model not configured', code: 'model_not_configured',
   provider, detail, action: 'open_ai_connection_settings' }` BEFORE the tool
   router runs — no dispatch, no tool side effects, and per LJ-001's fix
   column a UI call to action instead of a stub string.
3. **Stub path deleted, `jinCompleteRoutes.ts:787-913`.**
   Both `[STUBBED — no local model configured]` branches (old :839 and :891)
   and the env-based `isLocal` gate are gone. The reply always comes from the
   caller's provider; `source` is the provider id (or `'tool_calls'` when the
   deterministic tool ran); `isStubbed` is always `false` (field kept for UI
   compatibility; nothing in `src/` reads it). `grep STUBBED` over
   `src/services/jinCompleteRoutes.ts` = 0 matches (0 in all of `src/` and
   `server.ts`).
4. **Every await is inside try/catch (LJ-002), `jinCompleteRoutes.ts:899-913`.**
   Express 4 does not catch async handler rejections, so a provider failure
   used to hang the client until the global timeout with an
   `[UnhandledRejection]` in the log. The handler now maps rejections to
   coded JSON: `model_not_configured` / `gateway_key_missing` → 409,
   `cloud_cap_exceeded` → 429, anything else →
   `502 { error: 'AI provider unavailable', code: 'model_unavailable',
   provider, detail }` (detail truncated to 500 chars). The route answers in
   milliseconds instead of hanging and never returns error text as chat
   content.
5. **Provider errors surface instead of silent local fallbacks (LJ-003
   direction), gated on `localModelEnabled()` (`userBrainClient.ts:828`, call-time
   re-read of `LEADJIN_LOCAL_MODEL`).**
   With local models disabled — the production default per the Founder
   ruling 2026-12-09 — the free-provider missing-key branch
   (`userBrainClient.ts:897`) throws coded `model_not_configured` instead of
   silently calling local Ollama; the free-provider error catch
   (`userBrainClient.ts:971`) and the gateway failure catch
   (`userBrainClient.ts:998`) rethrow the provider's own error; the two
   monthly-cap sites (`userBrainClient.ts:983`, `userBrainClient.ts:1012`) throw
   coded `cloud_cap_exceeded` instead of returning cap/error text as a
   successful completion (LJ-006 direction: error text never becomes
   content). With local models enabled (`NODE_ENV=test` or
   `LEADJIN_LOCAL_MODEL=on`) the legacy hermetic fallback behaviour is
   unchanged, so every existing suite keeps its behaviour by construction.
6. **Tool path kept.** For a configured caller `dispatchJinCommand` still runs
   first; the tool result is fed into the prompt and summarised by the same
   provider call with the caller's credential (probe-verified below).
7. **Test registration**, `app/vitest.config.ts:54` (default include list):
   `'tests/jin-chat-provider.test.ts',` added after
   `'tests/jin-kpi-scope.test.ts',`.

## Mechanics (file:line)

- `app/src/services/userBrainClient.ts:820-863` — `resolveCallerProvider()`,
  `localModelEnabled()`, `isCallerModelConfigured()`.
- `app/src/services/userBrainClient.ts:866` — `getJinModel` provider via
  `resolveCallerProvider()`; `:875` founder gate via `localModelEnabled()`;
  `:897`, `:971`, `:983`, `:998`, `:1012` — surface-errors-when-local-disabled
  branches.
- `app/src/services/jinCompleteRoutes.ts:787-913` — the rewritten `/chat`
  handler (pre-check `:812`, provider call `:860-:884`, empty-reply guard
  `:852`, coded error mapping `:890-:912`).
- `app/tests/jin-chat-provider.test.ts` — new hermetic test (in-memory
  SQLite, router on a bare express app, global fetch stubbed; no server, no
  live database, no network).
- `app/vitest.config.ts:54` — test in the default include list.

## server.ts scope statement

`app/server.ts` was NOT touched. The brief allows touching it only at the
`/api/jin/chat` route: that handler lives entirely in
`jinCompleteRoutes.ts` (mounted at `server.ts:2123`), and the per-request
BYOK credential publication the route relies on already exists in the global
middleware (`server.ts:2045-2074`, `runWithUserAiPreferences`), so no
`server.ts` change is needed for this deliverable. Lanes L2.1 and L0.6 own
`server.ts` untouched by this lane.

## Out of scope (deliberate)

- Streaming leg (8645 subscription proxy, no Authorization header, LJ-004) —
  owned by lane L2.3 per the plan; `/chat` is a non-streaming JSON route.
- Conversation persistence (LJ-005) — listed in the plan's L2.2 row but not
  in this dispatch's deliverable; `history` remains accepted-and-unused as
  before.
- Provider registry/adapters (LJ-003 full fix, LJ-007) — lane L4.1; this lane
  only stops the silent local degradation on the chat path.

## Merge-compatibility note (L2.1)

L2.1's error middleware classifies `model_not_configured` markers and would
catch anything `/chat` rethrows. This handler answers inside its own
try/catch, so its responses never reach that middleware; the payloads follow
L2.1's `{ error, code }` shape. The new thrown codes (`model_not_configured`,
`cloud_cap_exceeded`) are plain `Error & { code }` values — L2.1's
`classifyApiError` needs no change for `/chat`, and may map the cap code for
other callers later.

## Greps used

```bash
grep -c 'STUBBED' app/src/services/jinCompleteRoutes.ts          # 0
grep -rn 'STUBBED' app/src app/server.ts                          # 0 matches
grep -n "resolveCallerProvider\|isCallerModelConfigured\|localModelEnabled" app/src/services/userBrainClient.ts
grep -rn "jin/chat" app/server.ts                                 # mount points only
```

## Verification

```bash
cd /home/euphoria/euphoria-v2/work/leadjin/lane-L2.2/app
npx tsc --noEmit -p tsconfig.server.json
# exit code: 0 (run again on the final tree after all edits)
```

New test via a temporary vitest config (include only
`tests/jin-chat-provider.test.ts`, no globalSetup — hermetic):

```bash
./node_modules/.bin/vitest run --config vitest.l22.tmp.config.ts
# Test Files 1 passed (1); Tests 4 passed (4) — 392 ms
```

Test assertions:

- **Path A (configured provider → real completion):** BYOK `nous` + saved key
  → exactly one fetch to
  `https://inference-api.nousresearch.com/v1/chat/completions` with
  `Authorization: Bearer <the user's own key>`; the prompt carries the user's
  message; reply is the provider's completion; `source === 'nous'`;
  `isStubbed === false`; no `STUBBED` anywhere in the response body.
- **Path B (unconfigured → coded error, not the stub):** BYOK `gateway` with
  no key anywhere → `409`, `code: 'model_not_configured'`,
  `action: 'open_ai_connection_settings'`, no `reply` field, no `STUBBED`,
  and **zero fetch calls** (refusal precedes dispatch).
- **Path C (no unhandled rejection):** every provider leg rejects →
  `502 { code: 'model_unavailable' }` arrives immediately (no hang; vitest
  fails a run on unhandled rejections, and this run passed).
- Missing `message` → `400`.

One-off probes (not committed, temp files deleted after the run):

- **Tool path** (`dispatchJinCommand` mocked): tool result summarised by the
  configured provider with the caller's credential — `Authorization: Bearer
  <user key>` asserted, `TOOL RESULT (status)` block present in the prompt,
  `source === 'tool_calls'`, `tool_calls[0].tool === 'status'`, no `STUBBED`.
  Unconfigured caller → `409 model_not_configured` with
  `dispatchJinCommand` never invoked (refusal precedes tool side effects).
  2/2 passed.
- Existing suites: no committed test asserts the old stub shape (grep over
  `tests/` — only this lane's test and the client-mocked
  `ui-navigation.test.tsx` reference `/chat`). All behavioural changes are
  gated on `localModelEnabled()`, which is true under `NODE_ENV=test`, so
  existing suites keep the legacy code paths. `ai-settings-wiring.test.ts`
  (imports `userBrainClient`) starts the real `server.ts` in-process and was not
  run per the lane's "do not start a server" rule; CI runs the full suite.

The full suite is not run locally per lane rules (it targets the live
runtime); CI runs it.

## Red-green proof (the test asserts the fix, not a trivial pass)

The committed test was run against the PRE-FIX sources
(`git checkout 64dc151~1 -- app/src/services/userBrainClient.ts
app/src/services/jinCompleteRoutes.ts`, hermetic vitest config) and then
against the fix (restored to HEAD):

- **Red (pre-fix): 3 of 4 failed** with the reported defect reproduced verbatim:
  - path A: `expected '[STUBBED — no local model configured]…' to be 'Hello
    from the mock nous provider'` — the saved BYOK key was ignored and the
    hard-coded stub was returned;
  - path B: `expected 200 to be 409` — the stub reply where the coded error
    belongs;
  - path C: `expected 200 to be 502` — no coded error path existed.
- **Green (fix): 4 of 4 passed.**
- Sources restored to HEAD afterwards; `git status` clean;
  `npx tsc --noEmit -p tsconfig.server.json` exit 0 re-confirmed on HEAD.

The full suite is not run locally per lane rules (it targets the live
runtime); CI runs it.

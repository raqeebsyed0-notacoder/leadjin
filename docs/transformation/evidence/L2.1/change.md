# L2.1 — LJ-002/LJ-045: one error middleware with a stable { error, code } JSON shape

Branch: `transform/L2.1` · Date: 2026-12-10 · Files: `app/server.ts`, `app/tests/error-middleware.test.ts`, `app/vitest.config.ts`, `docs/transformation/evidence/L2.1/change.md`

## What changed

`app/server.ts` now guarantees that every API failure is answered with the
stable `{ error, code }` JSON shape and the correct status, that no error text
is ever returned as content, and that unknown `/api/*` paths get a JSON 404
instead of the SPA HTML fallback.

1. **Async rejection propagation (vendored express-async-errors v3.1.1, MIT).**
   Express 4 does not catch async handler rejections, so an `await` inside a
   route handler (e.g. the `/api/jin/chat` model call) used to hang the
   request while the rejection went unhandled. `app/server.ts:156-210`
   replicates the upstream patch: `Layer.prototype.handle` gets a get/set
   accessor backed by `__handle`, `wrapAsyncLayerHandle` preserves
   `fn.length` (Express 4 dispatches on handler arity) and forwards a
   rejected promise to `next(err)`, and `patchRouterParam` wraps param
   handlers the same way. The transcription fix relative to upstream is
   that `copyFnProps` returns `newFn` (upstream `return newFn;`).
2. **JSON 404 for unmatched `/api/*` (LJ-045 part), `app/server.ts:9161-9165`.**
   `app.use("/api", ...)` answers any unmatched `/api/*` path with
   `404 {"error":"Not Found","code":"not_found"}` (content-type json).
3. **One global 4-arg error middleware, `app/server.ts:9168-9230.**
   `API_ERROR_CATALOG` maps codes to `{ status, error }`; a new
   `ProviderError` class carries a typed `code`; `classifyApiError`
   derives status/code/error from the thrown value (typed
   `ProviderError`, known `code`, `model_not_configured` markers, or
   provider-unavailable network messages); the error middleware sends
   `res.status(status).json({ error, code })`. Raw error text is never
   returned to clients.
4. **Call-site change: `providerErrorResponse`, `app/server.ts:227-234.**
   The 503 provider-unavailable reply now emits
   `{ error: 'AI provider unavailable', code: 'provider_unavailable' }`
   and the 500 reply `{ error: 'Internal Server Error', code: 'internal_error' }`
   (no `message` leakage).
5. **Test registration**, `app/vitest.config.ts` (both include lists):
   `'tests/error-middleware.test.ts',` added next to
   `'tests/ai-settings-wiring.test.ts',`.

## Mechanics (file:line)

- `app/server.ts:12` — `import { createRequire } from "module";`
- `app/server.ts:156-210` — vendored async-rejection propagation block
  (Layer/Router patch; `copyFnProps` at :169 returns `newFn`;
  `wrapAsyncLayerHandle` at :176; `patchRouterParam()` at :210).
- `app/server.ts:227-234` — `providerErrorResponse` replies with the
  `{ error, code }` shape only.
- `app/server.ts:9161-9165` — `/api` JSON 404 middleware.
- `app/server.ts:9168-9230` — `API_ERROR_CATALOG`, `ProviderError`,
  `classifyApiError`, the 4-arg `app.use((err, req, res, next) => ...)`.
- `app/tests/error-middleware.test.ts` — new test file (in-process real
  server on a throwaway DB copy, Ollama base fetch stubbed to reject).
- `app/vitest.config.ts:57,134` — new test in both include lists.

## Moved sites (none)

No existing behaviour moved; only the reply bodies of the three
`providerErrorResponse` call sites (craft outreach, price suggestion,
recommendation) change shape via their shared helper.

## Greps used

```bash
grep -n "providerErrorResponse(" app/server.ts
grep -n 'app.use("/api"\|app.use((err' app/server.ts
grep -n "copyFnProps\|wrapAsyncLayerHandle\|patchRouterParam" app/server.ts
grep -n "tests/error-middleware.test.ts" app/vitest.config.ts
```

## Verification

```bash
cd /home/euphoria/euphoria-v2/work/leadjin/lane-L2.1/app
npx tsc --noEmit -p tsconfig.server.json
# exit code: 0
```

New test file under the default tsconfig (`npx tsc --noEmit -p tsconfig.json`):
no diagnostics for `tests/error-middleware.test.ts` (the 31 pre-existing
errors in other test files are unchanged).

New test via a temporary vitest config (include only
`tests/error-middleware.test.ts`):

```bash
./node_modules/.bin/vitest run --config vitest.l21.tmp.config.ts
# Test Files 1 passed (1); Tests 2 passed (2)
```

Behaviour probe (throwaway DB copy, Ollama base `localhost:11434` fetch
stubbed to reject, in-process `startServer()`):

- `GET /api/l21-not-a-route` → `404 application/json` body
  `{"error":"Not Found","code":"not_found"}`.
- `POST /api/jin/chat` (registered user, provider down) → `502` in ~4 ms,
  body `{"error":"Provider Error","code":"provider_error"}` (coded 5xx,
  not a hang, no unhandled rejection).

Test suite not run in full locally per lane rules; CI runs it.

## Follow-up (same lane): honour err.status / err.statusCode

Reproduced with a one-off probe: `POST /api/auth/register` with a malformed
JSON body answered `500 {"error":"Internal Server Error","code":"internal_error"}`
— the shape was stable but the status was wrong (body-parser's http-errors
value carries `status: 400`, which `classifyApiError` ignored).

Fix at the source, `app/server.ts` (`classifyApiError`): before the message
heuristics, a numeric `err.status`/`err.statusCode` in [400, 599] is honoured —
mapped to the catalog entry with that status when one exists, else answered
with that status and the generic 4xx/5xx code (`bad_request`/`internal_error`).
Candidate type widened to carry `status?`/`statusCode?`.

Re-probe after the fix: malformed JSON → `400 {"error":"Bad Request","code":"bad_request"}`.

New assertion in `app/tests/error-middleware.test.ts` (third test): malformed
JSON body on an `/api` route must return `400` with
`{ error: 'Bad Request', code: 'bad_request' }`.

Verification after the fix: `npx tsc --noEmit -p tsconfig.server.json` exit 0;
`vitest run` (temp single-file config) — Test Files 1 passed, Tests 3 passed.

## Follow-up 2 (same lane): truthful codes for body-parser entity faults

Variant probe through the public entry point (one-off, not committed):

- `POST` to an unknown `/api/*` path → `404` JSON `{error, code}` (unchanged).
- `DELETE /api/health` (method mismatch) → `404` JSON `{error, code}` (unchanged).
- Oversized JSON body → `413` with status correct but the generic
  `bad_request` code — mislabeled. Fixed at the source: body-parser tags
  http-errors with `err.type`, so `classifyApiError` now maps
  `entity.too.large` → `payload_too_large` (413) and
  `charset.unsupported`/`encoding.unsupported` → `unsupported_media_type`
  (415); both codes added to `API_ERROR_CATALOG`. Re-probe: `413
  {"error":"Payload Too Large","code":"payload_too_large"}`.
- `Content-Type: text/plain` on a JSON route → `400 {"error":"email and
  password required"}` — a hand-rolled handler reply without `code`, outside
  the middleware's reach. Left as-is deliberately: migrating the ~dozens of
  hand-rolled `{error}` replies to the shared shape is the L2.2/L2.3
  shape-migration work, not an L2.1 middleware concern.

Fourth test added (`oversized JSON body → 413, truthful shape`). Verification:
`npx tsc --noEmit -p tsconfig.server.json` exit 0; `vitest run` (temp
single-file config) — Test Files 1 passed, Tests 4 passed.

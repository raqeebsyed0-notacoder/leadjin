# Observability, platform helpers (P6/P7, Team E)

Helpers live in owned services; server wiring is listed at the end and is
not claimed done until server.ts mounts them.

## Probes

- Liveness: process up only, never reads a dependency (`readiness.ts`
  `createLivenessHandler`).
- Readiness: database reachable and schema version/shape match, 503 with
  named `missing` checks (`createDbReadinessChecks`, `evaluateReadiness`).
- In-process probe: `runObservabilityProbe(metrics.snapshot())` in
  `observability.ts` returns ready, request/error totals, error rate and
  firing alert evaluations. No network, no unauthenticated metrics route.

## Metrics and alerts

- `metrics.ts` registry: requests by route/status class, errors by
  classified code, readiness and queue-depth gauges.
- `alerts.ts` rules as data, evaluated purely. Absent gauge never fires.
- Alert drill: `runAlertDrill(snapshot, { owner, notify })` sends one line
  per firing rule to the injected notifier and returns `mock: true`. This
  proves the firing path only. Real delivery to a named owner, backup
  failure alerting (OnFailure), log rotation, bounce/complaint webhook
  ownership, pen test and live TLS/HSTS proof are ops items still owed
  (P6-07); none is claimed by the drill.

## Errors, correlation, PII (P7-01, P7-04)

- One public shape from `structuredLog.ts` `publicErrorBody`:
  `{ error: { code, message, correlation_id } }`. 5xx message is always
  generic; raw internal messages never reach the client. 4xx may carry a
  caller-vetted `safeMessage`, PII-scrubbed before sending.
- `ensureCorrelationId(headers)` reuses a valid `x-correlation-id` /
  `x-request-id`, else mints one. Hostile header values are never echoed.
- `scrubPii` / `scrubPiiFields` redact email, phone-like numbers, bearer
  tokens and `password|token|secret|api_key=...` in free text and nested
  fields. Structured log lines remain allowlist-only.
- Still owed outside this lane: replace `console.log` of emails, probed
  addresses and person/company names in enrichment/verifier/hunt services
  with scrubbed structured events, and keep the Jin worklog tenant-scoped
  and PII-minimal.

## Public rate limit (P7-02)

- `createPublicRateLimiter({ windowMs, max })` in `metrics.ts`: fixed
  window for unauthenticated surfaces (tracking open/click, public forms,
  voice). Keys are SHA-256 hashed, raw IP/UA is never stored, entries
  expire with the window, key map is bounded. That bounds IP/UA retention
  for the limiter itself; tracking-row IP/UA retention still needs its
  own documented bound in the tracking service.
- `publicRateLimitMiddleware` returns the public error shape with
  `Retry-After` on 429. Guessed tracking ids still need their own
  rejection in the tracking route; rate limiting is not authorisation.

## Single DB connection (P6-03)

- `resolveSingleDbPath(env)` in `appPaths.ts` is the one runtime path
  resolution: `DATABASE_PATH` beats `DB_PATH`, default `./leadjin.db`.
- `openRuntimeDb(path)` / `closeRuntimeDb(path)` /
  `runtimeDbConnectionCount()` in `dbTopology.ts`: one reused handle per
  resolved path. Per-hunt `new Database(dbPath)` construction must be
  replaced with this helper by the owning teams.

## Graceful shutdown (P6-04)

- `createGracefulShutdown({ closeServer, drain, closeDb, timeoutMs })`
  in `readiness.ts`: stop accepting, drain/checkpoint jobs with a hard
  timeout, close DB even on timeout or error, idempotent on repeat
  signals. Job state truthfulness on restart depends on the drain
  implementation the server supplies.

## Env contract (P6-01)

- `node scripts/env-contract-diff.mjs [--json]` scans `server.ts` and
  `src/**` for `process.env` names and diffs names only against
  `.env.example` assignments. Values are never captured or printed.
  Exit 1 while any used name is undocumented. Documenting each missing
  name with required/optional and owner in `.env.example` is the fix the
  script gates; that file is outside this lane.

## CI wiring (P6-09)

- `scripts/check-test-wiring.mjs` already exists: read-only, Node stdlib,
  fails with `ORPHAN <file>` for any test no suite runs. Verified by
  running it; new production test files are orphans until the vitest
  config include lists name them (config outside this lane).

## Extension (P6-11)

- Capture carries `capture_provenance`: source, canonical source URL
  (no query), captured_at, capture_method, extension version and
  per-field sources. No invented lead score. Background rejects a
  capture without provenance before sync.
- API base is user-configured in `chrome.storage` (`leadjinApiBase`),
  validated https-only except localhost http, credentials/query/fragment
  rejected, host permission requested for the configured origin
  (`optional_host_permissions`). Default remains localhost dev only.
- Not proven: real Chrome load against a production origin, Web Store /
  update path, server persistence of `capture_provenance`, and whether
  manual logged-in profile capture fits the indexed-LinkedIn-only rule
  in `app/AGENTS.md`. Founder/owner decision owed; do not market the
  extension as compliant until that is settled.

## Wiring needed (other teams, exact)

1. `server.ts`: mount `publicRateLimitMiddleware` on public tracking,
   form and voice routes; return `publicErrorBody` from the error
   middleware and every route family that still sends `error.message`;
   set `x-correlation-id` from `ensureCorrelationId`; register
   SIGTERM/SIGINT with `createGracefulShutdown` (real server close, job
   drain/checkpoint, `closeRuntimeDb`) and exit non-zero on timeout;
   open the runtime DB via `openRuntimeDb(resolveSingleDbPath())`.
2. `leadDiscoveryPipeline.ts` and any other `new Database(...)` caller:
   use `openRuntimeDb(resolveSingleDbPath())`, never a private path or
   unclosed per-hunt handle.
3. Enrichment, verifier, hunt orchestrator, worklog: scrubbed structured
   logs only, no raw email/phone/name.
4. `.env.example`: document every name `env-contract-diff.mjs` reports
   missing, with required/optional and owner; add the script and
   `check-test-wiring.mjs` as CI steps.
5. `vitest.config.ts`: add `tests/production-platform.test.ts` to the
   include lists so CI runs it and the wiring check passes for it.
6. Leads sync route: persist `capture_provenance` per captured lead and
   reject sync payloads without it server-side too.
7. Ops: named alert owner with a real drill receipt, backup OnFailure
   alert, log rotation, pen-test report, live HSTS/TLS check, runbook
   rollback rehearsal record (P6-07/P6-08).

# L14.2 — structured logs, metrics, alerts (LJ-14.2)

Lane: L14.2 · Plan row: "Structured logs, metrics, alerts | Observability | ops | Alert fires in a drill | Drill passed | depends L14.1"
Date: 2026-12-10 · Status: **done on `transform/L14.2`** (branch, not `transform/main`); depends on L14.1 (merged).

Host rule honoured throughout: **no server was started and no port bound** (not even
ephemeral). The drill injects metric values into the registry and proves the pure
alert evaluator fires. No test ran against the live service on :3001, no database
write, no push.

## Structured log shape

New module `app/src/services/structuredLog.ts`. One JSON object per line, allowlisted keys only:

```json
{"ts":"2026-12-10T00:54:37.000Z","level":"error","event":"http_error","route":"GET /api/leads","duration_ms":43,"correlation_id":"corr-123","status":500,"code":"internal_error"}
```

| Key | Meaning |
|---|---|
| `ts` | ISO timestamp of emission |
| `level` | `info` \| `warn` (<500) \| `error` (≥500) |
| `event` | e.g. `http_error` |
| `route` / `job` | HTTP route (method + path, no query string) or background job name |
| `duration_ms` | measured from the start-time stamp middleware; omitted when unknown |
| `correlation_id` | `x-correlation-id`, else `x-request-id`, only when present and a clean `[A-Za-z0-9._:-]{1,128}` token |
| `status` | HTTP status |
| `code` | classified error code (existing `API_ERROR_CATALOG`) |

Wiring is at the existing error-handler boundary in `app/server.ts` only (plus one
start-time stamp middleware so `duration_ms` is real) — no per-route logging sprinkled.
The handler passes status + classified code + route pattern + validated correlation
id; it never passes the raw error, headers, cookies, tokens or bodies into the logger.

**No secret can be logged:** the formatter copies an allowlist of keys by name.
The test poisons an entry with `password`, `token`, `cookie`, `authorization`,
`body` and `email` fields and asserts none of their values (nor those keys) appear
on the emitted line (see drill test 5). `grep` over the new modules and the
error-handler block finds secret words only in comments/the drop-list test, and
`req.headers` is passed solely to the correlation-id validator, which extracts two
named headers and rejects anything non-token-shaped.

## Metrics

New module `app/src/services/metrics.ts` — in-process registry (`createMetricRegistry()`
plus a process-wide `metrics` singleton wired into the error handler), `snapshot()` returns:

| Name | Type | Notes |
|---|---|---|
| `requests_by_route_status` | counter map | key `<METHOD> <route-pattern>:<2xx\|3xx\|4xx\|5xx>` |
| `requests_total` | counter | sum of the above |
| `errors_by_code` | counter map | key = classified error code, e.g. `internal_error` |
| `errors_total` | counter | sum of the above |
| `error_rate` | derived | `errors_total / requests_total` (0 when no requests) |
| `gauges.readiness` | gauge | 1 ready / 0 not ready — set via `setReadiness()`; absent until set |
| `gauges.queue_depth` | gauge | pending work (a queue exists: `email_queue` PENDING) — set via `setQueueDepth()`; absent until set |
| `values` | flat map | `requests_total`, `errors_total`, `error_rate`, `readiness`, `queue_depth`, `errors.<code>` — the alert-evaluation lookup |

Honest scope notes: the error-handler boundary records requests/errors on the error
path (status ≥ 400 reaching the handler); successful responses are not counted until
a request-completion hook is added. The readiness gauge is set from the actual
readiness probe on every `/api/health/ready` hit (`metrics.setReadiness(...)` in
server.ts); the `queue_depth` gauge has a setter exercised by the drill but no
poller wired in this lane.

**No metrics route is exposed.** The snapshot is consumed in-process by
`evaluateAlerts` only, so there is no unauthenticated (or authenticated) HTTP surface
to gate in this lane.

## Alert rules

New module `app/src/services/alerts.ts`. Rules are data (`name, metric, comparison,
threshold, window`); `evaluateAlerts(snapshot, rules)` is pure (no I/O, timers or
clock) and returns per-rule `firing`/`ok` with the breaching value.
`formatAlertLine(e)` renders one evaluation as exactly one line.
`window` is carried as data for a future scheduler — the snapshot aggregates the
process lifetime, so the pure evaluator does not time-travel. A metric that has
never been set evaluates to `ok` with `value: null` (an absent gauge never fires).

| Rule | Metric | Comparison | Threshold | Window |
|---|---|---|---|---|
| `error_rate_high` | `error_rate` | `>` | 0.1 | `5m` |
| `internal_errors` | `errors.internal_error` | `>` | 0 | `5m` |
| `not_ready` | `readiness` | `==` | 0 | `1m` |
| `queue_depth_high` | `queue_depth` | `>` | 100 | `5m` |

Example firing line: `ALERT firing not_ready metric=readiness value=0 == 0 window=1m`

## Drill (quoted results)

`app/tests/alerts-drill.test.ts` (registered in both `vitest.config.ts` include lists).
Run with a temporary lane-only config without the app global setup (which targets a
live service), removed after the run — no port bound:

```
 ✓ tests/alerts-drill.test.ts > alert drill (LJ-14.2) — injected metric values, no server > FIRES when the injected snapshot breaches thresholds 1ms
 ✓ tests/alerts-drill.test.ts > alert drill (LJ-14.2) — injected metric values, no server > stays OK when every metric is under its threshold 0ms
 ✓ tests/alerts-drill.test.ts > alert drill (LJ-14.2) — injected metric values, no server > never fires on a gauge that has not been set (absent queue_depth) 0ms
 ✓ tests/alerts-drill.test.ts > metric registry (LJ-14.2) > counts requests by route + status class and errors by code 0ms
 ✓ tests/alerts-drill.test.ts > structured log (LJ-14.2) > emits one JSON line with level/event/route/duration_ms/correlation_id and drops secrets 0ms
 ✓ tests/alerts-drill.test.ts > structured log (LJ-14.2) > logHttpError picks warn below 500 and error at 500+, carrying code + correlation only 0ms
 ✓ tests/alerts-drill.test.ts > structured log (LJ-14.2) > accepts only a clean correlation-id token from headers 0ms

 Test Files  1 passed (1)
      Tests  7 passed (7)
```

**Case 1 — firing (quoted):** injected snapshot = 10 requests, 2 `internal_error`s
(`error_rate` 0.2), `readiness` 0, `queue_depth` 250 → all four rules report
`status: 'firing'`, e.g. `error_rate_high` value 0.2 > 0.1, `not_ready` value 0 == 0,
rendered `ALERT firing not_ready metric=readiness value=0 == 0 window=1m`.

**Case 2 — ok (quoted):** injected snapshot = 21 requests, 1 `not_found` error
(`error_rate` ≈ 0.048), `readiness` 1, `queue_depth` 3 → every rule reports
`status: 'ok'`, `firing: false`.

## Typecheck

`cd app && npx tsc --noEmit -p tsconfig.server.json` → **exit 0**, no output —
the touched files (`server.ts`, `src/services/structuredLog.ts`,
`src/services/metrics.ts`, `src/services/alerts.ts`) are clean under the server config.

## Files

- `app/src/services/structuredLog.ts` (new) — allowlisted one-JSON-line logger
- `app/src/services/metrics.ts` (new) — counter/gauge registry + `snapshot()`
- `app/src/services/alerts.ts` (new) — rules as data, pure `evaluateAlerts`, one-line formatter
- `app/server.ts` — start-time stamp middleware + error-handler log/metric wiring (error path only)
- `app/tests/alerts-drill.test.ts` (new, registered in both vitest include lists)
- `app/vitest.config.ts` — register the drill test
- `docs/transformation/evidence/L14.2/change.md` (this file)

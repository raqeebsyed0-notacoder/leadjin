# L14.1 — liveness vs readiness (LJ-009)

Lane: L14.1 · Plan row: "Liveness vs readiness | Endpoints | health | Fresh boot ready=false with reason | Green | L2.1"
Date: 2026-12-10 · Status: **done on `transform/L14.1`** (branch, not `transform/main`)

## Change

Split the single `/api/health` endpoint into the two questions it was conflating:

- `GET /api/health` — **liveness**. Answers 200 as soon as the process is up. It reads no
  dependency, so an unreachable database cannot turn it into a 503 and an orchestrator
  cannot restart a healthy process over a database blip.
- `GET /api/health/ready` — **readiness**. 200 only when the database is reachable *and*
  the schema is at `EXPECTED_SCHEMA_VERSION`. Otherwise 503 with a JSON body naming what
  is not ready (`reason`, `missing: ["database" | "schema"]`, and per-check results).
  No bare failure and no 200-before-ready.

`/api/health/provider` is untouched (model readiness is a separate concern).
The `/api/hunt` route is untouched (lane L1.8). No port or binding changed.

New module: `app/src/services/readiness.ts` — pure `evaluateReadiness(checks)` plus
`createReadinessHandler` and `createLivenessHandler`, so both states are testable without
a running process.

`app/server.ts`:
- `/api/health` now serves the liveness handler (previously it also reported `db` and
  `provider`, i.e. it mixed a dependency claim into liveness).
- `/api/health/ready` serves the readiness handler with two checks: `database` (`SELECT 1`)
  and `schema` (`PRAGMA user_version` compared with `EXPECTED_SCHEMA_VERSION`).
- End of module init: stamp `PRAGMA user_version = EXPECTED_SCHEMA_VERSION` after every
  table/migration has run. A newer version is never downgraded. If the pragma cannot be
  read/written, boot still succeeds and readiness reports `schema_version_mismatch` /
  `schema_unreadable` with a 503 — a pragma failure must not take the process down.

Operational consumer: `app/docker-compose.yml` healthcheck moved from `/api/health` to
`/api/health/ready`, so a container is not reported healthy while its database is down.
Anything that curls `/api/health` for database status should use `/api/health/ready`.

## Test

`app/tests/readiness.test.ts` (registered in both `vitest.config.ts` include lists).
Stubbed dependencies, no server started:

1. fresh boot, schema at version 0 and database unavailable →
   liveness 200, readiness 503 with `reason: "database_unreachable: unable to open database file"`,
   `missing: ["database","schema"]`, and the schema check carrying `schema_version_mismatch`.
2. fresh boot, database reachable but schema still at version 0 →
   liveness 200, readiness 503 with `schema_version_mismatch` and `missing: ["schema"]`.
3. the app from case 2 flips to reachable-with-expected-schema →
   readiness 200 with `ready: true` and all checks `ok`; liveness stays 200.

## Verified output

`cd app && npx tsc --noEmit -p tsconfig.server.json` → exit 0, no output.

`npx vitest run --config ./vitest.readiness.lane.config.ts --reporter=verbose`
(a temporary lane-only config, removed after the run, runs this file without the global
setup, which would boot the real service on `:3001`, already in use by another lane):

```
 ✓ tests/readiness.test.ts > liveness vs readiness (LJ-14.1) > answers 200 on liveness and 503 with a named reason on readiness while the dependency is unavailable 10ms
 ✓ tests/readiness.test.ts > liveness vs readiness (LJ-14.1) > reports 503 with the schema reason on a fresh boot whose database is reachable but not at the expected version 2ms
 ✓ tests/readiness.test.ts > liveness vs readiness (LJ-14.1) > flips readiness to 200 once the database is reachable and the schema is at the expected version 3ms

 Test Files  1 passed (1)
      Tests  3 passed (3)
```

## Fresh-boot note

A fresh boot against a writable database completes its synchronous schema migrations
before the listener opens, so it is 200 — the schema really is at the expected version
by then. The 503 case is a fresh boot that cannot reach the database, or that opened a
database whose schema is not the expected version (older/foreign file, or a pragma that
cannot be written): it reports 503 with a named reason, never a bare failure and never a
200. The first test models that state directly (version 0 + unavailable database).

## Files

- `app/src/services/readiness.ts` (new)
- `app/server.ts` (liveness/readiness routes + schema version stamp)
- `app/tests/readiness.test.ts` (new)
- `app/vitest.config.ts` (register the test in both include lists)
- `app/docker-compose.yml` (healthcheck → `/api/health/ready`)
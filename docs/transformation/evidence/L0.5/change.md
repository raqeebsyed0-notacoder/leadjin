# L0.5 — Versioned idempotent schema migration runner

## Goal (from LeadJin plan v4, lane L0.5)
A versioned migration runner so the schema is created and upgraded from code instead of ad-hoc statements at boot. Migrations are idempotent (CREATE TABLE IF NOT EXISTS / guarded ALTER), ordered, and recorded in a `schema_migrations` table. Baseline migration 1 reproduces the current schema for a fresh database.

## Files added (lane L0.5, `app/` only)
- `src/db/migrate.ts` — runner: `schema_migrations` meta-table (`version INTEGER PRIMARY KEY`, `name`, `applied_at`), `runMigrations(db, migrations)` applies pending migrations oldest-first; each migration's `up` plus its `schema_migrations` record run in one transaction; `getPendingMigrations` / `pendingMigrationCount` pre-flight. Re-running is a no-op.
- `src/db/migrations/0001_initial_schema.ts` — migration 1 `initial_schema`: baseline = current server.ts boot schema. All `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`, idempotent `INSERT OR IGNORE` seed row, guarded `ALTER TABLE ... ADD COLUMN` (pre-checked via `PRAGMA table_info`) for Intelligence Hub columns on `leads`. Covers core CRM/email queue tables, `suppression_list`, `outreach_basis` (+audit), `autopilot_runs`, `decision_inbox`, `product_memory`/`memory_audit`, `credit_transactions`, `intent_signals`, `whatsapp_messages`, `wa_sequences`/`wa_enrollments`.
- `src/db/migrations/index.ts` — ordered migration registry (version 1).
- `src/db/migrations.test.ts` — vitest suite: fresh temp DB under `/tmp`, run migrations twice, asserts table count identical and zero pending on run 2.
- `docs/transformation/evidence/L0.5/change.md` — this file.

## Files adjusted
- `tsconfig.server.json` — `include` gained `src/db/**/*` so the runner is covered by `tsc --noEmit`; `src/db/migrations.test.ts` excluded (vitest types don't resolve under this project's `moduleResolution: bundler`; vitest type-checks via esbuild at runtime).
- `vitest.config.ts` — `src/db/migrations.test.ts` added to both configs' `include`.

## Scope honored
- `server.ts` not rewritten — boot-time DDL stays in place until a later lane removes it (plan: "DDL removed from services" is a later step).
- No `.db` file touched in place; no server started; no live or production database touched. All test databases live under `/tmp` and are removed after the run.

## Verification
- `npx vitest run src/db/migrations.test.ts` — 2 passed, 2 failed 0.
- Temp DB under `/tmp`: run 1 applied migration `1` (`initial_schema`), pending `0`, table count `32` (includes `schema_migrations`); run 2 applied nothing, pending `0`, table count `32` — identical, idempotent.
- `npx tsc --noEmit -p tsconfig.server.json` — exit code `0`.

## Commit
Branch `transform/L0.5` (from `transform/main` 99ade06, CI-green), worktree `lane-L0.5`. Committed and pushed with this lane.

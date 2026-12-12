#!/usr/bin/env tsx
/**
 * L1.10 — migration CLI: up | down | status.
 *
 * DATABASE_PATH is required and is never defaulted: the live runtime database
 * is named in the environment by whoever runs this, and a typo here must not
 * silently create a new file next to the app. Throws are non-zero exits so
 * CI and the operator see the failure.
 *
 *   DATABASE_PATH=/tmp/pdpl.db npx tsx scripts/migrate-cli.ts up
 *   DATABASE_PATH=/tmp/pdpl.db npx tsx scripts/migrate-cli.ts down
 *   DATABASE_PATH=/tmp/pdpl.db npx tsx scripts/migrate-cli.ts status
 */

import Database from 'better-sqlite3';

import { rollbackMigrations, runMigrations } from '../src/db/migrate';
import { MIGRATIONS } from '../src/db/migrations';

const command = process.argv[2] ?? 'status';
const dbPath = process.env.DATABASE_PATH;

if (!dbPath) {
  console.error('DATABASE_PATH is required (e.g. /tmp/pdpl-check.db). Refusing to guess.');
  process.exit(2);
}

const db = new Database(dbPath);

function printStatus(): void {
  const applied = db
    .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: number; name: string; applied_at: string }>;
  const pending = MIGRATIONS.filter(
    (migration) => !applied.some((row) => row.version === migration.version),
  );
  console.log(`applied: ${applied.length}/${MIGRATIONS.length}`);
  for (const row of applied) console.log(`  up   ${row.version} ${row.name} (${row.applied_at})`);
  for (const migration of pending) console.log(`  pending ${migration.version} ${migration.name}`);
  if (applied.length === 0) console.log('  (no migrations applied)');
}

try {
  if (command === 'up') {
    console.log(`database: ${dbPath}`);
    const result = runMigrations(db, MIGRATIONS);
    console.log(`applied: ${result.applied.map((migration) => `${migration.version}:${migration.name}`).join(', ') || '(none)'}`);
    printStatus();
    if (result.pending !== 0) {
      console.error(`${result.pending} migration(s) still pending`);
      process.exitCode = 1;
    }
  } else if (command === 'down') {
    const result = rollbackMigrations(db, MIGRATIONS, 1);
    console.log(`rolled back: ${result.rolledBack.map((migration) => `${migration.version}:${migration.name}`).join(', ') || '(none)'}`);
    printStatus();
  } else if (command === 'status') {
    printStatus();
  } else {
    console.error(`unknown command "${command}" (expected up | down | status)`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`migrate ${command} failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  db.close();
}
#!/usr/bin/env tsx
/**
 * L1.10 — retention job CLI: run one retention pass over every tenant.
 *
 *   DATABASE_PATH=/tmp/pdpl.db npx tsx scripts/retention-cli.ts
 *
 * The clock is the system clock. Tests inject a Test Clock and a throwaway
 * database; this CLI is for operation and for a manual backfill, and it never
 * defaults the database path (the live runtime DB is named explicitly).
 */

import Database from 'better-sqlite3';

import { runRetention } from '../src/db/retention';

const dbPath = process.env.DATABASE_PATH;

if (!dbPath) {
  console.error('DATABASE_PATH is required (e.g. /tmp/pdpl-check.db). Refusing to guess.');
  process.exit(2);
}

const db = new Database(dbPath);

try {
  const results = runRetention(db);
  if (results.length === 0) {
    console.log('no tenants found; nothing to retain');
  }
  for (const result of results) {
    console.log(
      `tenant ${result.tenantId}: retention_days=${result.retentionDays} deleted_people=${result.deletedPeople} run=${result.runId}`,
    );
  }
  console.log(`retention run complete: ${results.length} tenant(s), ${results.reduce((sum, row) => sum + row.deletedPeople, 0)} row(s) deleted`);
} catch (error) {
  console.error(`retention failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  db.close();
}
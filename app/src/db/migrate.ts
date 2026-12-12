import Database from 'better-sqlite3';

/**
 * L0.5 — Versioned, idempotent schema migration runner.
 *
 * Migrations are versioned `up` functions (guarded ALTERs via PRAGMA
 * table_info are expressible in code, unlike raw SQL). Each migration runs
 * inside a transaction together with its row in `schema_migrations`, so a
 * failed migration never leaves a partial schema behind. Re-running is a
 * no-op: already-applied versions are skipped and reported as zero pending.
 *
 * This module is deliberately not wired into server.ts yet — the boot-time
 * DDL stays in place until a later lane removes it (scope of this lane).
 */

export interface Migration {
  version: number;
  name: string;
  up(db: Database.Database): void;
}

export interface MigrationResult {
  /** Migrations applied by this call, oldest first. */
  applied: Migration[];
  /** Migrations still pending after this call (0 after runMigrations). */
  pending: number;
}

/** Meta-table that records every applied migration. */
export function ensureSchemaMetaTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

/** Versions already recorded in schema_migrations, oldest first. */
export function getAppliedVersions(db: Database.Database): number[] {
  ensureSchemaMetaTable(db);
  const rows = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{
    version: number;
  }>;
  return rows.map((row) => row.version);
}

/** Registry migrations not yet applied, oldest first. */
export function getPendingMigrations(
  db: Database.Database,
  migrations: ReadonlyArray<Migration>,
): Migration[] {
  const applied = new Set(getAppliedVersions(db));
  return [...migrations]
    .filter((migration) => !applied.has(migration.version))
    .sort((a, b) => a.version - b.version);
}

/** Number of pending migrations (cheap pre-flight check). */
export function pendingMigrationCount(
  db: Database.Database,
  migrations: ReadonlyArray<Migration>,
): number {
  return getPendingMigrations(db, migrations).length;
}

/**
 * Apply every pending migration in version order. Each migration's `up` and
 * its schema_migrations record run in one transaction.
 */
export function runMigrations(
  db: Database.Database,
  migrations: ReadonlyArray<Migration>,
): MigrationResult {
  ensureSchemaMetaTable(db);
  const pending = getPendingMigrations(db, migrations);
  const applied: Migration[] = [];
  const record = db.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
  );
  const appliedAt = new Date().toISOString();
  for (const migration of pending) {
    const step = db.transaction(() => {
      migration.up(db);
      record.run(migration.version, migration.name, appliedAt);
    });
    step();
    applied.push(migration);
  }
  return { applied, pending: pending.length - applied.length };
}

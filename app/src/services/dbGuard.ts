/**
 * dbGuard.ts — refuse to serve a database whose schema has collapsed.
 *
 * Why this exists: on 2026-12-09 the live database was truncated to a single
 * page between two runs. SQLite opened it happily, the app built its own inbox
 * tables on top, and the product served an empty schema with a green health
 * check. Nothing refused; nobody was told.
 *
 * The rule: a database file that already existed and is larger than a fresh
 * schema must contain the core tables. If it does not, boot stops with a named
 * error instead of serving nothing. A brand-new path is allowed through, so
 * first installs and throwaway test databases still migrate normally.
 */
import type Database from 'better-sqlite3';

export interface DatabaseState {
  tableCount: number;
  hasLeads: boolean;
  hasUsers: boolean;
}

const CORE_TABLES = ['leads', 'users'] as const;

/** Tables the product cannot work without. */
export function inspectDatabase(db: Database.Database): DatabaseState {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  const names = new Set(rows.map((r) => r.name));
  return {
    tableCount: names.size,
    hasLeads: names.has(CORE_TABLES[0]),
    hasUsers: names.has(CORE_TABLES[1]),
  };
}

/**
 * Throws when an existing, populated database has lost its core tables.
 *
 * @param db        opened handle
 * @param filePath  resolved path the handle was opened from
 * @param existedBefore whether the file was present before this process opened it
 * @param sizeBytes size of the file on disk before open (0 when unknown/absent)
 */
export function assertDatabaseIntact(
  db: Database.Database,
  filePath: string,
  existedBefore: boolean,
  sizeBytes: number,
): DatabaseState {
  const state = inspectDatabase(db);
  const isFreshInstall = !existedBefore || sizeBytes < 256 * 1024;
  if (isFreshInstall) return state;

  if (!state.hasLeads || !state.hasUsers) {
    const message =
      `DATABASE INTEGRITY REFUSAL: ${filePath} existed at ${sizeBytes} bytes but its schema ` +
      `is missing core tables (tables=${state.tableCount}, leads=${state.hasLeads}, users=${state.hasUsers}). ` +
      'Refusing to serve an empty product. Restore from a verified backup before restarting.';
    // eslint-disable-next-line no-console
    console.error(`[FATAL] ${message}`);
    throw new Error(message);
  }
  return state;
}

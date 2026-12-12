import type Database from 'better-sqlite3';

import { ensureBootColumns, REQUIRED_BOOT_COLUMNS } from '../bootColumns';
import type { Migration } from '../migrate';

/**
 * 0006 — boot-required columns.
 *
 * The same declaration and the same implementation as the boot guard
 * (src/db/bootColumns.ts), so a fresh database built from the migrations and
 * an existing database brought up by the boot guard converge on one schema.
 *
 * Why a separate migration: 0001 declares sessions.token_hash and
 * password_reset_tokens.token_hash inside CREATE TABLE, and 0002 adds
 * leads.tenant_id, but neither adds the column to a table that already
 * exists — CREATE TABLE IF NOT EXISTS and the guarded 0002 ALTER both leave a
 * legacy table untouched. A database that predates the migration chain (the
 * live DB has no schema_migrations at all) therefore needs 0006 to add the
 * columns when the runner is used, exactly as the boot guard does when it is
 * not.
 *
 * Additive: ALTER TABLE ... ADD COLUMN only, re-runnable, no-op when present.
 */
export const migration: Migration = {
  version: 6,
  name: 'boot_required_columns',

  up(db: Database.Database): void {
    const outcomes = ensureBootColumns(db, REQUIRED_BOOT_COLUMNS);
    const added = outcomes.filter((row) => row.action === 'added');
    if (added.length > 0) {
      // eslint-disable-next-line no-console
      console.log(`[migration 0006] added: ${added.map((row) => `${row.table}.${row.column}`).join(', ')}`);
    }
  },

  /**
   * Deliberate no-op.
   *
   * Every column 0006 declares is already part of the baseline: 0001 creates
   * sessions / password_reset_tokens with token_hash and 0002 adds
   * leads.tenant_id. On a from-migrations database 0006 adds nothing, so
   * rolling it back must not drop columns that 0001/0002 own (dropping them
   * would leave a later `up` unable to restore them, because those use
   * CREATE TABLE IF NOT EXISTS / a guarded ALTER). On a legacy database where
   * 0006 did add a column, leaving it in place is the safe outcome: the
   * column is required by current code and dropping it would break the boot.
   *
   * The migration runner refuses a migration without down(), so the no-op is
   * explicit rather than absent. No destructive SQL in this migration.
   */
  down(_db: Database.Database): void {
    // Intentionally empty — see the note above.
  },
};
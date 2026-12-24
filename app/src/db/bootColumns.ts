/**
 * bootColumns.ts — L10.1: the boot-time additive schema guard.
 *
 * Current code reads and writes three columns that a database created before
 * them does not have, and that no migration in the chain adds to a table that
 * already exists:
 *
 *   sessions.token_hash                src/services/tokenHash.ts findByRawToken
 *   password_reset_tokens.token_hash   src/services/tokenHash.ts findByRawToken
 *   leads.tenant_id                    src/mcp/tools.ts:213,320
 *                                      src/services/tenantContext.ts:105,113,127
 *
 * plus tenant_id on the other tenant tables current code queries with it
 * (workspace_people, opt_outs, retention_runs, integration_credentials).
 *
 * Migrations run at boot (P1-10) after this guard, so a restart against an
 * old database would
 * otherwise serve queries that fail with "no such column". This module closes
 * that gap at boot, before the routes serve.
 *
 * Additive and re-runnable by construction: for every required pair it reads
 * PRAGMA table_info and runs ALTER TABLE ... ADD COLUMN only when the column
 * is absent. It never drops, renames, rewrites or deletes data, and when every
 * column is already present it is a complete no-op. All additions happen in
 * one transaction, so a failure leaves the schema exactly as it was.
 */

import type Database from 'better-sqlite3';

export interface RequiredColumn {
  readonly table: string;
  readonly column: string;
  /** SQLite column definition appended verbatim when the column is absent. */
  readonly definition: string;
  /** Why current code needs it (file:line). */
  readonly reason: string;
}

export type ColumnAction = 'added' | 'present' | 'skipped-table-absent';

export interface ColumnOutcome {
  readonly table: string;
  readonly column: string;
  readonly action: ColumnAction;
  readonly reason: string;
}

/**
 * The single declaration of "columns current code needs at boot". Migration
 * 0006 carries the same list so a fresh database and an existing database
 * converge on one schema.
 */
export const REQUIRED_BOOT_COLUMNS: readonly RequiredColumn[] = [
  {
    table: 'sessions',
    column: 'token_hash',
    definition: 'token_hash TEXT',
    reason: 'src/services/tokenHash.ts findByRawToken + /api/auth/login insert (L1.5)',
  },
  {
    table: 'password_reset_tokens',
    column: 'token_hash',
    definition: 'token_hash TEXT',
    reason: 'src/services/tokenHash.ts findByRawToken + /api/auth/forgot insert (L1.5)',
  },
  {
    table: 'leads',
    column: 'tenant_id',
    definition: 'tenant_id INTEGER',
    reason: 'src/mcp/tools.ts:213,320 + src/services/tenantContext.ts:105,113,127 (F20)',
  },
  {
    table: 'workspace_people',
    column: 'tenant_id',
    definition: 'tenant_id INTEGER',
    reason: 'src/db/retention.ts:25 + src/db/retentionRunner.ts:193,202,254,256',
  },
  {
    table: 'opt_outs',
    column: 'tenant_id',
    definition: 'tenant_id INTEGER',
    reason: 'src/services/optOuts.ts:71,83',
  },
  {
    table: 'retention_runs',
    column: 'tenant_id',
    definition: 'tenant_id INTEGER',
    reason: 'declared by 0002; guarded so an older table cannot be queried without it',
  },
  {
    table: 'users',
    column: 'email_verified_at',
    definition: 'email_verified_at TEXT',
    reason: 'P1-07 registration verification gate in server.ts',
  },
  {
    table: 'integration_credentials',
    column: 'tenant_id',
    definition: 'tenant_id INTEGER',
    reason: 'src/services/integrationCredentials.ts:351',
  },
];

function tableExists(db: Database.Database, table: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return row !== undefined;
}

function columnNames(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

/**
 * Add every required column that is missing, in one transaction.
 *
 * - Column absent and table present  -> ALTER TABLE ... ADD COLUMN (additive).
 * - Column present                   -> no-op for that pair.
 * - Table absent                     -> skipped (a migration/boot DDL owns its
 *                                      creation; adding a column to a missing
 *                                      table would fail the boot).
 *
 * Returns one outcome per required pair so the boot log and the evidence report
 * can state exactly what happened. Throws (rolling the transaction back) on an
 * unexpected DDL error: a boot that cannot guarantee the columns must not serve.
 */
export function ensureBootColumns(
  db: Database.Database,
  required: readonly RequiredColumn[] = REQUIRED_BOOT_COLUMNS,
): ColumnOutcome[] {
  const apply = db.transaction((): ColumnOutcome[] => {
    const outcomes: ColumnOutcome[] = [];
    for (const req of required) {
      if (!tableExists(db, req.table)) {
        outcomes.push({
          table: req.table,
          column: req.column,
          action: 'skipped-table-absent',
          reason: req.reason,
        });
        continue;
      }
      if (columnNames(db, req.table).includes(req.column)) {
        outcomes.push({
          table: req.table,
          column: req.column,
          action: 'present',
          reason: req.reason,
        });
        continue;
      }
      db.exec(`ALTER TABLE "${req.table}" ADD COLUMN ${req.definition}`);
      outcomes.push({
        table: req.table,
        column: req.column,
        action: 'added',
        reason: req.reason,
      });
    }
    return outcomes;
  });
  return apply();
}
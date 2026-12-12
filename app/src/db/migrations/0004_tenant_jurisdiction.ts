import Database from 'better-sqlite3';

import type { Migration } from '../migrate';

/**
 * L2.5 — migration 4: the tenant's jurisdiction setting.
 *
 * The retention runner must apply the rule pack of the country the tenant is
 * registered under. That country is tenant data, not policy: the pack stays
 * the only policy source (`rulePacks.ts`), and this column only says which
 * pack to ask for.
 *
 * Deliberately NULL by default and no default country. A tenant with no
 * jurisdiction, or one whose code has no shipped pack, must make the runner
 * refuse the whole run (see retentionRunner.ts) — never fall back to SA.
 */

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

function addColumnIfMissing(db: Database.Database, table: string, columnDef: string): void {
  const name = columnDef.split(' ')[0];
  if (!columnNames(db, table).includes(name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  }
}

export const migration: Migration = {
  version: 4,
  name: 'tenant_jurisdiction_setting',

  up(db: Database.Database): void {
    addColumnIfMissing(db, 'client_workspaces', 'jurisdiction TEXT');
  },

  down(db: Database.Database): void {
    if (columnNames(db, 'client_workspaces').includes('jurisdiction')) {
      db.exec('ALTER TABLE client_workspaces DROP COLUMN jurisdiction');
    }
  },
};
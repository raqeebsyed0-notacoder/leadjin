import Database from 'better-sqlite3';

import type { Migration } from '../migrate';

/**
 * L2.5 — migration 5: the retention audit ledger and the index the runner
 * scans with.
 *
 * One row per run per tenant, written only by an explicit `--apply`. The
 * ledger is what makes the run observable after the fact: which pack version
 * decided, which window was used, how many rows were looked at and how many
 * were acted on. A dry run writes nothing at all, so it cannot leave a ledger
 * row that looks like an action.
 *
 * `dry_run` is part of the schema because the ledger must be able to carry
 * the flag; the CLI never records 1 because a dry run performs no write.
 */

const AUDIT_DDL = `
  CREATE TABLE IF NOT EXISTS retention_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    tenant_id INTEGER NOT NULL REFERENCES client_workspaces(id) ON DELETE CASCADE,
    tenant_slug TEXT NOT NULL,
    jurisdiction TEXT NOT NULL,
    pack_version TEXT NOT NULL,
    retention_days INTEGER NOT NULL,
    rows_considered INTEGER NOT NULL,
    rows_acted_on INTEGER NOT NULL,
    dry_run INTEGER NOT NULL,
    ran_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    UNIQUE (run_id, tenant_id)
  );
  CREATE INDEX IF NOT EXISTS idx_retention_audit_tenant ON retention_audit (tenant_id);
  CREATE INDEX IF NOT EXISTS idx_retention_audit_run ON retention_audit (run_id);
  CREATE INDEX IF NOT EXISTS idx_workspace_people_tenant_created ON workspace_people (tenant_id, created_at);
`;

export const migration: Migration = {
  version: 5,
  name: 'retention_runner_audit_ledger',

  up(db: Database.Database): void {
    db.exec(AUDIT_DDL);
  },

  down(db: Database.Database): void {
    db.exec('DROP INDEX IF EXISTS idx_workspace_people_tenant_created');
    db.exec('DROP TABLE IF EXISTS retention_audit');
  },
};

import Database from 'better-sqlite3';
import { tenantIdForUser } from '../../services/tenantContext.js';

/**
 * L11.1 — a lead must carry its tenant.
 *
 * `leads.tenant_id` was added nullable by 0002. L11.1 fixes every writer so it
 * stamps the authenticated tenant, but rows written before that can still be
 * NULL. This migration makes the column NOT NULL on a rebuilt `leads` table.
 *
 * Safety:
 *  - With LEADJIN_ALLOW_TENANT_BACKFILL !== '1' it refuses to run (throws,
 *    leaving the schema untouched) when any NULL remains. The live database
 *    has no backfill behind this migration: an operator maps each NULL row to
 *    its tenant explicitly and then runs it. It never guesses a tenant.
 *  - With the opt-in (test/scratch only) it backfills each NULL row from its
 *    user's workspace — creating the per-user default workspace when the user
 *    has none — then rebuilds `leads` with tenant_id NOT NULL and recreates
 *    the indexes. A row with no user_id cannot be mapped and aborts the
 *    migration (nothing is rebuilt).
 */

const INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_leads_outreach_status ON leads(user_id, outreach_status);
  CREATE INDEX IF NOT EXISTS idx_leads_intelligence ON leads(lead_id, confidence_score, vision_alignment_score);
  CREATE INDEX IF NOT EXISTS idx_leads_user ON leads(user_id);
  CREATE INDEX IF NOT EXISTS idx_leads_user_status ON leads(user_id, status);
  CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_leads_tenant ON leads (tenant_id);
`;

type Column = { name: string; type: string; notnull: number; pk: number; dflt_value: string | null };

function tableColumns(db: Database.Database): Column[] {
  return db.prepare('PRAGMA table_info(leads)').all() as Column[];
}

function rebuild(db: Database.Database, notNull: boolean): void {
  const cols = tableColumns(db);
  const pkCols = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  const defs = cols
    .map((c) => `"${c.name}" ${c.type}${c.name === 'tenant_id' && notNull ? ' NOT NULL' : ''}${c.dflt_value != null ? ` DEFAULT ${c.dflt_value}` : ''}`)
    .join(', ');
  const pk = pkCols.length ? `, PRIMARY KEY (${pkCols.map((c) => `"${c}"`).join(', ')})` : '';
  db.exec(`CREATE TABLE leads__l111_new (${defs}${pk})`);
  const list = cols.map((c) => `"${c.name}"`).join(', ');
  db.prepare(`INSERT INTO leads__l111_new (${list}) SELECT ${list} FROM leads`).run();
  db.exec('DROP TABLE leads');
  db.exec('ALTER TABLE leads__l111_new RENAME TO leads');
  db.exec(INDEX_SQL);
}

export const migration = {
  version: 7,
  name: 'leads_tenant_not_null',

  up(db: Database.Database): void {
    const nulls = db.prepare('SELECT lead_id, user_id FROM leads WHERE tenant_id IS NULL').all() as Array<{
      lead_id: string;
      user_id: number | null;
    }>;

    if (nulls.length > 0) {
      if (process.env.LEADJIN_ALLOW_TENANT_BACKFILL !== '1') {
        throw new Error(
          `leads.tenant_id has ${nulls.length} NULL row(s). Refusing to add NOT NULL: ` +
            'set LEADJIN_ALLOW_TENANT_BACKFILL=1 only on a test/scratch database. ' +
            'The live database needs an explicit tenant mapping per row (L11.1 report).',
        );
      }
      for (const row of nulls) {
        if (row.user_id === null) {
          throw new Error(`lead ${row.lead_id} has no user_id; cannot derive a tenant. Aborting before any rebuild.`);
        }
        db.prepare('UPDATE leads SET tenant_id = ? WHERE lead_id = ?').run(tenantIdForUser(db, row.user_id), row.lead_id);
      }
      const remaining = (db.prepare('SELECT COUNT(*) AS c FROM leads WHERE tenant_id IS NULL').get() as { c: number }).c;
      if (remaining > 0) throw new Error(`${remaining} lead(s) still have no tenant after backfill; aborting before any rebuild.`);
    }

    const notNull = tableColumns(db).find((c) => c.name === 'tenant_id')?.notnull === 1;
    if (!notNull) rebuild(db, true);
  },

  down(db: Database.Database): void {
    const notNull = tableColumns(db).find((c) => c.name === 'tenant_id')?.notnull === 1;
    if (notNull) rebuild(db, false);
  },
};

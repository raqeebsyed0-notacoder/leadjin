/**
 * Clock and small helpers shared by the retention runner.
 *
 * The L1.10 job lived here; L2.5 replaced its deletion logic with the
 * pack-driven runner in retentionRunner.ts. This module keeps the injected
 * clock (so tests can expire rows without waiting and an operator can operate
 * against a known time) and the read-only people count.
 */

import type Database from 'better-sqlite3';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

/** People rows still present for a tenant (for audits/tests; not a policy). */
export function countActivePeople(db: Database.Database, tenantId: number): number {
  return Number(
    (
      db
        .prepare('SELECT COUNT(*) AS c FROM workspace_people WHERE tenant_id = ?')
        .get(tenantId) as { c: number }
    ).c,
  );
}
/**
 * P1-15 zero-retention core (spec + audit hook, not a purge of user data).
 * LeadJin saves no discovered business/personal data outside the subscribing
 * user's space; only subscription data is LeadJin's. CRM/ERP/email/lead rows
 * belong to the user space (tenant+user scoped, user controller, LeadJin
 * processor). The single outside-user-space exception is a suppression
 * hash+date (legal confirmation pending). Pooled caches/datasets of
 * discovered people/companies are violations wherever they still exist;
 * this audit names them with counts so a purge is a measured, approved act,
 * never a silent delete of customer data.
 */
export const ZERO_RETENTION = {
  allowedOutsideUserSpace: ['subscription_data', 'suppression_hash'],
  pooledDiscoveredTables: ['enrichment_cache', 'domain_patterns', 'company_dataset', 'companies', 'discovered_companies', 'person_cache', 'company_cache'],
  userSpaceTables: ['leads', 'workspace_people', 'email_queue'],
} as const;

export interface ZeroRetentionViolation { table: string; rows: number; reason: string }
export interface ZeroRetentionAudit { ok: boolean; violations: ZeroRetentionViolation[]; checkedTables: string[] }

function tableExists(db: Database.Database, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}
function count(db: Database.Database, sql: string): number {
  return Number((db.prepare(sql).get() as { c: number }).c);
}

export function auditZeroRetention(db: Database.Database): ZeroRetentionAudit {
  const violations: ZeroRetentionViolation[] = [];
  const checkedTables: string[] = [];
  for (const table of ZERO_RETENTION.pooledDiscoveredTables) {
    if (!tableExists(db, table)) continue;
    checkedTables.push(table);
    const rows = count(db, `SELECT COUNT(*) AS c FROM "${table}"`);
    if (rows > 0) violations.push({ table, rows, reason: 'pooled discovered data outside user space' });
  }
  for (const table of ZERO_RETENTION.userSpaceTables) {
    if (!tableExists(db, table)) continue;
    const cols = (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('tenant_id')) continue;
    checkedTables.push(table);
    const rows = count(db, `SELECT COUNT(*) AS c FROM "${table}" WHERE tenant_id IS NULL`);
    if (rows > 0) violations.push({ table, rows, reason: 'discovered/user data with no tenant (outside any user space)' });
  }
  return { ok: violations.length === 0, violations, checkedTables };
}

/**
 * P1-17 cleanup guard: expired auth artefacts only. Dry-run by default;
 * apply deletes expired reset/verification/session/OAuth-state rows and
 * nothing else. Duplicate/template/seed/workspace-backfill counts are
 * reported, never auto-deleted or tenant-guessed.
 */
export interface CleanupReport {
  dryRun: boolean;
  expiredResetTokens: number; expiredSessions: number;
  expiredVerificationTokens: number; expiredGoogleStates: number;
  removedResetTokens: number; removedSessions: number;
  nullTenantLeads: number; duplicateLeadIdsAcrossTenants: number;
  zeroRetention: ZeroRetentionAudit;
}
export function cleanupExpiredAuthData(db: Database.Database, opts: { apply?: boolean } = {}): CleanupReport {
  const dryRun = opts.apply !== true;
  const expired = (table: string) => tableExists(db, table)
    ? count(db, `SELECT COUNT(*) AS c FROM "${table}" WHERE expires_at <= datetime('now')`) : 0;
  const report: CleanupReport = {
    dryRun,
    expiredResetTokens: expired('password_reset_tokens'),
    expiredSessions: expired('sessions'),
    expiredVerificationTokens: expired('email_verification_tokens'),
    expiredGoogleStates: expired('google_oauth_states'),
    removedResetTokens: 0, removedSessions: 0,
    nullTenantLeads: tableExists(db, 'leads') ? count(db, 'SELECT COUNT(*) AS c FROM leads WHERE tenant_id IS NULL') : 0,
    duplicateLeadIdsAcrossTenants: tableExists(db, 'leads')
      ? count(db, 'SELECT COUNT(*) AS c FROM (SELECT lead_id FROM leads GROUP BY lead_id HAVING COUNT(DISTINCT tenant_id) > 1)') : 0,
    zeroRetention: auditZeroRetention(db),
  };
  if (!dryRun) {
    db.transaction(() => {
      for (const table of ['password_reset_tokens', 'sessions', 'email_verification_tokens', 'google_oauth_states']) {
        if (!tableExists(db, table)) continue;
        const info = db.prepare(`DELETE FROM "${table}" WHERE expires_at <= datetime('now')`).run();
        if (table === 'password_reset_tokens') report.removedResetTokens = info.changes;
        if (table === 'sessions') report.removedSessions = info.changes;
      }
    })();
  }
  return report;
}

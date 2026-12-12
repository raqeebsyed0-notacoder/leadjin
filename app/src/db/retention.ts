/**
 * L1.10 — retention job (D7, T24).
 *
 * Deletes people rows whose retention expiry has passed, per tenant, using the
 * tenant's own retention_days setting from client_workspaces. Opt-outs are not
 * people rows and are never touched by this job: deleting the person must not
 * revive the right to contact them.
 *
 * The clock is injected so tests can expire rows without waiting, and so a
 * deployment can be operated against a known time. Nothing here reads the
 * live database by default: the caller passes the handle.
 */

import type Database from 'better-sqlite3';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

export interface RetentionRunResult {
  runId: number;
  tenantId: number;
  retentionDays: number;
  deletedPeople: number;
  startedAt: string;
  finishedAt: string;
}

interface TenantRetention {
  id: number;
  retention_days: number;
}

/**
 * Run one retention pass over every tenant. Returns one result per tenant,
 * including tenants with nothing to delete (so a run is auditable).
 *
 * Idempotent: a second pass in the same state deletes nothing.
 */
export function runRetention(
  db: Database.Database,
  clock: Clock = systemClock,
): RetentionRunResult[] {
  const now = clock.now();
  const startedAt = now.toISOString();
  const tenants = db
    .prepare('SELECT id, retention_days FROM client_workspaces ORDER BY id')
    .all() as TenantRetention[];

  const startRun = db.prepare(
    `INSERT INTO retention_runs (tenant_id, started_at, status) VALUES (?, ?, 'running')`,
  );
  const finishRun = db.prepare(
    `UPDATE retention_runs
        SET finished_at = ?, deleted_people = ?, status = 'complete'
      WHERE id = ?`,
  );
  const deleteExpired = db.prepare(
    `DELETE FROM workspace_people
      WHERE tenant_id = ? AND retention_expires_at < ?`,
  );

  const results: RetentionRunResult[] = [];
  for (const tenant of tenants) {
    startRun.run(tenant.id, startedAt);
    const runId = Number(
      (db.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id,
    );
    const info = deleteExpired.run(tenant.id, now.toISOString());
    const finishedAt = clock.now().toISOString();
    finishRun.run(finishedAt, info.changes, runId);
    results.push({
      runId,
      tenantId: tenant.id,
      retentionDays: Number(tenant.retention_days),
      deletedPeople: info.changes,
      startedAt,
      finishedAt,
    });
  }
  return results;
}

/** People rows still inside their retention window, per tenant (for audits/tests). */
export function countActivePeople(db: Database.Database, tenantId: number): number {
  return Number(
    (
      db
        .prepare('SELECT COUNT(*) AS c FROM workspace_people WHERE tenant_id = ?')
        .get(tenantId) as { c: number }
    ).c,
  );
}
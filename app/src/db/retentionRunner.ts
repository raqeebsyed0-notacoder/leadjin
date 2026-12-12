/**
 * L2.5 — retention runner driven by each tenant's country rule pack.
 *
 * The gap this closes: the L1.10 job deleted rows on `client_workspaces.retention_days`,
 * a per-tenant setting that no longer decides anything. A tenant in SA could
 * lose data after 90 days while its pack allows 365, and a tenant in AE could
 * keep it past 180. This runner resolves the pack through the same resolver
 * the send gate uses (`resolveSubjectJurisdiction`) and cuts at
 * `now - pack.retentionDays`, so the window the pack declares is the window
 * that is enforced.
 *
 * Fail closed, three ways:
 *   1. a tenant with no jurisdiction (NULL/blank) is refused — the runner never
 *      falls through to the process default, which would silently mean SA;
 *   2. a jurisdiction with no shipped pack is refused and named;
 *   3. if any tenant is refused, the whole run refuses before a single row is
 *      deleted and before any audit row is written.
 *
 * Dry run is the default and performs no write at all — not even an audit row.
 * An explicit `apply: true` deletes due rows and writes exactly one audit row
 * per tenant, all in one transaction.
 *
 * The pack is the only policy source. `client_workspaces.retention_days` is
 * legacy and is not read here; rows are aged from `created_at` against the
 * pack window, not against the legacy per-row expiry hint.
 */

import { randomUUID } from 'node:crypto';

import type Database from 'better-sqlite3';

import {
  resolveSubjectJurisdiction,
  type ResolvedSubjectJurisdiction,
} from '../services/jurisdiction.js';
import type { RulePack } from '../services/rulePacks.js';
import type { Clock } from './retention';

export interface RetentionTenant {
  id: number;
  slug: string;
  name: string;
  jurisdiction: string | null;
}

export interface RetentionTenantResult {
  runId: string;
  tenantId: number;
  tenantSlug: string;
  jurisdiction: string;
  packVersion: string;
  retentionDays: number;
  rowsConsidered: number;
  rowsActedOn: number;
  dryRun: boolean;
  auditId: number | null;
  ranAt: string;
  finishedAt: string;
}

export interface RetentionRefusal {
  tenantId: number;
  tenantSlug: string;
  tenantName: string;
  jurisdiction: string | null;
  reason: string;
}

export class RetentionRefusalError extends Error {
  readonly code = 'retention_refused' as const;
  readonly refusals: RetentionRefusal[];

  constructor(refusals: RetentionRefusal[]) {
    const named = refusals
      .map((refusal) => {
        const jurisdiction = refusal.jurisdiction === null ? '<unset>' : refusal.jurisdiction;
        return `tenant ${refusal.tenantSlug} (id ${refusal.tenantId}, jurisdiction ${jurisdiction})`;
      })
      .join('; ');
    super(
      `retention refused: no rule pack for ${named}; no row was deleted and no audit row was written`,
    );
    this.name = 'RetentionRefusalError';
    this.refusals = refusals;
  }
}

export class RetentionSchemaError extends Error {
  readonly code = 'retention_schema_not_ready' as const;

  constructor(message: string) {
    super(message);
    this.name = 'RetentionSchemaError';
  }
}

export interface RunRetentionOptions {
  /** Required to act. False (the default) is a dry run that performs no write. */
  apply: boolean;
}

interface ResolvedTenant {
  tenant: RetentionTenant;
  pack: RulePack;
}

interface PlannedTenant extends ResolvedTenant {
  cutoff: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function cutoffFor(now: Date, retentionDays: number): string {
  return new Date(now.getTime() - retentionDays * DAY_MS).toISOString();
}

function assertSchemaReady(db: Database.Database): void {
  const workspaceColumns = db.prepare('PRAGMA table_info(client_workspaces)').all() as Array<{
    name: string;
  }>;
  if (!workspaceColumns.some((column) => column.name === 'jurisdiction')) {
    throw new RetentionSchemaError(
      'client_workspaces.jurisdiction is missing; run `npm run db:migrate` before the retention runner. ' +
        'The runner will not guess a jurisdiction for any tenant.',
    );
  }
  const auditTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'retention_audit'")
    .get();
  if (!auditTable) {
    throw new RetentionSchemaError(
      'retention_audit is missing; run `npm run db:migrate` before the retention runner.',
    );
  }
}

function loadTenants(db: Database.Database): RetentionTenant[] {
  return db
    .prepare('SELECT id, slug, name, jurisdiction FROM client_workspaces ORDER BY id')
    .all() as RetentionTenant[];
}

/**
 * Resolve every tenant's pack before touching data. A single tenant without a
 * pack refuses the entire run: partial deletion would leave some tenants on a
 * new policy and others on the old one, which is exactly the silent drift this
 * lane removes.
 */
function resolvePacks(tenants: RetentionTenant[]): ResolvedTenant[] {
  const resolved: ResolvedTenant[] = [];
  const refusals: RetentionRefusal[] = [];

  for (const tenant of tenants) {
    const raw = tenant.jurisdiction;
    const code = typeof raw === 'string' ? raw.trim() : '';
    if (code === '') {
      refusals.push({
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        tenantName: tenant.name,
        jurisdiction: raw,
        reason: 'tenant jurisdiction is not set; no pack can be resolved and the runner will not default to a country',
      });
      continue;
    }
    try {
      // Same resolver the send gate uses. tenantJurisdiction is the tenant's
      // own setting; the prospect/default branches are not used here, so a
      // missing tenant setting can never fall back to SA or the process env.
      const resolution: ResolvedSubjectJurisdiction = resolveSubjectJurisdiction({
        tenantJurisdiction: code,
        prospectCountry: null,
        env: {},
      });
      resolved.push({ tenant, pack: resolution.pack });
    } catch (error) {
      refusals.push({
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        tenantName: tenant.name,
        jurisdiction: raw,
        reason: (error as Error).message,
      });
    }
  }

  if (refusals.length > 0) throw new RetentionRefusalError(refusals);
  return resolved;
}

function countRows(db: Database.Database, tenantId: number): number {
  return Number(
    (db.prepare('SELECT COUNT(*) AS c FROM workspace_people WHERE tenant_id = ?').get(tenantId) as { c: number }).c,
  );
}

function countDue(db: Database.Database, tenantId: number, cutoff: string): number {
  return Number(
    (
      db
        .prepare(
          'SELECT COUNT(*) AS c FROM workspace_people WHERE tenant_id = ? AND julianday(created_at) < julianday(?)',
        )
        .get(tenantId, cutoff) as { c: number }
    ).c,
  );
}

/**
 * Run one retention pass. With `apply: false` this is a dry run: it reads the
 * tenants, resolves their packs and reports what would happen, and writes
 * nothing — no row, no audit row, no schema change.
 *
 * With `apply: true` every deletion and its audit row commit in one
 * transaction, so a run is all-or-nothing per invocation.
 */
export function runRetentionFromPacks(
  db: Database.Database,
  clock: Clock,
  options: RunRetentionOptions,
): RetentionTenantResult[] {
  assertSchemaReady(db);
  const tenants = loadTenants(db);
  const planned = resolvePacks(tenants);
  const ranAt = clock.now().toISOString();
  const runId = randomUUID();

  const withCutoffs: PlannedTenant[] = planned.map((entry) => ({
    ...entry,
    cutoff: cutoffFor(clock.now(), entry.pack.retentionDays),
  }));

  if (!options.apply) {
    return withCutoffs.map(({ tenant, pack, cutoff }) => {
      const finishedAt = clock.now().toISOString();
      return {
        runId,
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        jurisdiction: pack.country,
        packVersion: pack.version,
        retentionDays: pack.retentionDays,
        rowsConsidered: countRows(db, tenant.id),
        rowsActedOn: countDue(db, tenant.id, cutoff),
        dryRun: true,
        auditId: null,
        ranAt,
        finishedAt,
      };
    });
  }

  const deleteDue = db.prepare(
    'DELETE FROM workspace_people WHERE tenant_id = ? AND julianday(created_at) < julianday(?)',
  );
  const countAll = db.prepare('SELECT COUNT(*) AS c FROM workspace_people WHERE tenant_id = ?');
  const insertAudit = db.prepare(
    `INSERT INTO retention_audit
      (run_id, tenant_id, tenant_slug, jurisdiction, pack_version, retention_days,
       rows_considered, rows_acted_on, dry_run, ran_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  );

  const execute = db.transaction((): RetentionTenantResult[] =>
    withCutoffs.map(({ tenant, pack, cutoff }) => {
      const considered = countRows(db, tenant.id);
      const info = deleteDue.run(tenant.id, cutoff);
      const finishedAt = clock.now().toISOString();
      const auditId = Number(
        (
          insertAudit.run(
            runId,
            tenant.id,
            tenant.slug,
            pack.country,
            pack.version,
            pack.retentionDays,
            considered,
            info.changes,
            ranAt,
            finishedAt,
          ) as { lastInsertRowid: number | bigint }
        ).lastInsertRowid,
      );
      return {
        runId,
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        jurisdiction: pack.country,
        packVersion: pack.version,
        retentionDays: pack.retentionDays,
        rowsConsidered: considered,
        rowsActedOn: info.changes,
        dryRun: false,
        auditId,
        ranAt,
        finishedAt,
      };
    }),
  );

  return execute();
}
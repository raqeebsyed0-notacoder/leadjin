/**
 * L1.10 — workspace-scoped people records (D7 / LJ-049).
 *
 * A person row belongs to exactly one tenant (tenant_id -> client_workspaces)
 * and carries the region derived from the prospect's country, plus the moment
 * its retention expires. The expiry is computed from the tenant's own
 * retention_days at insert time, so a tenant that shortens its setting gets
 * shorter-lived rows on the next insert and the retention job cleans up
 * everything already past its own expiry.
 */

import type Database from 'better-sqlite3';

import type { Clock } from '../db/retention';

/** Country code -> region. Unlisted countries fail closed to UNSPECIFIED. */
export const REGION_BY_COUNTRY: Readonly<Record<string, string>> = {
  // GCC
  SA: 'GCC',
  AE: 'GCC',
  QA: 'GCC',
  KW: 'GCC',
  BH: 'GCC',
  OM: 'GCC',
  // MENA (non-GCC Arab)
  EG: 'MENA',
  LY: 'MENA',
  DZ: 'MENA',
  TN: 'MENA',
  MA: 'MENA',
  // NAM
  US: 'NAM',
  CA: 'NAM',
  MX: 'NAM',
  // EMEA
  GB: 'EMEA',
  IE: 'EMEA',
  DE: 'EMEA',
  FR: 'EMEA',
  NL: 'EMEA',
  IT: 'EMEA',
  ES: 'EMEA',
};

export function regionForCountry(country: string): string {
  const code = String(country ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return 'UNSPECIFIED';
  return REGION_BY_COUNTRY[code] ?? 'UNSPECIFIED';
}

export interface NewPerson {
  name: string;
  title?: string | null;
  company?: string | null;
  domain?: string | null;
  email?: string | null;
  phone?: string | null;
  city?: string | null;
  /** ISO 3166-1 alpha-2, e.g. 'SA'. Required: region is derived from it. */
  country: string;
  source?: string | null;
}

export interface WorkspacePerson {
  id: number;
  tenant_id: number;
  name: string;
  region: string;
  country: string;
  retention_expires_at: string;
}

interface TenantRetention {
  retention_days: number;
}

function tenantRetentionDays(db: Database.Database, tenantId: number): number {
  const row = db
    .prepare('SELECT retention_days FROM client_workspaces WHERE id = ?')
    .get(tenantId) as TenantRetention | undefined;
  if (!row) throw new Error(`tenant_not_found:${tenantId}`);
  const days = Number(row.retention_days);
  if (!Number.isFinite(days) || days <= 0) throw new Error(`invalid_retention_days:${tenantId}`);
  return days;
}

export function addWorkspacePerson(
  db: Database.Database,
  tenantId: number,
  input: NewPerson,
  clock: Clock,
): WorkspacePerson {
  const country = String(input.country ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new Error('country must be an ISO-3166 alpha-2 code');
  const region = regionForCountry(country);
  const retentionDays = tenantRetentionDays(db, tenantId);
  const now = clock.now();
  const expiresAt = new Date(now.getTime() + retentionDays * 24 * 60 * 60 * 1000).toISOString();

  const info = db
    .prepare(
      `INSERT INTO workspace_people
        (tenant_id, name, title, company, domain, email, phone, city, region, country, source,
         retention_expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      tenantId,
      input.name,
      input.title ?? null,
      input.company ?? null,
      input.domain ?? null,
      input.email ?? null,
      input.phone ?? null,
      input.city ?? null,
      region,
      country,
      input.source ?? null,
      expiresAt,
    );

  return db
    .prepare(
      `SELECT id, tenant_id, name, region, country, retention_expires_at
         FROM workspace_people WHERE id = ?`,
    )
    .get(Number(info.lastInsertRowid)) as WorkspacePerson;
}

export function listWorkspacePeople(
  db: Database.Database,
  tenantId: number,
): Array<{ id: number; name: string; region: string; country: string }> {
  return db
    .prepare(
      `SELECT id, name, region, country FROM workspace_people
        WHERE tenant_id = ? ORDER BY id`,
    )
    .all(tenantId) as Array<{ id: number; name: string; region: string; country: string }>;
}
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { rollbackLastMigration, runMigrations, getAppliedVersions } from '../src/db/migrate';
import { MIGRATIONS } from '../src/db/migrations';
import { runRetentionFromPacks } from '../src/db/retentionRunner';
import type { Clock } from '../src/db/retention';
import {
  addWorkspacePerson,
  listWorkspacePeople,
  regionForCountry,
} from '../src/services/workspacePeople';
import {
  assertContactable,
  hashEmail,
  isOptedOut,
  optOut,
} from '../src/services/optOuts';

const KEY = 'l1-10-test-opt-out_key-0123456789';
const OPT_OUT_KEY = 'l1-10-test-key-0123456789';

/**
 * Every version the registry can apply, derived instead of hardcoded: adding a
 * migration (say 0003 from another lane) must not rewrite these expectations.
 */
const ALL = MIGRATIONS.map((migration) => migration.version);

class TestClock implements Clock {
  private current: Date;

  constructor(iso: string) {
    this.current = new Date(iso);
  }

  now(): Date {
    return new Date(this.current);
  }

  advanceDays(days: number): void {
    this.current = new Date(this.current.getTime() + days * 24 * 60 * 60 * 1000);
  }
}

const dirs: string[] = [];

function openDb(): Database.Database {
  // Throwaway database under /tmp, removed when the test ends. Never the live
  // runtime DB and never a port: this lane is schema-only.
  const dir = mkdtempSync(join(tmpdir(), 'leadjin-l1-10-'));
  dirs.push(dir);
  return new Database(join(dir, 'pdpl.db'));
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function migrateUp(db: Database.Database): void {
  const result = runMigrations(db, MIGRATIONS);
  expect(result.pending).toBe(0);
  expect(getAppliedVersions(db)).toEqual(ALL);
}

function createTenant(
  db: Database.Database,
  slug: string,
  jurisdiction: string,
  retentionDays = 90,
): number {
  const info = db
    .prepare(
      `INSERT INTO client_workspaces (slug, name, user_id, retention_days, jurisdiction) VALUES (?, ?, 1, ?, ?)`,
    )
    .run(slug, `Tenant ${slug}`, retentionDays, jurisdiction);
  return Number(info.lastInsertRowid);
}

function tableNames(db: Database.Database): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

/**
 * Index of the first migration that creates `table`, found by applying the
 * registry in order to a throwaway in-memory database. The PDPL round trip
 * targets the PDPL migration, not "the last one": a later lane's migration
 * does not own the PDPL objects and must not become the rollback target.
 */
function indexOfMigrationCreating(table: string): number {
  const probe = new Database(':memory:');
  try {
    for (let index = 0; index < MIGRATIONS.length; index += 1) {
      runMigrations(probe, MIGRATIONS.slice(0, index + 1));
      const created = probe
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table);
      if (created) return index;
    }
  } finally {
    probe.close();
  }
  throw new Error(`no migration creates ${table}`);
}

describe('L1.10 PDPL data model — migration up / down / up', () => {
  it('applies every migration, rolls the PDPL objects back, and re-applies them', () => {
    const db = openDb();
    migrateUp(db);

    expect(tableNames(db)).toEqual(
      expect.arrayContaining(['workspace_people', 'opt_outs', 'retention_runs', 'client_workspaces']),
    );
    expect(columnNames(db, 'client_workspaces')).toContain('retention_days');
    expect(columnNames(db, 'workspace_people')).toEqual(
      expect.arrayContaining(['tenant_id', 'region', 'country', 'retention_expires_at']),
    );
    expect(columnNames(db, 'opt_outs')).toEqual(
      expect.arrayContaining(['tenant_id', 'email_hash']),
    );

    // The PDPL migration, located by what it creates rather than by its
    // version or by assuming it is the last entry: a later lane's migration
    // does not own the PDPL objects and must not become the rollback target.
    const pdplIndex = indexOfMigrationCreating('workspace_people');
    const pdplTailVersions = MIGRATIONS.slice(pdplIndex).map((migration) => migration.version);
    const rolledBackVersions = [...pdplTailVersions].reverse();
    const beforePdplVersions = MIGRATIONS.slice(0, pdplIndex).map(
      (migration) => migration.version,
    );

    // Roll back the PDPL migration and anything added after it, newest first,
    // so the PDPL objects are the ones removed below.
    const rolled: number[] = [];
    for (let index = MIGRATIONS.length - 1; index >= pdplIndex; index -= 1) {
      rolled.push(
        ...rollbackLastMigration(db, MIGRATIONS).rolledBack.map((migration) => migration.version),
      );
    }
    expect(rolled).toEqual(rolledBackVersions);
    expect(getAppliedVersions(db)).toEqual(beforePdplVersions);
    expect(tableNames(db)).not.toContain('workspace_people');
    expect(tableNames(db)).not.toContain('opt_outs');
    expect(tableNames(db)).not.toContain('retention_runs');
    expect(columnNames(db, 'client_workspaces')).not.toContain('retention_days');

    const again = runMigrations(db, MIGRATIONS);
    expect(again.applied.map((migration) => migration.version)).toEqual(pdplTailVersions);
    expect(getAppliedVersions(db)).toEqual(ALL);
    expect(tableNames(db)).toContain('workspace_people');
    expect(tableNames(db)).toContain('opt_outs');
    expect(columnNames(db, 'client_workspaces')).toContain('retention_days');
  });
});

describe('L1.10 PDPL data model — two-tenant isolation', () => {
  it('keeps people and opt-outs of two tenants apart, even for the same address', () => {
    const db = openDb();
    migrateUp(db);
    const alpha = createTenant(db, 'alpha', 'SA', 30);
    const beta = createTenant(db, 'beta', 'SA', 30);
    const clock = new TestClock('2026-01-01T00:00:00.000Z');

    addWorkspacePerson(db, alpha, { name: 'Alex Person', email: 'alex@example.test', country: 'SA' }, clock);
    addWorkspacePerson(db, beta, { name: 'Alex Person', email: 'alex@example.test', country: 'SA' }, clock);

    expect(listWorkspacePeople(db, alpha)).toHaveLength(1);
    expect(listWorkspacePeople(db, beta)).toHaveLength(1);
    expect(db.prepare('SELECT COUNT(*) AS c FROM workspace_people').get()).toEqual({ c: 2 });

    // The same address opted out in each tenant: each tenant sees only its own block.
    optOut(db, alpha, 'alex@example.test', OPT_OUT_KEY);
    optOut(db, beta, 'other@example.test', OPT_OUT_KEY);

    expect(isOptedOut(db, alpha, 'alex@example.test', OPT_OUT_KEY)).toBe(true);
    expect(isOptedOut(db, beta, 'alex@example.test', OPT_OUT_KEY)).toBe(false);
    expect(isOptedOut(db, beta, 'other@example.test', OPT_OUT_KEY)).toBe(true);
    expect(isOptedOut(db, alpha, 'other@example.test', OPT_OUT_KEY)).toBe(false);

    // Normalization is case-insensitive and the stored value is a hash, not the address.
    expect(hashEmail('ALEX@Example.test ', OPT_OUT_KEY)).toBe(hashEmail('alex@example.test', OPT_OUT_KEY));
    const stored = db.prepare('SELECT email_hash FROM opt_outs WHERE tenant_id = ?').get(alpha) as {
      email_hash: string;
    };
    expect(stored.email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.email_hash).not.toContain('alex');
  });
});

function addPersonAt(
  db: Database.Database,
  tenantId: number,
  input: { name: string; email?: string | null; country: string },
  clock: Clock,
): void {
  const country = input.country.trim().toUpperCase();
  const created = clock.now().toISOString();
  db.prepare(
    `INSERT INTO workspace_people
      (tenant_id, name, email, region, country, source, created_at, updated_at, retention_expires_at)
     VALUES (?, ?, ?, ?, ?, 'test', ?, ?, ?)`,
  ).run(
    tenantId,
    input.name,
    input.email ?? null,
    regionForCountry(country),
    country,
    created,
    created,
    new Date(Date.parse(created) + 90 * 86400000).toISOString(),
  );
}

describe('L2.5 retention under a test clock — the pack decides, not the tenant setting', () => {
  it('deletes by the pack window per country and is idempotent', () => {
    const db = openDb();
    migrateUp(db);
    // Both tenants carry the same legacy setting (90d) on purpose: only the
    // pack window (SA 365, AE 180) may decide what is deleted.
    const sa = createTenant(db, 'sa', 'SA', 90);
    const ae = createTenant(db, 'ae', 'AE', 90);
    const clock = new TestClock('2026-03-01T00:00:00.000Z');

    // inserted with the clock, so created_at is the injected time
    addPersonAt(db, sa, { name: 'SA Person', country: 'SA' }, clock);
    addPersonAt(db, ae, { name: 'AE Person', country: 'AE' }, clock);

    // 29 days in: inside both packs.
    clock.advanceDays(29);
    expect(runRetentionFromPacks(db, clock, { apply: true }).every((run) => run.rowsActedOn === 0)).toBe(true);

    // 190 days total: AE is past its 180-day pack, SA is still inside 365.
    clock.advanceDays(161);
    const results = runRetentionFromPacks(db, clock, { apply: true });
    expect(results.find((run) => run.tenantId === sa)?.rowsActedOn).toBe(0);
    expect(results.find((run) => run.tenantId === ae)?.rowsActedOn).toBe(1);
    expect(listWorkspacePeople(db, sa)).toHaveLength(1);
    expect(listWorkspacePeople(db, ae)).toHaveLength(0);

    // A second pass at the same clock deletes nothing.
    expect(runRetentionFromPacks(db, clock, { apply: true }).every((run) => run.rowsActedOn === 0)).toBe(true);
  });

  it('never deletes an opt-out when it deletes the person', () => {
    const db = openDb();
    migrateUp(db);
    const tenant = createTenant(db, 'retain', 'AE', 90);
    const clock = new TestClock('2026-05-01T00:00:00.000Z');

    addPersonAt(db, tenant, { name: 'Gone Person', email: 'gone@example.test', country: 'AE' }, clock);
    expect(assertContactable(db, tenant, 'gone@example.test', OPT_OUT_KEY)).toEqual({ ok: true });

    optOut(db, tenant, 'gone@example.test', OPT_OUT_KEY);
    expect(assertContactable(db, tenant, 'gone@example.test', OPT_OUT_KEY)).toEqual({
      ok: false,
      reason: 'opted_out',
    });

    clock.advanceDays(200); // past the AE pack's 180 days
    runRetentionFromPacks(db, clock, { apply: true });

    expect(listWorkspacePeople(db, tenant)).toHaveLength(0);
    expect(db.prepare('SELECT COUNT(*) AS c FROM opt_outs').get()).toEqual({ c: 1 });
    expect(isOptedOut(db, tenant, 'gone@example.test', OPT_OUT_KEY)).toBe(true);
    expect(assertContactable(db, tenant, 'gone@example.test', OPT_OUT_KEY)).toEqual({
      ok: false,
      reason: 'opted_out',
    });
  });
});

describe('L1.10 PDPL schema invariants', () => {
  it('keeps people tenant-scoped and opt-outs hashed, with region per country', () => {
    const db = openDb();
    migrateUp(db);

    // tenant_id is required on every PDPL table: a row without a tenant is refused.
    expect(() =>
      db
        .prepare(
          `INSERT INTO workspace_people (name, region, country, retention_expires_at)
           VALUES ('orphan', 'GCC', 'SA', '2026-01-01T00:00:00.000Z')`,
        )
        .run(),
    ).toThrow();

    expect(() =>
      db.prepare('INSERT INTO opt_outs (email_hash) VALUES (?)').run('a'.repeat(64)),
    ).toThrow();

    // Region is derived from the country, not stored free-form by the caller.
    expect(regionForCountry('sa')).toBe('GCC');
    expect(regionForCountry('SA')).toBe('GCC');
    expect(regionForCountry('EG')).toBe('MENA');
    expect(regionForCountry('US')).toBe('NAM');
    expect(regionForCountry('ZZ')).toBe('UNSPECIFIED');

    // The opt-out list has no address column at all.
    expect(columnNames(db, 'opt_outs')).not.toContain('email');
    expect(columnNames(db, 'workspace_people')).toContain('email');

    // F20's tenant key is present on leads so a lead and its people share it.
    expect(columnNames(db, 'leads')).toContain('tenant_id');
  });

  it('keeps every person table in the migrated schema tenant-scoped', () => {
      // Debt-ledger test: the migrated PDPL schema has no tenant-less person
      // table. jin_stakeholder_cache and person_cache are created at runtime by
      // jinLedger.initJinTables and preCrawler.initPreCrawlTables, not by the
      // migration baseline; the former carries user_id, the latter carries
      // neither and is the LJ-049 removal target (server.ts queries it at
      // 2935/2959/2983/3648/3906), which is outside this lane's scope.
      const db = openDb();
      migrateUp(db);

      const personTables = tableNames(db).filter((table) => {
        const columns = columnNames(db, table);
        return columns.includes('name') && (columns.includes('email') || columns.includes('phone'));
      });
      const unscoped = personTables.filter((table) => {
        const columns = columnNames(db, table);
        return !columns.some((column) =>
          ['tenant_id', 'workspace_id', 'user_id', 'owner_id'].includes(column),
        );
      });

      expect(unscoped).toEqual([]);
      expect(personTables).toEqual(
        expect.arrayContaining(['workspace_people', 'leads']),
      );
    });
});
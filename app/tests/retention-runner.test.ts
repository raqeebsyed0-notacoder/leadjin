import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { getAppliedVersions, runMigrations } from '../src/db/migrate';
import { MIGRATIONS } from '../src/db/migrations';
import {
  RetentionRefusalError,
  runRetentionFromPacks,
} from '../src/db/retentionRunner';
import type { Clock } from '../src/db/retention';

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TSX = join(APP_ROOT, 'node_modules/.bin/tsx');

const dirs: string[] = [];

interface OpenDb {
  db: Database.Database;
  path: string;
}

function openDb(): OpenDb {
  const dir = mkdtempSync(join(tmpdir(), 'leadjin-l2-5-'));
  dirs.push(dir);
  const path = join(dir, 'pdpl.db');
  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  runMigrations(db, MIGRATIONS);
  expect(getAppliedVersions(db)).toEqual(MIGRATIONS.map((migration) => migration.version));
  return { db, path };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class TestClock implements Clock {
  private current: Date;

  constructor(iso: string) {
    this.current = new Date(iso);
  }

  now(): Date {
    return new Date(this.current);
  }
}

const CLOCK = new TestClock('2026-06-01T00:00:00.000Z');
const isoDaysAgo = (days: number): string =>
  new Date(CLOCK.now().getTime() - days * 86400000).toISOString();

function createTenant(
  db: Database.Database,
  slug: string,
  jurisdiction: string | null,
  retentionDays = 90,
): number {
  // retentionDays is the legacy column; the runner must not read it.
  const info = db
    .prepare(
      'INSERT INTO client_workspaces (slug, name, user_id, retention_days, jurisdiction) VALUES (?, ?, 1, ?, ?)',
    )
    .run(slug, `Tenant ${slug}`, retentionDays, jurisdiction);
  return Number(info.lastInsertRowid);
}

function insertPerson(
  db: Database.Database,
  tenantId: number,
  name: string,
  country: string,
  createdAtIso: string,
): void {
  db.prepare(
    `INSERT INTO workspace_people
      (tenant_id, name, region, country, source, created_at, updated_at, retention_expires_at)
     VALUES (?, ?, 'GCC', ?, 'test', ?, ?, ?)`,
  ).run(
    tenantId,
    name,
    country,
    createdAtIso,
    createdAtIso,
    new Date(Date.parse(createdAtIso) + 90 * 86400000).toISOString(),
  );
}

const people = (db: Database.Database, tenantId: number): number =>
  Number(db.prepare('SELECT COUNT(*) AS c FROM workspace_people WHERE tenant_id = ?').get(tenantId)!.c);

const auditRows = (db: Database.Database): Array<Record<string, unknown>> =>
  db.prepare('SELECT * FROM retention_audit ORDER BY id').all() as Array<Record<string, unknown>>;

const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

function tableCounts(db: Database.Database): Record<string, number> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    counts[name] = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get().c);
  }
  return counts;
}



describe('L2.5 retention runner — proofs', () => {
  it('a: deletes a row older than its country pack and keeps one inside it', () => {
    const { db } = openDb();
    const sa = createTenant(db, 'sa', 'SA', 90); // legacy setting 90; SA pack is 365
    const ae = createTenant(db, 'ae', 'AE', 90); // legacy setting 90; AE pack is 180

    insertPerson(db, sa, 'SA old 400', 'SA', isoDaysAgo(400));
    insertPerson(db, sa, 'SA inside 300', 'SA', isoDaysAgo(300));
    insertPerson(db, ae, 'AE old 200', 'AE', isoDaysAgo(200));
    insertPerson(db, ae, 'AE inside 100', 'AE', isoDaysAgo(100));

    const results = runRetentionFromPacks(db, CLOCK, { apply: true });
    const saResult = results.find((result) => result.tenantId === sa)!;
    const aeResult = results.find((result) => result.tenantId === ae)!;

    expect(saResult.retentionDays).toBe(365);
    expect(aeResult.retentionDays).toBe(180);
    expect(saResult.rowsActedOn).toBe(1); // the 400-day row only
    expect(aeResult.rowsActedOn).toBe(1); // the 200-day row only

    const saRemaining = db
      .prepare('SELECT name FROM workspace_people WHERE tenant_id = ? ORDER BY name')
      .all(sa) as Array<{ name: string }>;
    const aeRemaining = db
      .prepare('SELECT name FROM workspace_people WHERE tenant_id = ? ORDER BY name')
      .all(ae) as Array<{ name: string }>;

    expect(saRemaining.map((row) => row.name)).toEqual(['SA inside 300']);
    expect(aeRemaining.map((row) => row.name)).toEqual(['AE inside 100']);
  });

  it('b: two tenants on different countries get different cutoffs from the same clock', () => {
    const { db } = openDb();
    const sa = createTenant(db, 'sa', 'SA');
    const ae = createTenant(db, 'ae', 'AE');

    // Same clock, same age (200 days): inside SA's 365-day window, past AE's 180.
    insertPerson(db, sa, 'SA 200', 'SA', isoDaysAgo(200));
    insertPerson(db, ae, 'AE 200', 'AE', isoDaysAgo(200));

    const results = runRetentionFromPacks(db, CLOCK, { apply: true });
    expect(results.find((result) => result.tenantId === sa)!.retentionDays).toBe(365);
    expect(results.find((result) => result.tenantId === ae)!.retentionDays).toBe(180);
    expect(people(db, sa)).toBe(1);
    expect(people(db, ae)).toBe(0);
  });

  it('c: an unknown-jurisdiction tenant refuses the run and nothing is written', () => {
    const { db, path } = openDb();
    const sa = createTenant(db, 'sa', 'SA');
    const zz = createTenant(db, 'zz', 'ZZ');
    insertPerson(db, sa, 'SA due', 'SA', isoDaysAgo(400));
    insertPerson(db, zz, 'ZZ due', 'ZZ', isoDaysAgo(400));

    const beforeHash = sha256(path);
    const beforeCounts = tableCounts(db);

    let error: unknown;
    try {
      runRetentionFromPacks(db, CLOCK, { apply: true });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(RetentionRefusalError);
    const refusal = error as RetentionRefusalError;
    expect(refusal.refusals.map((item) => item.tenantSlug)).toContain('zz');
    expect(refusal.message).toContain('zz');
    expect(refusal.message).toContain('ZZ');
    expect(people(db, sa)).toBe(1);
    expect(people(db, zz)).toBe(1);
    expect(auditRows(db)).toHaveLength(0);
    expect(sha256(path)).toBe(beforeHash);
    expect(tableCounts(db)).toEqual(beforeCounts);
  });

  it('d: a dry run leaves the database byte-identical and writes no audit row', () => {
    const { db, path } = openDb();
    const sa = createTenant(db, 'sa', 'SA');
    insertPerson(db, sa, 'due', 'SA', isoDaysAgo(400));
    insertPerson(db, sa, 'fresh', 'SA', isoDaysAgo(10));

    const beforeHash = sha256(path);
    const beforeCounts = tableCounts(db);

    const results = runRetentionFromPacks(db, CLOCK, { apply: false });
    expect(results.every((result) => result.dryRun)).toBe(true);
    expect(results.find((result) => result.tenantId === sa)!.rowsActedOn).toBe(1);

    expect(sha256(path)).toBe(beforeHash);
    expect(tableCounts(db)).toEqual(beforeCounts);
    expect(auditRows(db)).toHaveLength(0);

    // Also prove it after closing/reopening: nothing was buffered or journaled.
    db.close();
    expect(sha256(path)).toBe(beforeHash);
    const reopened = new Database(path);
    expect(tableCounts(reopened)).toEqual(beforeCounts);
    expect(auditRows(reopened)).toHaveLength(0);
    reopened.close();
  });

  it('e: apply writes exactly one audit row per tenant and the counts match', () => {
    const { db } = openDb();
    const sa = createTenant(db, 'sa', 'SA');
    const ae = createTenant(db, 'ae', 'AE');

    insertPerson(db, sa, 'SA due', 'SA', isoDaysAgo(400));
    insertPerson(db, sa, 'SA fresh', 'SA', isoDaysAgo(10));
    insertPerson(db, ae, 'AE due', 'AE', isoDaysAgo(200));

    const results = runRetentionFromPacks(db, CLOCK, { apply: true });
    expect(results.every((result) => !result.dryRun)).toBe(true);

    const rows = auditRows(db);
    expect(rows).toHaveLength(2); // exactly one per tenant, no more

    const saRow = rows.find((row) => Number(row.tenant_id) === sa)!;
    const aeRow = rows.find((row) => Number(row.tenant_id) === ae)!;

    expect(saRow.jurisdiction).toBe('SA');
    expect(saRow.pack_version).toBe('sa-1');
    expect(Number(saRow.retention_days)).toBe(365);
    expect(Number(saRow.rows_considered)).toBe(2);
    expect(Number(saRow.rows_acted_on)).toBe(1);
    expect(Number(saRow.dry_run)).toBe(0);
    expect(Number.isNaN(Date.parse(String(saRow.ran_at)))).toBe(false);
    expect(Number.isNaN(Date.parse(String(saRow.finished_at)))).toBe(false);

    expect(aeRow.jurisdiction).toBe('AE');
    expect(aeRow.pack_version).toBe('ae-1');
    expect(Number(aeRow.retention_days)).toBe(180);
    expect(Number(aeRow.rows_considered)).toBe(1);
    expect(Number(aeRow.rows_acted_on)).toBe(1);
    expect(Number(aeRow.dry_run)).toBe(0);

    expect(rows.every((row) => row.run_id === rows[0].run_id)).toBe(true);
    expect(rows.reduce((sum, row) => sum + Number(row.rows_acted_on), 0)).toBe(2);
    expect(people(db, sa)).toBe(1);
    expect(people(db, ae)).toBe(0);

    // A second apply in the same state writes one audit row per tenant again
    // (the ledger is per run, not per row) and deletes nothing.
    const second = runRetentionFromPacks(db, CLOCK, { apply: true });
    expect(second.every((result) => result.rowsActedOn === 0)).toBe(true);
    const afterSecond = auditRows(db);
    expect(afterSecond).toHaveLength(4);
    const byRun = new Map<string, Array<Record<string, unknown>>>();
    for (const row of afterSecond) {
      const runId = String(row.run_id);
      byRun.set(runId, [...(byRun.get(runId) ?? []), row]);
    }
    expect(byRun.size).toBe(2);
    expect(byRun.get(rows[0].run_id as string)).toHaveLength(2);
    expect(byRun.get(second[0].runId)).toHaveLength(2);
    expect(byRun.get(second[0].runId)!.every((row) => Number(row.rows_acted_on) === 0)).toBe(true);
  });
});

describe('L2.5 retention CLI', () => {
  function runCli(args: string[], dbPath: string): ReturnType<typeof spawnSync> {
    return spawnSync(TSX, ['scripts/retention-cli.ts', ...args], {
      cwd: APP_ROOT,
      env: { ...process.env, DATABASE_PATH: dbPath },
      encoding: 'utf8',
    });
  }

  function seedDueRow(): OpenDb {
    const opened = openDb();
    const sa = createTenant(opened.db, 'sa', 'SA');
    insertPerson(opened.db, sa, 'due', 'SA', isoDaysAgo(400));
    return opened;
  }

  it('defaults to a dry run and writes nothing', () => {
    const { db, path } = seedDueRow();
    db.close();

    const beforeHash = sha256(path);
    const beforeCounts = tableCounts(new Database(path));

    const run = runCli([], path);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('dry run');
    expect(run.stdout).toContain('would delete=1');

    expect(sha256(path)).toBe(beforeHash);
    const after = new Database(path);
    expect(tableCounts(after)).toEqual(beforeCounts);
    expect(
      Number(after.prepare('SELECT COUNT(*) AS c FROM retention_audit').get()!.c),
    ).toBe(0);
    expect(Number(after.prepare('SELECT COUNT(*) AS c FROM workspace_people').get()!.c)).toBe(1);
    after.close();
  });

  it('--apply deletes and writes exactly one audit row per tenant', () => {
    const { db, path } = seedDueRow();
    db.close();

    const run = runCli(['--apply'], path);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('apply complete');
    expect(run.stdout).toContain('deleted=1');

    const after = new Database(path);
    expect(Number(after.prepare('SELECT COUNT(*) AS c FROM workspace_people').get()!.c)).toBe(0);
    const rows = after.prepare('SELECT * FROM retention_audit').all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].rows_acted_on)).toBe(1);
    expect(Number(rows[0].dry_run)).toBe(0);
    expect(rows[0].pack_version).toBe('sa-1');
    after.close();
  });

  it('refuses an unknown-jurisdiction tenant, exits 1, and writes nothing', () => {
    const { db, path } = openDb();
    const sa = createTenant(db, 'sa', 'SA');
    const zz = createTenant(db, 'zz', 'ZZ');
    insertPerson(db, sa, 'SA due', 'SA', isoDaysAgo(400));
    insertPerson(db, zz, 'ZZ due', 'ZZ', isoDaysAgo(400));
    db.close();

    const beforeHash = sha256(path);
    const run = runCli(['--apply'], path);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('zz');
    expect(run.stderr).toContain('ZZ');
    expect(run.stderr).toContain('no rows were deleted');

    expect(sha256(path)).toBe(beforeHash);
    const after = new Database(path);
    expect(Number(after.prepare('SELECT COUNT(*) AS c FROM workspace_people').get()!.c)).toBe(2);
    expect(Number(after.prepare('SELECT COUNT(*) AS c FROM retention_audit').get()!.c)).toBe(0);
    after.close();
  });

  it('rejects --apply together with --dry-run with exit code 2', () => {
    const { db, path } = openDb();
    db.close();
    const run = runCli(['--apply', '--dry-run'], path);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('mutually exclusive');
  });
});
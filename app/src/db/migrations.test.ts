import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAppliedVersions, pendingMigrationCount, runMigrations, rollbackLastMigration } from './migrate';
import { MIGRATIONS } from './migrations';

describe('L0.5 schema migration runner', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function openTempDb(): Database.Database {
    // Every test database lives under /tmp and is removed when the test ends.
    const dir = mkdtempSync(join(tmpdir(), 'leadjin-l0.5-'));
    dirs.push(dir);
    return new Database(join(dir, 'schema.db'));
  }

  function tableNames(db: Database.Database): string[] {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
      name: string;
    }>;
    return rows.map((row) => row.name);
  }

  function leadColumns(db: Database.Database): string[] {
    const rows = db.prepare("PRAGMA table_info(leads)").all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  it('creates the full baseline schema on a fresh temp DB and reports zero pending on re-run', () => {
    const db = openTempDb();
    // Expected baseline derives from the registry itself, so adding a
    // migration never breaks this test by hard-coding today's versions.
    const ALL = MIGRATIONS.map((migration) => migration.version);

    // First run: all migrations applied.
    const first = runMigrations(db, MIGRATIONS);
    expect(first.pending).toBe(0);
    expect(first.applied.map((migration) => migration.version)).toEqual(ALL);
    expect(getAppliedVersions(db)).toEqual(ALL);
    expect(pendingMigrationCount(db, MIGRATIONS)).toBe(0);

    const tables = tableNames(db);
    expect(tables.length).toBeGreaterThan(0);
    expect(tables).toContain('schema_migrations');
    expect(tables).toContain('users');
    expect(tables).toContain('leads');
    expect(tables).toContain('outreach_basis');
    expect(tables).toContain('autopilot_runs');
    expect(tables).toContain('product_memory');
    expect(tables).toContain('whatsapp_messages');
    expect(tables).toContain('wa_sequences');
    // L4.2: usage ledger, budget counters, reservations and plan caps
    expect(tables).toContain('model_usage');
    expect(tables).toContain('usage_budgets');
    expect(tables).toContain('usage_reservations');
    expect(tables).toContain('plan_budgets');
    const usageColumns = (db.prepare('PRAGMA table_info(model_usage)').all() as Array<{ name: string }>).map((row) => row.name);
    for (const column of [
      'user_id',
      'tenant_id',
      'provider',
      'model',
      'prompt_tokens',
      'completion_tokens',
      'cost_micro_usd',
      'latency_ms',
      'status',
      'day',
      'month',
      'reservation_id',
    ]) {
      expect(usageColumns).toContain(column);
    }
    const planRows = db.prepare('SELECT plan, enabled FROM plan_budgets ORDER BY plan').all() as Array<{ plan: string; enabled: number }>;
    const planNames = planRows.map((row) => row.plan).sort();
    expect(planNames).toEqual(['basic', 'founder', 'free', 'pro', 'trial']);
    expect(planRows.every((row) => row.enabled === 1)).toBe(true);
    expect(leadColumns(db)).toContain('confidence_score');
    expect(leadColumns(db)).toContain('outreach_status');

    const countAfterFirst = tables.length;

    // Second run: zero pending, nothing applied, schema unchanged.
    const second = runMigrations(db, MIGRATIONS);
    expect(second.pending).toBe(0);
    expect(second.applied).toEqual([]);
    expect(getAppliedVersions(db)).toEqual(ALL);
    expect(tableNames(db).length).toBe(countAfterFirst);

    db.close();
  });

  it('applies only new migrations when a later migration is added to the registry', () => {
    const db = openTempDb();
    // Expected versions derive from the registry, so adding a migration never
    // re-breaks the test when a new migration is added.
    const laterVersion = Math.max(...MIGRATIONS.map((m) => m.version)) + 1;
    const later: typeof MIGRATIONS[number] = {
      version: laterVersion,
      name: 'later_migration',
      up(database: Database.Database) {
        database.exec('CREATE TABLE IF NOT EXISTS migration_later_marker (id INTEGER PRIMARY KEY)');
      },
    };
    const first = runMigrations(db, [...MIGRATIONS, later]);
    expect(first.applied.map((migration) => migration.version)).toEqual([
      ...MIGRATIONS.map((migration) => migration.version),
      laterVersion,
    ]);
    expect(first.applied).toHaveLength(MIGRATIONS.length + 1);
    expect(first.applied.at(-1)).toBe(later);
    expect(first.pending).toBe(0);

    const second = runMigrations(db, [...MIGRATIONS, later]);
    expect(second.pending).toBe(0);
    expect(second.applied).toEqual([]);
    expect(getAppliedVersions(db)).toEqual([...MIGRATIONS.map((migration) => migration.version), laterVersion]);
    expect(tableNames(db)).toContain('migration_later_marker');

    db.close();
  });

  it('L4.2 — migration 3 (model usage ledger) has a clean up/down/up cycle and reports zero pending on re-run', () => {
    const db = openTempDb();
    const usageTables = ['model_usage', 'usage_budgets', 'usage_reservations', 'plan_budgets'];

    // Expected versions derive from the registry, so adding a migration
    // never re-breaks this test by hard-coding today's versions. The cycle
    // targets migration 3 itself, located in the registry by version, not
    // by assuming it is the last entry (rollbackLastMigration alone would
    // now roll back the newest migration, which does not own these tables).
    const ALL = MIGRATIONS.map((migration) => migration.version);
    const targetIndex = MIGRATIONS.findIndex((migration) => migration.version === 3);
    if (targetIndex < 0) {
      throw new Error('migration 3 (model usage ledger) not found in the MIGRATIONS registry');
    }
    const targetVersion = ALL[targetIndex];
    const beforeTargetVersions = ALL.slice(0, targetIndex);
    const targetAndLaterVersions = ALL.slice(targetIndex);

    // Up: every migration applied, zero pending.
    const first = runMigrations(db, MIGRATIONS);
    expect(first.pending).toBe(0);
    expect(getAppliedVersions(db)).toEqual(ALL);
    expect(getAppliedVersions(db)).toContain(targetVersion);
    for (const table of usageTables) expect(tableNames(db)).toContain(table);

    // Down: roll migration 3 and everything added after it back, newest
    // first — its tables are gone, only the versions before it remain
    // applied, and the rolled-back versions are pending again.
    const rolledBackVersions: number[] = [];
    let remaining = 0;
    for (let index = MIGRATIONS.length - 1; index >= targetIndex; index -= 1) {
      const rolledBack = rollbackLastMigration(db, MIGRATIONS);
      rolledBackVersions.push(...rolledBack.rolledBack.map((migration) => migration.version));
      remaining = rolledBack.remaining;
    }
    expect(rolledBackVersions).toEqual([...targetAndLaterVersions].reverse());
    expect(remaining).toBe(beforeTargetVersions.length);
    expect(getAppliedVersions(db)).toEqual(beforeTargetVersions);
    for (const table of usageTables) expect(tableNames(db)).not.toContain(table);
    expect(pendingMigrationCount(db, MIGRATIONS)).toBe(targetAndLaterVersions.length);

    // Up again: the cycle is clean and the ledger returns.
    const second = runMigrations(db, MIGRATIONS);
    expect(second.pending).toBe(0);
    expect(second.applied.map((migration) => migration.version)).toEqual(targetAndLaterVersions);
    for (const table of usageTables) expect(tableNames(db)).toContain(table);
    expect(getAppliedVersions(db)).toEqual(MIGRATIONS.map((migration) => migration.version));

    // Re-run: zero pending, nothing applied.
    const third = runMigrations(db, MIGRATIONS);
    expect(third.pending).toBe(0);
    expect(third.applied).toEqual([]);
    expect(getAppliedVersions(db)).toEqual(MIGRATIONS.map((migration) => migration.version));
    expect(pendingMigrationCount(db, MIGRATIONS)).toBe(0);

    db.close();
  });
});

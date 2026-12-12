import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAppliedVersions, pendingMigrationCount, runMigrations } from './migrate';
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
    // The version is derived from the registry: a hardcoded one collided with
    // 0002_pdpl_workspace_data_model (version 2) and inserted that version twice.
    const laterVersion = Math.max(...MIGRATIONS.map((migration) => migration.version)) + 1;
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
});

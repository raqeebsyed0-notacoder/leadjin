/**
 * The database guard must refuse a collapsed schema and allow a fresh path.
 *
 * Regression for 2026-12-09: the live database was truncated to one page
 * between runs, SQLite opened it without complaint and the product served an
 * empty schema behind a green health check.
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertDatabaseIntact, inspectDatabase } from '../src/services/dbGuard.js';

function tempDbFile(name: string, build: (db: Database.Database) => void, pad = 300 * 1024): string {
  const dir = mkdtempSync(join(tmpdir(), 'lj-guard-'));
  const file = join(dir, name);
  const db = new Database(file);
  build(db);
  db.close();
  // Pad the file so the size heuristic treats it as an existing, populated DB.
  const current = statSync(file).size;
  if (current < pad) writeFileSync(file, Buffer.alloc(pad - current, 0), { flag: 'a' });
  return file;
}

describe('database integrity guard', () => {
  it('refuses an existing large file that has lost leads and users', () => {
    const file = tempDbFile('collapsed.db', (db) => {
      db.exec('CREATE TABLE inbox_poll_state (id INTEGER PRIMARY KEY, at TEXT)');
      db.exec('CREATE TABLE inbox_seen_messages (id INTEGER PRIMARY KEY)');
    });
    const db = new Database(file);
    try {
      expect(inspectDatabase(db).hasLeads).toBe(false);
      expect(() => assertDatabaseIntact(db, file, true, statSync(file).size)).toThrow(
        /DATABASE INTEGRITY REFUSAL/,
      );
    } finally {
      db.close();
    }
  });

  it('allows an existing file that still carries the core tables', () => {
    const file = tempDbFile('healthy.db', (db) => {
      db.exec('CREATE TABLE leads (lead_id TEXT PRIMARY KEY)');
      db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY)');
    });
    const db = new Database(file);
    try {
      const state = assertDatabaseIntact(db, file, true, statSync(file).size);
      expect(state.hasLeads).toBe(true);
      expect(state.hasUsers).toBe(true);
    } finally {
      db.close();
    }
  });

  it('allows a path that did not exist before this process opened it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lj-guard-'));
    const file = join(dir, 'fresh.db');
    const db = new Database(file);
    try {
      const state = assertDatabaseIntact(db, file, false, 0);
      expect(state.tableCount).toBe(0);
    } finally {
      db.close();
    }
  });
});

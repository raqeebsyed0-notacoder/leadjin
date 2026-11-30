/** lead-outcomes.test.ts — G3 acceptance tests.

 * All tests use an in-memory database; no live DB, no network, no secrets.
 * Acceptance: test file passes with a printed count and reports the exact
 * values the spec asks for (rates null when the denominator is 0).
 */

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  ensureLeadOutcomesSchema,
  listOutcomes,
  latestOutcome,
  outcomeStats,
  recordOutcome,
} from '../src/services/leadOutcomes.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  ensureLeadOutcomesSchema(db);
  return db;
}

describe('ensureLeadOutcomesSchema', () => {
  it('creates the append-only lead_outcomes table idempotently', () => {
    const db = makeDb();
    ensureLeadOutcomesSchema(db);
    ensureLeadOutcomesSchema(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lead_outcomes' ORDER BY name")
      .all() as Array<{ name: string }>;
    expect(tables.map((row) => row.name)).toEqual(['lead_outcomes']);

    const columns = db.prepare('PRAGMA table_info(lead_outcomes)').all() as Array<{ name: string }>;
    const names = columns.map((column) => column.name).sort();
    expect(names).toEqual([
      'id',
      'lead_id',
      'note',
      'outcome',
      'recorded_at',
      'recorded_by',
      'source',
      'user_id',
    ]);
  });
});

describe('recordOutcome', () => {
  it('appends a valid outcome row with every column', () => {
    const db = makeDb();
    const result = recordOutcome(db, {
      lead_id: 'lead-1',
      user_id: 'alice',
      outcome: 'won',
      note: 'closed hot',
      source: 'api',
      recorded_at: '2026-11-30T10:00:00.000Z',
      recorded_by: 'alice',
    });
    expect(result).toEqual({ ok: true, id: expect.any(String) });

    if (!result.ok) {
      throw new Error('recordOutcome did not succeed');
    }
    const row = db.prepare('SELECT * FROM lead_outcomes WHERE id = ?').get(result.id) as Record<string, unknown>;
    expect(row).toMatchObject({
      lead_id: 'lead-1',
      user_id: 'alice',
      outcome: 'won',
      note: 'closed hot',
      source: 'api',
      recorded_by: 'alice',
    });
    expect(row.recorded_at).toBe('2026-11-30T10:00:00.000Z');

    // append-only: the row is only ever inserted, never updated
    expect(db.prepare('SELECT COUNT(*) AS n FROM lead_outcomes').get()).toEqual({ n: 1 });
    recordOutcome(db, {
      lead_id: 'lead-1',
      user_id: 'alice',
      outcome: 'meeting',
      recorded_by: 'alice',
      recorded_at: '2026-11-30T11:00:00.000Z',
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM lead_outcomes').get()).toEqual({ n: 2 });
  });

  it('refuses an unknown outcome', () => {
    const db = makeDb();
    expect(
      recordOutcome(db, {
        lead_id: 'lead-1',
        user_id: 'alice',
        outcome: 'maybe',
        recorded_by: 'alice',
        recorded_at: '2026-11-30T10:00:00.000Z',
      }),
    ).toEqual({ ok: false, reason: 'invalid_outcome' });
  });

  it('refuses missing required fields', () => {
    const db = makeDb();
    expect(
      recordOutcome(db, {
        lead_id: '',
        user_id: 'alice',
        outcome: 'won',
        recorded_by: 'alice',
        recorded_at: '2026-11-30T10:00:00.000Z',
      }),
    ).toEqual({ ok: false, reason: 'missing_lead_id' });
    expect(
      recordOutcome(db, {
        lead_id: 'lead-1',
        user_id: '',
        outcome: 'won',
        recorded_by: 'alice',
        recorded_at: '2026-11-30T10:00:00.000Z',
      }),
    ).toEqual({ ok: false, reason: 'missing_user_id' });
    expect(
      recordOutcome(db, {
        lead_id: 'lead-1',
        user_id: 'alice',
        outcome: 'won',
        recorded_by: '',
        recorded_at: '2026-11-30T10:00:00.000Z',
      }),
    ).toEqual({ ok: false, reason: 'missing_recorded_by' });
    expect(
      recordOutcome(db, {
        lead_id: 'lead-1',
        user_id: 'alice',
        outcome: 'won',
        recorded_by: 'alice',
        recorded_at: '',
      }),
    ).toEqual({ ok: false, reason: 'missing_recorded_at' });
  });
});

describe('latestOutcome', () => {
  it('returns the most recent outcome for a lead', () => {
    const db = makeDb();
    recordOutcome(db, {
      lead_id: 'lead-1',
      user_id: 'alice',
      outcome: 'no_response',
      recorded_by: 'alice',
      recorded_at: '2026-11-30T10:00:00.000Z',
    });
    recordOutcome(db, {
      lead_id: 'lead-1',
      user_id: 'alice',
      outcome: 'won',
      recorded_by: 'alice',
      recorded_at: '2026-11-30T12:00:00.000Z',
    });
    expect(latestOutcome(db, 'lead-1')).toBe('won');
    expect(latestOutcome(db, 'never')).toBeNull();
  });
});

describe('listOutcomes', () => {
  it('returns rows for a lead in recorded order', () => {
    const db = makeDb();
    recordOutcome(db, {
      lead_id: 'lead-1',
      user_id: 'alice',
      outcome: 'won',
      recorded_by: 'alice',
      recorded_at: '2026-11-30T10:00:00.000Z',
    });
    recordOutcome(db, {
      lead_id: 'lead-1',
      user_id: 'alice',
      outcome: 'meeting',
      recorded_by: 'alice',
      recorded_at: '2026-11-30T11:00:00.000Z',
    });
    const rows = listOutcomes(db, 'lead-1');
    expect(rows.map((row) => row.outcome)).toEqual(['meeting', 'won']);
  });
});

describe('outcomeStats', () => {
  it('counts every outcome and reports the rates', () => {
    const db = makeDb();
    for (const outcome of [
      'won',
      'won',
      'lost',
      'meeting',
      'no_fit',
      'no_response',
      'qualified',
      'unqualified',
    ] as const) {
      recordOutcome(db, {
        lead_id: 'lead-1',
        user_id: 'alice',
        outcome,
        recorded_by: 'alice',
        recorded_at: '2026-11-30T10:00:00.000Z',
      });
    }

    const stats = outcomeStats(db, 'alice');
    expect(stats.byOutcome).toEqual({
      won: 2,
      lost: 1,
      no_response: 1,
      no_fit: 1,
      meeting: 1,
      qualified: 1,
      unqualified: 1,
    });
    expect(stats.meeting_rate).toBeCloseTo(1 / 8);
    expect(stats.win_rate).toBeCloseTo(2 / 8);
  });

  it('returns null rates when the denominator is 0', () => {
    const db = makeDb();
    const stats = outcomeStats(db, 'alice');
    expect(stats.byOutcome).toEqual({
      won: 0,
      lost: 0,
      no_response: 0,
      no_fit: 0,
      meeting: 0,
      qualified: 0,
      unqualified: 0,
    });
    expect(stats.meeting_rate).toBeNull();
    expect(stats.win_rate).toBeNull();
  });
});

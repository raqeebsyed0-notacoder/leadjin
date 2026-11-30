/** leadOutcomes.ts — G3: autopilot feedback loop.

 * Persist, list and aggregate per-user outcome rows for the autopilot
 * feedback loop (outcome -> prioritization).
 *
 *   - `ensureLeadOutcomesSchema(db)` creates the append-only `lead_outcomes`
 *     table idempotently (`CREATE TABLE IF NOT EXISTS`), safe to call on every
 *     entry point. The module never alters an existing table and never
 *     updates or deletes rows: `lead_outcomes` is append-only by contract.
 *   - `recordOutcome(db, input)` appends one row; the row is only ever
 *     inserted, never updated or deleted.
 *   - `latestOutcome(db, leadId)` returns the most recent outcome for a lead
 *     (null when no outcome was recorded).
 *   - `listOutcomes(db, leadId?, userId?)` returns the ordered rows.
 *   - `outcomeStats(db, userId)` returns per-outcome counts plus
 *     `meeting_rate` and `win_rate` — both null when the denominator is 0,
 *     never invented.
 */

import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

export const LEAD_OUTCOMES_TABLE = 'lead_outcomes';

/** Allowed outcomes: won, lost, no_response, no_fit, meeting, qualified, unqualified. */
export type LeadOutcome =
  | 'won'
  | 'lost'
  | 'no_response'
  | 'no_fit'
  | 'meeting'
  | 'qualified'
  | 'unqualified';

/** Append-only outcome rows: (id, lead_id, user_id, outcome, note, source, recorded_at, recorded_by). */
export interface LeadOutcomeRow {
  id: string;
  lead_id: string;
  user_id: string;
  outcome: LeadOutcome;
  note: string | null;
  source: string;
  recorded_at: string;
  recorded_by: string;
}

const OUTCOME_LABELS: readonly LeadOutcome[] = [
  'won',
  'lost',
  'no_response',
  'no_fit',
  'meeting',
  'qualified',
  'unqualified',
];

const nowIso = (): string => new Date().toISOString();
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Idempotent schema for the append-only outcome table. */
export function ensureLeadOutcomesSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_outcomes (
      id TEXT PRIMARY KEY,
      lead_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      note TEXT,
      source TEXT NOT NULL DEFAULT 'api',
      recorded_at TEXT NOT NULL,
      recorded_by TEXT NOT NULL
    );
  `);
}

export interface RecordOutcomeInput {
  lead_id: string;
  user_id: string;
  outcome: string;
  note?: string;
  source?: string;
  recorded_at?: string;
  recorded_by: string;
}

export type RecordOutcomeResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'missing_lead_id' | 'missing_user_id' | 'invalid_outcome' | 'missing_recorded_at' | 'missing_recorded_by' };

/** Append one outcome row; the row is only ever inserted (append-only). */
export function recordOutcome(db: Database.Database, input: RecordOutcomeInput): RecordOutcomeResult {
  ensureLeadOutcomesSchema(db);

  const leadId = text(input?.lead_id);
  if (!leadId) return { ok: false, reason: 'missing_lead_id' };
  const userId = text(input?.user_id);
  if (!userId) return { ok: false, reason: 'missing_user_id' };

  const outcome = text(input?.outcome);
  if (!OUTCOME_LABELS.includes(outcome as LeadOutcome)) {
    return { ok: false, reason: 'invalid_outcome' };
  }

  const recordedAt = text(input?.recorded_at);
  if (!recordedAt) return { ok: false, reason: 'missing_recorded_at' };

  const recordedBy = text(input?.recorded_by);
  if (!recordedBy) return { ok: false, reason: 'missing_recorded_by' };

  const row: LeadOutcomeRow = {
    id: randomUUID(),
    lead_id: leadId,
    user_id: userId,
    outcome: outcome as LeadOutcome,
    note: text(input?.note) || null,
    source: text(input?.source) || 'api',
    recorded_at: recordedAt,
    recorded_by: recordedBy,
  };

  db.prepare(
    `INSERT INTO lead_outcomes
       (id, lead_id, user_id, outcome, note, source, recorded_at, recorded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.lead_id, row.user_id, row.outcome, row.note, row.source, row.recorded_at, row.recorded_by);

  return { ok: true, id: row.id };
}

/** Most recent outcome for a lead, or null when none is recorded. */
export function latestOutcome(db: Database.Database, leadId: string): LeadOutcome | null {
  ensureLeadOutcomesSchema(db);
  const row = db
    .prepare(
      `SELECT outcome FROM lead_outcomes
       WHERE lead_id = ?
       ORDER BY recorded_at DESC, id DESC
       LIMIT 1`,
    )
    .get(text(leadId)) as { outcome: string } | undefined;

  return row?.outcome && OUTCOME_LABELS.includes(row.outcome as LeadOutcome)
    ? (row.outcome as LeadOutcome)
    : null;
}

/** Ordered outcome rows for a lead (or user), newest first. */
export function listOutcomes(
  db: Database.Database,
  leadId?: string,
  userId?: string,
): LeadOutcomeRow[] {
  ensureLeadOutcomesSchema(db);

  const params: unknown[] = [];
  let sql = `SELECT id, lead_id, user_id, outcome, note, source, recorded_at, recorded_by
             FROM lead_outcomes`;
  const conditions: string[] = [];
  if (leadId) {
    conditions.push('lead_id = ?');
    params.push(text(leadId));
  }
  if (userId) {
    conditions.push('user_id = ?');
    params.push(text(userId));
  }
  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  sql += ' ORDER BY recorded_at DESC, id DESC';

  return db.prepare(sql).all(...params) as LeadOutcomeRow[];
}

export interface OutcomeStats {
  byOutcome: Record<LeadOutcome, number>;
  meeting_rate: number | null;
  win_rate: number | null;
}

/** Per-outcome counts plus rates; rates are null when the denominator is 0. */
export function outcomeStats(db: Database.Database, userId: string): OutcomeStats {
  ensureLeadOutcomesSchema(db);
  const rows = db
    .prepare('SELECT outcome FROM lead_outcomes WHERE user_id = ?')
    .all(text(userId)) as Array<{ outcome: string }>;

  const byOutcome: Record<LeadOutcome, number> = {
    won: 0,
    lost: 0,
    no_response: 0,
    no_fit: 0,
    meeting: 0,
    qualified: 0,
    unqualified: 0,
  };
  for (const row of rows) {
    if (OUTCOME_LABELS.includes(row.outcome as LeadOutcome)) {
      byOutcome[row.outcome as LeadOutcome] += 1;
    }
  }

  const total = Object.values(byOutcome).reduce((sum, count) => sum + count, 0);
  return {
    byOutcome,
    meeting_rate: total > 0 ? byOutcome.meeting / total : null,
    win_rate: total > 0 ? byOutcome.won / total : null,
  };
}

/**
 * signalCohorts.ts — the cohort builder over confirmed intent signals (F9).
 *
 * A cohort is a live query, never a copy: the count is the number of rows the
 * query returns right now, each member carries the URL that confirmed its
 * signal, and a member only appears when its lead row still exists and the
 * signal was not dismissed.
 *
 * Note: `db.exec` here is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';

type Db = Database.Database;

export interface CohortFilters {
  signalType?: string | string[];
  minConfidence?: number;
  limit?: number;
}

export interface CohortMember {
  lead_id: string;
  company: string;
  signal_type: string;
  title: string | null;
  confirming_url: string | null;
  confidence: number;
  detected_at: string | null;
  reason: string;
}

export interface CohortResult {
  count: number;
  members: CohortMember[];
  filters: CohortFilters;
}

export interface SavedCohort {
  id: number;
  name: string;
  filters: CohortFilters;
  created_at: string;
}

export function ensureCohortTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS signal_cohorts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      filters TEXT NOT NULL DEFAULT '{}',
      user_id INTEGER,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function asArray(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value]).map((v) => String(v).trim()).filter(Boolean);
}

/**
 * Live cohort: intent_signals joined to an existing lead, dismissed rows and
 * orphan signals excluded. Returns count 0 with an empty member list rather
 * than any invented row.
 */
export function buildCohort(db: Db, filters: CohortFilters = {}, userId: number): CohortResult {
  const where: string[] = [
    's.dismissed = 0',
    's.lead_id IS NOT NULL',
    "s.lead_id != ''",
    's.user_id = ?',
  ];
  const params: unknown[] = [userId];

  const types = asArray(filters.signalType);
  if (types.length) {
    where.push(`lower(s.signal_type) IN (${types.map(() => '?').join(', ')})`);
    params.push(...types.map((t) => t.toLowerCase()));
  }
  if (typeof filters.minConfidence === 'number' && Number.isFinite(filters.minConfidence)) {
    where.push('COALESCE(s.confidence, 0) >= ?');
    params.push(filters.minConfidence);
  }
  where.push('EXISTS (SELECT 1 FROM leads l WHERE l.lead_id = s.lead_id AND l.user_id = ?)');
  params.push(userId);

  const limit = Math.min(Math.max(filters.limit ?? 500, 1), 2000);
  const sql = `
    SELECT s.lead_id    AS lead_id,
           s.company    AS company,
           s.signal_type AS signal_type,
           s.title      AS title,
           s.url        AS confirming_url,
           COALESCE(s.confidence, 50) AS confidence,
           s.detected_at AS detected_at
      FROM intent_signals s
     WHERE ${where.join(' AND ')}
     ORDER BY s.detected_at DESC, s.id DESC
     LIMIT ${limit}`;

  let rows: Array<Omit<CohortMember, 'reason'>> = [];
  try {
    rows = db.prepare(sql).all(...params) as Array<Omit<CohortMember, 'reason'>>;
  } catch (error) {
    // A missing table reads as an empty cohort, never as an invented one.
    if (String((error as Error).message).includes('no such table')) rows = [];
    else throw error;
  }

  const members: CohortMember[] = rows.map((r) => ({
    lead_id: String(r.lead_id),
    company: String(r.company ?? ''),
    signal_type: String(r.signal_type ?? ''),
    title: r.title ?? null,
    confirming_url: r.confirming_url ?? null,
    confidence: Number(r.confidence ?? 0),
    detected_at: r.detected_at ?? null,
    reason: `${r.signal_type ?? 'signal'} confirmed${r.confirming_url ? ` at ${r.confirming_url}` : ' (no source URL recorded)'}`,
  }));

  return { count: members.length, members, filters };
}

export function saveCohort(db: Db, name: string, filters: CohortFilters, userId?: number | null): SavedCohort {
  ensureCohortTables(db);
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('cohort name is required');
  const info = db
    .prepare('INSERT INTO signal_cohorts (name, filters, user_id) VALUES (?, ?, ?)')
    .run(cleanName, JSON.stringify(filters ?? {}), userId ?? null);
  const row = db
    .prepare('SELECT id, name, filters, created_at FROM signal_cohorts WHERE id = ?')
    .get(Number(info.lastInsertRowid)) as { id: number; name: string; filters: string; created_at: string };
  return { id: row.id, name: row.name, filters: JSON.parse(row.filters) as CohortFilters, created_at: row.created_at };
}

export function listCohorts(db: Db, userId: number): SavedCohort[] {
  ensureCohortTables(db);
  const rows = db
    .prepare('SELECT id, name, filters, created_at FROM signal_cohorts WHERE user_id = ? ORDER BY id DESC')
    .all(userId) as Array<{ id: number; name: string; filters: string; created_at: string }>;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    filters: JSON.parse(r.filters) as CohortFilters,
    created_at: r.created_at,
  }));
}

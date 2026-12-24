/**
 * bounceHandling.ts — L2.7 bounce/complaint routing into the existing
 * suppression list (suppressionGate.ts), plus the bounded soft-bounce retry
 * counter.
 *
 * Routing rule: there is exactly one suppression store — suppression_hashes
 * (hash+date only, zero retention) — and every hard bounce, complaint and
 * exhausted soft bounce is written to it through suppress(). Reason/source
 * are returned to the caller, never retained with the address.
 *
 *   hard bounce  -> suppressed, reason 'hard_bounce', immediately
 *   complaint    -> suppressed, reason 'complaint', immediately
 *   soft bounce  -> counted per address in bounce_counts; while the count is
 *                   below SOFT_BOUNCE_BOUND the address stays sendable and
 *                   queued mail stays PENDING; at the bound it is suppressed
 *                   with reason 'soft_bounce_exhausted' and queued mail is
 *                   cancelled.
 *
 * The counter stores the count and the bound per address, so the retry budget
 * is durable across restarts and not inferred from send attempts.
 *
 * @module bounceHandling
 */

import type Database from 'better-sqlite3';
import { suppress } from './suppressionGate.js';

/** Number of soft-bounce reports tolerated for one address before suppression. */
export const SOFT_BOUNCE_BOUND = 3;

export type BounceEventType = 'hard_bounce' | 'soft_bounce' | 'complaint';

export interface BounceRecordResult {
  email: string;
  type: BounceEventType;
  /** Soft-bounce reports stored for this address (0 for immediate suppression). */
  count: number;
  bound: number;
  suppressed: boolean;
  reason?: string;
}

export interface BounceCount {
  count: number;
  bound: number;
  last_reason: string | null;
}

export function ensureBounceSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bounce_counts (
      email TEXT PRIMARY KEY COLLATE NOCASE,
      count INTEGER NOT NULL DEFAULT 0,
      bound INTEGER NOT NULL DEFAULT 3,
      last_reason TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function normalizeEmail(email: string): string {
  return String(email ?? '').trim().toLowerCase();
}

/**
 * True while a soft bounce is still inside its retry budget. At or past the
 * bound the address must not be retried; the caller suppresses it.
 */
export function softBounceAllowsRetry(count: number, bound: number): boolean {
  const safeCount = Number.isFinite(count) ? Math.floor(count) : 0;
  const safeBound = Number.isFinite(bound) && bound > 0 ? Math.floor(bound) : SOFT_BOUNCE_BOUND;
  return safeCount < safeBound;
}

/** Pending queue rows for an address are cancelled when it is suppressed. */
function cancelPendingFor(db: Database.Database, email: string, reason: string): void {
  db.prepare(
    `UPDATE email_queue
        SET status = 'CANCELLED', last_error = ?
      WHERE to_email = ? COLLATE NOCASE AND status = 'PENDING'`,
  ).run(`bounce:${reason}`, email);
}

export function getBounceCount(db: Database.Database, email: string): BounceCount {
  ensureBounceSchema(db);
  const row = db
    .prepare('SELECT count, bound, last_reason FROM bounce_counts WHERE email = ? COLLATE NOCASE LIMIT 1')
    .get(normalizeEmail(email)) as BounceCount | undefined;
  if (!row) return { count: 0, bound: SOFT_BOUNCE_BOUND, last_reason: null };
  return { count: row.count, bound: row.bound, last_reason: row.last_reason ?? null };
}

/**
 * Record one provider event. Hard bounces and complaints suppress at once; a
 * soft bounce increments the durable counter and suppresses only at the bound.
 */
export function recordBounce(
  db: Database.Database,
  email: string,
  type: BounceEventType,
  bound: number = SOFT_BOUNCE_BOUND,
): BounceRecordResult {
  ensureBounceSchema(db);
  const address = normalizeEmail(email);
  if (!address) throw new Error('recordBounce: email is required');
  const safeBound = Number.isFinite(bound) && bound > 0 ? Math.floor(bound) : SOFT_BOUNCE_BOUND;

  if (type === 'hard_bounce' || type === 'complaint') {
    const reason = type === 'hard_bounce' ? 'hard_bounce' : 'complaint';
    const source = type === 'hard_bounce' ? 'provider_bounce' : 'provider_complaint';
    suppress(db, address, reason, source);
    cancelPendingFor(db, address, reason);
    return { email: address, type, count: 0, bound: safeBound, suppressed: true, reason };
  }

  // soft_bounce
  const current = db
    .prepare('SELECT count FROM bounce_counts WHERE email = ? COLLATE NOCASE LIMIT 1')
    .get(address) as { count: number } | undefined;
  const nextCount = (Number(current?.count) || 0) + 1;

  db.prepare(
    `INSERT INTO bounce_counts (email, count, bound, last_reason, updated_at)
     VALUES (?, ?, ?, 'soft_bounce', datetime('now'))
     ON CONFLICT(email) DO UPDATE SET
       count = excluded.count,
       bound = excluded.bound,
       last_reason = excluded.last_reason,
       updated_at = datetime('now')`,
  ).run(address, nextCount, safeBound);

  if (nextCount >= safeBound) {
    suppress(db, address, 'soft_bounce_exhausted', 'provider_bounce');
    cancelPendingFor(db, address, 'soft_bounce_exhausted');
    return {
      email: address,
      type,
      count: nextCount,
      bound: safeBound,
      suppressed: true,
      reason: 'soft_bounce_exhausted',
    };
  }

  return { email: address, type, count: nextCount, bound: safeBound, suppressed: false };
}

export function recordHardBounce(db: Database.Database, email: string): BounceRecordResult {
  return recordBounce(db, email, 'hard_bounce');
}

export function recordComplaint(db: Database.Database, email: string): BounceRecordResult {
  return recordBounce(db, email, 'complaint');
}

export function recordSoftBounce(
  db: Database.Database,
  email: string,
  bound: number = SOFT_BOUNCE_BOUND,
): BounceRecordResult {
  return recordBounce(db, email, 'soft_bounce', bound);
}
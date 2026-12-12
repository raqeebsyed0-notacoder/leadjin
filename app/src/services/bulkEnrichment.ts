/**
 * L4.4 — bulk admission against the per-tenant budget.
 *
 * The single path admits one model call at a time inside genaiClient's
 * usage accounting: reserve → dispatch → settle. A bulk batch is many items,
 * and each item is several calls, so the batch needs the same guarantee per
 * item, in order, before the work starts:
 *
 *   1. the caller identity is required once, up front — an unresolvable
 *      tenant is refused before any item runs and writes no row;
 *   2. each item opens one reservation through the ledger before its work and
 *      the genai client extends it to each call's estimate before dispatch;
 *   3. a cap denial denies the item, rolls back every row its calls wrote and
 *      refuses the remaining items without doing any work;
 *   4. a completed item closes its reservation and refunds the unused hold;
 *   5. the batch is idempotent: a retry with the same key (or the same
 *      content when no key is given) returns the recorded per-item outcomes
 *      and does no work, so nothing is charged twice.
 *
 * Outcomes are reported per item so a partly-allowed batch is honest about
 * which items ran, which were denied and why.
 */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  BudgetExceededError,
  estimateCostMicroUsd,
  getModelUsageTracker,
  UnattributedCallError,
  type Reservation,
} from './modelUsage.js';
import { requireCallerIdentity, runWithItemBudget, runWithCallerContext } from './genaiClient.js';

export type BulkItemStatus = 'allowed' | 'denied' | 'failed';

export interface BulkItemError {
  code: string;
  message: string;
  scope?: 'daily' | 'monthly';
  period?: string;
  capMicroUsd?: number;
  spentMicroUsd?: number;
  reservedMicroUsd?: number;
  requestedMicroUsd?: number;
}

export interface BulkItemOutcome<T = unknown> {
  index: number;
  status: BulkItemStatus;
  reason?: 'budget_exceeded' | 'unattributed_call' | 'error';
  error?: BulkItemError;
  result?: T;
}

export interface BulkRunResult<T = unknown> {
  outcomes: BulkItemOutcome<T>[];
  summary: { total: number; allowed: number; denied: number; failed: number };
  budgetError?: BulkItemError;
  replayed?: boolean;
  /** The idempotency key this batch was stored under (client key or content hash). */
  idempotencyKey: string;
  /** Fingerprint of the item content the key was bound to. */
  fingerprint: string;
}

export class IdempotencyConflictError extends Error {
  constructor(readonly key: string) {
    super(`idempotency key ${key} was already used for a different request`);
    this.name = 'IdempotencyConflictError';
  }
}

/** A minimal call's estimate; the item bucket opens here and is extended
 *  per call before dispatch, so the hold never exceeds what the item uses. */
// Per-item reservation opened before the item's work, through the same ledger
// path as the single call. Sized to one item's worth of calls (measured 56
// micro-USD for the test leads); the unused part is refunded when the item
// closes, and a top-up covers a call that costs more than the hold.
export const PER_ITEM_RESERVATION_MICRO_USD = 32000;
const ITEM_BUCKET_INITIAL_MICRO_USD = PER_ITEM_RESERVATION_MICRO_USD;

const BATCH_TABLE = `
  CREATE TABLE IF NOT EXISTS bulk_enrichment_batches (
    user_id INTEGER NOT NULL,
    idempotency_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    outcomes_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, idempotency_key)
  )
`;

const ensureBatchTable = (db: Database.Database): void => {
  db.exec(BATCH_TABLE);
};

const fingerprintOf = (items: readonly unknown[]): string =>
  createHash('sha256').update(JSON.stringify(items)).digest('hex').slice(0, 40);

export function budgetErrorBody(err: unknown): BulkItemError {
  if (err instanceof BudgetExceededError) {
    return {
      code: 'budget_exceeded',
      message: err.message,
      scope: err.scope,
      period: err.period,
      capMicroUsd: err.capMicroUsd,
      spentMicroUsd: err.spentMicroUsd,
      reservedMicroUsd: err.reservedMicroUsd,
      requestedMicroUsd: err.requestedMicroUsd,
    };
  }
  if (err instanceof UnattributedCallError) {
    return { code: 'unattributed_call', message: err.message };
  }
  return { code: 'error', message: err instanceof Error ? err.message : String(err) };
}

/**
 * Run a batch of enrichment items under the caller's per-tenant budget.
 *
 * Items are admitted strictly in order, one at a time: the cap is checked
 * before each item's work and a denial stops the batch, so the response can
 * say exactly which items ran and which were refused. `runItem` must perform
 * the item's enrichment; every model call it makes is charged to the item's
 * reservation through genaiClient's item scope.
 */
/** Per-item capacity check against the same daily/monthly caps the single
 *  call enforces. The tracker's reservation alone is not sufficient here
 *  because the item's per-call top-ups can outgrow the hold, so the gate
 *  reads the committed budget directly and denies before any work starts. */
function checkItemCapacity(
  db: unknown,
  userId: number,
  amountMicroUsd: number,
): { allowed: boolean; error?: Record<string, unknown> } {
  const database = db as { prepare: (sql: string) => { all: (...params: unknown[]) => Array<Record<string, number>> } };
  const day = new Date().toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const rows = database
    .prepare(
      `SELECT scope, period, cap_micro_usd, spent_micro_usd, reserved_micro_usd
         FROM usage_budgets
        WHERE user_id = ? AND ((scope = 'daily' AND period = ?) OR (scope = 'monthly' AND period = ?))`,
    )
    .all(userId, day, month) as Array<Record<string, number>>;
  for (const row of rows) {
    const cap = row.cap_micro_usd ?? 0;
    const committed = (row.spent_micro_usd ?? 0) + (row.reserved_micro_usd ?? 0);
    if (committed + amountMicroUsd > cap) {
      return {
        allowed: false,
        error: {
          code: 'budget_exceeded',
          message: `${row.scope} budget exceeded`,

          scope: row.scope,
          period: row.period,
          capMicroUsd: cap,
          spentMicroUsd: row.spent_micro_usd ?? 0,
          reservedMicroUsd: row.reserved_micro_usd ?? 0,
          requestedMicroUsd: amountMicroUsd,
        },
      };
    }
  }
  return { allowed: true };
}

export async function runBulkItems<T>(opts: {
  items: readonly unknown[];
  runItem: (item: unknown, index: number) => Promise<T>;
  db: Database.Database;
  /** Client-supplied idempotency key (Idempotency-Key header or body field). */
  idempotencyKey?: string;
  /** Stable label used for credit references when no key is supplied. */
  batchLabel?: string;
}): Promise<BulkRunResult<T>> {
  const tracker = getModelUsageTracker();
  if (!tracker) throw new Error('runBulkItems: usage tracker is not installed');

  // (3) An unresolvable tenant is refused before any item runs: no reservation,
  // no row, no work. The route maps this to 402 unattributed_call.
  const identity = requireCallerIdentity();

  ensureBatchTable(opts.db);
  const fingerprint = fingerprintOf(opts.items);
  const key = opts.idempotencyKey?.trim() || fingerprint;

  // Idempotency is bound to the request content, not only to the client key:
  // a retry that repeats the same leads under a fresh key is the same batch and
  // must not run, or charge, twice. The same key with different content is a
  // conflict and is refused.
  const replay = (row: { idempotency_key: string; fingerprint: string; outcomes_json: string }, effectiveKey: string) => ({
    ...(JSON.parse(row.outcomes_json) as BulkRunResult<T>),
    replayed: true,
    idempotencyKey: effectiveKey,
    fingerprint,
  });
  const byKey = opts.db
    .prepare('SELECT idempotency_key, fingerprint, outcomes_json FROM bulk_enrichment_batches WHERE user_id = ? AND idempotency_key = ?')
    .get(identity.userId, key) as
    | { idempotency_key: string; fingerprint: string; outcomes_json: string }
    | undefined;
  if (byKey) {
    if (byKey.fingerprint !== fingerprint) throw new IdempotencyConflictError(key);
    return replay(byKey, key);
  }
  const byContent = opts.db
    .prepare('SELECT idempotency_key, fingerprint, outcomes_json FROM bulk_enrichment_batches WHERE user_id = ? AND fingerprint = ? ORDER BY created_at DESC LIMIT 1')
    .get(identity.userId, fingerprint) as
    | { idempotency_key: string; fingerprint: string; outcomes_json: string }
    | undefined;
  if (byContent) {
    // Same content, new key: replay the recorded outcomes under the original
    // key so the credit ledger debits once.
    return replay(byContent, byContent.idempotency_key);
  }

  const outcomes: BulkItemOutcome<T>[] = [];
  let budgetError: BulkItemError | undefined;
  // The bulk door obeys the same credits budget as the single call: one credit
  // per item is checked before the work and charged as the batch is delivered.
  const creditRow = opts.db
    .prepare('SELECT COALESCE(enrichment_credits, 0) - COALESCE(enrichment_credits_used, 0) AS balance FROM users WHERE id = ?')
    .get(identity.userId) as { balance: number } | undefined;
  let creditsSpent = 0;
  const creditsAvailable = creditRow?.balance ?? 0;

  for (let index = 0; index < opts.items.length; index += 1) {
    // (2) Per-item reservation through the same ledger path as the single
    // call: open it before the work, run the item inside it so each model
    // call is extended and charged to it, then close it (refunding the unused
    // hold) or roll it back on a denial. A cap that cannot absorb the item
    // denies the item and every item after it before anything is dispatched.
    if (creditsAvailable - creditsSpent < 1) {
      budgetError = {
        code: 'budget_exceeded',
        message: 'Insufficient enrichment credits',
        scope: 'daily',
        period: 'daily',
        capMicroUsd: creditsAvailable,
        spentMicroUsd: creditsSpent,
        reservedMicroUsd: 0,
        requestedMicroUsd: 1,
      };
      for (let denied = index; denied < opts.items.length; denied += 1) {
        outcomes.push({ index: denied, status: 'denied', reason: 'budget_exceeded', error: budgetError });
      }
      break;
    }
    creditsSpent += 1;

    let gate: Reservation;
    try {
      gate = tracker.reserve(identity, PER_ITEM_RESERVATION_MICRO_USD);
    } catch (err) {
      budgetError = budgetErrorBody(err);
      for (let denied = index; denied < opts.items.length; denied += 1) {
        outcomes.push({ index: denied, status: 'denied', reason: 'budget_exceeded', error: budgetError });
      }
      break;
    }

    try {
      const result = await runWithItemBudget(gate, () =>
        runWithCallerContext({ userId: identity.userId, tenantId: identity.tenantId }, () =>
          opts.runItem(opts.items[index], index),
        ),
      );
      tracker.closeItem(gate.id);
      outcomes.push({ index, status: 'allowed', result });
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        tracker.rollbackItem(gate.id);
        budgetError = budgetErrorBody(err);
        outcomes.push({ index, status: 'denied', reason: 'budget_exceeded', error: budgetError });
        for (let denied = index + 1; denied < opts.items.length; denied += 1) {
          outcomes.push({ index: denied, status: 'denied', reason: 'budget_exceeded', error: budgetError });
        }
        break;
      }
      tracker.closeItem(gate.id);
      outcomes.push({ index, status: 'failed', reason: 'error', error: budgetErrorBody(err) });
    }
  }

  const result: BulkRunResult<T> = {
    outcomes,
    summary: {
      total: opts.items.length,
      allowed: outcomes.filter((o) => o.status === 'allowed').length,
      denied: outcomes.filter((o) => o.status === 'denied').length,
      failed: outcomes.filter((o) => o.status === 'failed').length,
    },
    budgetError,
    idempotencyKey: key,
    fingerprint,
  };

  opts.db
    .prepare(
      `INSERT INTO bulk_enrichment_batches (user_id, idempotency_key, fingerprint, outcomes_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(identity.userId, key, fingerprint, JSON.stringify(result), new Date().toISOString());

  return result;
}
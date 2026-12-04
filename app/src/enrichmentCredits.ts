import type Database from 'better-sqlite3';

export class InsufficientEnrichmentCreditsError extends Error {
  constructor(
    readonly balance: number,
    readonly needed: number,
  ) {
    super('Insufficient enrichment credits');
    this.name = 'InsufficientEnrichmentCreditsError';
  }
}

type LedgerItem = {
  index: number;
  email: boolean;
  phone: boolean;
  description: string;
};

let db: Database.Database | null = null;

/**
 * Bind the credit helpers to the server's database handle and make sure the
 * ledger's idempotency index exists. Call once, after the schema is created.
 */
export function initEnrichmentCredits(database: Database.Database): void {
  db = database;
  ensureLedgerReferenceIndex(database);
}

function getDb(): Database.Database {
  if (!db) throw new Error('Enrichment credit helpers: database not initialised');
  return db;
}

/**
 * Migration-safe creation of the unique ledger reference index.
 *
 * `reference_id` is the idempotency key of a charge, so it must be unique where
 * it is present. The index is partial so the many rows that legitimately carry
 * no reference (grants, refunds without a source debit) are unaffected.
 *
 * Legacy rows can already contain duplicates: the old waterfall passed the lead
 * id as the reference for both its email and its phone debit. Rows are financial
 * records and are never deleted here, so if duplicates exist the index is left
 * unbuilt and the condition is logged loudly instead of silently degraded.
 */
function ensureLedgerReferenceIndex(database: Database.Database): void {
  try {
    database.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_txn_reference ON credit_transactions(reference_id) WHERE reference_id IS NOT NULL',
    );
    return;
  } catch (err) {
    const duplicates = database
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT reference_id FROM credit_transactions
           WHERE reference_id IS NOT NULL
           GROUP BY reference_id HAVING COUNT(*) > 1
         )`,
      )
      .get() as { n: number };
    console.error(
      `[Credits] unique ledger reference index NOT created: ${duplicates?.n ?? '?'} duplicated reference_id(s) already present in credit_transactions`,
      (err as Error).message,
    );
  }
}

export function checkEnrichmentCredits(userId: number, needed: number): { hasCredits: boolean; balance: number; needed: number } {
  const row = getDb().prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as any;
  const balance = (row?.enrichment_credits ?? 0) - (row?.enrichment_credits_used ?? 0);
  return { hasCredits: balance >= needed, balance, needed };
}

const referenceFor = (batchId: string, item: LedgerItem): string =>
  `${batchId}:${item.index}:${item.email ? 'email' : 'phone'}`;

const existsReference = (database: Database.Database, referenceId: string): boolean =>
  Boolean(
    database
      .prepare('SELECT 1 FROM credit_transactions WHERE reference_id = ? LIMIT 1')
      .get(referenceId),
  );

/**
 * Low-level single charge. Must run inside the caller's transaction when the
 * whole batch is being charged, so the caller can check the batch up front.
 * Throws InsufficientEnrichmentCreditsError when the balance cannot cover `amount`.
 */
function insertDebit(
  database: Database.Database,
  userId: number,
  amount: number,
  type: string,
  description: string,
  referenceId: string | null,
): void {
  const row = database.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as any;
  if (!row) throw new Error(`unknown user ${userId}`);
  const balance = (row.enrichment_credits ?? 0) - (row.enrichment_credits_used ?? 0);
  if (balance < amount) throw new InsufficientEnrichmentCreditsError(balance, amount);
  database.prepare('UPDATE users SET enrichment_credits_used = enrichment_credits_used + ? WHERE id = ?').run(amount, userId);
  const refreshed = database.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as any;
  const balanceAfter = (refreshed?.enrichment_credits ?? 0) - (refreshed?.enrichment_credits_used ?? 0);
  database
    .prepare('INSERT INTO credit_transactions (user_id, amount, balance_after, type, description, reference_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, -amount, balanceAfter, type, description, referenceId);
}

/**
 * Charge one item. A reference that is already in the ledger is a no-op: the
 * reference is the idempotency key, so a retried charge cannot double-charge.
 * The per-item balance check also means a single debit can never push the
 * balance below zero on its own.
 */
export function debitEnrichmentCredits(
  userId: number,
  amount: number,
  type: string,
  description: string,
  referenceId?: string,
): void {
  const database = getDb();
  if (referenceId && existsReference(database, referenceId)) return;
  const run = database.transaction(() =>
    insertDebit(database, userId, amount, type, description, referenceId ?? null),
  );
  run();
}

export function grantEnrichmentCredits(userId: number, amount: number, type: string, description: string): void {
  getDb().prepare('UPDATE users SET enrichment_credits = enrichment_credits + ? WHERE id = ?').run(amount, userId);
  const row = getDb().prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as any;
  const balanceAfter = (row?.enrichment_credits ?? 0) - (row?.enrichment_credits_used ?? 0);
  getDb()
    .prepare('INSERT INTO credit_transactions (user_id, amount, balance_after, type, description) VALUES (?, ?, ?, ?, ?)')
    .run(userId, amount, balanceAfter, type, description);
}

// Refund (reverse) credits — undo a debit and log a credit reversal.
// The reversal row is POSITIVE: it is money back into the account, so the ledger
// sum stays equal to the balance. The reference is namespaced so a refund can
// never collide with the debit it reverses, and the whole reversal is one
// transaction so the counter and the row move together.
// Safe to call when nothing was charged: returns false without touching the ledger.
export function refundEnrichmentCredits(userId: number, amount: number, type: string, description: string, referenceId?: string): boolean {
  const database = getDb();
  const refundRef = referenceId ? `refund:${referenceId}` : null;
  const run = database.transaction((): boolean => {
    if (refundRef && existsReference(database, refundRef)) return false;
    const row = database.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as any;
    const used = row?.enrichment_credits_used ?? 0;
    if (used < amount) return false;
    database.prepare('UPDATE users SET enrichment_credits_used = enrichment_credits_used - ? WHERE id = ?').run(amount, userId);
    const refreshed = database.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as any;
    const balanceAfter = (refreshed?.enrichment_credits ?? 0) - (refreshed?.enrichment_credits_used ?? 0);
    database
      .prepare('INSERT INTO credit_transactions (user_id, amount, balance_after, type, description, reference_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId, amount, balanceAfter, 'refund', description, refundRef);
    return true;
  });
  return run();
}

/**
 * Atomically charge every item actually delivered by a bulk enrichment batch.
 * The balance check and all debits run in one SQLite transaction, so a batch is
 * never partly paid: either every delivered item is debited, or nothing is and
 * the caller is refused (402). Each ledger row gets a unique reference derived
 * from the batch id and the delivered item's index. Re-running the same batchId
 * is a no-op for items already charged, which makes a retry safe.
 */
export function debitEnrichmentBatch(userId: number, items: LedgerItem[], batchId: string): void {
  const database = getDb();
  const chargeBatch = database.transaction(() => {
    const row = database.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as any;
    if (!row) throw new Error(`unknown user ${userId}`);
    const balance = (row.enrichment_credits ?? 0) - (row.enrichment_credits_used ?? 0);
    const todo = items.filter(
      (item) => (item.email || item.phone) && !existsReference(database, referenceFor(batchId, item)),
    );
    const needed = todo.reduce((sum, item) => sum + (item.email ? 1 : 0) + (item.phone ? 5 : 0), 0);
    if (needed > balance) throw new InsufficientEnrichmentCreditsError(balance, needed);
    for (const item of todo) {
      if (item.email) {
        insertDebit(database, userId, 1, 'bulk_enrichment', item.description, referenceFor(batchId, item));
      }
      if (item.phone) {
        insertDebit(database, userId, 5, 'bulk_enrichment', item.description, referenceFor(batchId, item));
      }
    }
  });
  chargeBatch();
}
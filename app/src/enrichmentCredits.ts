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

/**
 * The ledger reference for ONE field of one delivered item.
 *
 * The field is part of the key, not just the item index: a single item can
 * deliver both an email (1 credit) and a phone (5 credits), and those are two
 * separate charges, each of which must be idempotent on its own. Deriving the
 * key from "email if present else phone" handed both inserts the same string,
 * so the phone insert hit the ledger's unique reference index and rolled the
 * whole batch back (or, on a ledger without that index, could be skipped or
 * double-counted on retry). Email-only and phone-only items keep exactly the
 * reference they always had: `<batchId>:<index>:email` / `<batchId>:<index>:phone`.
 */
const referenceFor = (batchId: string, item: LedgerItem, field: 'email' | 'phone'): string =>
  `${batchId}:${item.index}:${field}`;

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
 *
 * The reference check runs INSIDE the transaction (L9.13): checking it before
 * the transaction let two concurrent requests for the same item both pass the
 * check at an await boundary and race into insertDebit. better-sqlite3
 * transactions run synchronously, so a check inside the transaction is the
 * single-settle invariant — the first request posts the debit, a concurrent
 * duplicate sees the reference and posts nothing.
 *
 * Returns true when this call posted the debit, false when it was a duplicate
 * no-op. Callers that must refund only a charge they actually posted use this.
 */
export function debitEnrichmentCredits(
  userId: number,
  amount: number,
  type: string,
  description: string,
  referenceId?: string,
): boolean {
  const database = getDb();
  const run = database.transaction((): boolean => {
    if (referenceId && existsReference(database, referenceId)) return false;
    insertDebit(database, userId, amount, type, description, referenceId ?? null);
    return true;
  });
  return run();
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
 * the caller is refused (402). Each field of each delivered item gets its own
 * reference derived from the batch id, the item index and the field:
 * `<batchId>:<index>:email` for the 1-credit email, `<batchId>:<index>:phone`
 * for the 5-credit phone. An item can carry both, and each is idempotent on its
 * own, so re-running the same batchId charges 0 more for what is already in the
 * ledger and only what is still owed.
 */
export function debitEnrichmentBatch(userId: number, items: LedgerItem[], batchId: string): void {
  const database = getDb();
  const chargeBatch = database.transaction(() => {
    const row = database.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as any;
    if (!row) throw new Error(`unknown user ${userId}`);
    const balance = (row.enrichment_credits ?? 0) - (row.enrichment_credits_used ?? 0);
    // Charges this item still owes: one per field, each under that field's own
    // reference. A field already in the ledger is not owed again, so a retry
    // resumes instead of redoing the field that was paid.
    const pendingFor = (item: LedgerItem): { referenceId: string; amount: number }[] => {
      const pending: { referenceId: string; amount: number }[] = [];
      if (item.email && !existsReference(database, referenceFor(batchId, item, 'email'))) {
        pending.push({ referenceId: referenceFor(batchId, item, 'email'), amount: 1 });
      }
      if (item.phone && !existsReference(database, referenceFor(batchId, item, 'phone'))) {
        pending.push({ referenceId: referenceFor(batchId, item, 'phone'), amount: 5 });
      }
      return pending;
    };
    const owed = items
      .filter((item) => item.email || item.phone)
      .map((item) => ({ item, debits: pendingFor(item) }))
      .filter((entry) => entry.debits.length > 0);
    const needed = owed.reduce((sum, entry) => sum + entry.debits.reduce((sum, debit) => sum + debit.amount, 0), 0);
    if (needed > balance) throw new InsufficientEnrichmentCreditsError(balance, needed);
    for (const { item, debits } of owed) {
      for (const { referenceId, amount } of debits) {
        insertDebit(database, userId, amount, 'bulk_enrichment', item.description, referenceId);
      }
    }
  });
  chargeBatch();
}
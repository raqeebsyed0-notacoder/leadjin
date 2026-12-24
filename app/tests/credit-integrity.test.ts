import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';
import {
  debitEnrichmentBatch,
  grantEnrichmentCredits,
  initEnrichmentCredits,
  refundEnrichmentCredits,
} from '../src/enrichmentCredits.js';

/**
 * R-02 — enrichment credit overdraw and refund sign.
 *
 * (a) a refund row must be POSITIVE and the ledger sum must equal the balance
 * (b) a batch whose total exceeds the balance must be refused whole: balance >= 0
 *     and no partial debits
 * (c) a repeated charge with the same reference must not double-charge
 *
 * The harness database is opened the same way tests/enrich-credit-guard.test.ts
 * does: TEST_DB_PATH || DATABASE_PATH || <app>/data/test-gate1.db. No private
 * scratch path, and no network or provider call anywhere in this file.
 */

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3171';
const DB_PATH =
  process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH ||
  process.env.DATABASE_PATH ||
  resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type Session = { token: string; id: number };

async function register(): Promise<Session> {
  const email = `r02_${unique()}@example.test`;
  const password = `pw-${unique()}-Ab9!`;
  const res = await request(API_URL).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.token, 'register must return a token').toBeTruthy();
  const me = await request(API_URL).get('/api/auth/me').set(auth(res.body.token));
  const user = me.body?.user ?? me.body;
  expect(user?.id, '/api/auth/me must expose the user id').toBeTruthy();
  return { token: res.body.token, id: Number(user.id) };
}

function openDb(): Database.Database {
  return new Database(DB_PATH);
}

function setBalance(userId: number, credits: number, used = 0): void {
  const db = openDb();
  try {
    db.prepare('UPDATE users SET enrichment_credits = ?, enrichment_credits_used = ? WHERE id = ?').run(credits, used, userId);
  } finally {
    db.close();
  }
}

function balanceOf(userId: number): { credits: number; used: number; balance: number } {
  const db = openDb();
  try {
    const row = db.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as any;
    const credits = row?.enrichment_credits ?? 0;
    const used = row?.enrichment_credits_used ?? 0;
    return { credits, used, balance: credits - used };
  } finally {
    db.close();
  }
}

type LedgerRow = { id: number; amount: number; type: string; reference_id: string | null; description: string | null };

function ledger(userId: number, type?: string): LedgerRow[] {
  const db = openDb();
  try {
    return db
      .prepare(
        `SELECT id, amount, type, reference_id, description FROM credit_transactions
         WHERE user_id = ?${type ? ' AND type = ?' : ''} ORDER BY id`,
      )
      .all(userId, ...(type ? [type] : [])) as LedgerRow[];
  } finally {
    db.close();
  }
}

const sum = (rows: LedgerRow[]) => rows.reduce((s, r) => s + r.amount, 0);

function seedPersonCache(name: string, domain: string, email: string): void {
  const db = openDb();
  try {
    db.prepare(
      `INSERT OR REPLACE INTO person_cache
         (name, title, company_name, domain, email, email_verified, linkedin_url, phone, city, industry, crawled_at)
       VALUES (?, 'Engineer', 'Acme Test Co', ?, ?, 1, NULL, NULL, 'Riyadh', 'IT', CURRENT_TIMESTAMP)`,
    ).run(name, domain, email);
  } finally {
    db.close();
  }
}

describe('R-02 credit integrity', () => {
  it('(a) a refund row is POSITIVE and the ledger sum equals the balance after the refund', () => {
    const db = openDb();
    try {
      initEnrichmentCredits(db);
      const userId = 900000001 + Math.floor(Math.random() * 100000);
      db.prepare(
        "INSERT OR IGNORE INTO users (id, email, password_hash, is_founder, enrichment_credits, enrichment_credits_used, monthly_searches_used, monthly_reset_date, created_at) VALUES (?, ?, 'x', 0, 0, 0, 0, '', CURRENT_TIMESTAMP)",
      ).run(userId, `r02_${unique()}@example.test`);

      grantEnrichmentCredits(userId, 10, 'test_grant', 'test grant');
      const batchId = `batch-debit-${unique()}`;
      debitEnrichmentBatch(
        userId,
        [
          { index: 0, email: true, phone: false, description: 'test debit A' },
          { index: 1, email: true, phone: false, description: 'test debit B' },
        ],
        batchId,
      );

      const refunded = refundEnrichmentCredits(userId, 2, 'bulk_enrichment', 'test debit reversal', batchId);
      expect(refunded, 'refund of a charged amount must succeed').toBe(true);

      const rows = ledger(userId);
      const refundRows = rows.filter((r) => r.type === 'refund');
      expect(refundRows, 'a refund ledger row must exist').toHaveLength(1);
      expect(
        refundRows[0].amount,
        `a refund must be credited back, got amount ${refundRows[0].amount} (negative reads as another debit)`,
      ).toBeGreaterThan(0);

      const balance = balanceOf(userId).balance;
      expect(
        sum(rows),
        `ledger sum (${sum(rows)}) must equal the account balance (${balance})`,
      ).toBe(balance);
      expect(balance).toBe(10);
    } finally {
      db.close();
    }
  });

  it('(b) a batch whose total exceeds the balance is refused whole: no partial debits, balance never negative', () => {
    const db = openDb();
    try {
      initEnrichmentCredits(db);
      const userId = 910000001 + Math.floor(Math.random() * 100000);
      db.prepare(
        "INSERT OR IGNORE INTO users (id, email, password_hash, is_founder, enrichment_credits, enrichment_credits_used, monthly_searches_used, monthly_reset_date, created_at) VALUES (?, ?, 'x', 0, 0, 0, 0, '', CURRENT_TIMESTAMP)",
      ).run(userId, `r02_${unique()}@example.test`);
      grantEnrichmentCredits(userId, 10, 'test_grant', 'test grant');

      const items = [
        { index: 0, email: true, phone: true, description: 'lead A' },
        { index: 1, email: true, phone: true, description: 'lead B' },
      ];
      // 1 + 5 + 1 + 5 = 12 credits needed against a balance of 10.
      expect(() => debitEnrichmentBatch(userId, items, 'batch-overdraw')).toThrow();

      const after = balanceOf(userId);
      expect(after.balance, `a refused batch must not debit anything, balance is ${after.balance}`).toBe(10);
      expect(after.balance, 'balance must never go negative').toBeGreaterThanOrEqual(0);
      const newRows = ledger(userId).filter((r) => r.type === 'bulk_enrichment');
      expect(newRows, 'no item of a refused batch may be debited').toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('(b2) the bulk HTTP route refuses an over-budget batch with 402 and debits nothing', async () => {
      const user = await register();
      setBalance(user.id, 1, 0);
      const marker = unique();
      const leadA = { name: `R02 A ${marker}`, company: 'Acme Test Co', domain: `r02a-${marker}.example.test` };
      const leadB = { name: `R02 B ${marker}`, company: 'Beta Test Co', domain: `r02b-${marker}.example.test` };
      seedPersonCache(leadA.name, leadA.domain, `a@${leadA.domain}`);
      seedPersonCache(leadB.name, leadB.domain, `b@${leadB.domain}`);

      const before = ledger(user.id, 'bulk_enrichment');
      const beforeBalance = balanceOf(user.id).balance;

      // enrich-v2/bulk is the cache-backed bulk path and shares debitEnrichmentBatch
      // with the legacy route; the legacy route's backend performs live provider
      // lookups, which this lane does not call.
      const res = await request(API_URL)
        .post('/api/leads/enrich-v2/bulk')
        .set(auth(user.token))
        .send({ leads: [leadA, leadB] });

      expect(
        res.status,
        `over-budget batch was served: HTTP ${res.status} body=${JSON.stringify(res.body)}`,
      ).toBe(402);
      expect(ledger(user.id, 'bulk_enrichment'), 'no enrichment ledger row may be written').toEqual(before);
      expect(balanceOf(user.id).balance, 'balance must not change').toBe(beforeBalance);
      expect(balanceOf(user.id).balance).toBeGreaterThanOrEqual(0);
    }, 30000);

  it('(c) a repeated charge with the same reference is deduplicated, and the ledger enforces it', () => {
    const db = openDb();
    try {
      initEnrichmentCredits(db);
      const userId = 920000001 + Math.floor(Math.random() * 100000);
      db.prepare(
        "INSERT OR IGNORE INTO users (id, email, password_hash, is_founder, enrichment_credits, enrichment_credits_used, monthly_searches_used, monthly_reset_date, created_at) VALUES (?, ?, 'x', 0, 0, 0, 0, '', CURRENT_TIMESTAMP)",
      ).run(userId, `r02_${unique()}@example.test`);
      grantEnrichmentCredits(userId, 10, 'test_grant', 'test grant');

      const batchId = `batch-retry-${unique()}`;
      const items = [{ index: 0, email: true, phone: false, description: 'lead A' }];
      debitEnrichmentBatch(userId, items, batchId);
      debitEnrichmentBatch(userId, items, batchId); // retry of the same batch

      const after = balanceOf(userId);
      expect(after.balance, 'a retried batch must not double-charge').toBe(9);
      const charged = ledger(userId).filter((r) => r.type === 'bulk_enrichment');
      expect(charged, 'exactly one debit per delivered item').toHaveLength(1);
      expect(charged[0].reference_id).toBe(`${batchId}:0:email`);

      // The ledger itself must reject a second row with the same reference.
      expect(() =>
        db.prepare(
          'INSERT INTO credit_transactions (user_id, amount, balance_after, type, description, reference_id) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(userId, -1, after.balance, 'bulk_enrichment', 'duplicate', `${batchId}:0:email`),
      ).toThrow(/UNIQUE|unique/i);
    } finally {
      db.close();
    }
  });

  it('(c2) a zero-balance caller is refused before enrichment and nothing is debited', async () => {
    // The single-lead waterfall cannot run offline (its provider path performs
    // live lookups), so this pins the route-level guard that must fire before
    // any provider call, and that the refusal leaves no debit behind.
    const user = await register();
    setBalance(user.id, 0, 0);

    const res = await request(API_URL)
      .post('/api/leads/enrich-waterfall')
      .set(auth(user.token))
      .send({ name: 'R02 Waterfall', company: 'Zero Credit Co', domain: 'r02-zero.example.test' });

    expect(res.status).toBe(402);
    expect(balanceOf(user.id).balance).toBe(0);
    expect(ledger(user.id, 'email_enrichment')).toHaveLength(0);
  });
});
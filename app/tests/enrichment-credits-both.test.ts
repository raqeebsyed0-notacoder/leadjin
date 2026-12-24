import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';
import {
  debitEnrichmentBatch,
  grantEnrichmentCredits,
  initEnrichmentCredits,
} from '../src/enrichmentCredits.js';

/**
 * Email + phone enrichment must be charged 1 + 5 under TWO distinct ledger
 * references: `<batchId>:<index>:email` and `<batchId>:<index>:phone`.
 *
 * The old helper derived one reference per item (`...:<index:email|phone>` by
 * testing which field was truthy), so an item that delivered both fields passed
 * the same reference to both debit inserts. With the ledger's unique reference
 * index in place the phone insert then threw a UNIQUE violation and the whole
 * batch rolled back — the item could never be charged at all. Without the index
 * the phone charge would have been a second row under the email key and would
 * have been silently skipped (or double counted) on retry.
 *
 * The ledger, not the API, is the thing under test here: `debitEnrichmentBatch`
 * is the exact function the server routes call, and the row is the unit of
 * money.
 */

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3701';
const DB_PATH =
  process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH ||
  process.env.DATABASE_PATH ||
  resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type LedgerRow = { id: number; amount: number; type: string; reference_id: string | null; description: string | null };

async function registerUser(): Promise<{ id: number; token: string }> {
  const email = `ref-${unique()}@example.test`;
  const password = `pw-${unique()}-Ab9!`;
  const res = await request(API_URL).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.token, 'register must return a token').toBeTruthy();
  const me = await request(API_URL).get('/api/auth/me').set(auth(res.body.token));
  const user = me.body?.user ?? me.body;
  expect(user?.id, '/api/auth/me must expose the user id').toBeTruthy();
  return { id: Number(user.id), token: res.body.token };
}

function openDb(): Database.Database {
  return new Database(DB_PATH);
}

function balanceOf(userId: number): number {
  const db = openDb();
  try {
    const row = db.prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?').get(userId) as any;
    return (row?.enrichment_credits ?? 0) - (row?.enrichment_credits_used ?? 0);
  } finally {
    db.close();
  }
}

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

function newUser(userId: number): void {
  harness.prepare(
    "INSERT OR IGNORE INTO users (id, email, password_hash, is_founder, enrichment_credits, enrichment_credits_used, monthly_searches_used, monthly_reset_date, created_at) VALUES (?, ?, 'x', 0, 0, 0, 0, '', CURRENT_TIMESTAMP)",
  ).run(userId, `ref-${unique()}@example.test`);
  grantEnrichmentCredits(userId, 100, 'test_grant', 'test grant');
}

const both = { index: 0, email: true, phone: true, description: 'lead with email and phone' };

let harness: Database.Database;

describe('enrichment credits: email and phone debits under distinct references', () => {
  beforeAll(() => {
    // The harness database is the one the throwaway service owns on its port.
    // One handle stays open for the file so the module-level credit helper is
    // bound to a live connection for the whole run.
    harness = openDb();
    initEnrichmentCredits(harness);
  });

  afterAll(() => {
    harness.close();
  });

  it('(1) an item with both email and phone is charged 1 + 5 under two distinct references', () => {
    const userId = 930000001 + Math.floor(Math.random() * 100000);
    newUser(userId);

    const batchId = `batch-both-${unique()}`;
    debitEnrichmentBatch(userId, [both], batchId);

    const charged = ledger(userId, 'bulk_enrichment');
    expect(charged, 'both fields must be charged: two rows, not one').toHaveLength(2);
    expect(
      charged.map((r) => r.amount).sort((a, b) => a - b),
      'the two debits must total 1 (email) + 5 (phone) = 6 credits',
    ).toEqual([-5, -1]);
    expect(balanceOf(userId), 'balance must be 100 - 6').toBe(94);
    expect(ledger(userId, 'bulk_enrichment').reduce((s, r) => s + r.amount, 0)).toBe(-6);

    const emailRow = charged.find((r) => r.reference_id === `${batchId}:0:email`);
    const phoneRow = charged.find((r) => r.reference_id === `${batchId}:0:phone`);
    expect(emailRow, `expected the email debit to be ${batchId}:0:email, got ${JSON.stringify(charged.map((r) => r.reference_id))}`).toBeDefined();
    expect(phoneRow, `expected the phone debit to be ${batchId}:0:phone, got ${JSON.stringify(charged.map((r) => r.reference_id))}`).toBeDefined();
    expect(emailRow?.reference_id).not.toBe(phoneRow?.reference_id);
    expect(emailRow?.amount).toBe(-1);
    expect(phoneRow?.amount).toBe(-5);
  });

  it('(2) a retry of the same batch charges 0 more', () => {
    const userId = 931000001 + Math.floor(Math.random() * 100000);
    newUser(userId);

    const batchId = `batch-retry-${unique()}`;
    debitEnrichmentBatch(userId, [both], batchId);
    debitEnrichmentBatch(userId, [both], batchId); // retry of the same batch

    const charged = ledger(userId, 'bulk_enrichment');
    expect(charged, 'a retried batch must not add rows').toHaveLength(2);
    expect(charged.map((r) => r.reference_id).sort()).toEqual([`${batchId}:0:email`, `${batchId}:0:phone`]);
    expect(balanceOf(userId), 'a retried batch must not double-charge').toBe(94);
  });

  it('(3) an email-only item is unchanged: one 1-credit debit under the original reference', () => {
    const userId = 932000001 + Math.floor(Math.random() * 100000);
    newUser(userId);

    const batchId = `batch-email-${unique()}`;
    debitEnrichmentBatch(userId, [{ index: 0, email: true, phone: false, description: 'email only' }], batchId);

    const charged = ledger(userId, 'bulk_enrichment');
    expect(charged).toHaveLength(1);
    expect(charged[0].reference_id).toBe(`${batchId}:0:email`);
    expect(charged[0].amount).toBe(-1);
    expect(balanceOf(userId)).toBe(99);
  });

  it('(3b) a phone-only item keeps its original single 5-credit reference', () => {
    const userId = 933000001 + Math.floor(Math.random() * 100000);
    newUser(userId);

    const batchId = `batch-phone-${unique()}`;
    debitEnrichmentBatch(userId, [{ index: 0, email: false, phone: true, description: 'phone only' }], batchId);

    const charged = ledger(userId, 'bulk_enrichment');
    expect(charged).toHaveLength(1);
    expect(charged[0].reference_id).toBe(`${batchId}:0:phone`);
    expect(charged[0].amount).toBe(-5);
    expect(balanceOf(userId)).toBe(95);
  });

  it('(4) a mixed batch charges every item\'s fields separately and keeps the total 1 + 5 + 1 + 5 + 5', () => {
    const userId = 934000001 + Math.floor(Math.random() * 100000);
    newUser(userId);

    const batchId = `batch-mixed-${unique()}`;
    const items = [
      { index: 0, email: true, phone: true, description: 'both' },
      { index: 1, email: true, phone: false, description: 'email only' },
      { index: 2, email: false, phone: true, description: 'phone only' },
    ];
    debitEnrichmentBatch(userId, items, batchId);

    const charged = ledger(userId, 'bulk_enrichment');
    expect(charged, 'one row per field, not per item').toHaveLength(4);
    expect(charged.map((r) => r.amount).sort((a, b) => a - b)).toEqual([-5, -5, -1, -1]);
    expect(balanceOf(userId)).toBe(100 - 12);
    expect(charged.map((r) => r.reference_id).sort()).toEqual(
      [`${batchId}:0:email`, `${batchId}:0:phone`, `${batchId}:1:email`, `${batchId}:2:phone`],
    );
  });
});
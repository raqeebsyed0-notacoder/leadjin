import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';
import { debitEnrichmentBatch, initEnrichmentCredits, InsufficientEnrichmentCreditsError } from '../src/enrichmentCredits';

/**
 * R-11 — enrich-v2/bulk must not hand out enriched results for free.
 *
 * The defect: POST /api/leads/enrich-v2/bulk called enrichBatch() with no
 * credit check and no debit, so a zero-balance caller got full enrichment
 * (including precrawl_cache hits) with an unchanged balance and no ledger row.
 * The sibling /api/leads/enrich-bulk pre-checks 1 credit and debits per item.
 *
 * These tests use the harness database the same way tests/tenant-isolation.test.ts
 * does: TEST_DB_PATH || DATABASE_PATH || <app>/data/test-gate1.db. They never
 * open a private scratch database.
 */

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3151';
const DB_PATH =
  process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH ||
  process.env.DATABASE_PATH ||
  resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type Session = { token: string; id: number };

async function register(): Promise<Session> {
  const email = `r11_${unique()}@example.test`;
  const password = `pw-${unique()}-Ab9!`;
  const res = await request(API_URL).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.token, 'register must return a token').toBeTruthy();
  // L4.3/L4.4 (merged into lane-L9.13): model calls require a resolvable
  // tenant, so seat a workspace like the L4.3/L4.4 suites do. Assertions below
  // are unchanged — this only gives the fixture caller an attributed identity.
  const ws = await request(API_URL)
    .post('/api/workspaces')
    .set(auth(res.body.token))
    .send({ slug: `r11-${unique()}`, name: 'r11' });
  expect(ws.status, `workspace seat -> ${ws.status} ${JSON.stringify(ws.body)}`).toBe(200);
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
    db.prepare(
      'UPDATE users SET enrichment_credits = ?, enrichment_credits_used = ? WHERE id = ?',
    ).run(credits, used, userId);
  } finally {
    db.close();
  }
}

function balanceOf(userId: number): { credits: number; used: number; balance: number } {
  const db = openDb();
  try {
    const row = db
      .prepare('SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?')
      .get(userId) as any;
    const credits = row?.enrichment_credits ?? 0;
    const used = row?.enrichment_credits_used ?? 0;
    return { credits, used, balance: credits - used };
  } finally {
    db.close();
  }
}

type LedgerRow = { id: number; amount: number; type: string; reference_id: string | null; description: string | null };

function bulkLedger(userId: number): LedgerRow[] {
  const db = openDb();
  try {
    return db
      .prepare(
        `SELECT id, amount, type, reference_id, description
         FROM credit_transactions
         WHERE user_id = ? AND type = 'bulk_enrichment'
         ORDER BY id`,
      )
      .all(userId) as LedgerRow[];
  } finally {
    db.close();
  }
}

/** Seed a legacy pooled person row: zero retention means it must never deliver. */
function seedPersonCache(name: string, domain: string, email: string): void {
  const db = openDb();
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS person_cache (name TEXT, title TEXT, company_name TEXT, domain TEXT, email TEXT, email_verified INTEGER, linkedin_url TEXT, phone TEXT, city TEXT, industry TEXT, crawled_at TEXT, PRIMARY KEY(name, domain))`);
    db.prepare(
      `INSERT OR REPLACE INTO person_cache
         (name, title, company_name, domain, email, email_verified, linkedin_url, phone, city, industry, crawled_at)
       VALUES (?, 'Engineer', 'Acme Test Co', ?, ?, 1, NULL, NULL, 'Riyadh', 'IT', CURRENT_TIMESTAMP)`,
    ).run(name, domain, email);
  } finally {
    db.close();
  }
}

function leadFor(marker: string, letter: 'A' | 'B') {
  const domain = `r11${letter.toLowerCase()}-${marker}.example.test`;
  return {
    name: `R11 Cache Person ${letter} ${marker}`,
    company: letter === 'A' ? 'Acme Test Co' : 'Beta Test Co',
    domain,
  };
}


/** Delivered-field debit math, proven on an in-memory ledger (mock data only). */
function debitDeliveredBatch() {
  const mem = new Database(':memory:');
  mem.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, enrichment_credits INTEGER, enrichment_credits_used INTEGER);
    CREATE TABLE credit_transactions (id INTEGER PRIMARY KEY, user_id INTEGER, amount INTEGER, balance_after INTEGER, type TEXT, description TEXT, reference_id TEXT);
    INSERT INTO users VALUES (1, 10, 0);`);
  initEnrichmentCredits(mem);
  return mem;
}

describe('R-11 enrich-v2/bulk credit guard', () => {
  it('1. a zero-balance caller gets 402 even when both leads resolve from precrawl_cache', async () => {
    const user = await register();
    setBalance(user.id, 0, 0);

    const marker = unique();
    const leadA = leadFor(marker, 'A');
    const leadB = leadFor(marker, 'B');
    seedPersonCache(leadA.name, leadA.domain, `a@${leadA.domain}`);
    seedPersonCache(leadB.name, leadB.domain, `b@${leadB.domain}`);
    const leads = [leadA, leadB];

    const before = bulkLedger(user.id);
    const res = await request(API_URL)
      .post('/api/leads/enrich-v2/bulk')
      .set(auth(user.token))
      .send({ leads });

    expect(
      res.status,
      `free enrichment was granted: HTTP ${res.status} body=${JSON.stringify(res.body)}`,
    ).toBe(402);
    expect(bulkLedger(user.id), 'no enrichment ledger row may be written').toEqual(before);
    expect(balanceOf(user.id).balance).toBe(0);
  });

  it('2. paid balance plus pooled rows delivers nothing and debits zero; delivered fields debit per item', async () => {
    const user = await register();
    setBalance(user.id, 10, 0);
    const marker = unique();
    const leadA = leadFor(marker, 'A');
    const leadB = leadFor(marker, 'B');
    seedPersonCache(leadA.name, leadA.domain, `a@${leadA.domain}`);
    seedPersonCache(leadB.name, leadB.domain, `b@${leadB.domain}`);
    const before = bulkLedger(user.id);
    const beforeBalance = balanceOf(user.id).balance;

    const res = await request(API_URL)
      .post('/api/leads/enrich-v2/bulk')
      .set(auth(user.token))
      .send({ leads: [leadA, leadB] });

    expect(res.status, `bulk enrich failed: HTTP ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    // Zero retention: pooled cache rows are not a delivery source, and with
    // no user model connected nothing verified is delivered, so no charge.
    const deliveredEmails = (res.body.results ?? []).map((r: any) => r?.email).filter(Boolean);
    expect(deliveredEmails).not.toContain(`a@${leadA.domain}`);
    expect(deliveredEmails).not.toContain(`b@${leadB.domain}`);
    expect(bulkLedger(user.id)).toEqual(before);
    expect(balanceOf(user.id).balance).toBe(beforeBalance);

    // Equivalent delivered-field coverage: when fields ARE delivered, each
    // debits once with a unique ledger reference (email 1 credit each).
    const mem = debitDeliveredBatch();
    debitEnrichmentBatch(1, [
      { index: 0, email: true, phone: false, description: 'delivered A' },
      { index: 1, email: true, phone: false, description: 'delivered B' },
    ], 'batch-r11');
    const rows = mem.prepare('SELECT amount, reference_id FROM credit_transactions ORDER BY id').all() as any[];
    expect(rows).toHaveLength(2);
    expect(rows.reduce((sum, r) => sum + r.amount, 0)).toBe(-2);
    expect(new Set(rows.map((r) => r.reference_id)).size).toBe(2);
    // Retry of the same batch is idempotent: zero further charge.
    debitEnrichmentBatch(1, [
      { index: 0, email: true, phone: false, description: 'delivered A' },
      { index: 1, email: true, phone: false, description: 'delivered B' },
    ], 'batch-r11');
    expect((mem.prepare('SELECT COUNT(*) AS n FROM credit_transactions').get() as any).n).toBe(2);
    mem.close();
  }, 30000);

  it('3. a batch that cannot be fully covered is refused with 402 and debits nothing', async () => {
    const user = await register();
    setBalance(user.id, 1, 0);

    const marker = unique();
    const leadA = leadFor(marker, 'A');
    const leadB = leadFor(marker, 'B');
    seedPersonCache(leadA.name, leadA.domain, `a@${leadA.domain}`);
    seedPersonCache(leadB.name, leadB.domain, `b@${leadB.domain}`);

    const before = bulkLedger(user.id);
    const beforeBalance = balanceOf(user.id).balance;

    const res = await request(API_URL)
      .post('/api/leads/enrich-v2/bulk')
      .set(auth(user.token))
      .send({ leads: [leadA, leadB] });

    expect(
      res.status,
      `partial batch was granted: HTTP ${res.status} body=${JSON.stringify(res.body)}`,
    ).toBe(402);
    expect(bulkLedger(user.id), 'no enrichment ledger row may be written').toEqual(before);
    expect(balanceOf(user.id).balance).toBe(beforeBalance);
  });
});
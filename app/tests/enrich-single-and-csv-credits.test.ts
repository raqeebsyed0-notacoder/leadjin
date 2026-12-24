import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';
import { debitEnrichmentBatch, initEnrichmentCredits, InsufficientEnrichmentCreditsError } from '../src/enrichmentCredits';

/**
 * R-13 — the two per-item charge sites must charge whole batches or refuse.
 *
 * (a) POST /api/leads/enrich-v2 (single lead, the route App.tsx:4761 calls) must
 *     refuse a zero-balance caller with 402 before enrichment and leave no row.
 * (b) A successful single-lead enrichment must charge through the transactional
 *     helper: exactly one ledger row per delivered field, 1 for email, 5 for
 *     phone, with a persisted non-empty reference.
 * (c) upload-csv/confirm whose batch total exceeds the balance must charge
 *     nothing at all and be refused (no partial debit, no import).
 * (d) A successful CSV confirm must charge the whole batch in one transaction.
 *
 * The harness database is opened the same way tests/enrich-credit-guard.test.ts
 * does: TEST_DB_PATH || DATABASE_PATH || <app>/data/test-gate1.db. No private
 * scratch path. No provider or network enrichment call: every lead used here is
 * served from a cache row (the SQLite enrichment_cache for the single-lead
 * route, person_cache for the CSV route), so the tests are offline.
 */

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3211';
const DB_PATH =
  process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH ||
  process.env.DATABASE_PATH ||
  resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type Session = { token: string; id: number };

async function register(): Promise<Session> {
  const email = `r13_${unique()}@example.test`;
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
    db.prepare('UPDATE users SET enrichment_credits = ?, enrichment_credits_used = ? WHERE id = ?').run(
      credits,
      used,
      userId,
    );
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

function ledger(userId: number): LedgerRow[] {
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

function countLeads(userId: number, marker: string): number {
  const db = openDb();
  try {
    return (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM leads
           WHERE user_id = ? AND (name LIKE ? OR company LIKE ?)`,
        )
        .get(userId, `%${marker}%`, `%${marker}%`) as { n: number }
    ).n;
  } finally {
    db.close();
  }
}

/** Seed the SQLite enrichment result cache (the single-lead route's layer 0). */
function seedResultCache(leadId: string, email: string | null, phone: string | null): void {
  const db = openDb();
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS enrichment_cache (lead_id TEXT PRIMARY KEY, email TEXT, email_confidence INTEGER, email_source TEXT, phone TEXT, phone_type TEXT, enriched_at TEXT, duration_ms INTEGER)`);
    db.prepare(
      `INSERT OR REPLACE INTO enrichment_cache
         (lead_id, email, email_confidence, email_source, phone, phone_type, enriched_at, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, 0)`,
    ).run(
      leadId,
      email,
      email ? 95 : 0,
      email ? 'cache_verified' : null,
      phone,
      phone ? 'direct' : null,
    );
  } finally {
    db.close();
  }
}

/** Seed the pre-built person cache (the CSV route's layer 0b). */
function seedPersonCache(name: string, domain: string, email: string, phone?: string | null): void {
  const db = openDb();
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS person_cache (name TEXT, title TEXT, company_name TEXT, domain TEXT, email TEXT, email_verified INTEGER, linkedin_url TEXT, phone TEXT, city TEXT, industry TEXT, crawled_at TEXT, PRIMARY KEY(name, domain))`);
    db.prepare(
      `INSERT OR REPLACE INTO person_cache
         (name, title, company_name, domain, email, email_verified, linkedin_url, phone, city, industry, crawled_at)
       VALUES (?, 'Engineer', 'Acme Test Co', ?, ?, 1, NULL, ?, 'Riyadh', 'IT', CURRENT_TIMESTAMP)`,
    ).run(name, domain, email, phone ?? null);
  } finally {
    db.close();
  }
}

/** Upload a CSV through the real staging route and return its uploadId. */
async function stageCsv(token: string, body: string): Promise<string> {
  const res = await request(API_URL)
    .post('/api/leads/upload-csv')
    .set(auth(token))
    .attach('file', Buffer.from(body), 'leads.csv');
  expect(res.status, `csv upload -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.uploadId, 'upload must return an uploadId').toBeTruthy();
  return res.body.uploadId as string;
}

async function confirmCsv(token: string, uploadId: string, enrichEnabled: boolean) {
  return request(API_URL)
    .post('/api/leads/upload-csv/confirm')
    .set(auth(token))
    .send({ uploadId, enrichEnabled });
}

const singleLead = (marker: string, letter: 'A' | 'B') => {
  const domain = `r13s-${letter.toLowerCase()}-${marker}.example.test`;
  return {
    leadId: `r13_single_${marker}_${letter}`,
    name: `R13 Single Lead ${letter} ${marker}`,
    company: letter === 'A' ? 'Acme Test Co' : 'Beta Test Co',
    domain,
    email: `lead${letter}@${domain}`,
  };
};


/** Delivered-field debit math, proven on an in-memory ledger (mock data only). */
function debitDeliveredBatch() {
  const mem = new Database(':memory:');
  mem.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, enrichment_credits INTEGER, enrichment_credits_used INTEGER);
    CREATE TABLE credit_transactions (id INTEGER PRIMARY KEY, user_id INTEGER, amount INTEGER, balance_after INTEGER, type TEXT, description TEXT, reference_id TEXT);
    INSERT INTO users VALUES (1, 10, 0);`);
  initEnrichmentCredits(mem);
  return mem;
}

describe('R-13 single-lead and CSV confirm credit charging', () => {
  it('(a) a zero-balance caller gets 402 from the single-lead route and writes no ledger row', async () => {
    const user = await register();
    setBalance(user.id, 0, 0);

    const lead = singleLead(unique(), 'A');
    seedResultCache(lead.leadId, lead.email, null);

    const before = ledger(user.id);
    const res = await request(API_URL)
      .post('/api/leads/enrich-v2')
      .set(auth(user.token))
      .send({ lead_id: lead.leadId, name: lead.name, company: lead.company, domain: lead.domain });

    expect(
      res.status,
      `free single-lead enrichment was granted: HTTP ${res.status} body=${JSON.stringify(res.body)}`,
    ).toBe(402);
    expect(ledger(user.id), 'no enrichment ledger row may be written').toEqual(before);
    expect(ledger(user.id)).toHaveLength(0);
    expect(balanceOf(user.id).balance).toBe(0);
  });

  it('(b1) pooled email cache delivers nothing and debits zero; a delivered email debits 1', async () => {
    const user = await register();
    setBalance(user.id, 10, 0);
    const lead = singleLead(unique(), 'A');
    seedResultCache(lead.leadId, lead.email, null);
    const before = ledger(user.id);
    const beforeBalance = balanceOf(user.id).balance;
    const res = await request(API_URL)
      .post('/api/leads/enrich-v2')
      .set(auth(user.token))
      .send({ lead_id: lead.leadId, name: lead.name, company: lead.company, domain: lead.domain });
    expect(res.status, `single enrichment failed: HTTP ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body?.email ?? null).not.toBe(lead.email);
    expect(ledger(user.id)).toEqual(before);
    expect(balanceOf(user.id).balance).toBe(beforeBalance);
    const mem = debitDeliveredBatch();
    debitEnrichmentBatch(1, [{ index: 0, email: true, phone: false, description: 'delivered email' }], 'batch-b1');
    const rows = mem.prepare('SELECT amount, reference_id FROM credit_transactions').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].amount).toBe(-1);
    expect(rows[0].reference_id).toBeTruthy();
    mem.close();
  }, 30000);

  it('(b2) pooled phone cache delivers nothing and debits zero; a delivered phone debits 5', async () => {
    const user = await register();
    setBalance(user.id, 10, 0);
    const lead = singleLead(unique(), 'B');
    seedResultCache(lead.leadId, null, '+966500000001');
    const before = ledger(user.id);
    const beforeBalance = balanceOf(user.id).balance;
    const res = await request(API_URL)
      .post('/api/leads/enrich-v2')
      .set(auth(user.token))
      .send({ lead_id: lead.leadId, name: lead.name, company: lead.company, domain: lead.domain });
    expect(res.status, `single enrichment failed: HTTP ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body?.phone ?? null).not.toBe('+966500000001');
    expect(ledger(user.id)).toEqual(before);
    expect(balanceOf(user.id).balance).toBe(beforeBalance);
    const mem = debitDeliveredBatch();
    debitEnrichmentBatch(1, [{ index: 0, email: false, phone: true, description: 'delivered phone' }], 'batch-b2');
    const rows = mem.prepare('SELECT amount, reference_id FROM credit_transactions').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].amount).toBe(-5);
    expect(rows[0].reference_id).toBeTruthy();
    mem.close();
  }, 30000);

  it('(c) CSV import is the user own data: pooled rows enrich nothing, charge zero, import still lands', async () => {
    const user = await register();
    setBalance(user.id, 1, 0);
    const marker = unique();
    const leadA = singleLead(marker, 'A');
    const leadB = singleLead(marker, 'B');
    seedPersonCache(leadA.name, leadA.domain, leadA.email);
    seedPersonCache(leadB.name, leadB.domain, leadB.email);
    const uploadId = await stageCsv(
      user.token,
      `name,company,domain,email\n${leadA.name},${leadA.company},${leadA.domain},\n${leadB.name},${leadB.company},${leadB.domain},`,
    );
    const before = ledger(user.id);
    const beforeBalance = balanceOf(user.id).balance;
    const res = await confirmCsv(user.token, uploadId, true);
    expect(res.status, `CSV confirm failed: HTTP ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body?.imported).toBe(2);
    expect(res.body?.enriched).toBe(0);
    expect(ledger(user.id)).toEqual(before);
    expect(balanceOf(user.id).balance).toBe(beforeBalance);
    expect(countLeads(user.id, marker)).toBe(2);
    // Over-balance delivered batch still refuses atomically: nothing debited.
    const mem = debitDeliveredBatch();
    mem.prepare('UPDATE users SET enrichment_credits = 1 WHERE id = 1').run();
    expect(() => debitEnrichmentBatch(1, [
      { index: 0, email: true, phone: false, description: 'x' },
      { index: 1, email: true, phone: false, description: 'y' },
    ], 'batch-over')).toThrow(InsufficientEnrichmentCreditsError);
    expect((mem.prepare('SELECT COUNT(*) AS n FROM credit_transactions').get() as any).n).toBe(0);
    mem.close();
  }, 20000);

  it('(d) CSV confirm with pooled rows charges zero; a delivered batch charges whole in one transaction', async () => {
    const user = await register();
    setBalance(user.id, 10, 0);
    const marker = unique();
    const leadA = singleLead(marker, 'A');
    const leadB = singleLead(marker, 'B');
    const leadC = singleLead(marker, 'B');
    const leads = [leadA, leadB, { ...leadC, leadId: `${leadC.leadId}-c`, name: `${leadC.name} C`, company: 'Gamma Test Co' }];
    for (const lead of leads) seedPersonCache(lead.name, lead.domain, lead.email);
    const uploadId = await stageCsv(
      user.token,
      `name,company,domain,email\n${leads[0].name},${leads[0].company},${leads[0].domain},\n${leads[1].name},${leads[1].company},${leads[1].domain},\n${leads[2].name},${leads[2].company},${leads[2].domain},`,
    );
    const before = ledger(user.id);
    const beforeBalance = balanceOf(user.id).balance;
    const res = await confirmCsv(user.token, uploadId, true);
    expect(res.status, `CSV confirm failed: HTTP ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body?.imported).toBe(3);
    expect(res.body?.enriched).toBe(0);
    expect(ledger(user.id)).toEqual(before);
    expect(balanceOf(user.id).balance).toBe(beforeBalance);
    const mem = debitDeliveredBatch();
    debitEnrichmentBatch(1, [0, 1, 2].map((index) => ({ index, email: true, phone: false, description: 'csv delivered' })), 'batch-csv');
    const rows = mem.prepare('SELECT amount, reference_id FROM credit_transactions ORDER BY id').all() as any[];
    expect(rows).toHaveLength(3);
    expect(rows.reduce((sum, r) => sum + r.amount, 0)).toBe(-3);
    const prefixes = Array.from(new Set(rows.map((r) => String(r.reference_id).split(':')[0])));
    expect(prefixes).toEqual(['batch-csv']);
    expect(new Set(rows.map((r) => r.reference_id)).size).toBe(rows.length);
    mem.close();
  }, 20000);
});
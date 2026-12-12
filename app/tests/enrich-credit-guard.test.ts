import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';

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

const API_URL = process.env.API_URL || 'http://localhost:3151';
const DB_PATH =
  process.env.TEST_DB_PATH ||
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

/** Seed the pre-built person cache so enrichLead hits layer 0b (precrawl_cache). */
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

function leadFor(marker: string, letter: 'A' | 'B') {
  const domain = `r11${letter.toLowerCase()}-${marker}.example.test`;
  return {
    name: `R11 Cache Person ${letter} ${marker}`,
    company: letter === 'A' ? 'Acme Test Co' : 'Beta Test Co',
    domain,
  };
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

  it('2. a paid batch debits every delivered item and writes a unique ledger reference per item', async () => {
    const user = await register();
    setBalance(user.id, 10, 0);

    const marker = unique();
    const leadA = leadFor(marker, 'A');
    const leadB = leadFor(marker, 'B');
    const emailA = `a@${leadA.domain}`;
    const emailB = `b@${leadB.domain}`;
    seedPersonCache(leadA.name, leadA.domain, emailA);
    seedPersonCache(leadB.name, leadB.domain, emailB);
    const leads = [leadA, leadB];

    const before = bulkLedger(user.id);
    const beforeBalance = balanceOf(user.id).balance;

    const res = await request(API_URL)
      .post('/api/leads/enrich-v2/bulk')
      .set(auth(user.token))
      .send({ leads });

    expect(res.status, `enrichment failed: HTTP ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body.results).toHaveLength(2);
    expect(res.body.results.map((r: any) => r.email).sort()).toEqual([emailA, emailB].sort());

    const after = bulkLedger(user.id);
    const newRows = after.filter((row) => !before.some((old) => old.id === row.id));
    expect(newRows, `expected one debit per delivered item, got ${JSON.stringify(newRows)}`).toHaveLength(2);
    expect(newRows.reduce((sum, row) => sum + row.amount, 0)).toBe(-2);
    expect(balanceOf(user.id).balance).toBe(beforeBalance - 2);

    const refs = newRows.map((row) => row.reference_id);
    expect(refs.every((ref) => typeof ref === 'string' && ref.length > 0), `ledger references: ${JSON.stringify(refs)}`).toBe(true);
    expect(new Set(refs).size, 'ledger references must be unique').toBe(refs.length);
  });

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
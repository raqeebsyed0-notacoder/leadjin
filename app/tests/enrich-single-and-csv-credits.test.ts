import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';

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

const API_URL = process.env.API_URL || 'http://localhost:3211';
const DB_PATH =
  process.env.TEST_DB_PATH ||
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

  it('(b1) a successful single-lead email enrichment writes exactly one ledger row for 1 credit', async () => {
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
    expect(res.body?.email).toBe(lead.email);
    expect(res.body?.phone).toBeNull();

    const rows = ledger(user.id).filter((row) => !before.some((old) => old.id === row.id));
    expect(rows, `expected one debit for the email, got ${JSON.stringify(rows)}`).toHaveLength(1);
    expect(rows[0].amount).toBe(-1);
    expect(
      rows[0].reference_id,
      `ledger reference must be persisted, got ${JSON.stringify(rows[0].reference_id)}`,
    ).toBeTruthy();
    expect(balanceOf(user.id).balance).toBe(beforeBalance - 1);
  });

  it('(b2) a successful single-lead phone enrichment writes exactly one ledger row for 5 credits', async () => {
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
    expect(res.body?.phone).toBe('+966500000001');
    expect(res.body?.email).toBeNull();

    const rows = ledger(user.id).filter((row) => !before.some((old) => old.id === row.id));
    expect(rows, `expected one debit for the phone, got ${JSON.stringify(rows)}`).toHaveLength(1);
    expect(rows[0].amount).toBe(-5);
    expect(rows[0].reference_id).toBeTruthy();
    expect(balanceOf(user.id).balance).toBe(beforeBalance - 5);
  });

  it('(c) a CSV confirm whose total exceeds the balance charges nothing and is refused', async () => {
    const user = await register();
    setBalance(user.id, 1, 0);

    const marker = unique();
    const leadA = singleLead(marker, 'A');
    const leadB = singleLead(marker, 'B');
    seedPersonCache(leadA.name, leadA.domain, leadA.email);
    seedPersonCache(leadB.name, leadB.domain, leadB.email);

    const uploadId = await stageCsv(
      user.token,
      `name,company,domain,email
${leadA.name},${leadA.company},${leadA.domain},
${leadB.name},${leadB.company},${leadB.domain},`,
    );

    const before = ledger(user.id);
    const beforeBalance = balanceOf(user.id).balance;
    const beforeLeads = countLeads(user.id, marker);

    const res = await confirmCsv(user.token, uploadId, true);
    const charged = ledger(user.id).filter((row) => !before.some((old) => old.id === row.id));

    expect(charged, 'a refused CSV batch must not be debited, even partially').toEqual([]);
    expect(
      res.status,
      `over-budget CSV confirm was served: HTTP ${res.status} body=${JSON.stringify(res.body)}`,
    ).toBe(402);
    expect(balanceOf(user.id).balance).toBe(beforeBalance);
    expect(countLeads(user.id, marker), 'a refused CSV batch must not import rows').toBe(beforeLeads);
  }, 20000);

  it('(d) a successful CSV confirm charges the whole batch in one transaction', async () => {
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
      `name,company,domain,email
${leads[0].name},${leads[0].company},${leads[0].domain},
${leads[1].name},${leads[1].company},${leads[1].domain},
${leads[2].name},${leads[2].company},${leads[2].domain},`,
    );

    const before = ledger(user.id);
    const beforeBalance = balanceOf(user.id).balance;

    const res = await confirmCsv(user.token, uploadId, true);

    expect(res.status, `CSV confirm failed: HTTP ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(res.body?.imported).toBe(3);
    expect(res.body?.enriched).toBe(3);

    const rows = ledger(user.id).filter((row) => !before.some((old) => old.id === row.id));
    expect(rows, `expected one debit per CSV email, got ${JSON.stringify(rows)}`).toHaveLength(3);
    expect(rows.reduce((sum, row) => sum + row.amount, 0)).toBe(-3);
    expect(balanceOf(user.id).balance).toBe(beforeBalance - 3);

    // Every row of the batch carries the same batch id (one debit transaction),
    // and each reference is unique.
    const prefixes = Array.from(new Set(rows.map((row) => String(row.reference_id).split(':')[0])));
    expect(prefixes.length, `expected one batch, got prefixes ${JSON.stringify(prefixes)}`).toBe(1);
    expect(new Set(rows.map((row) => row.reference_id)).size).toBe(rows.length);
  }, 20000);
});
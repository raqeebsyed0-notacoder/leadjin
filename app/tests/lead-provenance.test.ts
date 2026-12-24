import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';
import { dispatchJinCommand, executeJinTool } from '../src/services/jinTools.js';
import { discoverySectionLabel } from '../src/services/leadGeneration.js';

/**
 * R-05 — model output and provenance treated as verified facts.
 *
 * (a) save_crm with no email/website must not fabricate contact data; if it
 *     persists the lead it must leave those fields NULL and record provenance.
 * (b) A lead persisted from the model/tool path is never marked verified.
 * (c) B cannot push A's lead to the CRM.
 * (d) A's own push still works (positive control).
 *
 * The harness (tests/global-setup.ts) starts the throwaway service on API_URL
 * with app/data/test-gate1.db; the fixture reads THAT database, never a
 * private scratch path.
 */

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3261';
const DB_PATH =
  process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH ||
  process.env.DATABASE_PATH ||
  resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type Session = { token: string; id: number };

async function register(): Promise<Session> {
  const email = `r05_${unique()}@example.test`;
  const password = `pw-${unique()}-Ab9!`;
  const res = await request(API_URL).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.token, 'register must return a token').toBeTruthy();
  return { token: res.body.token, id: Number(res.body.user?.id) };
}

/** In-memory copy of the leads columns the Jin tool writes. */
function makeToolDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE leads (
      lead_id TEXT PRIMARY KEY,
      user_id INTEGER,
      tenant_id INTEGER,
      name TEXT,
      title TEXT,
      company TEXT,
      industry TEXT,
      email TEXT,
      phone TEXT,
      linkedin TEXT,
      twitter TEXT,
      website TEXT,
      lead_score INTEGER,
      email_source TEXT DEFAULT 'ai',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      provenance_url TEXT,
      email_verified INTEGER DEFAULT 0,
      verified_real INTEGER DEFAULT 0
    );
  `);
  return db;
}

function readLead(leadId: string): Record<string, any> | undefined {
  const db = new Database(DB_PATH, { readonly: true });
  try {
    return db.prepare('SELECT * FROM leads WHERE lead_id = ?').get(leadId) as Record<string, any> | undefined;
  } finally {
    db.close();
  }
}

async function createLead(token: string, leadId: string, marker: string): Promise<void> {
  const res = await request(API_URL)
    .post('/api/leads/sync')
    .set(auth(token))
    .send({
      leads: [
        {
          lead_id: leadId,
          name: `A Lead ${marker}`,
          title: 'CTO',
          company: `Acme ${marker}`,
          email: `a-${marker}@example.test`,
          lead_score: 70,
        },
      ],
    });
  expect(res.status, `lead sync -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
}

describe('R-05 lead provenance', () => {
  it('(a) save_crm without verified provenance is held: no fabricated contact, no row', async () => {
    const db = makeToolDb();
    try {
      // Plain chat text never keyword-hijacks into a tool (Jin is not a router).
      expect(await dispatchJinCommand('Save Acme Corp leads to CRM', { db, userId: 7 })).toBeNull();
      const result = await executeJinTool('save_crm', { lead: { company: 'Acme Corp' } }, { db, userId: 7, tenantId: 7 });
      expect(result?.tool).toBe('save_crm');
      expect(result.ok, 'unverified model row must be held, never saved').toBe(false);
      expect(String(result.error)).toContain('unverified_provenance');
      const n = db.prepare('SELECT COUNT(*) AS n FROM leads').get() as any;
      expect(n.n, 'no lead row may be persisted without verified provenance').toBe(0);
    } finally {
      db.close();
    }
  });

  it('(b) verified-provenance save records provenance and is never marked verified', async () => {
    const db = makeToolDb();
    try {
      const result = await executeJinTool('save_crm', {
        lead: { company: 'Acme Corp', email: 'jane.doe@acme.test' },
        provenance: { sourceUrl: 'https://acme.test/team', verified: true, verificationId: 'ver-test-1' },
      }, { db, userId: 8, tenantId: 8 });
      expect(result?.tool).toBe('save_crm');
      expect(result.ok, JSON.stringify(result)).toBe(true);
      const leadId = (result as any)?.data?.leadId;
      expect(leadId).toBeTruthy();
      const row = db.prepare('SELECT * FROM leads WHERE lead_id = ?').get(leadId) as Record<string, any>;
      expect(row).toBeTruthy();
      expect(String(row.email || '')).toBe('jane.doe@acme.test');
      // Provenance recorded; verification flags are not claimed by the tool.
      expect(row.email_source).toBe('verified_provenance:ver-test-1');
      expect(row.provenance_url).toBe('https://acme.test/team');
      expect(row.email_verified).toBe(0);
      expect(row.verified_real).toBe(0);
      expect(row.title === null || row.title === '').toBe(true);
      expect(row.website === null || row.website === '').toBe(true);
      expect(row.lead_score === null || row.lead_score === undefined).toBe(true);
      expect(row.tenant_id).toBe(8);
    } finally {
      db.close();
    }
  });

  it("(c)/(d) B cannot push A's lead to the CRM; A's own push still works", async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const leadId = `r05-lead-${marker}`;
    await createLead(A.token, leadId, marker);

    const before = readLead(leadId);
    expect(before, 'A lead must exist').toBeTruthy();
    expect(before.user_id).toBe(A.id);
    expect(before.status).toBe('NEW');

    const attack = await request(API_URL)
      .post('/api/crm/push')
      .set(auth(B.token))
      .send({ lead_id: leadId, stage: 'CONTACTED', adapter: 'internal' });
    expect(
      attack.status === 403 || attack.status === 404,
      `B pushed A's lead -> ${attack.status} ${JSON.stringify(attack.body)}`,
    ).toBe(true);

    const afterAttack = readLead(leadId);
    expect(afterAttack?.status, "A's lead stage changed after B's push").toBe('NEW');
    expect(afterAttack?.user_id).toBe(A.id);

    // Positive control: the owner can still push its own lead.
    const own = await request(API_URL)
      .post('/api/crm/push')
      .set(auth(A.token))
      .send({ lead_id: leadId, stage: 'CONTACTED', adapter: 'internal' });
    expect(own.status, `A's own push -> ${own.status} ${JSON.stringify(own.body)}`).toBe(200);
    expect(own.body.status).toBe('pushed');
    expect(readLead(leadId)?.status).toBe('CONTACTED');
  });
});

describe('R-05 Jin discovery prompt', () => {
  it('never labels ungrounded model knowledge as VERIFIED COMPANIES (from Google Search)', () => {
    const ungrounded = discoverySectionLabel(false);
    expect(ungrounded).not.toContain('VERIFIED COMPANIES (from Google Search)');
    expect(ungrounded.toLowerCase()).toContain('not search-verified');

    const grounded = discoverySectionLabel(true);
    expect(grounded).toContain('VERIFIED COMPANIES (from Google Search)');
  });
});
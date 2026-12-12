import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';
import { dispatchJinCommand } from '../src/services/jinTools.js';
import { discoverySectionLabel } from '../src/services/geminiService.js';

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

const API_URL = process.env.API_URL || 'http://localhost:3261';
const DB_PATH =
  process.env.TEST_DB_PATH ||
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
  it('(a) save_crm with no email/website writes no fabricated contact and records provenance', async () => {
    const db = makeToolDb();
    try {
      const result = await dispatchJinCommand('Save Acme Corp leads to CRM', { db, userId: 7 });
      expect(result?.tool, 'the save command must route to save_crm').toBe('save_crm');
      const leadId = (result as any)?.data?.leadId;
      expect(leadId, 'save_crm must return the persisted lead_id').toBeTruthy();

      const row = db.prepare('SELECT * FROM leads WHERE lead_id = ?').get(leadId) as Record<string, any>;
      expect(row, 'the tool must either refuse or persist a row').toBeTruthy();

      // No invented contact details survive as if they were real.
      expect(row.email === null || row.email === '', 'save_crm must not invent an email').toBe(true);
      expect(row.website === null || row.website === '', 'save_crm must not invent a website').toBe(true);
      expect(row.title === null || row.title === '', 'save_crm must not invent a title').toBe(true);
      expect(row.title).not.toBe('Decision Maker');
      expect(row.lead_score === null || row.lead_score === undefined, 'save_crm must not persist a hardcoded score').toBe(true);
      expect(String(row.email || '')).not.toMatch(/@example\.com$/);

      // Provenance: the tool source is explicit, and the row is not claimed verified.
      expect(row.email_source).toBe('jin_tool_unverified');
      expect(row.provenance_url ?? null).toBeNull();
      expect(row.email_verified).toBe(0);
      expect(row.verified_real).toBe(0);
    } finally {
      db.close();
    }
  });

  it('(b) a persisted lead from the model path is never marked verified', async () => {
    const db = makeToolDb();
    try {
      const result = await dispatchJinCommand('Save jane.doe@acme.test at Acme Corp to CRM', { db, userId: 8 });
      expect(result?.tool).toBe('save_crm');
      const leadId = (result as any)?.data?.leadId;
      expect(leadId).toBeTruthy();
      const row = db.prepare('SELECT * FROM leads WHERE lead_id = ?').get(leadId) as Record<string, any>;
      expect(row).toBeTruthy();

      // A supplied address is stored as supplied, but nothing marks it verified:
      // no fetch/MX check ran, so provenance must say so explicitly.
      expect(String(row.email || '')).toBe('jane.doe@acme.test');
      expect(row.email_verified).toBe(0);
      expect(row.verified_real).toBe(0);
      expect(row.email_source).toBe('jin_tool_unverified');
      expect(row.provenance_url ?? null).toBeNull();
      // The tool never invents a score to make the row look qualified.
      expect(row.lead_score === null || row.lead_score === undefined).toBe(true);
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

describe('R-05 Gemini discovery prompt', () => {
  it('never labels ungrounded model knowledge as VERIFIED COMPANIES (from Google Search)', () => {
    const ungrounded = discoverySectionLabel(false);
    expect(ungrounded).not.toContain('VERIFIED COMPANIES (from Google Search)');
    expect(ungrounded.toLowerCase()).toContain('not search-verified');

    const grounded = discoverySectionLabel(true);
    expect(grounded).toContain('VERIFIED COMPANIES (from Google Search)');
  });
});
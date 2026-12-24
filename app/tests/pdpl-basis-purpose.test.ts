/**
 * PDPL basis/purpose contract (L11.2) — the end-to-end guard.
 *
 * Regression for the acceptance failure: a lawful basis recorded with the
 * wrong purpose returned 200 ok, then the queue refused the same lead with
 * 409 pdpl_purpose_not_permitted, so a compliant user could not send.
 *
 * The contract under test:
 *   1. a basis recorded for the service purpose makes the email queue succeed
 *      and leaves a queue row;
 *   2. no basis still refuses (409 pdpl_no_basis);
 *   3. a purpose that contradicts its basis is refused at record time, and a
 *      legacy row still stored with the wrong purpose still refuses at queue
 *      time (409 pdpl_purpose_not_permitted, never 200).
 *
 * Loopback only, in-memory/scratch DB, no real mail, no secrets.
 *
 * Run: npx vitest run tests/pdpl-basis-purpose.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tenantIdForUser } from '../src/services/tenantContext.js';

const PORT = 3793;
const BASE = `http://127.0.0.1:${PORT}`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadjin-pdpl-'));
const dbPath = path.join(tmpDir, 'test.db');
let server: any;
let viewer: Database.Database;

type ApiResult = { status: number; body: any };

async function api(pathname: string, opts: { method?: string; token?: string; body?: any } = {}): Promise<ApiResult> {
  const res = await fetch(`${BASE}${pathname}`, {
    method: opts.method ?? 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

const BASIS = {
  basis: 'given' as const,
  evidence_ref: 'https://example.org/optin/email-l11-2',
  consent_at: '2026-12-01T09:00:00Z',
  sender_identity: 'LEADJIN | CR 1234567890 | Riyadh',
  arabic_notice: 'أنت تتلقى هذه الرسالة بموافقتك. يمكنك إلغاء الاشتراك في أي وقت.',
};

function makeLead(id: string, userId: number, email: string) {
  return {
    lead_id: id,
    name: `Lead ${id}`,
    title: 'CTO',
    company: `Company ${id}`,
    industry: 'Software',
    email,
    phone: '',
    linkedin: '',
    twitter: '',
    website: `https://${id}.example.com`,
    lead_score: 80,
    email_source: 'manual',
    source_engine: 'manual',
    confidence: 'high',
    verified_real: 0,
    provenance_url: null,
    discovered_at: new Date().toISOString(),
    raw: {},
  };
}

async function register(prefix: string) {
  const email = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}@test.local`;
  const password = ['Test', 'Pass', String(Date.now() % 100000), '!aA'].join('');
  const res = await api('/api/auth/register', { method: 'POST', body: { email, password } });
  if (res.status !== 200 || !res.body?.token) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  const row = viewer.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: number };
  // Signup is free with no trial (no founder-funded value); the queue route is
  // subscription-gated before the PDPL gate. Seed an active plan so this suite
  // exercises the PDPL contract it owns, not the paywall.
  viewer.prepare("UPDATE users SET subscription_plan = 'pro', plan = 'pro' WHERE id = ?").run(row.id);
  return { token: res.body.token as string, userId: row.id };
}

async function addLead(user: { userId: number }, id: string, email: string) {
  viewer
    .prepare(
      `INSERT INTO leads (lead_id, user_id, tenant_id, email) VALUES (?, ?, ?, ?)`,
    )
    .run(id, user.userId, tenantIdForUser(viewer, user.userId), email);
}

beforeAll(async () => {
  process.env.NODE_ENV = 'production';
  process.env.PORT = String(PORT);
  process.env.DATABASE_PATH = dbPath;
  process.env.LEADJIN_ADMIN_SECRET = 'test-admin_secret';
  process.env.MAIL_CRED_KEY = 'test-mail-key';
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.LEADJIN_NO_LISTEN = '1';
  process.env.LEADJIN_OPT_OUT_KEY = 'test-opt-out-key-0123456789abcdef';

  const mod = await import('../server.ts');
  delete process.env.LEADJIN_NO_LISTEN;
  server = mod.app.listen(PORT, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
  viewer = new Database(dbPath, { readonly: false });
}, 90000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  viewer?.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('PDPL basis and purpose are one vocabulary end to end', () => {
  it('walks: set the service basis, then queue — 200 with a queue row', async () => {
    const user = await register('l112-ok');
    const lead = 'lead_l112_ok';
    await addLead(user, lead, `${lead}@example.com`);

    const basis = await api('/api/pdpl/basis', {
      token: user.token,
      body: { contact_id: lead, ...BASIS, purpose: 'service' },
    });
    expect(basis.status).toBe(200);
    expect(basis.body).toEqual({ ok: true, contact_id: lead });

    const queued = await api('/api/email/queue', {
      token: user.token,
      body: {
        lead_id: lead,
        to_email: `${lead}@example.com`,
        subject: 'Service introduction',
        body: 'Hello, this is a service message.',
      },
    });
    expect(queued.status).toBe(200);
    expect(queued.body).toEqual({ queued: true });

    const row = viewer.prepare('SELECT id, lead_id, status FROM email_queue WHERE lead_id = ?').get(lead) as any;
    expect(row).toBeDefined();
    expect(row.lead_id).toBe(lead);
    expect(row.status).toBe('PENDING');
  });

  it('still refuses when no basis is recorded (409 pdpl_no_basis)', async () => {
    const user = await register('l112-none');
    const lead = 'lead_l112_none';
    await addLead(user, lead, `${lead}@example.com`);

    const queued = await api('/api/email/queue', {
      token: user.token,
      body: {
        lead_id: lead,
        to_email: `${lead}@example.com`,
        subject: 'Hello',
        body: 'Hello',
      },
    });
    expect(queued.status).toBe(409);
    expect(queued.body.code).toBe('pdpl_no_basis');
  });

  it('refuses a purpose that contradicts its basis at record time (422), so it is never stored', async () => {
    const user = await register('l112-wrong');
    const lead = 'lead_l112_wrong';
    await addLead(user, lead, `${lead}@example.com`);

    const basis = await api('/api/pdpl/basis', {
      token: user.token,
      body: { contact_id: lead, ...BASIS, purpose: 'reach' },
    });
    expect(basis.status).toBe(422);
    expect(basis.body.reason).toBe('purpose_inconsistent');
    expect(String(basis.body.message)).toContain('service');

    // Nothing was stored, so the queue still refuses — it never succeeds.
    const queued = await api('/api/email/queue', {
      token: user.token,
      body: {
        lead_id: lead,
        to_email: `${lead}@example.com`,
        subject: 'Hello',
        body: 'Hello',
      },
    });
    expect(queued.status).toBe(409);
    expect(queued.body.code).toBe('pdpl_no_basis');
    const rows = viewer.prepare('SELECT COUNT(*) AS n FROM outreach_basis WHERE contact_id = ?').get(lead) as { n: number };
    expect(rows.n).toBe(0);
  });

  it('still refuses a legacy row stored with the wrong purpose (409 pdpl_purpose_not_permitted)', async () => {
    const user = await register('l112-legacy');
    const lead = 'lead_l112_legacy';
    await addLead(user, lead, `${lead}@example.com`);

    // Simulates a row written before this fix: consent basis, reach purpose.
    viewer
      .prepare(
        `INSERT INTO outreach_basis
           (contact_id, basis, consent_at, evidence_ref, sender_identity, arabic_notice,
            purpose, permitted_channels, jurisdiction, consent_key, withdrawn_at, withdrawn_action, created_at)
         VALUES (?, 'given', '2026-12-01T09:00:00Z', 'https://example.org/optin/legacy', 'LEADJIN | CR 1 | Riyadh',
                 'notice', 'reach', '["email"]', 'SA', 'pdpl.consent', NULL, NULL, ?)`,
      )
      .run(lead, new Date().toISOString());

    const queued = await api('/api/email/queue', {
      token: user.token,
      body: {
        lead_id: lead,
        to_email: `${lead}@example.com`,
        subject: 'Hello',
        body: 'Hello',
      },
    });
    expect(queued.status).toBe(409);
    expect(queued.body.code).toBe('pdpl_purpose_not_permitted');
    expect(String(queued.body.message)).toContain('reach');
    expect(String(queued.body.message)).toContain('service');
    expect(queued.body.message).toContain('Record a basis');
  });
});
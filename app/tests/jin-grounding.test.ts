/**
 * Grounding tests for the Jin insight routes.
 *
 * Every insight route must load its subject from the leads table by id and
 * refuse when there is no row. These tests run against a throwaway service on
 * port 3722 with a stubbed Ollama, so they never touch a real model or the
 * live database.
 *
 * Run (from app/):
 *   npx vitest run --config vitest.jin-grounding.config.ts
 *
 * The config starts a throwaway service on port 3722 with its own database
 * and a stubbed Ollama, so the test never touches a real model or the live
 * database. The stub captures the exact prompt sent to the model, so
 * "the model was never called" and "the prompt contained the real company"
 * are observable, not inferred.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const API = process.env.API_URL || 'http://localhost:3722';
const DB_PATH = process.env.TEST_DB_PATH || '/tmp/jin-gd/test.db';
const CAPTURE = '/tmp/jin-gd/capture.ndjson';
const MODE = '/tmp/jin-gd/mode.json';
const COMPANY = 'GateCheck Industrial Holdings';
const INDUSTRY = 'Industrial automation';

const cache = JSON.parse(fs.readFileSync(path.resolve(__dirname, '.auth-cache.json'), 'utf8'));
const auth = { Authorization: `Bearer ${cache.token}` };

function post(route: string, body: unknown) {
  return fetch(`${API}/api/jin${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify(body),
  });
}

function prompts(): string[] {
  if (!fs.existsSync(CAPTURE)) return [];
  return fs
    .readFileSync(CAPTURE, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line).body as string;
      } catch {
        return '';
      }
    });
}

function setModel(status: number, content: string): void {
  fs.writeFileSync(MODE, JSON.stringify({ status, content }));
}

let leadId: string;

beforeAll(() => {
  const db = new Database(DB_PATH);
  const user = db.prepare('SELECT id FROM users WHERE email = ?').get(cache.email) as { id: number };
  if (!user) throw new Error(`test user ${cache.email} not found in ${DB_PATH}`);

  leadId = `gd-lead-${Date.now()}`;
  db.prepare(`
    INSERT INTO leads
      (lead_id, user_id, name, title, company, email, industry, vision_2030_score,
       intent_signals, interaction_history, website)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    leadId,
    user.id,
    'Gate Check',
    'Chief Operating Officer',
    COMPANY,
    'gate.check@example.com',
    INDUSTRY,
    82,
    JSON.stringify(['asked about pricing', 'visited the automation line']),
    JSON.stringify([{ type: 'email_open', date: '2026-12-01', details: 'opened the outreach' }]),
    'gatecheck.example.com'
  );
  db.close();

  setModel(200, JSON.stringify({
    decision: 'proceed',
    confidence: 82,
    reasoning: 'stub grounded decision',
    recommendedAction: 'Schedule a discovery call',
    timing: 'this_week',
    priority: 'high',
  }));
  fs.writeFileSync(CAPTURE, '');
});

afterAll(() => {
  setModel(200, '{}');
  // Stop the throwaway service started by the global setup so the run exits.
  try {
    execFileSync('fuser', ['-k', '3722/tcp'], { stdio: 'ignore' });
  } catch { /* nothing listening */ }
});

describe('Jin insight routes are grounded in lead rows', () => {
  it('unknown id returns 404 no_rows and never calls the model', async () => {
    fs.writeFileSync(CAPTURE, '');

    const res = await post('/analyze/intent', { leadId: 'lead-that-does-not-exist' });
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body).toEqual({ error: 'no_rows', subject: 'lead-that-does-not-exist' });
    expect(prompts()).toHaveLength(0);
  });

  it('known lead returns citations with the id and sends the real company to the model', async () => {
    fs.writeFileSync(CAPTURE, '');

    const res = await post('/analyze/intent', { leadId });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.citations).toContain(leadId);
    expect(body.decision).toBe('proceed');

    const captured = prompts();
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain(COMPANY);
    // The row's real intent signals and engagement history must reach the prompt.
    expect(captured[0]).toContain('asked about pricing');
    expect(captured[0]).toContain('email_open on 2026-12-01');
  });

  it('model 500 returns 502 model_unavailable instead of a fake decision', async () => {
    setModel(500, 'boom');

    const res = await post('/analyze/intent', { leadId });
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body.error).toBe('model_unavailable');
    expect(body.provider).toBeTruthy();
    expect(body.detail).toContain('500');

    setModel(200, JSON.stringify({
      decision: 'proceed',
      confidence: 82,
      reasoning: 'stub grounded decision',
      recommendedAction: 'Schedule a discovery call',
      timing: 'this_week',
      priority: 'high',
    }));
  });

  it('old free-text body without an id is refused', async () => {
    fs.writeFileSync(CAPTURE, '');

    const res = await post('/analyze/intent', { lead: { name: 'Ghost', company: 'Ghost Co' } });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toBe('leadId is required');
    expect(prompts()).toHaveLength(0);
  });

  it('vision2030 uses the lead record instead of a free-text guess', async () => {
    setModel(200, JSON.stringify({
      score: 77,
      programs: ['Program 1'],
      reasoning: 'stub',
      strategicValue: 'high',
    }));
    fs.writeFileSync(CAPTURE, '');

    const res = await post('/analyze/vision2030', { leadId });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.citations).toContain(leadId);
    expect(body.score).toBe(77);

    const captured = prompts();
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain(COMPANY);
    expect(captured[0]).toContain(INDUSTRY);
  });

  it('every insight route refuses an unknown id with 404 and never calls the model', async () => {
    fs.writeFileSync(CAPTURE, '');

    const cases: Array<[string, Record<string, unknown>]> = [
      ['/analyze/timing', { leadId: 'no-such-lead', context: { userCompany: 'Our Co' } }],
      ['/analyze/vision2030', { leadId: 'no-such-lead' }],
      [
        '/outreach/generate',
        { leadId: 'no-such-lead', sender: { companyName: 'Our Co', services: ['automation'] } },
      ],
      [
        '/outreach/analyze-reply',
        { leadId: 'no-such-lead', emailContent: 'Thanks, I would like to know more.' },
      ],
      [
        '/outreach/follow-up',
        {
          leadId: 'no-such-lead',
          originalOutreach: { subject: 'Hello', body: 'Original body' },
          replyAnalysis: { category: 'request_info' },
          sender: { companyName: 'Our Co', services: ['automation'] },
        },
      ],
    ];

    for (const [route, body] of cases) {
      const res = await post(route, body);
      const json = await res.json();
      expect(res.status, route).toBe(404);
      expect(json, route).toEqual({ error: 'no_rows', subject: 'no-such-lead' });
    }
    expect(prompts()).toHaveLength(0);
  });

  it('outreach/generate loads the lead, cites it and uses its real company', async () => {
    setModel(200, JSON.stringify({
      subject: 'Vision 2030 alignment for GateCheck',
      body: 'Hello GateCheck team, ...',
      bodyHtml: '<p>Hello GateCheck team, ...</p>',
      strategicHooks: ['hook'],
      vision2030Alignment: 80,
      culturalReference: 'majlis',
    }));
    fs.writeFileSync(CAPTURE, '');

    const res = await post('/outreach/generate', {
      leadId,
      sender: { companyName: 'Our Co', services: ['automation'] },
      context: { targetIndustry: 'industrial automation' },
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.citations).toContain(leadId);
    expect(body.stakeholderId).toBe(leadId);

    const captured = prompts();
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain(COMPANY);
    expect(captured[0]).toContain('Gate Check');
  });
});
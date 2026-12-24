import { describe, it, expect } from 'vitest';
import request from 'supertest';

import { harnessApiUrl } from './harness-target';
const API_URL = harnessApiUrl();

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function registerUser(): Promise<string> {
  const email = `r01_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.test`;
  const password = `TestPassword${Date.now()}!`;
  const res = await request(API_URL)
    .post('/api/auth/register')
    .send({ email, password });
  if (res.body?.token) return res.body.token;
  const login = await request(API_URL).post('/api/auth/login').send({ email, password });
  return login.body?.token || '';
}

const findLead = (leads: any[], leadId: string) => leads.find((l: any) => l.lead_id === leadId);

describe('R-01 cross-tenant lead sync', () => {
  it('user B syncing user A lead_id creates only B-tenant row and leaves A row untouched', async () => {
    const tokenA = await registerUser();
    const tokenB = await registerUser();

    const leadId = `r01-takeover-${unique()}`;
    const create = await request(API_URL)
      .post('/api/leads/sync')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        leads: [{
          lead_id: leadId,
          name: 'Alice Original',
          title: 'CTO',
          company: 'Acme Original',
          email: 'alice@original.example',
          lead_score: 70,
          email_verified: 0,
          email_source: 'test'
        }]
      });
    expect(create.status).toBe(200);

    const before = findLead((await request(API_URL).get('/api/leads').set('Authorization', `Bearer ${tokenA}`)).body, leadId);
    expect(before).toBeTruthy();
    const beforeSnapshot = {
      name: before.name,
      title: before.title,
      company: before.company,
      email: before.email,
      lead_score: before.lead_score,
      status: before.status
    };

    const attack = await request(API_URL)
      .post('/api/leads/sync')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        leads: [{
          lead_id: leadId,
          name: 'Bob Attacker',
          title: 'CEO',
          company: 'Acme Hacked',
          email: 'bob@evil.example',
          lead_score: 99,
          email_verified: 1,
          email_source: 'test'
        }]
      });
    // Composite (tenant_id, lead_id): same client id in another tenant is
    // that tenant's own row, never a write into A's row. A 500 (global PK
    // collision) or a silent takeover both fail the assertions below.
    expect(attack.status, JSON.stringify(attack.body)).toBe(200);

    const after = findLead((await request(API_URL).get('/api/leads').set('Authorization', `Bearer ${tokenA}`)).body, leadId);
    expect(after).toBeTruthy();
    expect({
      name: after.name,
      title: after.title,
      company: after.company,
      email: after.email,
      lead_score: after.lead_score,
      status: after.status
    }).toEqual(beforeSnapshot);

    // B sees only its own tenant copy (its own fields), A kept the original.
    const bSeesIt = findLead((await request(API_URL).get('/api/leads').set('Authorization', `Bearer ${tokenB}`)).body, leadId);
    expect(bSeesIt).toBeTruthy();
    expect(bSeesIt.name).toBe('Bob Attacker');
    expect(bSeesIt.email).toBe('bob@evil.example');
  });

  it('lets the owner update their own lead without wiping server-owned fields', async () => {
    const tokenA = await registerUser();
    const leadId = `r01-own-update-${unique()}`;

    const create = await request(API_URL)
      .post('/api/leads/sync')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        leads: [{
          lead_id: leadId,
          name: 'Alice One',
          company: 'Acme One',
          email: 'alice.one@example.test',
          lead_score: 65
        }]
      });
    expect(create.status).toBe(200);

    const status = await request(API_URL)
      .post('/api/leads/status')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ id: leadId, status: 'CLOSED' });
    expect(status.status).toBe(200);

    const resync = await request(API_URL)
      .post('/api/leads/sync')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        leads: [{
          lead_id: leadId,
          name: 'Alice One Updated',
          company: 'Acme One Updated',
          email: 'alice.one@example.test',
          lead_score: 88
        }]
      });
    expect(resync.status).toBe(200);

    const lead = findLead((await request(API_URL).get('/api/leads').set('Authorization', `Bearer ${tokenA}`)).body, leadId);
    expect(lead).toBeTruthy();
    expect(lead.name).toBe('Alice One Updated');
    expect(lead.company).toBe('Acme One Updated');
    expect(lead.lead_score).toBe(88);
    expect(lead.status).toBe('CLOSED');
  });
});
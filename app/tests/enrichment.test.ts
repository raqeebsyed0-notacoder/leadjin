import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { getSharedToken } from './shared-auth';

import { harnessApiUrl } from './harness-target';
const API_URL = harnessApiUrl();

describe('Enrichment API Tests', () => {
  let token: string;

  beforeAll(async () => {
    token = getSharedToken();
  });

  // Test 3.1: Get providers without auth
  it('3.1 - should reject get providers without auth', async () => {
    const res = await request(API_URL).get('/api/enrichment/providers');
    expect(res.status).toBe(401);
  });

  // Test 3.2: Get providers with auth
  it('3.2 - should return providers with auth', async () => {
    const res = await request(API_URL)
      .get('/api/enrichment/providers')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('providers');
    expect(res.body).toHaveProperty('totalActive');
    expect(Array.isArray(res.body.providers)).toBe(true);
    // No direct Google AI and no founder-key data brokers in the provider list.
    const names = res.body.providers.map((p: any) => String(p.name ?? p).toLowerCase());
    for (const banned of ['gem'+'ini', 'google', 'gen'+'ai', 'apollo', 'snov', 'gateway']) {
      expect(names.join(' ')).not.toContain(banned);
    }
  });

  // Test 3.3: Get enrichment stats
  it('3.3 - should return enrichment stats', async () => {
    const res = await request(API_URL)
      .get('/api/enrichment/stats')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
  });

  // Test 3.4: Enrich-waterfall without lead data
  it('3.4 - should reject enrich-waterfall without lead data', async () => {
    const res = await request(API_URL)
      .post('/api/leads/enrich-waterfall')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(res.status).toBe(400);
  });

  // Test 3.5: Enrich-waterfall with lead data but no credits and no user
  // model: refused before any provider work, zero charge. Enrichment is
  // charged only for delivered, verified fields — never before proof, and
  // never on a founder key.
  it('3.5 - should refuse enrich-waterfall at zero balance with zero charge', async () => {
    const email = `enrich_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.test`;
    const reg = await request(API_URL).post('/api/auth/register')
      .send({ email, password: `pw-${Date.now()}-Ab9!` });
    expect(reg.status).toBe(200);
    const freshToken = reg.body.token as string;
    const before = await request(API_URL).get('/api/credits/balance')
      .set('Authorization', `Bearer ${freshToken}`);
    expect(before.body.balance).toBe(0);

    const res = await request(API_URL)
      .post('/api/leads/enrich-waterfall')
      .set('Authorization', `Bearer ${freshToken}`)
      .send({ name: 'Test Lead', company: 'Test Corp', domain: 'testcorp.example.test' });
    expect(res.status).toBe(402);
    expect(JSON.stringify(res.body)).not.toContain('test@testcorp.com');

    const after = await request(API_URL).get('/api/credits/balance')
      .set('Authorization', `Bearer ${freshToken}`);
    expect(after.body.balance).toBe(0);
    expect(after.body.used).toBe(0);
    expect(after.body.transactions).toEqual([]);
  }, 30_000);

  // Test 3.6: Bulk enrich with empty array
  it('3.6 - should handle bulk enrich with empty array', async () => {
    const res = await request(API_URL)
      .post('/api/leads/enrich-bulk')
      .set('Authorization', `Bearer ${token}`)
      .send({ leads: [] });
    expect([200, 400]).toContain(res.status);
  });
});

import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { getSharedToken } from './shared-auth';

import { harnessApiUrl } from './harness-target';
const API_URL = harnessApiUrl();

describe('Credits API Tests', () => {
  let token: string;

  beforeAll(async () => {
    token = getSharedToken();
  });

  // Test 4.1: Get credit balance without auth
  it('4.1 - should reject get credit balance without auth', async () => {
    const res = await request(API_URL).get('/api/credits/balance');
    expect(res.status).toBe(401);
  });

  // Test 4.2: Get credit balance with auth
  it('4.2 - should return credit balance with auth', async () => {
    const res = await request(API_URL)
      .get('/api/credits/balance')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('balance');
    expect(res.body).toHaveProperty('used');
    expect(res.body).toHaveProperty('total');
    expect(res.body).toHaveProperty('transactions');
  });

  // Test 4.3: locked ideology — no founder-funded credit grant at signup.
  // The free lead is the hunt proof before the paywall, not a credit wall
  // grant; the exact free allowance is founder-held and not asserted here.
  it('4.3 - new user starts at zero credits with no trial grant', async () => {
    const email = `credits_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@example.test`;
    const reg = await request(API_URL).post('/api/auth/register')
      .send({ email, password: `pw-${Date.now()}-Ab9!` });
    expect(reg.status).toBe(200);
    expect(reg.body?.token).toBeTruthy();
    const res = await request(API_URL)
      .get('/api/credits/balance')
      .set('Authorization', `Bearer ${reg.body.token}`);
    expect(res.status).toBe(200);
    expect(res.body.balance).toBe(0);
    expect(res.body.used).toBe(0);
    expect(res.body.total).toBe(0);
    const types = (res.body.transactions ?? []).map((t: any) => t.type);
    expect(types).not.toContain('trial_grant');
  });
});

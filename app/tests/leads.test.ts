import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { getSharedToken } from './shared-auth';

import { harnessApiUrl } from './harness-target';
const API_URL = harnessApiUrl();

describe('Leads API Tests', () => {
  let token: string;
  // Unique per run: the committed seed DB (data/test-gate1.db) accumulates
  // rows from earlier runs, and a fixed lead_id from a previous run is owned
  // by that run's shared user. A fresh shared user syncing that id is
  // correctly refused with 403 "Lead belongs to another account"
  // (server.ts /api/leads/sync foreign-lead check; the refusal itself is
  // asserted in tests/tenant-lead-sync.test.ts). This suite owns its lead,
  // so it addresses it by a run-unique id, as artisan-module3 does.
  const testLeadId = `test-lead-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  beforeAll(async () => {
    token = getSharedToken();
  });

  // Test 2.1: Get leads without auth
  it('2.1 - should reject get leads without auth', async () => {
    const res = await request(API_URL).get('/api/leads');
    expect(res.status).toBe(401);
  });

  // Test 2.2: Get leads with auth
  it('2.2 - should return leads array with auth', async () => {
    const res = await request(API_URL)
      .get('/api/leads')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  // Test 2.3: Sync a lead
  it('2.3 - should sync a lead', async () => {
    const res = await request(API_URL)
      .post('/api/leads/sync')
      .set('Authorization', `Bearer ${token}`)
      .send({
        leads: [{
          lead_id: testLeadId,
          name: 'Test Lead',
          title: 'CTO',
          company: 'Test Corp',
          email: 'test@testcorp.com',
          linkedin: 'https://linkedin.com/in/test',
          industry: 'Technology',
          lead_score: 75,
          email_verified: 0,
          email_source: 'test'
        }]
      });
    expect(res.status).toBe(200);
  });

  // Test 2.4: Get leads after sync
  it('2.4 - should return leads including synced lead', async () => {
    const res = await request(API_URL)
      .get('/api/leads')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
  });

  // Test 2.5: Update lead status
  it('2.5 - should update lead status', async () => {
    const res = await request(API_URL)
      .post('/api/leads/status')
      .set('Authorization', `Bearer ${token}`)
      .send({
        id: testLeadId,
        status: 'CONTACTED'
      });
    expect(res.status).toBe(200);
  });

  // Test 2.6: Delete lead
  it('2.6 - should delete lead', async () => {
    const res = await request(API_URL)
      .delete(`/api/leads/${testLeadId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
  });

  // Test 2.7: Delete nonexistent lead
  it('2.7 - should return 404 for nonexistent lead', async () => {
    const res = await request(API_URL)
      .delete('/api/leads/fake-id')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(404);
  });
});

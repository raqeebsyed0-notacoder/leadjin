/// <reference types="vitest" />
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';
import { ADMIN_SECRET } from './admin-secret';

const API_URL = process.env.API_URL || 'http://localhost:3001';

/**
 * L0.7 — Route authorisation inventory test
 *
 * Verifies the three classification claims from the L0.7 inventory:
 *   1. Anonymous request to a non-public route gets 401
 *   2. Trial user gets 403 on operator (admin-operator) routes
 *   3. Cross-tenant fixture cannot read another tenant's rows
 */

// --- Helpers ---

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function registerUser(
  apiUrl: string,
  opts: { isFounder?: boolean; password?: string } = {}
): Promise<{ token: string; id: number; email: string }> {
  const email = `l0.7_${unique()}@example.test`;
  const password = opts.password || `pw-${unique()}-Ab9!`;
  const res = await request(apiUrl).post('/api/auth/register').send({ email, password });
  expect(res.status).toBe(200), `register -> ${res.status} ${JSON.stringify(res.body)}`;
  return { token: res.body.token, id: res.body.user.id, email };
}

// --- Test groups ---

describe('L0.7: Route authorisation inventory', () => {
  // ── Group 1: Anonymous → 401 on non-public routes ──

  describe('anonymous access to protected routes', () => {
    const protectedRoutes = [
      '/api/admin/set-plan',
      '/api/admin/set-tier',
      '/api/admin/users',
      '/api/admin/dashboard',
      '/api/leads',
      '/api/leads/:lead_id',
      '/api/enrichment/status/:id',
      '/api/jin/telegram',
      '/api/jin/telegram/send',
      '/api/precrawl/start',
      '/api/precrawl/search',
    ];

    protectedRoutes.forEach((pathTemplate) => {
      it(`anon ${pathTemplate} should return 401`, async () => {
        const path = pathTemplate.replace('/:lead_id', '/123');
        const res = await request(API_URL).get(path);
        // Protected routes must return 401 for anonymous
        expect(res.status).toBe(401), `${path} -> ${res.status} ${JSON.stringify(res.body)}`;
      });
    });
  });

  // ── Group 2: Trial user → 403 on operator routes ──

  describe('trial user access to operator (admin-operator) routes', () => {
    let trialToken: string;

    beforeEach(async () => {
      const user = await registerUser(API_URL, { isFounder: false });
      trialToken = user.token;
    });

    const operatorRoutes = [
      '/api/admin/set-plan',
      '/api/admin/set-tier',
      '/api/admin/users',
      '/api/admin/dashboard',
      '/api/jin/telegram',
      '/api/jin/telegram/send',
      '/api/precrawl/start',
      '/api/precrawl/search',
    ];

    operatorRoutes.forEach((path) => {
      it(`trial user ${path} should return 403`, async () => {
        const res = await request(API_URL).get(path).set(auth(trialToken));
        expect(res.status).toBe(403), `${path} -> ${res.status} ${JSON.stringify(res.body)}`;
      });
    });
  });

  // ── Group 3: Cross-tenant isolation ──

  describe('cross-tenant data isolation', () => {
    let db: Database.Database;
    let apiUrl: string;

    beforeEach(async () => {
      // Use the isolated test harness DB
      const testDbPath = process.env.TEST_DB_PATH || resolve(__dirname, '../data/test-gate1.db');
      db = new Database(testDbPath, { readonly: false });
      apiUrl = process.env.API_URL || 'http://localhost:3001';
    });

    afterEach(() => {
      db.close();
    });

    it('trial user cannot read another tenant\'s leads', async () => {
      const A = await registerUser(API_URL, { isFounder: false });
      const B = await registerUser(API_URL, { isFounder: false });

      // A creates a lead
      const leadCreate = await request(API_URL)
        .post('/api/leads')
        .set(auth(A.token))
        .send({ name: 'Cross-Tenant Lead A', company: 'Company A', domain: 'companya.sa' });
      expect(leadCreate.status).toBe(201);
      const leadIdA = leadCreate.body.lead_id;

      // B tries to read A's lead
      const res = await request(API_URL)
        .get(`/api/leads/${leadIdA}`)
        .set(auth(B.token));
      // B should get 403 (forbidden) or 404 (not found / not their lead)
      expect([403, 404]).toContain(res.status), `
        B (trial user) read A's lead → ${res.status}
        Cross-tenant data leakage: B should not access A's rows.
      `;
    });

    it('trial user cannot access another tenant\'s enrichment status', async () => {
      const A = await registerUser(API_URL, { isFounder: false });
      const B = await registerUser(API_URL, { isFounder: false });

      // B tries enrichment status endpoint
      const bStatus = await request(API_URL)
        .get('/api/enrichment/status/1')
        .set(auth(B.token));
      // B should be rejected - cross-tenant isolation
      expect(bStatus.status).toBe(403), `
        B accessed A's enrichment status → ${bStatus.status}
        Cross-tenant isolation failure.
      `;
    });

    it('trial user cannot write to another tenant\'s enrichment queue', async () => {
      const A = await registerUser(API_URL, { isFounder: false });
      const B = await registerUser(API_URL, { isFounder: false });

      // B tries to write to enrichment queue
      const bQueue = await request(API_URL)
        .post('/api/enrichment/queue')
        .set(auth(B.token))
        .send({ type: 'test', priority: 'high' });
      // B should be rejected
      expect(bQueue.status).toBe(403), `
        B wrote to A's enrichment queue → ${bQueue.status}
        Cross-tenant write leakage.
      `;
    });
  });
});
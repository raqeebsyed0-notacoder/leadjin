/// <reference types="vitest" />
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { ADMIN_SECRET } from './admin-secret';

import { harnessApiUrl } from './harness-target';
const API_URL = harnessApiUrl();

/**
 * L0.7 — Route authorisation inventory test
 *
 * Verifies the three classification claims from the L0.7 inventory:
 *   1. Anonymous request to a non-public route gets 401
 *   2. Trial user gets 403 on operator (admin-operator) routes
 *   3. Cross-tenant fixture cannot read or modify another tenant's rows
 *
 * Route table notes:
 *  - Every entry carries the HTTP method the route is actually registered
 *    with. Several protected routes are POST-only; sending GET to them used
 *    to fall through to the SPA and return 200, which masked the guard.
 *  - /api/jin/telegram (GET) and /api/precrawl/search (GET) are authenticated,
 *    not operator-only: a valid session gets 200. They are not admin-operator
 *    routes and are intentionally not asserted as 403 here.
 *  - The build has no POST /api/enrichment/queue route. The cross-tenant write
 *    check therefore uses the real lead write path (DELETE /api/leads/:id),
 *    which enforces ownership.
 */

// --- Helpers ---

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

type RouteSpec = { method: 'get' | 'post' | 'put' | 'delete'; path: string };

const label = (route: RouteSpec) => `${route.method.toUpperCase()} ${route.path}`;

function send(route: RouteSpec) {
  const req = request(API_URL);
  switch (route.method) {
    case 'get':
      return req.get(route.path);
    case 'post':
      return req.post(route.path);
    case 'put':
      return req.put(route.path);
    case 'delete':
      return req.delete(route.path);
  }
}

async function createLead(
  token: string,
  leadId: string,
  name: string,
  company: string
): Promise<string> {
  const res = await request(API_URL)
    .post('/api/leads/sync')
    .set(auth(token))
    .send({
      leads: [
        {
          lead_id: leadId,
          name,
          company,
          email: `${leadId}@example.test`,
          lead_score: 70,
        },
      ],
    });
  expect(res.status, `lead sync ${leadId} -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  return leadId;
}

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
    const protectedRoutes: RouteSpec[] = [
      { method: 'post', path: '/api/admin/set-plan' },
      { method: 'post', path: '/api/admin/set-tier' },
      { method: 'get', path: '/api/admin/users' },
      { method: 'get', path: '/api/admin/dashboard' },
      { method: 'get', path: '/api/leads' },
      { method: 'delete', path: '/api/leads/123' },
      { method: 'get', path: '/api/enrichment/status/1' },
      { method: 'get', path: '/api/jin/telegram' },
      { method: 'post', path: '/api/jin/telegram/send' },
      { method: 'post', path: '/api/precrawl/start' },
      { method: 'get', path: '/api/precrawl/search' },
    ];

    protectedRoutes.forEach((route) => {
      it(`anon ${label(route)} should return 401`, async () => {
        const res = await send(route);
        // Protected routes must return 401 for anonymous
        expect(res.status).toBe(401), `${label(route)} -> ${res.status} ${JSON.stringify(res.body)}`;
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

    const operatorRoutes: RouteSpec[] = [
      { method: 'post', path: '/api/admin/set-plan' },
      { method: 'post', path: '/api/admin/set-tier' },
      { method: 'get', path: '/api/admin/users' },
      { method: 'get', path: '/api/admin/dashboard' },
      { method: 'post', path: '/api/jin/telegram/send' },
      { method: 'post', path: '/api/precrawl/start' },
    ];

    operatorRoutes.forEach((route) => {
      it(`trial user ${label(route)} should return 403`, async () => {
        const res = await send(route).set(auth(trialToken));
        expect(res.status).toBe(403), `${label(route)} -> ${res.status} ${JSON.stringify(res.body)}`;
      });
    });
  });

  // ── Group 3: Cross-tenant isolation ──

  describe('cross-tenant data isolation', () => {
    it("trial user cannot read another tenant's leads", async () => {
      const A = await registerUser(API_URL, { isFounder: false });
      const B = await registerUser(API_URL, { isFounder: false });

      // A creates a lead through the real write path
      const leadId = `l07-cross-${unique()}`;
      await createLead(A.token, leadId, 'Cross-Tenant Lead A', 'Company A');

      // B lists their own leads; A's lead must not appear
      const B_leads = await request(API_URL).get('/api/leads').set(auth(B.token));
      expect(B_leads.status).toBe(200);
      const leaked = B_leads.body.some((lead: any) => lead.lead_id === leadId);
      expect(leaked, `B (trial user) could read A's lead ${leadId}`).toBe(false);
    });

    it("trial user cannot access another tenant's enrichment status", async () => {
      const A = await registerUser(API_URL, { isFounder: false });
      const B = await registerUser(API_URL, { isFounder: false });

      const leadId = `l07-enrich-${unique()}`;
      await createLead(A.token, leadId, 'Cross-Tenant Enrich A', 'Company Enrich A');

      const bStatus = await request(API_URL)
        .get(`/api/enrichment/status/${leadId}`)
        .set(auth(B.token));
      // B should be rejected - cross-tenant isolation (404 after the scoping fix)
      expect([403, 404]).toContain(bStatus.status),
        `B accessed A's enrichment status → ${bStatus.status}
        Cross-tenant isolation failure.`;
    });

    it("trial user cannot modify another tenant's lead", async () => {
      const A = await registerUser(API_URL, { isFounder: false });
      const B = await registerUser(API_URL, { isFounder: false });

      const leadId = `l07-delete-${unique()}`;
      await createLead(A.token, leadId, 'Cross-Tenant Delete A', 'Company Delete A');

      // The build has no public enrichment-queue write route; the lead delete
      // is the real cross-tenant write path and must enforce ownership.
      const bDelete = await request(API_URL)
        .delete(`/api/leads/${leadId}`)
        .set(auth(B.token));
      expect([403, 404]).toContain(bDelete.status),
        `B deleted A's lead → ${bDelete.status}
        Cross-tenant write leakage.`;
    });
  });
});
/**
 * (c) Credential proofs for L3.2:
 *  (a) a token is never stored in plaintext — only its HMAC-SHA256 hash and a
 *      short public prefix reach the database, and no API surface exposes
 *      either the token or its hash;
 *  (b) tenant A's credential is rejected for tenant B's rows (also covered
 *      end-to-end in mcp.cross-tenant.test.ts; asserted here at the
 *      credential layer so the three proofs live together);
 *  (c) a revoked credential is refused immediately — the next call, with no
 *      cache/TTL in between, by direct revoke, by self-revoke, and by the
 *      operator admin route.
 */
import request from 'supertest';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createHarness, issueFor, toolCall, toolsList, type Harness } from './helpers.js';
import { createMcpApp } from '../../src/mcp/app.js';
import {
  hashToken,
  listCredentials,
  revokeCredential,
  verifyCredential,
} from '../../src/mcp/credentials.js';

const ADMIN_SECRET = 'test-admin-secret-for-mcp-credentials';

describe('L3.2 MCP credentials', () => {
  let h: Harness;
  // Same DB as the harness, but with the operator admin secret configured.
  let adminApp: ReturnType<typeof createMcpApp>;

  beforeAll(() => {
    h = createHarness();
    adminApp = createMcpApp({ db: h.db, adminSecret: ADMIN_SECRET });
  });

  afterAll(() => h.close());

  it('(a) stores only the hash of a token, never the plaintext token', () => {
    const issued = issueFor(h.db, h.users.a, h.workspaces.a1, 'proof-a');
    const row = h.db.prepare('SELECT * FROM mcp_credentials WHERE id = ?').get(issued.id) as Record<
      string,
      unknown
    >;
    expect(row).toBeDefined();
    // The full row, serialised, contains no plaintext token anywhere.
    expect(JSON.stringify(row)).not.toContain(issued.token);
    expect(row.token_hash).not.toBe(issued.token);
    expect(row.token_hash).toBe(hashToken(issued.token));
    expect(row.token_hash).toMatch(/^[a-f0-9]{64}$/);
    // Only the short public prefix (not usable as a credential) is kept.
    expect(row.token_prefix).toBe(issued.token.slice(0, 12));
    expect(issued.token.startsWith(row.token_prefix as string)).toBe(true);
    expect((row.token_prefix as string).length).toBeLessThan(issued.token.length);
  });

  it('(a) listCredentials returns no secret material and honours the user filter', () => {
    const rows = listCredentials(h.db, h.users.a);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.user_id === h.users.a)).toBe(true);
    for (const row of rows) {
      expect(JSON.stringify(row)).not.toMatch(/[a-f0-9]{64}/);
    }
  });

  it('(b) tenant A credential is rejected for tenant B rows', async () => {
    const aToken = issueFor(h.db, h.users.a, h.workspaces.a1, 'proof-b').token;
    const res = await toolCall(h.app, aToken, 'get_lead', { lead_id: h.leads.b1Delta }, 42);
    const result = res.body.result as { isError: boolean; structuredContent: { error: { code: string } } };
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe('not_found');
    expect(JSON.stringify(res.body)).not.toContain('Delta Manufacturing');
  });

  it('(c) a revoked credential is refused on the very next call (direct revoke)', async () => {
    const issued = issueFor(h.db, h.users.a, h.workspaces.a1, 'proof-c-direct');
    const before = await toolsList(h.app, issued.token);
    expect(before.status).toBe(200);

    const revoked = revokeCredential(h.db, issued.id, { reason: 'test_revoke', revokedBy: 'test' });
    expect(revoked?.already_revoked).toBe(false);

    // No sleep, no cache: the immediate next call is refused.
    const after = await toolsList(h.app, issued.token);
    expect(after.status).toBe(401);
    expect(verifyCredential(h.db, issued.token)).toEqual({ ok: false, reason: 'revoked' });

    // Revoking again is idempotent and preserves the first timestamp.
    const again = revokeCredential(h.db, issued.id, { reason: 'second' });
    expect(again?.already_revoked).toBe(true);
    expect(again?.revoked_at).toBe(revoked?.revoked_at);
  });

  it('(c) self-revoke refuses the credential immediately after', async () => {
    const issued = issueFor(h.db, h.users.a, h.workspaces.a1, 'proof-c-self');
    const res = await request(h.app)
      .post('/api/mcp/credentials/self-revoke')
      .set('authorization', `Bearer ${issued.token}`)
      .set('content-type', 'application/json')
      .send({ reason: 'test_self_revoke' });
    expect(res.status).toBe(200);
    expect(res.body.revoked).toBe(true);

    const after = await toolsList(h.app, issued.token);
    expect(after.status).toBe(401);
  });

  it('(c) admin revoke needs no MCP credential and refuses the token immediately after', async () => {
    const issued = issueFor(h.db, h.users.b, h.workspaces.b1, 'proof-c-admin');

    // Wrong admin secret: refused, and the credential still works.
    const denied = await request(adminApp)
      .post(`/api/mcp/admin/credentials/${issued.id}/revoke`)
      .set('x-admin-secret', 'wrong-secret')
      .send({});
    expect(denied.status).toBe(403);
    expect((await toolsList(adminApp, issued.token)).status).toBe(200);

    // Correct admin secret, no bearer token at all: revoke succeeds.
    const ok = await request(adminApp)
      .post(`/api/mcp/admin/credentials/${issued.id}/revoke`)
      .set('x-admin-secret', ADMIN_SECRET)
      .send({});
    expect(ok.status).toBe(200);
    expect(ok.body.revoked).toBe(true);

    const after = await toolsList(adminApp, issued.token);
    expect(after.status).toBe(401);
    expect(verifyCredential(h.db, issued.token)).toEqual({ ok: false, reason: 'revoked' });
  });
});

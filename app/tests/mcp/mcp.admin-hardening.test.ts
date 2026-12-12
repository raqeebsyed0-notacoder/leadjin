/**
 * L3.3 — MCP admin surface hardening.
 *
 * (1) Every admin-secret comparison on the MCP surface goes through one
 *     constant-time helper. The test asserts the helper was CALLED for every
 *     admin attempt (a module spy), never measures wall-clock time.
 * (2) Every admin attempt writes an audit row — actor, action, target,
 *     outcome, timestamp, refusal reason on refusal — including refusals.
 *     No audit row may contain the admin secret or a credential token.
 * (3) A wrong-length secret and a wrong-value secret must be indistinguishable:
 *     same status, byte-identical body, both routed through the same helper.
 *
 * Hermetic: in-process supertest against a temp SQLite copy, no server, no
 * live database, no secret material in code beyond the test-only literal.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHarness, issueFor, toolsList, type Harness } from './helpers.js';
import { createMcpApp } from '../../src/mcp/app.js';
import { hashToken } from '../../src/mcp/credentials.js';

const ADMIN_SECRET = 'l33-hardening-admin-secret';

/** The real helper, captured through the mock below, for direct assertions. */
const probe = vi.hoisted(() => {
  const state: {
    calls: Array<{ provided: unknown; expected: string }>;
    real: ((provided: unknown, expected: string) => boolean) | undefined;
    spy: ReturnType<typeof vi.fn> | undefined;
  } = { calls: [], real: undefined, spy: undefined };
  return state;
});

vi.mock('../../src/mcp/secret.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/mcp/secret.js')>();
  probe.real = actual.constantTimeEqual;
  const spy = vi.fn((provided: unknown, expected: string) => {
    probe.calls.push({ provided, expected });
    return actual.constantTimeEqual(provided, expected);
  });
  probe.spy = spy;
  return { ...actual, constantTimeEqual: spy };
});

interface AuditRow {
  id: number;
  occurred_at: string;
  actor_type: string;
  actor_id: string;
  action: string;
  target_type: string;
  target_id: string;
  outcome: string;
  refusal_reason: string | null;
  details: string | null;
}

const tracked: string[] = [];

function issueTracked(
  db: Harness['db'],
  userId: number,
  workspaceId: number,
  label: string,
): { token: string; id: number } {
  const issued = issueFor(db, userId, workspaceId, label);
  tracked.push(issued.token);
  return { token: issued.token, id: issued.id };
}

function auditRows(db: Harness['db']): AuditRow[] {
  return db.prepare('SELECT * FROM mcp_admin_audit ORDER BY id').all() as AuditRow[];
}

function auditSince(db: Harness['db'], before: number): AuditRow[] {
  return auditRows(db).slice(before);
}

function assertNoSecretMaterial(row: AuditRow, secrets: string[]): void {
  const serialized = JSON.stringify(row);
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
  }
}

describe('L3.3 MCP admin hardening', () => {
  let h: Harness;
  let adminApp: ReturnType<typeof createMcpApp>;

  beforeAll(() => {
    h = createHarness();
    adminApp = createMcpApp({ db: h.db, adminSecret: ADMIN_SECRET });
  });

  afterAll(() => h.close());

  describe('(1) constant-time comparison on every admin path', () => {
    it('routes a wrong-length and a wrong-value secret through the same helper and answers identically', async () => {
      const issued = issueTracked(h.db, h.users.a, h.workspaces.a1, 'hardening-helper');

      const wrongLength = ADMIN_SECRET.slice(0, -1); // one byte shorter
      const wrongValue = `Z${ADMIN_SECRET.slice(1)}`; // same length, different value
      expect(wrongLength.length).toBe(ADMIN_SECRET.length - 1);
      expect(wrongValue.length).toBe(ADMIN_SECRET.length);

      probe.calls.length = 0;

      const short = await request(adminApp)
        .post(`/api/mcp/admin/credentials/${issued.id}/revoke`)
        .set('x-admin-secret', wrongLength)
        .send({});
      const value = await request(adminApp)
        .post(`/api/mcp/admin/credentials/${issued.id}/revoke`)
        .set('x-admin-secret', wrongValue)
        .send({});

      // Indistinguishable on the wire.
      expect(short.status).toBe(403);
      expect(value.status).toBe(403);
      expect(short.body).toEqual(value.body);
      expect(JSON.stringify(short.body)).toBe(JSON.stringify(value.body));

      // Both attempts reached the same comparison helper, with the real secret.
      expect(probe.spy).toHaveBeenCalledTimes(2);
      expect(probe.calls).toEqual([
        { provided: wrongLength, expected: ADMIN_SECRET },
        { provided: wrongValue, expected: ADMIN_SECRET },
      ]);
      // The helper really is the constant-time implementation (it delegates to it).
      expect(probe.real).toBeTypeOf('function');
      expect(probe.real!(wrongLength, ADMIN_SECRET)).toBe(false);
      expect(probe.real!(wrongValue, ADMIN_SECRET)).toBe(false);
      expect(probe.real!(ADMIN_SECRET, ADMIN_SECRET)).toBe(true);

      // Refusal did not revoke anything.
      expect((await toolsList(adminApp, issued.token)).status).toBe(200);
    });

    it('compares equal secrets as equal, and never throws on a non-string header', () => {
      expect(probe.real!('same-secret', 'same-secret')).toBe(true);
      expect(probe.real!('same-secret', 'same-secret-x')).toBe(false);
      expect(probe.real!('x', 'same-secret')).toBe(false);
      expect(probe.real!(undefined, 'same-secret')).toBe(false);
      expect(probe.real!(null, 'same-secret')).toBe(false);
      expect(probe.real!('', 'same-secret')).toBe(false);
    });

    it('reaches the helper on the success path too', async () => {
      const issued = issueTracked(h.db, h.users.a, h.workspaces.a1, 'hardening-success-helper');
      probe.calls.length = 0;
      probe.spy?.mockClear();

      const res = await request(adminApp)
        .post(`/api/mcp/admin/credentials/${issued.id}/revoke`)
        .set('x-admin-secret', ADMIN_SECRET)
        .send({});

      expect(res.status).toBe(200);
      expect(probe.spy).toHaveBeenCalledTimes(1);
      expect(probe.calls[0]).toEqual({ provided: ADMIN_SECRET, expected: ADMIN_SECRET });
    });
  });

  describe('(2) audit rows for success and refusal', () => {
    it('writes a success row with actor, action, target, outcome and timestamp, no secret or token', async () => {
      const issued = issueTracked(h.db, h.users.a, h.workspaces.a1, 'hardening-success-audit');
      const before = auditRows(h.db).length;

      const res = await request(adminApp)
        .post(`/api/mcp/admin/credentials/${issued.id}/revoke`)
        .set('x-admin-secret', ADMIN_SECRET)
        .send({});

      expect(res.status).toBe(200);
      const rows = auditSince(h.db, before);
      expect(rows).toHaveLength(1);

      const row = rows[0];
      expect(row.actor_type).toBe('admin');
      expect(row.actor_id).toBe('admin');
      expect(row.action).toBe('mcp.admin.credential.revoke');
      expect(row.target_type).toBe('credential');
      expect(row.target_id).toBe(String(issued.id));
      expect(row.outcome).toBe('success');
      expect(row.refusal_reason).toBeNull();
      expect(row.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

      assertNoSecretMaterial(row, [ADMIN_SECRET, issued.token, hashToken(issued.token)]);
      expect(JSON.parse(row.details ?? '{}')).toEqual({ already_revoked: false });
    });

    it('writes a refused row for a wrong-length and a wrong-value secret, with the reason and no secret material', async () => {
      const issued = issueTracked(h.db, h.users.a, h.workspaces.a1, 'hardening-refuse-audit');
      const wrongLength = ADMIN_SECRET.slice(0, -1);
      const wrongValue = `Z${ADMIN_SECRET.slice(1)}`;
      const before = auditRows(h.db).length;

      const short = await request(adminApp)
        .post(`/api/mcp/admin/credentials/${issued.id}/revoke`)
        .set('x-admin-secret', wrongLength)
        .send({});
      const value = await request(adminApp)
        .post(`/api/mcp/admin/credentials/${issued.id}/revoke`)
        .set('x-admin-secret', wrongValue)
        .send({});

      expect(short.status).toBe(403);
      expect(value.status).toBe(403);

      const rows = auditSince(h.db, before);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.actor_type).toBe('admin');
        expect(row.actor_id).toBe('admin');
        expect(row.action).toBe('mcp.admin.credential.revoke');
        expect(row.target_type).toBe('credential');
        expect(row.target_id).toBe(String(issued.id));
        expect(row.outcome).toBe('refused');
        expect(row.refusal_reason).toBe('invalid_admin_secret');
        expect(row.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
        assertNoSecretMaterial(row, [ADMIN_SECRET, wrongLength, wrongValue, issued.token]);
      }
    });

    it('writes a refused row when the target credential does not exist', async () => {
      probe.calls.length = 0;
      probe.spy?.mockClear();
      const before = auditRows(h.db).length;
      const res = await request(adminApp)
        .post('/api/mcp/admin/credentials/999999/revoke')
        .set('x-admin-secret', ADMIN_SECRET)
        .send({});

      expect(res.status).toBe(404);
      // The secret was compared before the target was looked up: the helper
      // ran exactly once with the real secret, then the row was refused.
      expect(probe.spy).toHaveBeenCalledTimes(1);
      expect(probe.calls[0]).toEqual({ provided: ADMIN_SECRET, expected: ADMIN_SECRET });
      const rows = auditSince(h.db, before);
      expect(rows).toHaveLength(1);
      expect(rows[0].outcome).toBe('refused');
      expect(rows[0].refusal_reason).toBe('credential_not_found');
      expect(rows[0].target_id).toBe('999999');
      expect(rows[0].actor_type).toBe('admin');
    });

    it('writes a refused row when the admin secret is not configured at all', async () => {
      const bareApp = createMcpApp({ db: h.db });
      const before = auditRows(h.db).length;

      const res = await request(bareApp)
        .post('/api/mcp/admin/credentials/1/revoke')
        .send({});

      expect(res.status).toBe(503);
      const rows = auditSince(h.db, before);
      expect(rows).toHaveLength(1);
      expect(rows[0].outcome).toBe('refused');
      expect(rows[0].refusal_reason).toBe('admin_secret_not_configured');
      expect(rows[0].actor_type).toBe('admin');
    });
  });

  describe('(2) credential-actor actions', () => {
    it('writes a credential-actor row for self-revoke without the token', async () => {
      const issued = issueTracked(h.db, h.users.a, h.workspaces.a1, 'hardening-self-audit');
      const before = auditRows(h.db).length;

      const res = await request(adminApp)
        .post('/api/mcp/credentials/self-revoke')
        .set('authorization', `Bearer ${issued.token}`)
        .send({ reason: 'l33_self_revoke_test' });

      expect(res.status).toBe(200);
      const rows = auditSince(h.db, before);
      expect(rows).toHaveLength(1);
      expect(rows[0].actor_type).toBe('credential');
      expect(rows[0].actor_id).toBe(`credential:${issued.id}`);
      expect(rows[0].action).toBe('mcp.credential.self_revoke');
      expect(rows[0].target_type).toBe('credential');
      expect(rows[0].target_id).toBe(String(issued.id));
      expect(rows[0].outcome).toBe('success');
      assertNoSecretMaterial(rows[0], [issued.token, hashToken(issued.token)]);
    });
  });

  describe('(3) no secret material in any audit row', () => {
    it('scans every audit row written so far for the admin secret or any credential token', async () => {
      // Self-contained: run one refusal and one success, then scan everything.
      const issued = issueTracked(h.db, h.users.a, h.workspaces.a1, 'hardening-scan');
      const before = auditRows(h.db).length;

      const refused = await request(adminApp)
        .post(`/api/mcp/admin/credentials/${issued.id}/revoke`)
        .set('x-admin-secret', 'wrong-secret-for-scan')
        .send({});
      expect(refused.status).toBe(403);

      const succeeded = await request(adminApp)
        .post(`/api/mcp/admin/credentials/${issued.id}/revoke`)
        .set('x-admin-secret', ADMIN_SECRET)
        .send({});
      expect(succeeded.status).toBe(200);

      const rows = auditRows(h.db);
      expect(rows.length).toBe(before + 2);
      const secrets = [ADMIN_SECRET, 'wrong-secret-for-scan', issued.token, hashToken(issued.token)];
      for (const row of rows) assertNoSecretMaterial(row, secrets);
      // No row may carry a token hash either.
      for (const row of rows) expect(JSON.stringify(row)).not.toMatch(/[a-f0-9]{64}/);
    });
  });

  describe('cross-tenant isolation intact', () => {
    it('an admin revoke of tenant B leaves tenant A working and cannot read B rows', async () => {
      const aToken = issueTracked(h.db, h.users.a, h.workspaces.a1, 'hardening-a-intact');
      const bIssued = issueTracked(h.db, h.users.b, h.workspaces.b1, 'hardening-b-target');

      const revoked = await request(adminApp)
        .post(`/api/mcp/admin/credentials/${bIssued.id}/revoke`)
        .set('x-admin-secret', ADMIN_SECRET)
        .send({});
      expect(revoked.status).toBe(200);

      // A still works and still cannot see B.
      expect((await toolsList(adminApp, aToken.token)).status).toBe(200);
      const aLeak = await request(adminApp)
        .post('/api/mcp')
        .set('authorization', `Bearer ${aToken.token}`)
        .set('content-type', 'application/json')
        .send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_leads', arguments: { limit: 100 } } });
      const leads = (aLeak.body.result as { structuredContent: { leads: Array<{ lead_id: string }> } }).structuredContent.leads;
      expect(leads.map((lead) => lead.lead_id)).not.toContain('b1-delta');

      // B is refused immediately after the admin revoke.
      expect((await toolsList(adminApp, bIssued.token)).status).toBe(401);

      const rows = auditRows(h.db);
      const bRow = rows.find((row) => row.target_id === String(bIssued.id) && row.outcome === 'success');
      expect(bRow).toBeDefined();
      expect(bRow!.actor_type).toBe('admin');
      // The success response carries no tenant material beyond the id/timestamp.
      expect(JSON.stringify(revoked.body)).not.toContain('b1-delta');
    });
  });
});
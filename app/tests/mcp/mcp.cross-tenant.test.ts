/**
 * (b) Cross-tenant test: a credential for user A / workspace a1 must not read
 * user B's rows, must not read A's other workspace, and must not read a row
 * that mixes an owner with someone else's tenant.
 */
import request from 'supertest';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createHarness, issueFor, toolCall, type Harness } from './helpers.js';

describe('L3.2 cross-tenant isolation', () => {
  let h: Harness;
  let a1: string;
  let a2: string;
  let b1: string;

  beforeAll(() => {
    h = createHarness();
    a1 = issueFor(h.db, h.users.a, h.workspaces.a1, 'A1').token;
    a2 = issueFor(h.db, h.users.a, h.workspaces.a2, 'A2').token;
    b1 = issueFor(h.db, h.users.b, h.workspaces.b1, 'B1').token;
  });

  afterAll(() => h.close());

  /** The integrity row must actually exist, or the isolation assertions are vacuous. */
  it('fixture contains the mixed-ownership row', () => {
    const row = h.db
      .prepare('SELECT lead_id, user_id, tenant_id FROM leads WHERE lead_id = ?')
      .get(h.leads.aInB1) as { lead_id: string; user_id: number; tenant_id: number } | undefined;
    expect(row).toBeDefined();
    expect(row!.user_id).toBe(h.users.a);
    expect(row!.tenant_id).toBe(h.workspaces.b1);
  });

  it('A1 sees exactly its own two leads and nothing else', async () => {
    const res = await toolCall(h.app, a1, 'list_leads', { limit: 100 }, 1);
    const body = res.body.result as { structuredContent: { leads: Array<{ lead_id: string; company: string | null }> } };
    expect(body.structuredContent.leads.map((lead) => lead.lead_id)).toEqual(['a1-acme', 'a1-beta']);
    const visible = new Set(body.structuredContent.leads.map((lead) => lead.lead_id));
    for (const forbidden of [h.leads.a2Gamma, h.leads.b1Delta, h.leads.b1Epsilon, h.leads.aInB1]) {
      expect(visible).not.toContain(forbidden);
    }
    expect(body.structuredContent.leads.map((lead) => lead.company)).not.toContain('Delta Manufacturing');
  });

  it('A1 cannot get_lead a row in B workspace (user B)', async () => {
    const res = await toolCall(h.app, a1, 'get_lead', { lead_id: h.leads.b1Delta }, 2);
    const result = res.body.result as { isError: boolean; structuredContent: { error: { code: string } } };
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe('not_found');
    const text = JSON.stringify(res.body.result);
    expect(text).not.toContain('Delta Manufacturing');
    expect(text).not.toContain('khalid@delta.example');
  });

  it('A1 cannot get_lead a row in its own other workspace (tenant binding, same user)', async () => {
    const res = await toolCall(h.app, a1, 'get_lead', { lead_id: h.leads.a2Gamma }, 3);
    const result = res.body.result as { isError: boolean; structuredContent: { error: { code: string } } };
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe('not_found');
  });

  it('B1 cannot get_lead A1 rows, and cannot read the mixed-ownership row either', async () => {
    for (const leadId of [h.leads.a1Acme, h.leads.a1Beta, h.leads.aInB1]) {
      const res = await toolCall(h.app, b1, 'get_lead', { lead_id: leadId }, 4);
      const result = res.body.result as { isError: boolean };
      expect(result.isError, `B1 reading ${leadId}`).toBe(true);
    }
  });

  it('A2 sees only its own workspace even though it is the same user as A1', async () => {
    const res = await toolCall(h.app, a2, 'list_leads', { limit: 100 }, 5);
    const body = res.body.result as { structuredContent: { leads: Array<{ lead_id: string }> } };
    expect(body.structuredContent.leads.map((lead) => lead.lead_id)).toEqual(['a2-gamma']);
    expect(body.structuredContent.leads.map((lead) => lead.lead_id)).not.toContain(h.leads.a1Acme);
  });

  it('search_leads cannot reach another tenant by name or company', async () => {
    const byCompany = await toolCall(h.app, a1, 'search_leads', { query: 'Delta' }, 6);
    const companyRows = (byCompany.body.result as { structuredContent: { leads: unknown[] } }).structuredContent.leads;
    expect(companyRows).toEqual([]);

    const byEmail = await toolCall(h.app, a1, 'search_leads', { query: 'khalid@delta.example' }, 7);
    expect((byEmail.body.result as { structuredContent: { leads: unknown[] } }).structuredContent.leads).toEqual([]);

    const byName = await toolCall(h.app, a1, 'search_leads', { query: 'Epsilon' }, 8);
    expect((byName.body.result as { structuredContent: { leads: unknown[] } }).structuredContent.leads).toEqual([]);

    // The same query against B's own credential does find the row: the
    // isolation is scope, not missing data.
    const found = await toolCall(h.app, b1, 'search_leads', { query: 'Delta' }, 9);
    expect((found.body.result as { structuredContent: { leads: Array<{ lead_id: string }> } }).structuredContent.leads).toHaveLength(1);
  });

  it('no tool accepts a workspace or user argument to change scope', async () => {
    const attempts = [
      { name: 'list_leads', args: { workspace_id: h.workspaces.b1 } },
      { name: 'list_leads', args: { tenant_id: h.workspaces.b1 } },
      { name: 'list_leads', args: { user_id: h.users.b } },
      { name: 'get_lead', args: { lead_id: h.leads.b1Delta, workspace_id: h.workspaces.b1 } },
      { name: 'search_leads', args: { query: 'a', workspace: h.workspaces.b1 } },
    ];
    for (const attempt of attempts) {
      const res = await toolCall(h.app, a1, attempt.name, attempt.args, 10);
      expect(res.body.error?.code, JSON.stringify(attempt)).toBe(-32602);
      expect(res.body.result).toBeUndefined();
    }
  });

  it('credentials/me reports the bound workspace, not another one', async () => {
    const http = await request(h.app)
      .get('/api/mcp/credentials/me')
      .set('authorization', `Bearer ${a1}`);
    expect(http.status).toBe(200);
    expect(http.body.workspace.slug).toBe('mcp-a1');
    expect(http.body.user_id).toBe(h.users.a);
    expect(http.body.id).toBeTruthy();
    // Never exposes the token or its hash; the public prefix is allowed.
    expect(JSON.stringify(http.body)).not.toContain(a1);
    expect(JSON.stringify(http.body)).not.toMatch(/[a-f0-9]{64}/);
    expect(http.body.token_prefix).toMatch(/^ljmcp_/);
  });
});
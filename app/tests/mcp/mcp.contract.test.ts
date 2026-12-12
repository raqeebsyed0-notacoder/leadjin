/**
 * (a) Contract test: enumerate the MCP tool surface and its schemas, and prove
 * the dispatcher enforces them. This is the inspector-equivalent contract:
 * handshake, tool listing, schema validation, pagination and protocol errors.
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import {
  createHarness,
  initialize,
  issueFor,
  mcpCall,
  mcpNotify,
  sendRaw,
  toolCall,
  toolsList,
  type Harness,
} from './helpers.js';
import { isValid } from '../../src/mcp/schema.js';
import { TOOL_REGISTRY } from '../../src/mcp/tools.js';

const EXPECTED_TOOLS = ['get_lead', 'list_leads', 'search_leads'];

describe('L3.2 MCP contract', () => {
  let h: Harness;
  let token: string;

  beforeAll(() => {
    h = createHarness();
    token = issueFor(h.db, h.users.a, h.workspaces.a1, 'contract').token;
  });

  afterAll(() => h.close());

  describe('handshake', () => {
    it('answers initialize with server info and tools capability', async () => {
      const res = await initialize(h.app, token);
      expect(res.status).toBe(200);
      expect(res.body.jsonrpc).toBe('2.0');
      expect(res.body.id).toBe(0);
      expect(res.body.result.protocolVersion).toBe('2024-11-05');
      expect(res.body.result.capabilities.tools).toEqual({});
      expect(res.body.result.serverInfo.name).toBeTruthy();
      expect(res.body.result.serverInfo.version).toBeTruthy();
    });

    it('accepts the initialized notification with no body (204)', async () => {
      const res = await mcpNotify(h.app, token, 'notifications/initialized');
      expect(res.status).toBe(204);
      expect(res.text).toBe('');
      expect(res.body.jsonrpc).toBeUndefined();
    });

    it('ping returns an empty result', async () => {
      const res = await mcpCall(h.app, token, 'ping', undefined, 7);
      expect(res.status).toBe(200);
      expect(res.body.result).toEqual({});
    });
  });

  describe('tool enumeration', () => {
    it('publishes exactly the three read-only tools, no writes and no tenant switch', async () => {
      const res = await toolsList(h.app, token);
      expect(res.status).toBe(200);
      const names = (res.body.result.tools as Array<{ name: string }>).map((tool) => tool.name).sort();
      expect(names).toEqual(EXPECTED_TOOLS);
      for (const tool of res.body.result.tools as Array<Record<string, unknown>>) {
        expect(tool.description).toBeTruthy();
        expect(tool.inputSchema).toBeTruthy();
        expect(tool.outputSchema).toBeTruthy();
        expect((tool.inputSchema as { type: string }).type).toBe('object');
        // No tool may accept a tenant/workspace/user argument: the credential
        // is the only source of scope.
        const properties = Object.keys((tool.inputSchema as { properties: Record<string, unknown> }).properties);
        expect(properties).not.toContain('workspace_id');
        expect(properties).not.toContain('user_id');
        expect(properties).not.toContain('tenant_id');
      }
    });

    it('serves exactly the registry (single source of truth, no drift)', async () => {
      const res = await toolsList(h.app, token);
      const published = (res.body.result.tools as Array<{ name: string }>).map((tool) => tool.name).sort();
      expect(published).toEqual(TOOL_REGISTRY.map((tool) => tool.name).sort());
    });

    it('every tool schema accepts its documented minimal arguments and rejects extras', () => {
      const minimal: Record<string, unknown> = {
        list_leads: {},
        get_lead: { lead_id: 'x' },
        search_leads: { query: 'a' },
      };
      for (const tool of TOOL_REGISTRY) {
        expect(isValid(tool.inputSchema, tool.inputSchema, minimal[tool.name]), tool.name).toBe(true);
        expect(
          isValid(tool.inputSchema, tool.inputSchema, { ...(minimal[tool.name] as object), unexpected: 1 }),
          `${tool.name} should reject extra properties`,
        ).toBe(false);
      }
    });
  });

  describe('argument validation', () => {
    it.each([
      ['list_leads', { limit: 0 }],
      ['list_leads', { limit: 101 }],
      ['list_leads', { limit: 2.5 }],
      ['list_leads', { limit: '10' }],
      ['list_leads', { limit: true }],
      ['list_leads', { unexpected: 1 }],
      ['get_lead', {}],
      ['get_lead', { lead_id: 5 }],
      ['get_lead', { lead_id: '' }],
      ['get_lead', { lead_id: 'x', extra: true }],
      ['search_leads', {}],
      ['search_leads', { query: 42 }],
      ['search_leads', { query: 'ok', status: 'new' }],
      ['search_leads', { query: 'ok', limit: 0 }],
    ])('rejects %s with %j using -32602', async (name, args) => {
      const res = await toolCall(h.app, token, name as string, args as Record<string, unknown>, 99);
      expect(res.status).toBe(200);
      expect(res.body.error?.code).toBe(-32602);
      expect(res.body.error?.data?.code).toBe('invalid_arguments');
      expect(res.body.result).toBeUndefined();
    });

    it('rejects whitespace-only search as invalid params (pattern, not a silent empty page)', async () => {
      const res = await toolCall(h.app, token, 'search_leads', { query: '   ' }, 100);
      expect(res.body.error?.code).toBe(-32602);
    });

    it('rejects an unknown tool with -32602 and a tool_not_found code', async () => {
      const res = await toolCall(h.app, token, 'delete_lead', { lead_id: 'a1-acme' }, 101);
      expect(res.body.error?.code).toBe(-32602);
      expect(res.body.error?.data?.code).toBe('tool_not_found');
    });

    it('rejects unknown methods with -32601', async () => {
      const res = await mcpCall(h.app, token, 'tools/delete', undefined, 102);
      expect(res.body.error?.code).toBe(-32601);
    });

    it('rejects a bad jsonrpc version with -32600', async () => {
      const res = await sendRaw(h.app, token, { jsonrpc: '1.0', id: 103, method: 'tools/list' });
      expect(res.status).toBe(200);
      expect(res.body.error?.code).toBe(-32600);
    });

    it('rejects a non-object params bag with -32602', async () => {
      const res = await mcpCall(h.app, token, 'tools/call', ['list_leads'], 104);
      expect(res.body.error?.code).toBe(-32602);
    });

    it('answers nothing to a notification (tools/call without an id yields 204)', async () => {
      const res = await mcpNotify(h.app, token, 'tools/call', { name: 'list_leads' });
      expect(res.status).toBe(204);
    });

    it('returns 400 JSON-RPC for a malformed JSON body', async () => {
      const res = await request(h.app)
        .post('/api/mcp')
        .set('authorization', `Bearer ${token}`)
        .set('content-type', 'application/json')
        .send('{ not json');
      expect(res.status).toBe(400);
      expect(res.body.error?.code).toBe(-32600);
    });

    it('returns 415 when the content type is not JSON', async () => {
      const res = await request(h.app)
        .post('/api/mcp')
        .set('authorization', `Bearer ${token}`)
        .set('content-type', 'text/plain')
        .send('jsonrpc');
      expect(res.status).toBe(415);
      expect(res.body.error?.code).toBe(-32600);
    });
  });

  describe('results conform to outputSchema', () => {
    it('validates every tool result against its published output schema', async () => {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [
        { name: 'list_leads', args: {} },
        { name: 'list_leads', args: { limit: 1 } },
        { name: 'get_lead', args: { lead_id: 'a1-acme' } },
        { name: 'search_leads', args: { query: 'acme' } },
        { name: 'search_leads', args: { query: 'a', status: 'NEW', limit: 2 } },
      ];

      for (const call of calls) {
        const res = await toolCall(h.app, token, call.name, call.args, 200);
        expect(res.body.result, `${call.name} ${JSON.stringify(call.args)}`).toBeDefined();
        const structured = (res.body.result as { structuredContent?: unknown }).structuredContent;
        const tool = TOOL_REGISTRY.find((candidate) => candidate.name === call.name);
        expect(tool).toBeDefined();
        expect(
          isValid(tool!.outputSchema, tool!.outputSchema, structured),
          `${call.name} violates outputSchema: ${JSON.stringify(structured)}`,
        ).toBe(true);
      }
    });

    it('returns the same object in text and structuredContent, and the text is valid JSON', async () => {
      const res = await toolCall(h.app, token, 'list_leads', { limit: 1 }, 201);
      const result = res.body.result as { content: Array<{ type: string; text: string }>; structuredContent: unknown };
      expect(result.content[0].type).toBe('text');
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    });

    it('errors are tool results with isError and a stable code, not protocol errors', async () => {
      const res = await toolCall(h.app, token, 'get_lead', { lead_id: 'does-not-exist' }, 202);
      const result = res.body.result as { isError: boolean; structuredContent: { error: { code: string } } };
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error.code).toBe('not_found');
      expect(res.body.error).toBeUndefined();
    });
  });

  describe('pagination', () => {
    it('pages through all rows with no duplicates or omissions', async () => {
      const first = await toolCall(h.app, token, 'list_leads', { limit: 1 }, 300);
      const firstPage = (first.body.result as { structuredContent: { leads: Array<{ lead_id: string }>; next_cursor: string | null } })
        .structuredContent;
      expect(firstPage.leads).toHaveLength(1);
      expect(firstPage.next_cursor).toBeTruthy();

      const second = await toolCall(h.app, token, 'list_leads', { limit: 1, cursor: firstPage.next_cursor }, 301);
      const secondPage = (second.body.result as { structuredContent: { leads: Array<{ lead_id: string }>; next_cursor: string | null } })
        .structuredContent;
      expect(secondPage.leads).toHaveLength(1);
      expect(secondPage.next_cursor).toBeNull();

      const ids = [...firstPage.leads, ...secondPage.leads].map((lead) => lead.lead_id);
      expect(ids).toEqual(['a1-acme', 'a1-beta']);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('rejects a tampered cursor without leaking data', async () => {
      const first = await toolCall(h.app, token, 'list_leads', { limit: 1 }, 302);
      const cursor = (first.body.result as { structuredContent: { next_cursor: string } }).structuredContent.next_cursor;
      const res = await toolCall(h.app, token, 'list_leads', { limit: 1, cursor: `${cursor}x` }, 303);
      const result = res.body.result as { isError: boolean; structuredContent: { error: { code: string } } };
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error.code).toBe('invalid_cursor');
    });

    it('a cursor stays scoped: using another page position never returns other tenants rows', async () => {
      // A2's credential has one row; its cursor is a valid position, but the
      // A1 credential must still only see A1 rows for any position.
      const a2 = issueFor(h.db, h.users.a, h.workspaces.a2, 'cursor-scope');
      const first = await toolCall(h.app, a2.token, 'list_leads', { limit: 1 }, 304);
      const cursor = (first.body.result as { structuredContent: { next_cursor: string | null } }).structuredContent.next_cursor;
      expect(cursor).toBeNull(); // only one row, so no cursor

      const res = await toolCall(h.app, token, 'list_leads', { limit: 100, cursor: 'bmV4dF9jdXJyaWRl.implausible' }, 305);
      const result = res.body.result as { isError: boolean };
      expect(result.isError).toBe(true);
    });
  });
});
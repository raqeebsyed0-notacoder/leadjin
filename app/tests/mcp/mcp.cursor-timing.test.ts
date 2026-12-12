/**
 * L3.3.1 — the MCP cursor HMAC comparison is routed through the L3.3 helper.
 *
 * The spy sits on app/src/mcp/secret.ts (the module tools.ts imports) and
 * delegates to the real implementation, so the assertions prove the route
 * CALLED the helper — not that it happened to reject a bad cursor by timing.
 * A length early-return would bypass the spy and fail this file.
 *
 * Hermetic: in-process supertest against a temp SQLite copy, no server, no
 * live database. MCP_TOKEN_PEPPER is unset in the environment, so the
 * fixtures use the same empty-key HMAC the tool surface uses by default.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHarness, issueFor, toolCall, type Harness } from './helpers.js';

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

interface CursorParts {
  payload: string;
  signature: string;
}

function parts(cursor: string): CursorParts {
  const index = cursor.lastIndexOf('.');
  expect(index).toBeGreaterThan(0);
  return { payload: cursor.slice(0, index), signature: cursor.slice(index + 1) };
}

function flipLastChar(value: string): string {
  const last = value.slice(-1);
  const replacement = last === 'A' ? 'B' : 'A';
  return value.slice(0, -1) + replacement;
}

async function nextCursor(h: Harness, token: string): Promise<string> {
  const first = await toolCall(h.app, token, 'list_leads', { limit: 1 }, 900);
  const page = first.body.result as { structuredContent: { next_cursor: string | null } };
  expect(page.structuredContent.next_cursor).toBeTruthy();
  return page.structuredContent.next_cursor as string;
}

describe('L3.3.1 MCP cursor HMAC comparison', () => {
  let h: Harness;

  beforeAll(() => {
    h = createHarness();
  });

  afterAll(() => h.close());

  it('accepts a valid cursor through the helper', async () => {
    const issued = issueFor(h.db, h.users.a, h.workspaces.a1, 'cursor-valid');
    const cursor = await nextCursor(h, issued.token);
    const { signature } = parts(cursor);
    probe.calls.length = 0;
    probe.spy?.mockClear();

    const second = await toolCall(h.app, issued.token, 'list_leads', { limit: 1, cursor }, 901);
    expect(second.status).toBe(200);
    expect((second.body.result as { structuredContent: { leads: unknown[] } }).structuredContent.leads).toHaveLength(1);

    // The valid signature reached the helper, and the helper decided it.
    expect(probe.spy).toHaveBeenCalledTimes(1);
    expect(probe.calls).toEqual([{ provided: signature, expected: signature }]);
    expect(probe.real).toBeTypeOf('function');
  });

  it('rejects a tampered cursor through the helper', async () => {
    const issued = issueFor(h.db, h.users.a, h.workspaces.a1, 'cursor-tampered');
    const cursor = await nextCursor(h, issued.token);
    const { payload, signature } = parts(cursor);
    const tampered = `${payload}.${flipLastChar(signature)}`;
    expect(tampered).not.toBe(cursor);
    expect(tampered.split('.')[1]!.length).toBe(signature.length);

    probe.calls.length = 0;
    probe.spy?.mockClear();

    const res = await toolCall(h.app, issued.token, 'list_leads', { limit: 1, cursor: tampered }, 902);
    const result = res.body.result as { isError: boolean; structuredContent: { error: { code: string } } };
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe('invalid_cursor');

    // Same length, different value: the old length early-return would have
    // passed this through timingSafeEqual anyway, but the spy proves the
    // helper is the single decision point for every signature.
    expect(probe.spy).toHaveBeenCalledTimes(1);
    expect(probe.calls[0]!.provided).toBe(tampered.split('.')[1]);
    expect(probe.calls[0]!.expected).toBe(signature);
    expect(probe.calls[0]!.provided).not.toBe(probe.calls[0]!.expected);
    expect(probe.real!(probe.calls[0]!.provided as string, probe.calls[0]!.expected)).toBe(false);
  });

  it('rejects a wrong-length signature through the helper (no length early-return)', async () => {
    const issued = issueFor(h.db, h.users.a, h.workspaces.a1, 'cursor-short');
    const cursor = await nextCursor(h, issued.token);
    const { payload, signature } = parts(cursor);
    const wrongLength = `${payload}.${signature.slice(0, -1)}`;
    expect(wrongLength.split('.')[1]!.length).toBe(signature.length - 1);

    probe.calls.length = 0;
    probe.spy?.mockClear();

    const res = await toolCall(h.app, issued.token, 'list_leads', { limit: 1, cursor: wrongLength }, 903);
    const result = res.body.result as { isError: boolean; structuredContent: { error: { code: string } } };
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error.code).toBe('invalid_cursor');

    // This is the assertion the old length early-return could not satisfy:
    // a signature one character shorter still reaches the helper, so its
    // length cannot short-circuit the comparison.
    expect(probe.spy).toHaveBeenCalledTimes(1);
    expect(probe.calls[0]!.provided).toBe(wrongLength.split('.')[1]);
    expect(probe.calls[0]!.expected).toBe(signature);
    expect((probe.calls[0]!.provided as string).length).toBe((probe.calls[0]!.expected as string).length - 1);
    expect(probe.real!(probe.calls[0]!.provided as string, probe.calls[0]!.expected)).toBe(false);
  });
});
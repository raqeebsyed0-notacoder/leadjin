import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentMailError,
  sendViaAgentMail,
} from '../src/services/agentmailTransport.js';

/**
 * R-03b — the AgentMail transport, offline. Every test stubs global fetch:
 * no test in this file may reach api.agentmail.to, and no test may print a
 * key. The key below is a dummy that only ever exists inside the test process.
 */

const DUMMY_KEY = 'dummy-test-key-never-real';
const INBOX = 'inbox-under-test';
const ENV_KEYS = [
  'AGENTMAIL_API_KEY',
  'AGENTMAIL_INBOX_ID',
  'AGENTMAIL_BASE_URL',
  'MAIL_REPLY_TO',
  'SMTP_FROM',
] as const;

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.AGENTMAIL_API_KEY = DUMMY_KEY;
  process.env.AGENTMAIL_INBOX_ID = INBOX;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.unstubAllGlobals();
});

type Call = { url: string; init: any };

function stubFetch(status: number, payload: unknown): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: any) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  return calls;
}

const baseMessage = { to: 'person@example.test', subject: 'Hello', text: 'Body text' };

describe('sendViaAgentMail', () => {
  it('posts to /v0/inboxes/<inbox>/messages/send with a bearer header and returns the message id', async () => {
    const calls = stubFetch(200, { message_id: 'msg_123', thread_id: 'thread_123' });

    const result = await sendViaAgentMail(baseMessage);

    expect(result).toEqual({ message_id: 'msg_123', thread_id: 'thread_123' });
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0];
    expect(url).toBe(`https://api.agentmail.to/v0/inboxes/${INBOX}/messages/send`);
    expect(init.method).toBe('POST');

    const headers = init.headers as Record<string, string>;
    const auth = headers.Authorization ?? headers.authorization;
    expect(typeof auth, 'an Authorization header must be present').toBe('string');
    // Existence and shape only — the value is a secret and is never asserted.
    expect((auth as string).startsWith('Bearer ')).toBe(true);
    expect((auth as string).length).toBeGreaterThan('Bearer '.length);

    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ to: 'person@example.test', subject: 'Hello', text: 'Body text' });
  });

  it('reads the inbox from env at call time rather than caching it at import', async () => {
    const calls = stubFetch(200, { message_id: 'msg_2', thread_id: 'thread_2' });
    process.env.AGENTMAIL_INBOX_ID = 'second-inbox';

    await sendViaAgentMail(baseMessage);

    expect(calls[0].url).toBe('https://api.agentmail.to/v0/inboxes/second-inbox/messages/send');
  });

  it('turns a 400 validation_error into a typed AgentMailError carrying status and code', async () => {
    stubFetch(400, { code: 'validation_error', message: 'Invalid recipient' });

    const error = await sendViaAgentMail({ ...baseMessage, to: 'not-an-address' }).catch((e) => e);

    expect(error).toBeInstanceOf(AgentMailError);
    expect(error).toMatchObject({ name: 'AgentMailError', status: 400, code: 'validation_error' });
    expect(String(error.message)).toContain('400');
    // Redaction: the failure must not leak the key.
    expect(String(error.message)).not.toContain(DUMMY_KEY);
    expect(String(error)).not.toContain(DUMMY_KEY);
  });

  it('fails closed with a typed not_configured error and makes no request when the key or inbox is missing', async () => {
    const calls = stubFetch(200, { message_id: 'should_not_be_used' });
    delete process.env.AGENTMAIL_INBOX_ID;

    const error = await sendViaAgentMail(baseMessage).catch((e) => e);

    expect(error).toBeInstanceOf(AgentMailError);
    expect(error).toMatchObject({ code: 'not_configured' });
    expect(calls).toHaveLength(0);
  });

  it('sets reply_to from MAIL_REPLY_TO when present', async () => {
    process.env.MAIL_REPLY_TO = 'replyto@example.test';
    const calls = stubFetch(200, { message_id: 'msg_3', thread_id: 'thread_3' });

    await sendViaAgentMail(baseMessage);

    expect(JSON.parse(calls[0].init.body).reply_to).toBe('replyto@example.test');
  });

  it('falls back to SMTP_FROM for reply_to when MAIL_REPLY_TO is absent', async () => {
    process.env.SMTP_FROM = 'smtpfrom@example.test';
    const calls = stubFetch(200, { message_id: 'msg_4', thread_id: 'thread_4' });

    await sendViaAgentMail(baseMessage);

    expect(JSON.parse(calls[0].init.body).reply_to).toBe('smtpfrom@example.test');
  });
});
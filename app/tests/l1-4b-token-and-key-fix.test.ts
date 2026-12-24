/**
 * L1.4b — token binding and key-encryption regressions (D1-D5).
 *
 * (a) The unsubscribe token must be an HMAC over the recipient address, so a
 *     link for A cannot be used for B and two addresses never share a token.
 *     The production pair is the one addUnsubscribeFooter() mints and
 *     unsubscribeTarget()/POST /api/unsubscribe verify.
 * (b) The calendar feed token must be bound to the user id: the feed URL puts
 *     user_id in an unauthenticated path, so a token that ignores the id would
 *     let any user read anyone's calendar.
 * (c) The settings router must never store or return a key in plaintext when
 *     no LEADJIN_ADMIN_SECRET is configured (typed error at the call site), and
 *     must re-encrypt a legacy plaintext stored value on read instead of
 *     throwing or silently dropping the key.
 *
 * No app server, no fixed port, no live database: the settings cases build the
 * router in-process over an in-memory sqlite file, and the token cases call the
 * same exported helpers server.ts uses.
 */

import { randomUUID } from 'crypto';
import { describe, it, expect, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

type SettingsModule = typeof import('../src/services/modelSettingsRoutes.js');
type TokenModule = typeof import('../src/services/tokenLinks.js');

const TOKEN_SECRET = randomUUID();

async function tokenModule(): Promise<TokenModule> {
  // Derivation reads LEADJIN_ADMIN_SECRET on first use, so the secret must be
  // in the environment before the token module is imported — never at the call.
  vi.resetModules();
  vi.stubEnv('LEADJIN_ADMIN_SECRET', TOKEN_SECRET);
  return import('../src/services/tokenLinks.js');
}

async function settingsModule(): Promise<SettingsModule> {
  return import('../src/services/modelSettingsRoutes.js');
}

/** Build the settings router over an in-memory db for one test user. */
async function settingsApp(mod: SettingsModule, preferences: string, userId = 'u1') {
  const Database = (await import('better-sqlite3')).default;
  const db = new Database(':memory:') as any;
  db.exec('CREATE TABLE users (id TEXT PRIMARY KEY, preferences TEXT)');
  db.prepare('INSERT INTO users (id, preferences) VALUES (?, ?)').run(userId, preferences);

  const app = express();
  app.use(express.json());
  app.use('/api/settings', mod.createModelSettingsRouter(db, () => ({ id: userId })));
  return { app, db };
}

function preferencesOf(db: any, userId: string): any {
  const row = db.prepare('SELECT preferences FROM users WHERE id = ?').get(userId);
  return row ? JSON.parse(row.preferences) : undefined;
}

async function withSecret(secret: string | null): Promise<SettingsModule> {
  vi.resetModules();
  if (secret === null) vi.stubEnv('LEADJIN_ADMIN_SECRET', '');
  else vi.stubEnv('LEADJIN_ADMIN_SECRET', secret);
  return settingsModule();
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('L1.4b (a) unsubscribe token is bound to the address', () => {
  it('mints per-address tokens: A verifies for A, fails for B, never equal', async () => {
    const { mintUnsubscribeToken, verifyUnsubscribeToken } = await tokenModule();

    const alice = 'alice@example.test';
    const bob = 'bob@example.test';
    const tokenForAlice = mintUnsubscribeToken(alice);
    const tokenForBob = mintUnsubscribeToken(bob);

    expect(tokenForAlice, 'token must be a full 64-hex HMAC, not a truncated key').toMatch(/^[0-9a-f]{64}$/);
    expect(tokenForBob).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenForAlice, 'tokens must never be equal across addresses').not.toBe(tokenForBob);

    expect(verifyUnsubscribeToken(alice, tokenForAlice), 'A must verify for A').toBe(true);
    expect(verifyUnsubscribeToken(bob, tokenForBob), 'B must verify for B').toBe(true);

    expect(verifyUnsubscribeToken(bob, tokenForAlice), "A's token must not verify for B").toBe(false);
    expect(verifyUnsubscribeToken(alice, tokenForBob), "B's token must not verify for A").toBe(false);
  });

  it('the email footer mints a per-address link (D1), not a shared truncated key', async () => {
    vi.resetModules();
    vi.stubEnv('LEADJIN_ADMIN_SECRET', 'l1-4b-token-test-secret');
    const { addUnsubscribeFooter } = await import('../src/services/unsubscribeFooter.js');
    const { verifyUnsubscribeToken } = await tokenModule();

    const forA = addUnsubscribeFooter('<p>hi</p>', 'alice@example.test', 'https://app.test');
    const forB = addUnsubscribeFooter('<p>hi</p>', 'bob@example.test', 'https://app.test');

    const linkA = forA.match(/href="([^"]*\/unsubscribe\?[^"]*)"/);
    const linkB = forB.match(/href="([^"]*\/unsubscribe\?[^"]*)"/);
    expect(linkA, 'footer must carry an unsubscribe link').not.toBeNull();
    expect(linkB, 'footer must carry an unsubscribe link').not.toBeNull();

    const tokenA = new URL(linkA![1]).searchParams.get('token')!;
    const tokenB = new URL(linkB![1]).searchParams.get('token')!;

    expect(tokenA, 'footer token must be a full 64-hex MAC, not a truncated key').toMatch(/^[0-9a-f]{64}$/);
    expect(tokenA, 'footer tokens must differ per recipient').not.toBe(tokenB);
    expect(new URL(linkA![1]).searchParams.get('email'), 'the link must carry the recipient address').toBe('alice@example.test');
    expect(verifyUnsubscribeToken('alice@example.test', tokenA)).toBe(true);
    expect(verifyUnsubscribeToken('bob@example.test', tokenA)).toBe(false);
  });

  it('builds the footer link per address: different URLs, each token bound to its own address', async () => {
    const { unsubscribeUrl, verifyUnsubscribeToken } = await tokenModule();

    const a = unsubscribeUrl('https://app.test', 'alice@example.test');
    const b = unsubscribeUrl('https://app.test', 'bob@example.test');

    expect(a, 'footer links must not be equal across addresses').not.toBe(b);
    const ua = new URL(a);
    const ub = new URL(b);
    expect(ua.pathname).toBe('/unsubscribe');
    expect(ua.searchParams.get('email')).toBe('alice@example.test');
    expect(ua.searchParams.get('token')).toMatch(/^[0-9a-f]{64}$/);
    expect(ua.searchParams.get('token'), 'footer tokens must differ across addresses').not.toBe(ub.searchParams.get('token'));

    expect(verifyUnsubscribeToken('alice@example.test', ua.searchParams.get('token'))).toBe(true);
    expect(verifyUnsubscribeToken('bob@example.test', ua.searchParams.get('token'))).toBe(false);
  });

  it('rejects tampered tokens and truncated tokens', async () => {
    const { mintUnsubscribeToken, verifyUnsubscribeToken } = await tokenModule();
    const token = mintUnsubscribeToken('carol@example.test');

    expect(verifyUnsubscribeToken('carol@example.test', token)).toBe(true);
    expect(verifyUnsubscribeToken('carol@example.test', `${token}a`)).toBe(false);
    // Substitute the last character with the *other* hex digit, so a token that
    // already ends in "0" cannot be replaced by itself (that would verify).
    const last = token.slice(-1);
    const flipped = last === '0' ? '1' : '0';
    expect(verifyUnsubscribeToken('carol@example.test', `${token.slice(0, -1)}${flipped}`)).toBe(false);
    expect(verifyUnsubscribeToken('carol@example.test', '')).toBe(false);
    expect(verifyUnsubscribeToken('carol@example.test', null as unknown as string)).toBe(false);
    expect(verifyUnsubscribeToken('carol@example.test', token.slice(0, 16))).toBe(false);
  });

  it('normalizes the address before verifying, so case/whitespace cannot forge a second identity', async () => {
    const { mintUnsubscribeToken, verifyUnsubscribeToken } = await tokenModule();
    const token = mintUnsubscribeToken('dave@example.test');

    expect(verifyUnsubscribeToken('  DAVE@Example.Test ', token)).toBe(true);
    // A different address that differs only by case must not verify.
    expect(verifyUnsubscribeToken('dave@example.com', token)).toBe(false);
  });

  it('is stable for the same address (a saved link keeps working) but not across addresses', async () => {
    const { mintUnsubscribeToken, verifyUnsubscribeToken } = await tokenModule();
    const first = mintUnsubscribeToken('erin@example.test');
    const second = mintUnsubscribeToken('erin@example.test');
    expect(second).toBe(first);
    expect(verifyUnsubscribeToken('erin@example.test', second)).toBe(true);
    expect(verifyUnsubscribeToken('frank@example.test', first)).toBe(false);
  });
});

describe('L1.4b (b) calendar feed token is bound to the user id', () => {
  it('user 1 verifies for 1 and fails for 2, and the tokens differ', async () => {
    const { calendarFeedToken, verifyCalendarFeedToken } = await tokenModule();

    const tokenForUser1 = calendarFeedToken(1);
    const tokenForUser2 = calendarFeedToken(2);

    expect(tokenForUser1).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenForUser1, 'calendar tokens must not be equal across users').not.toBe(tokenForUser2);

    expect(verifyCalendarFeedToken(1, tokenForUser1), 'user 1 must verify for 1').toBe(true);
    expect(verifyCalendarFeedToken(2, tokenForUser2), 'user 2 must verify for 2').toBe(true);

    expect(verifyCalendarFeedToken(2, tokenForUser1), 'user 1 token must not feed user 2').toBe(false);
    expect(verifyCalendarFeedToken(1, tokenForUser2), 'user 2 token must not feed user 1').toBe(false);
  });

  it('rejects missing/garbage tokens and non-positive user ids', async () => {
    const { calendarFeedToken, verifyCalendarFeedToken } = await tokenModule();
    const token = calendarFeedToken(7);

    expect(verifyCalendarFeedToken(7, token)).toBe(true);
    expect(verifyCalendarFeedToken(7, '')).toBe(false);
    expect(verifyCalendarFeedToken(7, null as unknown as string)).toBe(false);
    expect(verifyCalendarFeedToken(7, '0'.repeat(64))).toBe(false);
    expect(verifyCalendarFeedToken(8, token)).toBe(false);

    expect(() => calendarFeedToken(0)).toThrow();
    expect(() => calendarFeedToken(-1)).toThrow();
    expect(() => calendarFeedToken(1.5)).toThrow();
  });
});

describe('L1.4b (c) encryption: no plaintext fallback, legacy values re-encrypted', () => {
  it('c1) with no LEADJIN_ADMIN_SECRET the PUT raises a typed error and stores no plaintext', async () => {
    const mod = await withSecret(null);
    const { app, db } = await settingsApp(mod, JSON.stringify({ mode: 'local', provider: 'ollama' }));

    const res = await request(app)
      .put('/api/settings/model')
      .send({ mode: 'byok', provider: 'openai', apiKey: 'sk-plaintext-canary-123' });

    expect(res.status, `PUT without a secret must not succeed, got ${res.status} ${JSON.stringify(res.body)}`).toBe(500);
    expect((res.body as any)?.error, 'the failure must be typed, not a generic 500').toBe('encryption_key_missing');
    expect(JSON.stringify(res.body)).not.toContain('sk-plaintext-canary-123');

    const stored = preferencesOf(db, 'u1');
    expect(stored?.apiKey, 'no plaintext key may be written when the secret is missing').toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('sk-plaintext-canary-123');
  });

  it('c1b) with no secret, saving a key-free local config still works (no needless encryption)', async () => {
    const mod = await withSecret(null);
    const { app, db } = await settingsApp(mod, JSON.stringify({ mode: 'local' }));

    const res = await request(app)
      .put('/api/settings/model')
      .send({ mode: 'local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.1', confirmedUserEndpoint: true });

    expect(res.status, `key-free save must not require the secret, got ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect((res.body as any)?.hasKey).toBe(false);
    expect(preferencesOf(db, 'u1').apiKey).toBeUndefined();
  });

  it('c1c) with no secret, reading a legacy plaintext key raises the typed error instead of returning it', async () => {
    const mod = await withSecret(null);
    const { app, db } = await settingsApp(
      mod,
      JSON.stringify({ mode: 'byok', provider: 'openai', apiKey: 'sk-legacy-no-secret' }),
      'u4',
    );

    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'byok', provider: 'openai', baseUrl: 'http://127.0.0.1:1' });

    expect(res.status, `read without a secret must not succeed, got ${res.status} ${JSON.stringify(res.body)}`).toBe(500);
    expect((res.body as any)?.error, 'the read failure must be typed').toBe('encryption_key_missing');
    expect(JSON.stringify(res.body)).not.toContain('sk-legacy-no-secret');
    // The row is left intact: nothing is returned and nothing is written in the clear.
    expect(preferencesOf(db, 'u4').apiKey).toBe('sk-legacy-no-secret');
  });

  it('c3) a ciphertext from a different secret is unreadable, not mistaken for plaintext', async () => {
    const writer = await withSecret(randomUUID());
    const { app: writeApp, db } = await settingsApp(
      writer,
      JSON.stringify({ mode: 'local' }),
      'u5',
    );
    const put = await request(writeApp)
      .put('/api/settings/model')
      .send({ mode: 'byok', provider: 'openai', apiKey: 'sk-real-key' });
    expect(put.status, `sealed write failed: ${put.status} ${JSON.stringify(put.body)}`).toBe(200);

    const sealed = preferencesOf(db, 'u5').apiKey as string;
    expect(sealed).toContain(':');

    // Same row, different secret: GCM must reject it rather than fall back to
    // treating the value as plaintext and handing the ciphertext to the caller.
    const reader = await withSecret(randomUUID());
    const { app: readApp } = await settingsApp(
      reader,
      JSON.stringify({ mode: 'byok', provider: 'openai', apiKey: sealed }),
      'u5',
    );
    const res = await request(readApp)
      .post('/api/settings/model/test')
      .send({ mode: 'byok', provider: 'openai', baseUrl: 'http://127.0.0.1:1' });

    expect(res.status, 'an unreadable key must not be treated as absent-and-plaintext').toBe(400);
    expect((res.body as any)?.error).toBe('apiKey is required when mode=byok (and none is stored)');
    expect(preferencesOf(db, 'u5').apiKey).toBe(sealed); // not rewritten
  });

  it('c2) a legacy plaintext stored key is re-encrypted on read and the row updated', async () => {
    const mod = await withSecret(TOKEN_SECRET);
    const plaintext = 'sk-legacy-plaintext-42';
    const { app, db } = await settingsApp(
      mod,
      JSON.stringify({ mode: 'byok', provider: 'openai', apiKey: plaintext }),
      'u2',
    );

    // /model/test with no body key reads the stored key (and must re-encrypt it)
    // before it probes the provider. The probe target refuses the connection, so
    // the request ends fast and offline; the assertion is on the stored row.
    const res = await request(app)
      .post('/api/settings/model/test')
      .send({ mode: 'byok', provider: 'openai', baseUrl: 'http://127.0.0.1:1' });

    expect(res.status, `read path must not 400 on a legacy key, got ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
    expect(
      (res.body as any)?.error,
      'the request must get past the key requirement (the probe itself may fail offline)',
    ).not.toBe('apiKey is required when mode=byok (and none is stored)');

    const stored = preferencesOf(db, 'u2');
    expect(stored?.apiKey, 'the legacy plaintext must be replaced by ciphertext').toBeTypeOf('string');
    expect(stored.apiKey).not.toBe(plaintext);
    expect(stored.apiKey).toContain(':');
    expect(stored.apiKey).not.toContain(plaintext);

    // The re-encrypted value must decrypt back to the original key.
    expect(mod.decryptApiKey(stored.apiKey)).toBe(plaintext);
  });
});
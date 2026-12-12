import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

/**
 * L2.10 webhook limiter — proof (d).
 *
 * Separate file so the limiter starts with an empty counter: the default ceiling
 * (120 per IP per minute) is exercised from zero, and every request in this
 * file carries a distinct event identity so the dedupe table cannot mask the
 * limiter boundary. The app is imported in-process against a throwaway copy of
 * the harness fixture — no port, no live DB, no mail.
 */

const FIXTURE_DB = resolve(__dirname, '../data/test-gate1.db');
const SECRET = 'l210_limiter_secret_do_not_use_in_prod';
const LIMIT = 120; // WEBHOOK_RATE_LIMIT_MAX in server.ts
const DIR = mkdtempSync(join(tmpdir(), 'leadjin-l210-limiter-'));
const DB_PATH = join(DIR, 'test.db');

let app: any;

function count(sql: string, ...params: unknown[]): number {
  const db = new Database(DB_PATH);
  try {
    const row = db.prepare(sql).get(...params) as { c: number } | undefined;
    return row?.c ?? 0;
  } finally {
    db.close();
  }
}

async function copyFixture(dest: string): Promise<void> {
  const src = new Database(FIXTURE_DB, { readonly: true });
  const dst = new Database(dest);
  try {
    await src.backup(dest);
  } finally {
    dst.close();
    src.close();
  }
}

describe('L2.10 webhook rate limiter', () => {
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DOTENV_CONFIG_PATH = '/nonexistent-l210-limiter.env';
    process.env.DATABASE_PATH = DB_PATH;
    process.env.EMAIL_WEBHOOK_SECRET = SECRET;
    copyFixture(DB_PATH);
    ({ app } = await import('../server.ts'));
  });

  afterAll(() => {
    rmSync(DIR, { recursive: true, force: true });
  });

  it('(d) a burst over the limiter yields 429 with a clear body and writes zero event records', async () => {
    const statuses: number[] = [];
    let limitedBody: any = null;

    for (let i = 0; i < LIMIT + 2; i += 1) {
      const res = await request(app)
        .post('/api/webhooks/email-events')
        .set('x-email-webhook-secret', SECRET)
        .send({
          type: 'soft_bounce',
          email: `l210-limiter-${i}@example.test`,
          message_id: `msg-limiter-${i}`,
          timestamp: `2026-12-12T14:00:${String(i % 60).padStart(2, '0')}Z`,
        });
      statuses.push(res.status);
      if (res.status === 429) limitedBody = res.body;
    }

    expect(
      statuses.slice(0, LIMIT),
      `first ${LIMIT} requests should be processed, got ${statuses.filter((s) => s !== 200).slice(0, 5).join(',')}`,
    ).toEqual(Array.from({ length: LIMIT }, () => 200));
    expect(statuses[LIMIT], 'request 121 should be 429').toBe(429);
    expect(statuses[LIMIT + 1], 'the next request should also be 429').toBe(429);

    expect(limitedBody).toMatchObject({
      error: 'webhook_rate_limited',
      message: 'Too many webhook events. Retry shortly; the provider will resend.',
    });

    // The 429s never reached the handler: exactly LIMIT event records exist,
    // and the two rejected requests added none.
    expect(count('SELECT COUNT(*) c FROM webhook_events')).toBe(LIMIT);
    expect(count('SELECT COUNT(*) c FROM bounce_counts')).toBe(LIMIT);
  });
});
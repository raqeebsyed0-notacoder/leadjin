/**
 * L4.5 proof (d): POST /api/calendar/book is rate-bound per client IP.
 *
 * Burst test: the first N requests succeed, the next ones get 429 from the
 * route's limiter. This also proves the limiter is mounted on the route: a
 * route without a limiter would answer 200 to every request in the burst.
 *
 * Own temp DB, in-process, no live runtime, no email transport.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { join } from 'path';
import {
  createTempDir,
  copyFixtureDb,
  cleanupTempDirs,
  getFreePort,
  startInProcessServer,
  waitForHealth,
} from './test-utils.js';

const FIXTURE_DB = join(__dirname, '..', 'data', 'test-gate1.db');
const BURST = 16;
const LIMIT = 10; // must match the test-mode ceiling of the booking limiter

let port = 0;
let baseUrl = '';
let tmpDir = '';
let dbPath = '';
let server: { app: any; stopServer: () => void } | null = null;

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

const BOOK_START = '2026-12-08T10:00:00';
const BOOK_END = '2026-12-08T10:30:00';

async function register(): Promise<{ token: string; id: number }> {
  const email = `l45rl_${unique()}@example.test`;
  const password = `L45-${unique()}-Ab9!`;
  const res = await request(baseUrl).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  const me = await request(baseUrl).get('/api/auth/me').set(auth(res.body.token));
  const user = me.body?.user ?? me.body;
  return { token: res.body.token as string, id: Number(user.id) };
}

async function makeLead(user: { token: string; id: number }, email: string): Promise<string> {
  const leadId = `L45RL-${unique()}`;
  const created = await request(baseUrl)
    .post('/api/leads/sync')
    .set(auth(user.token))
    .send({ leads: [{ lead_id: leadId, name: 'L45 RL Owner', email, status: 'NEW', company: 'L45 Co' }] });
  expect(created.status, `create lead -> ${created.status} ${JSON.stringify(created.body)}`).toBe(200);
  return leadId;
}

beforeAll(async () => {
  tmpDir = createTempDir('leadjin-l45rl-');
  dbPath = join(tmpDir, 'test.db');
  await copyFixtureDb(dbPath);
  port = await getFreePort();
  server = await startInProcessServer(port, dbPath, { EMAIL_WORKER_INTERVAL_MS: '60000' });
  baseUrl = `http://127.0.0.1:${port}`;
  await waitForHealth(port);
}, 120_000);

afterAll(() => {
  server?.stopServer();
  cleanupTempDirs([tmpDir]);
});

describe('L4.5 /api/calendar/book rate limit', () => {
  it('(d) a single caller cannot flood the route: burst is capped and then 429', async () => {
    const user = await register();
    const leadId = await makeLead(user, `rl-${unique()}@example.test`);

    const results: Array<{ status: number; body: any }> = [];
    for (let index = 0; index < BURST; index += 1) {
      const res = await request(baseUrl)
        .post('/api/calendar/book')
        .set(auth(user.token))
        .send({
          lead_id: leadId,
          start_time: BOOK_START,
          end_time: BOOK_END,
          summary: `burst ${index}`,
        });
      results.push({ status: res.status, body: res.body });
    }

    const statuses = results.map((result) => result.status);
    const accepted = statuses.filter((status) => status === 200).length;
    const limited = statuses.filter((status) => status === 429).length;

    expect(accepted, `expected at most ${LIMIT} accepted bookings in the burst, got ${statuses.join(',')}`).toBeLessThanOrEqual(LIMIT);
    expect(limited, 'the burst must be refused with 429 once the limit is reached').toBeGreaterThan(0);
    expect(statuses[0], 'the first request must pass the limiter').toBe(200);

    const firstLimited = results.find((result) => result.status === 429);
    expect(firstLimited?.body?.error, 'the 429 must carry the limiter message').toMatch(/Too many booking requests/);
  });
});
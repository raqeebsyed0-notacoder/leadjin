import { describe, it, expect } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { resolve } from 'path';

/**
 * R-04 — Jin tenant isolation.
 *
 * Two real users (A, B) each get a Jin extraction job, a stakeholder row, a
 * work log entry and (for A) a note. B must get 404 - not 200, not 403 - on
 * every A-owned id, and must never see A's rows in any list/status response.
 *
 * The job and work log come through the app's real write path
 * (POST /api/jin/extract queues a job and writes its discovery work log with
 * the caller's id). The stakeholder row has no public write path in this build
 * (saveStakeholder is exported but unreferenced), so it is seeded with the
 * app's own columns and the caller's user_id, matching the other isolation
 * tests in this directory.
 */

const API_URL = process.env.LEADJIN_TEST_API_URL || process.env.API_URL || 'http://localhost:3411';
const DB_PATH =
  process.env.LEADJIN_TEST_DB_PATH || process.env.TEST_DB_PATH ||
  process.env.DATABASE_PATH ||
  resolve(__dirname, '../data/test-gate1.db');

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

type User = { token: string; id: number; email: string };

async function register(): Promise<User> {
  const email = `r04_${unique()}@example.test`;
  const password = `pw-${unique()}-Ab9!`;
  const res = await request(API_URL).post('/api/auth/register').send({ email, password });
  expect(res.status, `register -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  const me = await request(API_URL).get('/api/auth/me').set(auth(res.body.token));
  expect(me.status, `auth/me -> ${me.status}`).toBe(200);
  const user = me.body?.user ?? me.body;
  expect(user?.id, 'auth/me must expose the user id').toBeTruthy();
  return { token: res.body.token, id: Number(user.id), email };
}

function openDb(): Database.Database {
  return new Database(DB_PATH);
}

/** Seed a stakeholder owned by `userId` (no public write path exists). */
function insertStakeholder(userId: number, label: string, marker: string): string {
  const stakeholderId = `r04-stake-${label}-${marker}`;
  const db = openDb();
  try {
    db.prepare(`
      INSERT INTO jin_stakeholder_cache
        (stakeholder_id, name, title, company, domain, email, confidence_score, verified, user_id, created_at, updated_at)
      VALUES (?, ?, 'CTO', ?, ?, ?, 80, 0, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(
      stakeholderId,
      `${label} Stakeholder ${marker}`,
      `${label} Acme ${marker}`,
      `${label}-${marker}.invalid`,
      `${label}-${marker}@example.test`,
      userId,
    );
  } finally {
    db.close();
  }
  return stakeholderId;
}

/** Queue a real Jin extraction job; returns its id. */
async function startJob(user: User, marker: string): Promise<string> {
  const res = await request(API_URL)
    .post('/api/jin/extract')
    .set(auth(user.token))
    .send({ domain: `r04-${marker}.invalid`, companyName: `R04 ${marker}` });
  expect(res.status, `extract -> ${res.status} ${JSON.stringify(res.body)}`).toBe(200);
  expect(res.body?.jobId, 'extract must return a jobId').toBeTruthy();
  return res.body.jobId;
}

describe('R-04 Jin tenant isolation', () => {
  it('foreign job/stakeholder ids and triple-check return 404 to another tenant', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const jobA = await startJob(A, `a-${marker}`);
    const stkA = insertStakeholder(A.id, 'A', marker);

    // Positive controls: A can read and act on its own rows.
    expect((await request(API_URL).get(`/api/jin/jobs/${jobA}`).set(auth(A.token))).status).toBe(200);
    expect((await request(API_URL).get(`/api/jin/stakeholders/${stkA}`).set(auth(A.token))).status).toBe(200);
    expect(
      (
        await request(API_URL)
          .post(`/api/jin/stakeholders/${stkA}/notes`)
          .set(auth(A.token))
          .send({ content: `A note ${marker}` })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(API_URL)
          .post('/api/jin/verify/triple-check')
          .set(auth(A.token))
          .send({ stakeholderId: stkA })
      ).status,
    ).toBe(200);

    // B must get 404 on every A-owned id, and must not receive A's data.
    const jobLeak = await request(API_URL).get(`/api/jin/jobs/${jobA}`).set(auth(B.token));
    expect(
      jobLeak.status,
      `B read A's job ${jobA} -> ${jobLeak.status} ${JSON.stringify(jobLeak.body)}`,
    ).toBe(404);
    expect(JSON.stringify(jobLeak.body)).not.toContain(marker);

    const stakeLeak = await request(API_URL).get(`/api/jin/stakeholders/${stkA}`).set(auth(B.token));
    expect(
      stakeLeak.status,
      `B read A's stakeholder ${stkA} -> ${stakeLeak.status} ${JSON.stringify(stakeLeak.body)}`,
    ).toBe(404);
    expect(JSON.stringify(stakeLeak.body)).not.toContain(`A Stakeholder ${marker}`);

    const noteAttack = await request(API_URL)
      .post(`/api/jin/stakeholders/${stkA}/notes`)
      .set(auth(B.token))
      .send({ content: `B note on A ${marker}` });
    expect(
      noteAttack.status,
      `B wrote a note on A's stakeholder -> ${noteAttack.status} ${JSON.stringify(noteAttack.body)}`,
    ).toBe(404);

    const tripleAttack = await request(API_URL)
      .post('/api/jin/verify/triple-check')
      .set(auth(B.token))
      .send({ stakeholderId: stkA });
    expect(
      tripleAttack.status,
      `B triple-checked A's stakeholder -> ${tripleAttack.status} ${JSON.stringify(tripleAttack.body)}`,
    ).toBe(404);
  });

  it('list and status responses never expose another tenant\'s Jin rows', async () => {
    const A = await register();
    const B = await register();
    const marker = unique();
    const jobA = await startJob(A, `a-${marker}`);
    const jobB = await startJob(B, `b-${marker}`);
    const stkA = insertStakeholder(A.id, 'A', marker);
    const stkB = insertStakeholder(B.id, 'B', marker);
    expect(
      (
        await request(API_URL)
          .post(`/api/jin/stakeholders/${stkA}/notes`)
          .set(auth(A.token))
          .send({ content: `A note ${marker}` })
      ).status,
    ).toBe(200);

    // Work log list: B must not see A's job domain.
    const bWork = await request(API_URL).get('/api/jin/worklog?limit=100').set(auth(B.token));
    expect(bWork.status).toBe(200);
    const bWorkRows = Array.isArray(bWork.body?.workLog) ? bWork.body.workLog : [];
    const aWorkLeak = bWorkRows.filter((r: any) => String(r.entity_domain).includes(`r04-a-${marker}`));
    expect(aWorkLeak, `B saw A's worklog: ${JSON.stringify(aWorkLeak)}`).toEqual([]);

    // Job list: B must not see A's job, and must see its own.
    const bJobs = await request(API_URL).get('/api/jin/jobs').set(auth(B.token));
    expect(bJobs.status).toBe(200);
    const jobRows = Array.isArray(bJobs.body?.jobs) ? bJobs.body.jobs : [];
    expect(jobRows.filter((j: any) => j.jobId === jobA), `B saw A's job ${jobA}`).toEqual([]);
    expect(jobRows.some((j: any) => j.jobId === jobB), 'B must see its own job').toBe(true);

    // Stakeholder list: B must not see A's stakeholder, and must see its own.
    const bStakes = await request(API_URL).get('/api/jin/stakeholders?limit=100').set(auth(B.token));
    expect(bStakes.status).toBe(200);
    const stakeRows = Array.isArray(bStakes.body?.stakeholders) ? bStakes.body.stakeholders : [];
    expect(stakeRows.filter((s: any) => s.stakeholder_id === stkA), `B saw A's stakeholder ${stkA}`).toEqual([]);
    expect(stakeRows.some((s: any) => s.stakeholder_id === stkB), 'B must see its own stakeholder').toBe(true);

    // Status bundles the active-job list and the recent work log; neither may carry A's rows.
    const bStatus = await request(API_URL).get('/api/jin/status').set(auth(B.token));
    expect(bStatus.status).toBe(200);
    const statusText = JSON.stringify(bStatus.body);
    expect(statusText).not.toContain(`r04-a-${marker}`);
    expect(statusText).not.toContain(`A Stakeholder ${marker}`);

    // A's positive controls: A sees its own work log and its own note.
    const aWork = await request(API_URL).get('/api/jin/worklog?limit=100').set(auth(A.token));
    expect(aWork.status).toBe(200);
    expect(
      (aWork.body?.workLog ?? []).some((r: any) => String(r.entity_domain).includes(`r04-a-${marker}`)),
      'A must see its own work log',
    ).toBe(true);

    const aStake = await request(API_URL).get(`/api/jin/stakeholders/${stkA}`).set(auth(A.token));
    expect(aStake.status).toBe(200);
    expect(JSON.stringify(aStake.body)).toContain(`A note ${marker}`);
  });
});
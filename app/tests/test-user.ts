/**
 * test-user.ts — the one helper that creates test users, with both guards.
 *
 * Guard 1 (run level) and guard 2 (this helper's own one-line database check)
 * run immediately before the register request, so no caller can create a user
 * against the live runtime or the live database, whether or not it went through
 * the vitest global setup.
 */
import request from 'supertest';
import {
  resolveHarnessTarget,
  assertIsolatedTestTarget,
  assertTestUserDatabaseIsNotLive,
} from './harness-target';

export interface TestUser {
  email: string;
  password: string;
  token: string;
}

/** Creates one unique user on the isolated target and returns its credentials. */
export async function createTestUser(): Promise<TestUser> {
  const target = await resolveHarnessTarget();
  assertIsolatedTestTarget(target);
  // Independent, one-line refusal: this user would land in this database.
  assertTestUserDatabaseIsNotLive(target.databasePath);

  const email = `test_${Date.now()}_${Math.random().toString(36).slice(2)}@leadjin-test.com`;
  const password = `TestPassword-${Date.now()}-Ab9!`;

  const res = await request(target.apiUrl).post('/api/auth/register').send({ email, password });
  let token = res.body?.token;
  if (!token) {
    const loginRes = await request(target.apiUrl).post('/api/auth/login').send({ email, password });
    token = loginRes.body?.token;
  }
  if (!token) {
    throw new Error(
      `test user creation failed: no token from ${target.apiUrl} ` +
        `(register status ${res.status}, body: ${JSON.stringify(res.body).slice(0, 200)})`,
    );
  }
  return { email, password, token };
}
/**
 * Liveness vs readiness (LJ-14.1).
 *
 * Liveness answers 200 as soon as the process is up and must never touch a
 * dependency: a process that is alive but cannot reach its database is still
 * alive, and an orchestrator must not restart it over a database blip.
 *
 * Readiness answers whether the process can serve real work: it must be 503
 * with a named reason until the database is reachable and the schema is at the
 * expected version, and 200 only after that. A fresh boot whose schema is not
 * applied yet is therefore not ready, not a bare failure and not a 200.
 */
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  EXPECTED_SCHEMA_VERSION,
  createLivenessHandler,
  createReadinessHandler,
  type ReadinessCheck,
} from '../src/services/readiness.js';

const liveness = createLivenessHandler({ version: 'test' });

function appWith(checks: ReadinessCheck[]): express.Express {
  const app = express();
  app.get('/api/health', liveness);
  app.get('/api/health/ready', createReadinessHandler(checks));
  return app;
}

const DB_UNAVAILABLE = 'database_unreachable: unable to open database file';

function dbChecks(reachable: boolean, schemaVersion: number): ReadinessCheck[] {
  return [
    {
      name: 'database',
      check: () => (reachable ? null : DB_UNAVAILABLE),
    },
    {
      name: 'schema',
      check: () =>
        schemaVersion === EXPECTED_SCHEMA_VERSION
          ? null
          : `schema_version_mismatch: expected ${EXPECTED_SCHEMA_VERSION}, found ${schemaVersion}`,
    },
  ];
}

describe('liveness vs readiness (LJ-14.1)', () => {
  it('answers 200 on liveness and 503 with a named reason on readiness while the dependency is unavailable', async () => {
    // Fresh boot: schema not applied yet (version 0) and the database is
    // unreachable, so readiness must refuse rather than fail or claim ready.
    const app = appWith(dbChecks(false, 0));

    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');
    expect(health.body.liveness).toBe('ok');

    const ready = await request(app).get('/api/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.ready).toBe(false);
    expect(ready.body.reason).toBe(DB_UNAVAILABLE);
    expect(ready.body.missing).toEqual(expect.arrayContaining(['database', 'schema']));
    const schemaCheck = ready.body.checks.find((c: { name: string }) => c.name === 'schema');
    expect(schemaCheck.reason).toContain('schema_version_mismatch');
  });

  it('reports 503 with the schema reason on a fresh boot whose database is reachable but not at the expected version', async () => {
    // Database reachable, schema not yet stamped (version 0): readiness must
    // refuse with the named schema reason, not a bare failure and not 200.
    const app = appWith(dbChecks(true, 0));

    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.liveness).toBe('ok');

    const ready = await request(app).get('/api/health/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.ready).toBe(false);
    expect(ready.body.reason).toContain('schema_version_mismatch');
    expect(ready.body.missing).toEqual(['schema']);
  });

  it('flips readiness to 200 once the database is reachable and the schema is at the expected version', async () => {
    let reachable = false;
    let schemaVersion = 0;
    const checks: ReadinessCheck[] = [
      {
        name: 'database',
        check: () => (reachable ? null : DB_UNAVAILABLE),
      },
      {
        name: 'schema',
        check: () =>
          schemaVersion === EXPECTED_SCHEMA_VERSION
            ? null
            : `schema_version_mismatch: expected ${EXPECTED_SCHEMA_VERSION}, found ${schemaVersion}`,
      },
    ];
    const app = appWith(checks);

    const before = await request(app).get('/api/health/ready');
    expect(before.status).toBe(503);
    expect(before.body.reason).toContain('database_unreachable');

    reachable = true;
    schemaVersion = EXPECTED_SCHEMA_VERSION;

    const after = await request(app).get('/api/health/ready');
    expect(after.status).toBe(200);
    expect(after.body.ready).toBe(true);
    expect(after.body.checks.every((c: { status: string }) => c.status === 'ok')).toBe(true);

    // Liveness is still 200 after the flip, and independent of the checks.
    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.liveness).toBe('ok');
  });
});
/**
 * Health-surface honesty (L10.6).
 *
 * Readiness must be a real probe against a real database: 200 JSON only when
 * the DB answers SELECT 1 AND the schema this build requires (tables and
 * columns, not just user_version) is present; 503 JSON naming the failing
 * dependency otherwise. It must never be SPA HTML.
 *
 * Provider health must distinguish three states plainly, with no secret
 * material in any body:
 *   - configured_answering  (configured and the probe answered)
 *   - configured_failing    (configured, probe failed, last error class named)
 *   - not_configured        (off, with the actual setting/env that turns it off)
 */
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXPECTED_SCHEMA_VERSION,
  REQUIRED_SCHEMA,
  createDbReadinessChecks,
  createReadinessHandler,
  type DbLike,
} from '../src/services/readiness.js';
import {
  createProviderHealthHandler,
  evaluateCallerProviderHealth,
  type ProviderHealthInput,
  type ProviderProbeResult,
} from '../src/services/providerHealth.js';

const openDbs: Database.Database[] = [];
afterEach(() => {
  while (openDbs.length) {
    try { openDbs.pop()!.close(); } catch { /* already closed by the test */ }
  }
});

/** A real sqlite DB holding exactly the required tables/columns (minus any omission). */
function makeDb(opts: { omit?: string; version?: number } = {}): DbLike {
  const db = new Database(':memory:');
  openDbs.push(db);
  for (const { table, columns } of REQUIRED_SCHEMA) {
    const cols = columns.filter((c) => `${table}.${c}` !== opts.omit);
    db.exec(`CREATE TABLE "${table}" (${cols.map((c) => `"${c}" TEXT`).join(', ')})`);
  }
  db.pragma(`user_version = ${opts.version ?? EXPECTED_SCHEMA_VERSION}`);
  return db as unknown as DbLike;
}

function readyApp(db: DbLike) {
  const app = express();
  app.get('/api/health/ready', createReadinessHandler(createDbReadinessChecks(db)));
  return app;
}

describe('readiness against a real database (L10.6)', () => {
  it('healthy database yields 200 JSON with the dependency list, never HTML', async () => {
    const res = await request(readyApp(makeDb())).get('/api/health/ready');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body.ready).toBe(true);
    expect(res.body.checks.map((c: { name: string }) => c.name)).toEqual(['database', 'schema']);
    expect(res.body.checks.every((c: { status: string }) => c.status === 'ok')).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('<!doctype');
  });

  it('database missing a required column yields 503 JSON naming the schema dependency', async () => {
    const res = await request(readyApp(makeDb({ omit: 'users.password_hash' }))).get('/api/health/ready');
    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body.ready).toBe(false);
    expect(res.body.missing).toContain('schema');
    expect(res.body.reason).toContain('schema_incomplete');
    expect(res.body.reason).toContain('users.password_hash');
  });

  it('closed database yields 503 JSON naming the database dependency', async () => {
    const db = new Database(':memory:');
    db.close();
    const res = await request(readyApp(db as unknown as DbLike)).get('/api/health/ready');
    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body.ready).toBe(false);
    expect(res.body.missing).toContain('database');
    expect(res.body.reason).toContain('database_unreachable');
  });
});

function providerApp(input: ProviderHealthInput, probeResult: ProviderProbeResult) {
  const app = express();
  app.get('/api/health/provider', createProviderHealthHandler({
    resolveInput: () => input,
    probe: async () => probeResult,
  }));
  return app;
}

const OLLAMA_ON: ProviderHealthInput = {
  configuredProvider: 'ollama', provider: 'ollama', model: 'user-model',
  keyPresent: true, keyRequired: false, keyEnvName: null,
  localModelSetting: 'on', nodeEnv: 'production',
};

describe('provider health three states (L10.6)', () => {
  it('configured and answering: ready, state named, no reason', async () => {
    const res = await request(providerApp(OLLAMA_ON, { ok: true })).get('/api/health/provider');
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('configured_answering');
    expect(res.body.configured).toBe(true);
    expect(res.body.ready).toBe(true);
    expect(res.body.reason).toBeUndefined();
  });

  it('configured but failing: not ready, last error class named', async () => {
    const res = await request(
      providerApp(OLLAMA_ON, { ok: false, errorClass: 'ECONNREFUSED' }),
    ).get('/api/health/provider');
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('configured_failing');
    expect(res.body.configured).toBe(true);
    expect(res.body.ready).toBe(false);
    expect(res.body.lastErrorClass).toBe('ECONNREFUSED');
    expect(res.body.reason).toContain('ECONNREFUSED');
  });

  it('not configured (local model off): reason names the actual setting and its value', async () => {
    const res = await request(
      providerApp({ ...OLLAMA_ON, localModelSetting: '' }, { ok: true }),
    ).get('/api/health/provider');
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('not_configured');
    expect(res.body.configured).toBe(false);
    expect(res.body.ready).toBe(false);
    expect(res.body.reason).toContain('local_model_disabled');
    expect(res.body.reason).toContain('LEADJIN_LOCAL_MODEL');
    expect(res.body.setting).toEqual({ name: 'LEADJIN_LOCAL_MODEL', value: null, requiredValue: 'on' });
  });

  it('not configured (user key missing): reason names the user setting, never a host env var or secret', async () => {
    const res = await request(providerApp({
      configuredProvider: 'openrouter', provider: 'openrouter', model: 'openrouter/auto',
      keyPresent: false, keyRequired: true, keyEnvName: 'OPENROUTER_API_KEY',
      localModelSetting: '', nodeEnv: 'production',
    }, { ok: true })).get('/api/health/provider');
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('not_configured');
    expect(res.body.ready).toBe(false);
    expect(res.body.reason).toContain('your own API key');
    expect(res.body.reason).not.toContain('OPENROUTER_API_KEY');
    expect(res.body.setting.name).toBe('ai_connection_api_key');
    expect(JSON.stringify(res.body)).not.toContain('OPENROUTER_API_KEY');
    expect(JSON.stringify(res.body)).not.toMatch(/sk-|Bearer\s+\S+/);
  });

  it('caller health: no caller settings is model_not_configured even if host env exists', () => {
    const report = evaluateCallerProviderHealth(null, { ok: true });
    expect(report.state).toBe('not_configured');
    expect(report.ready).toBe(false);
    expect(report.reason).toContain('model_not_configured');
    expect(report.payer).toBe('user');
    const nous = evaluateCallerProviderHealth(
      { mode: 'byok', provider: 'nous', apiKey: 'mock-user-key' }, { ok: true });
    expect(nous.state).toBe('configured_answering');
    expect(nous.model).toBe('upstage/solar-mini-4-5:free');
    expect(JSON.stringify(nous)).not.toContain('mock-user-key');
  });
});

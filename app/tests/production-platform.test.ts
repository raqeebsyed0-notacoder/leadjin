/**
 * production-platform.test.ts — Team E platform/polish P6-P7 helpers.
 * Pure/unit only: no server port, no network, temp DB/files only.
 * Rows: P6-01 env diff, P6-03 single DB, P6-04 shutdown, P6-07 probe/drill,
 * P6-09 CI wiring script exists, P6-11 extension provenance/API base,
 * P7-01 error shape/correlation, P7-02 public rate limit, P7-04 PII scrub.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveSingleDbPath } from '../src/services/appPaths.js';
import {
  closeRuntimeDb,
  openRuntimeDb,
  runtimeDbConnectionCount,
} from '../src/services/dbTopology.js';
import { createGracefulShutdown } from '../src/services/readiness.js';
import {
  createCorrelationId,
  ensureCorrelationId,
  publicErrorBody,
  scrubPii,
  scrubPiiFields,
} from '../src/services/structuredLog.js';
import { createPublicRateLimiter, hashRateLimitKey } from '../src/services/metrics.js';
import { runAlertDrill, runObservabilityProbe } from '../src/services/observability.js';
import { createMetricRegistry } from '../src/services/metrics.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('P6-03 single DB path/connection', () => {
  it('resolves one runtime path and reuses one connection per path', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadjin-platform-'));
    const dbPath = path.join(dir, 'one.db');
    expect(resolveSingleDbPath({ DATABASE_PATH: dbPath, DB_PATH: '/tmp/other.db' })).toBe(dbPath);
    expect(resolveSingleDbPath({ DB_PATH: dbPath })).toBe(dbPath);
    const a = openRuntimeDb(dbPath);
    const b = openRuntimeDb(dbPath);
    expect(b).toBe(a);
    expect(runtimeDbConnectionCount()).toBe(1);
    closeRuntimeDb(dbPath);
    expect(runtimeDbConnectionCount()).toBe(0);
    closeRuntimeDb(dbPath); // idempotent
  });
});

describe('P6-04 graceful shutdown helper', () => {
  it('drains, closes server then db once, idempotent on second signal', async () => {
    const order: string[] = [];
    const shutdown = createGracefulShutdown({
      closeServer: async () => { order.push('server'); },
      drain: async () => { order.push('drain'); },
      closeDb: () => { order.push('db'); },
      timeoutMs: 1000,
    });
    const first = await shutdown('SIGTERM');
    const second = await shutdown('SIGINT');
    expect(order).toEqual(['server', 'drain', 'db']);
    expect(first).toMatchObject({ signal: 'SIGTERM', drained: true, timedOut: false });
    expect(second).toBe(first);
  });
  it('times out a stuck drain but still closes db and reports timedOut', async () => {
    let dbClosed = false;
    const shutdown = createGracefulShutdown({
      drain: () => new Promise<void>(() => {}),
      closeDb: () => { dbClosed = true; },
      timeoutMs: 20,
    });
    const result = await shutdown('SIGTERM');
    expect(result.timedOut).toBe(true);
    expect(result.drained).toBe(false);
    expect(dbClosed).toBe(true);
  });
});

describe('P7-01/P7-04 error shape, correlation, PII scrub', () => {
  it('500 body never leaks raw message, always carries correlation id', () => {
    const body = publicErrorBody({
      status: 500, code: 'internal_error',
      rawMessage: 'db failed for a@b.com token=abc123',
      correlationId: 'corr-1',
    });
    expect(body).toEqual({
      error: { code: 'internal_error', message: 'Internal server error', correlation_id: 'corr-1' },
    });
    expect(JSON.stringify(body)).not.toContain('a@b.com');
  });
  it('4xx safe message is scrubbed, correlation generated when header hostile', () => {
    const body = publicErrorBody({
      status: 422, code: 'validation_error',
      safeMessage: 'Bad email a@b.com phone +966 55 123 4567',
    });
    expect(body.error.message).not.toContain('a@b.com');
    expect(body.error.message).not.toContain('55 123');
    expect(body.error.correlation_id).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(ensureCorrelationId({ 'x-correlation-id': 'bad id\ninjected' })).not.toContain('bad');
    expect(createCorrelationId()).not.toBe(createCorrelationId());
  });
  it('scrubs email/phone/token/password in strings and nested fields', () => {
    const out = scrubPii('mail a@b.com tel +966551234567 Bearer abc.def password=hunter2');
    expect(out).not.toContain('a@b.com');
    expect(out).not.toContain('551234567');
    expect(out).not.toContain('abc.def');
    expect(out).not.toContain('hunter2');
    const fields = scrubPiiFields({ email: 'a@b.com', nested: { note: 'call +966551234567' }, ok: 'fine' });
    expect(JSON.stringify(fields)).not.toContain('a@b.com');
    expect(JSON.stringify(fields)).not.toContain('551234567');
    expect(fields.ok).toBe('fine');
  });
});

describe('P7-02 public rate-limit helper', () => {
  it('allows max per window, then 429 data with retry, resets after window', () => {
    let now = 1000;
    const limiter = createPublicRateLimiter({ windowMs: 1000, max: 2, now: () => now });
    expect(limiter.check('1.2.3.4').allowed).toBe(true);
    expect(limiter.check('1.2.3.4')).toMatchObject({ allowed: true, remaining: 0 });
    const blocked = limiter.check('1.2.3.4');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
    expect(limiter.check('5.6.7.8').allowed).toBe(true);
    now += 1001;
    expect(limiter.check('1.2.3.4').allowed).toBe(true);
  });
  it('hashes keys so raw IP is not the stored key', () => {
    expect(hashRateLimitKey('1.2.3.4')).not.toContain('1.2.3.4');
    expect(hashRateLimitKey('1.2.3.4')).toBe(hashRateLimitKey('1.2.3.4'));
  });
});

describe('P6-07 observability probe + alert drill mock', () => {
  it('probe reports readiness/alerts without network; drill notifies mock owner only when firing', async () => {
    const registry = createMetricRegistry();
    registry.recordRequest('/api/leads', 500);
    registry.recordError('internal_error');
    registry.setReadiness(false);
    const probe = runObservabilityProbe(registry.snapshot());
    expect(probe.ready).toBe(false);
    expect(probe.firing.map((a) => a.name)).toContain('not_ready');
    const sent: string[] = [];
    const drill = await runAlertDrill(registry.snapshot(), {
      owner: 'platform-owner',
      notify: async (line) => { sent.push(line); },
    });
    expect(drill.mock).toBe(true);
    expect(drill.owner).toBe('platform-owner');
    expect(sent.length).toBe(drill.firing.length);
    expect(sent.join('\n')).toContain('not_ready');
    const okRegistry = createMetricRegistry();
    okRegistry.setReadiness(true);
    const quiet = await runAlertDrill(okRegistry.snapshot(), { notify: async (l) => { sent.push(l); } });
    expect(quiet.firing).toEqual([]);
  });
});

describe('P6-01 env contract diff script (names only)', () => {
  it('reports missing/unused names, never values, exit 1 on missing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadjin-env-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'server.ts'),
      "const a = process.env.USED_ONE; const b = process.env['USED_TWO'];\n");
    fs.writeFileSync(path.join(dir, 'src', 'x.ts'), 'export const c = process.env.USED_ONE;\n');
    fs.writeFileSync(path.join(dir, '.env.example'), 'USED_ONE=placeholder-value\nUNUSED_ONE=\n');
    let stdout = '';
    let code = 0;
    try {
      stdout = execFileSync('node', [
        path.join(APP_ROOT, 'scripts/env-contract-diff.mjs'),
        '--root', dir, '--example', path.join(dir, '.env.example'), '--json',
      ], { encoding: 'utf8' });
    } catch (e: any) { code = e.status; stdout = String(e.stdout ?? ''); }
    expect(code).toBe(1);
    const report = JSON.parse(stdout);
    expect(report.used).toEqual(['USED_ONE', 'USED_TWO']);
    expect(report.missing).toEqual(['USED_TWO']);
    expect(report.unused).toEqual(['UNUSED_ONE']);
    expect(stdout).not.toContain('placeholder-value');
  });
});

describe('P6-09/P6-11 CI wiring script + extension provenance/API base', () => {
  it('check-test-wiring script exists and is read-only node stdlib', () => {
    const src = fs.readFileSync(path.join(APP_ROOT, 'scripts/check-test-wiring.mjs'), 'utf8');
    expect(src).toContain('ORPHAN');
    expect(src).not.toMatch(/writeFileSync|rmSync|unlinkSync/);
  });
  it('extension capture carries provenance and API base is configurable/validated', () => {
    const content = fs.readFileSync(path.join(APP_ROOT, 'extension/content.js'), 'utf8');
    const background = fs.readFileSync(path.join(APP_ROOT, 'extension/background.js'), 'utf8');
    const popup = fs.readFileSync(path.join(APP_ROOT, 'extension/popup.js'), 'utf8');
    const manifest = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'extension/manifest.json'), 'utf8'));
    for (const token of ['capture_provenance', 'captured_at', 'source_url', 'capture_method', 'extension_version', 'field_sources']) {
      expect(content).toContain(token);
    }
    expect(content).not.toContain('lead_score: 50'); // no invented score
    for (const src of [background, popup]) {
      expect(src).toContain('leadjinApiBase');
      expect(src).toContain('resolveApiBase');
      expect(src).not.toContain("const API_BASE = 'http://localhost:3001'");
    }
    expect(manifest.optional_host_permissions).toContain('https://*/*');
  });
});

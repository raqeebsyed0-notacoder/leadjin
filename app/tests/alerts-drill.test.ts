/**
 * alerts-drill.test.ts — LJ-14.2 observability drill.
 *
 * The host rule forbids binding any port, so the drill is pure: metric values
 * are injected into the registry / snapshot and `evaluateAlerts` must report
 * firing when a threshold is breached and ok when it is not. The structured
 * logger is exercised the same way, with poisoned fields proving no secret
 * can reach a log line.
 *
 * Run without the app vitest global setup (which targets a live service):
 *   npx vitest run --config ./vitest.l14-2.lane.config.ts --reporter=verbose
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ALERT_RULES,
  evaluateAlerts,
  formatAlertLine,
  metricValue,
} from '../src/services/alerts.js';
import { createMetricRegistry, statusClass } from '../src/services/metrics.js';
import {
  correlationIdFromHeaders,
  formatLogLine,
  logHttpError,
} from '../src/services/structuredLog.js';

describe('alert drill (LJ-14.2) — injected metric values, no server', () => {
  it('FIRES when the injected snapshot breaches thresholds', () => {
    const registry = createMetricRegistry();
    // 10 requests, 2 classified internal errors -> error_rate 0.2 (> 0.1),
    // errors.internal_error 2 (> 0); readiness gauge 0 (== 0); queue 250 (> 100).
    for (let i = 0; i < 8; i += 1) registry.recordRequest('GET /api/leads', 200);
    for (let i = 0; i < 2; i += 1) {
      registry.recordRequest('GET /api/leads', 500);
      registry.recordError('internal_error');
    }
    registry.setReadiness(false);
    registry.setQueueDepth(250);

    const snapshot = registry.snapshot();
    expect(snapshot.error_rate).toBe(0.2);
    expect(metricValue(snapshot, 'errors.internal_error')).toBe(2);

    const evaluations = evaluateAlerts(snapshot);
    const byName = Object.fromEntries(evaluations.map((e) => [e.name, e]));

    expect(byName.error_rate_high).toMatchObject({ status: 'firing', firing: true, value: 0.2 });
    expect(byName.internal_errors).toMatchObject({ status: 'firing', firing: true, value: 2 });
    expect(byName.not_ready).toMatchObject({ status: 'firing', firing: true, value: 0 });
    expect(byName.queue_depth_high).toMatchObject({ status: 'firing', firing: true, value: 250 });

    // One firing alert renders as exactly one line.
    const line = formatAlertLine(byName.not_ready);
    expect(line).toBe('ALERT firing not_ready metric=readiness value=0 == 0 window=1m');
    expect(line).not.toContain('\n');
  });

  it('stays OK when every metric is under its threshold', () => {
    const registry = createMetricRegistry();
    for (let i = 0; i < 20; i += 1) registry.recordRequest('GET /api/leads', 200);
    registry.recordRequest('GET /api/leads', 404);
    registry.recordError('not_found');
    registry.setReadiness(true);
    registry.setQueueDepth(3);

    const evaluations = evaluateAlerts(registry.snapshot());
    expect(evaluations).toHaveLength(DEFAULT_ALERT_RULES.length);
    expect(evaluations.every((e) => e.status === 'ok' && e.firing === false)).toBe(true);
    expect(evaluations.find((e) => e.name === 'error_rate_high')?.value).toBeCloseTo(1 / 21);
  });

  it('never fires on a gauge that has not been set (absent queue_depth)', () => {
    const registry = createMetricRegistry();
    registry.recordRequest('GET /api/health', 200);
    const evaluations = evaluateAlerts(registry.snapshot());
    const queue = evaluations.find((e) => e.name === 'queue_depth_high');
    expect(queue).toMatchObject({ value: null, firing: false, status: 'ok' });
    expect(formatAlertLine(queue!)).toContain('value=unset');
  });
});

describe('metric registry (LJ-14.2)', () => {
  it('counts requests by route + status class and errors by code', () => {
    expect(statusClass(200)).toBe('2xx');
    expect(statusClass(404)).toBe('4xx');
    expect(statusClass(503)).toBe('5xx');

    const registry = createMetricRegistry();
    registry.recordRequest('GET /api/leads', 200);
    registry.recordRequest('GET /api/leads', 500);
    registry.recordRequest('POST /api/leads', 400);
    registry.recordError('provider_error');
    registry.recordError('provider_error');

    const snapshot = registry.snapshot();
    expect(snapshot.requests_total).toBe(3);
    expect(snapshot.requests_by_route_status).toEqual({
      'GET /api/leads:2xx': 1,
      'GET /api/leads:5xx': 1,
      'POST /api/leads:4xx': 1,
    });
    expect(snapshot.errors_by_code).toEqual({ provider_error: 2 });
    expect(snapshot.values['errors.provider_error']).toBe(2);
  });
});

describe('structured log (LJ-14.2)', () => {
  it('emits one JSON line with level/event/route/duration_ms/correlation_id and drops secrets', () => {
    const poisoned = {
      level: 'error' as const,
      event: 'http_error',
      route: 'GET /api/leads',
      duration_ms: 42.6,
      correlation_id: 'corr-123',
      status: 500,
      code: 'internal_error',
      // Poisoned extras a buggy caller might pass — none may reach the line.
      password: 'hunter2',
      token: 'eyJhbGciOi-secret',
      cookie: 'session=abc123',
      authorization: 'Bearer xyz',
      body: 'the email body',
      email: 'someone@example.com',
    };
    const line = formatLogLine(poisoned as never);
    expect(line).not.toContain('\n');
    for (const secret of ['hunter2', 'eyJhbGciOi-secret', 'session=abc123', 'Bearer xyz', 'the email body', 'someone@example.com']) {
      expect(line).not.toContain(secret);
    }
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      level: 'error',
      event: 'http_error',
      route: 'GET /api/leads',
      duration_ms: 43,
      correlation_id: 'corr-123',
      status: 500,
      code: 'internal_error',
    });
    expect(Object.keys(parsed).sort()).toEqual(
      ['code', 'correlation_id', 'duration_ms', 'event', 'level', 'route', 'status', 'ts'].sort(),
    );
  });

  it('logHttpError picks warn below 500 and error at 500+, carrying code + correlation only', () => {
    const lines: string[] = [];
    const sink = (l: string) => lines.push(l);
    logHttpError({ route: 'GET /api/x', status: 404, code: 'not_found', correlationId: 'c-1', durationMs: 7 }, sink);
    logHttpError({ route: 'GET /api/x', status: 503, code: 'model_not_configured' }, sink);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ level: 'warn', event: 'http_error', status: 404, code: 'not_found', correlation_id: 'c-1', duration_ms: 7 });
    const second = JSON.parse(lines[1]) as Record<string, unknown>;
    expect(second).toMatchObject({ level: 'error', status: 503, code: 'model_not_configured' });
    expect(second.correlation_id).toBeUndefined();
  });

  it('accepts only a clean correlation-id token from headers', () => {
    expect(correlationIdFromHeaders({ 'x-correlation-id': 'abc-123_X' })).toBe('abc-123_X');
    expect(correlationIdFromHeaders({ 'x-request-id': 'req-9' })).toBe('req-9');
    expect(correlationIdFromHeaders({ 'x-correlation-id': 'bad id\ninjected' })).toBeUndefined();
    expect(correlationIdFromHeaders({ 'x-correlation-id': ['a', 'b'] })).toBeUndefined();
    expect(correlationIdFromHeaders(undefined)).toBeUndefined();
  });
});

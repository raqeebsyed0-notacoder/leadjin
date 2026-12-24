import { createHash } from 'node:crypto';

/**
 * metrics.ts — in-process metric registry for LeadJin (LJ-14.2).
 *
 * Counters:
 *   requests_total            split by route + status class (2xx/3xx/4xx/5xx)
 *   errors_total              split by classified error code
 * Gauges (set by whoever owns the value; absent until first set):
 *   readiness                 1 = ready, 0 = not ready (see readiness.ts)
 *   queue_depth               pending work, e.g. email_queue PENDING rows
 *
 * `snapshot()` returns a plain, JSON-safe object. `alerts.ts` evaluates rules
 * against that snapshot as a pure function, so the firing drill needs no
 * server, socket or database. No metrics route is exposed by this lane: the
 * snapshot is consumed in-process only, which cannot leak unauthenticated.
 */

export type StatusClass = '2xx' | '3xx' | '4xx' | '5xx' | 'other';

export function statusClass(status: number): StatusClass {
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 300 && status < 400) return '3xx';
  if (status >= 400 && status < 500) return '4xx';
  if (status >= 500 && status < 600) return '5xx';
  return 'other';
}

export interface MetricsSnapshot {
  /** Key: `<route>:<statusClass>`, e.g. `/api/leads:5xx`. Route patterns, not ids. */
  requests_by_route_status: Record<string, number>;
  requests_total: number;
  /** Key: classified error code, e.g. `internal_error`. */
  errors_by_code: Record<string, number>;
  errors_total: number;
  /** errors_total / requests_total, 0 when no requests recorded. */
  error_rate: number;
  /** Only gauges that have been set at least once appear here. */
  gauges: { readiness?: number; queue_depth?: number };
  /**
   * Flat lookup for alert rules: `requests_total`, `errors_total`,
   * `error_rate`, `readiness`, `queue_depth`, and `errors.<code>` per code.
   */
  values: Record<string, number>;
}

export interface MetricRegistry {
  recordRequest(route: string, status: number): void;
  recordError(code: string): void;
  setGauge(name: 'readiness' | 'queue_depth', value: number): void;
  setReadiness(ready: boolean): void;
  setQueueDepth(depth: number): void;
  snapshot(): MetricsSnapshot;
}

export function createMetricRegistry(): MetricRegistry {
  const requestsByRouteStatus = new Map<string, number>();
  const errorsByCode = new Map<string, number>();
  const gauges: { readiness?: number; queue_depth?: number } = {};
  let requestsTotal = 0;
  let errorsTotal = 0;

  return {
    recordRequest(route, status) {
      const key = `${route || 'unmatched'}:${statusClass(status)}`;
      requestsByRouteStatus.set(key, (requestsByRouteStatus.get(key) ?? 0) + 1);
      requestsTotal += 1;
    },
    recordError(code) {
      const key = code || 'internal_error';
      errorsByCode.set(key, (errorsByCode.get(key) ?? 0) + 1);
      errorsTotal += 1;
    },
    setGauge(name, value) {
      if (Number.isFinite(value)) gauges[name] = value;
    },
    setReadiness(ready) {
      gauges.readiness = ready ? 1 : 0;
    },
    setQueueDepth(depth) {
      if (Number.isFinite(depth) && depth >= 0) gauges.queue_depth = Math.floor(depth);
    },
    snapshot(): MetricsSnapshot {
      const error_rate = requestsTotal > 0 ? errorsTotal / requestsTotal : 0;
      const values: Record<string, number> = {
        requests_total: requestsTotal,
        errors_total: errorsTotal,
        error_rate,
      };
      errorsByCode.forEach((count, code) => {
        values[`errors.${code}`] = count;
      });
      if (gauges.readiness !== undefined) values.readiness = gauges.readiness;
      if (gauges.queue_depth !== undefined) values.queue_depth = gauges.queue_depth;
      return {
        requests_by_route_status: Object.fromEntries(requestsByRouteStatus),
        requests_total: requestsTotal,
        errors_by_code: Object.fromEntries(errorsByCode),
        errors_total: errorsTotal,
        error_rate,
        gauges: { ...gauges },
        values,
      };
    },
  };
}

/** Process-wide registry the server wires its error boundary into. */
export const metrics = createMetricRegistry();

/**
 * P7-02: public rate-limit helper for unauthenticated surfaces (tracking
 * open/click, public forms, voice). Fixed window, bounded key map, keys
 * hashed so raw IP/UA is never stored. Retention: entries expire with the
 * window and are pruned on access; nothing persists to disk.
 * Wiring (server.ts): mount publicRateLimitMiddleware on public routes,
 * key by hashed IP + route; guessed ids still need their own 404 check.
 */
export function hashRateLimitKey(raw: string): string {
  return createHash('sha256').update(String(raw)).digest('hex').slice(0, 32);
}

export interface PublicRateLimitOptions {
  windowMs: number;
  max: number;
  now?: () => number;
  /** Cap distinct keys kept; oldest evicted. Default 10000. */
  maxKeys?: number;
}
export interface PublicRateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
  resetAt: number;
}

export function createPublicRateLimiter(options: PublicRateLimitOptions) {
  const now = options.now ?? Date.now;
  const maxKeys = options.maxKeys ?? 10_000;
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return {
    check(rawKey: string): PublicRateLimitResult {
      const t = now();
      const key = hashRateLimitKey(rawKey);
      let bucket = buckets.get(key);
      if (!bucket || t >= bucket.resetAt) {
        bucket = { count: 0, resetAt: t + options.windowMs };
        buckets.set(key, bucket);
        if (buckets.size > maxKeys) {
          for (const [k, v] of buckets) {
            if (t >= v.resetAt || buckets.size > maxKeys) buckets.delete(k);
            if (buckets.size <= maxKeys) break;
          }
        }
      }
      bucket.count += 1;
      const allowed = bucket.count <= options.max;
      return {
        allowed,
        remaining: Math.max(0, options.max - bucket.count),
        retryAfterMs: allowed ? 0 : Math.max(0, bucket.resetAt - t),
        resetAt: bucket.resetAt,
      };
    },
    /** Test/ops visibility: hashed keys only, never raw identifiers. */
    size(): number { return buckets.size; },
  };
}

type RateLimitReq = { ip?: string; path?: string; headers?: Record<string, unknown> };
type RateLimitRes = {
  status(code: number): RateLimitRes;
  setHeader?(name: string, value: string): void;
  json(body: unknown): void;
};

/** Express-shaped middleware; 429 body matches publicErrorBody shape. */
export function publicRateLimitMiddleware(
  limiter: ReturnType<typeof createPublicRateLimiter>,
  keyFn: (req: RateLimitReq) => string = (req) => `${req.ip ?? 'unknown'}:${req.path ?? ''}`,
) {
  return (req: RateLimitReq, res: RateLimitRes, next: () => void): void => {
    const result = limiter.check(keyFn(req));
    res.setHeader?.('X-RateLimit-Remaining', String(result.remaining));
    if (result.allowed) { next(); return; }
    res.setHeader?.('Retry-After', String(Math.ceil(result.retryAfterMs / 1000)));
    res.status(429).json({
      error: { code: 'rate_limited', message: 'Too many requests', correlation_id: hashRateLimitKey(`${keyFn(req)}:${result.resetAt}`) },
    });
  };
}

import { randomUUID } from 'node:crypto';

/**
 * structuredLog.ts — one structured logger for the LeadJin HTTP API (LJ-14.2).
 *
 * Every line is a single JSON object with an allowlisted shape:
 *   { ts, level, event, route?, job?, duration_ms?, correlation_id?, status?, code? }
 *
 * Allowlist, not denylist: fields are copied by name, so a token, cookie,
 * password, Authorization header or email body can never reach a log line
 * even if a caller passes one in. Callers pass route/job, status and the
 * classified error `code` — never raw errors, headers or bodies.
 *
 * Wired at the single error-handler boundary in server.ts (plus a start-time
 * stamp middleware so duration_ms is real), not sprinkled per route.
 */

export type LogLevel = 'info' | 'warn' | 'error';

export interface StructuredLogEntry {
  level: LogLevel;
  event: string;
  /** HTTP route pattern or concrete path without query string. */
  route?: string;
  /** Background job name when the event is not a request. */
  job?: string;
  duration_ms?: number;
  /** x-correlation-id / x-request-id from the request, when it has one. */
  correlation_id?: string;
  status?: number;
  /** Classified error code (see API_ERROR_CATALOG in server.ts). */
  code?: string;
  ts?: string;
}

/** The only keys that can ever appear on a log line. Anything else is dropped. */
export const LOG_LINE_KEYS = [
  'ts',
  'level',
  'event',
  'route',
  'job',
  'duration_ms',
  'correlation_id',
  'status',
  'code',
] as const;

/**
 * Renders one entry as one JSON object on one line. Only allowlisted keys are
 * copied, and only when they carry a sane value, so poisoned extra fields
 * (password, token, cookie, body, …) are silently dropped.
 */
export function formatLogLine(entry: StructuredLogEntry, now: Date = new Date()): string {
  const line: Record<string, unknown> = {
    ts: entry.ts ?? now.toISOString(),
    level: entry.level,
    event: entry.event,
  };
  if (typeof entry.route === 'string' && entry.route.length > 0) line.route = entry.route;
  if (typeof entry.job === 'string' && entry.job.length > 0) line.job = entry.job;
  if (typeof entry.duration_ms === 'number' && Number.isFinite(entry.duration_ms)) {
    line.duration_ms = Math.max(0, Math.round(entry.duration_ms));
  }
  if (typeof entry.correlation_id === 'string' && entry.correlation_id.length > 0) {
    line.correlation_id = entry.correlation_id;
  }
  if (typeof entry.status === 'number' && Number.isFinite(entry.status)) line.status = entry.status;
  if (typeof entry.code === 'string' && entry.code.length > 0) line.code = entry.code;
  return JSON.stringify(line);
}

export type LogSink = (line: string) => void;

/** Emits one JSON line. Defaults to stdout; tests inject a capturing sink. */
export function logEvent(entry: StructuredLogEntry, sink: LogSink = (l) => console.log(l)): void {
  sink(formatLogLine(entry));
}

/**
 * Reads the correlation id off a request: `x-correlation-id` first, then
 * `x-request-id`. Only a short printable token is accepted — anything else
 * (arrays, whitespace, control characters, overlong values) is ignored rather
 * than logged, so a hostile header cannot inject a second log line.
 */
export function correlationIdFromHeaders(
  headers: Record<string, string | string[] | undefined> | undefined,
): string | undefined {
  if (!headers) return undefined;
  const raw = headers['x-correlation-id'] ?? headers['x-request-id'];
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) return undefined;
  return value;
}

export interface HttpErrorLogInput {
  route?: string;
  job?: string;
  status: number;
  code: string;
  correlationId?: string;
  /** Milliseconds since the request start stamp; omitted when unknown. */
  durationMs?: number;
}

/**
 * The error-boundary log call: level `error` for 5xx, `warn` below that.
 * Carries status + classified code only — never the raw error, headers or body.
 */
export function logHttpError(input: HttpErrorLogInput, sink?: LogSink): void {
  logEvent(
    {
      level: input.status >= 500 ? 'error' : 'warn',
      event: 'http_error',
      route: input.route,
      job: input.job,
      duration_ms: input.durationMs,
      correlation_id: input.correlationId,
      status: input.status,
      code: input.code,
    },
    sink,
  );
}

/** Stamp key the server's start-time middleware writes onto the request. */
export const REQUEST_STARTED_AT = Symbol.for('leadjin.requestStartedAt');

/** Reads a duration measured from the start-time stamp, when present. */
export function durationSince(startedAt: unknown, now: number = Date.now()): number | undefined {
  return typeof startedAt === 'number' && Number.isFinite(startedAt) ? now - startedAt : undefined;
}

/** P7-01/P7-04: correlation, PII scrub, public error shape. */
export function createCorrelationId(): string {
  return randomUUID();
}

/** Valid inbound correlation id, else a fresh one. Never echoes hostile input. */
export function ensureCorrelationId(
  headers?: Record<string, string | string[] | undefined>,
): string {
  return correlationIdFromHeaders(headers) ?? createCorrelationId();
}

const PII_PATTERNS: Array<[RegExp, string]> = [
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  [/\b(password|passwd|token|secret|api[_-]?key|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]'],
  [/\+?\d[\d\s-]{7,}\d/g, '[phone]'],
];

/** Scrub email, phone-like, bearer and key=value secrets from free text. */
export function scrubPii(text: string): string {
  let out = String(text);
  for (const [re, replacement] of PII_PATTERNS) out = out.replace(re, replacement);
  return out;
}

const SENSITIVE_KEYS = /^(email|phone|mobile|password|passwd|token|secret|api[_-]?key|authorization|cookie)$/i;

/** Deep-scrub a fields object for logs/worklog. Sensitive keys fully redacted. */
export function scrubPiiFields<T>(value: T): T {
  if (typeof value === 'string') return scrubPii(value) as T;
  if (Array.isArray(value)) return value.map((v) => scrubPiiFields(v)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEYS.test(k) ? '[redacted]' : scrubPiiFields(v);
    }
    return out as T;
  }
  return value;
}

export interface PublicErrorInput {
  status: number;
  code: string;
  /** Raw internal message. NEVER sent for 5xx; ignored there by design. */
  rawMessage?: string;
  /** Caller-vetted message for 4xx only; still PII-scrubbed before sending. */
  safeMessage?: string;
  correlationId?: string;
  headers?: Record<string, string | string[] | undefined>;
}
export interface PublicErrorBody {
  error: { code: string; message: string; correlation_id: string };
}

const DEFAULT_MESSAGES: Record<number, string> = {
  400: 'Bad request', 401: 'Unauthorized', 403: 'Forbidden',
  404: 'Not found', 409: 'Conflict', 422: 'Validation failed',
  429: 'Too many requests', 500: 'Internal server error',
  502: 'Bad gateway', 503: 'Service unavailable',
};

/**
 * The one public error shape: { error: { code, message, correlation_id } }.
 * 5xx message is always the generic default (P7-01 leak fix); 4xx may carry
 * a scrubbed safeMessage. Wiring: every route family + error middleware in
 * server.ts returns this, and sets x-correlation-id from the same id.
 */
export function publicErrorBody(input: PublicErrorInput): PublicErrorBody {
  const correlation_id =
    input.correlationId && /^[A-Za-z0-9._:-]{1,128}$/.test(input.correlationId)
      ? input.correlationId
      : ensureCorrelationId(input.headers);
  const message =
    input.status < 500 && input.safeMessage
      ? scrubPii(input.safeMessage)
      : (DEFAULT_MESSAGES[input.status] ?? (input.status >= 500 ? 'Internal server error' : 'Request failed'));
  return { error: { code: input.code || 'internal_error', message, correlation_id } };
}

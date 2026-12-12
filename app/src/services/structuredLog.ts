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

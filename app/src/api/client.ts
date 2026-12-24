/**
 * LeadJin SPA API client — the single HTTP module every screen uses.
 *
 * One fetch implementation for the whole SPA:
 *   - base URL from config (VITE_API_BASE; empty = same origin, current dev behaviour)
 *   - auth header injection (leadjin_token from localStorage, Bearer scheme)
 *   - JSON error normalisation (any non-ok response throws LeadJinApiError with
 *     status / message / code parsed from the JSON body)
 *
 * No bare fetch() may appear in app screens or components — route every
 * /api call through this module. Service-layer modules that call external
 * providers (Ollama, Telegram, Meta, …) are not SPA screens and are out of
 * scope for this lane.
 */

/**
 * Per-user storage namespace. User data keys are leadjin:u:<userId>:<key>
 * so a second account on a shared browser never reads the first account's
 * leads, profile or templates. Theme/language are device preferences and
 * stay un-namespaced. NOTE (server follow-up): the session token still
 * lives in localStorage because the API returns it in the body; moving it
 * to an httpOnly cookie needs a server change and is not faked here.
 */
export function userStorageKey(userId: string | number, key: string): string {
  return `leadjin:u:${userId}:${key}`;
}

const LEGACY_USER_KEYS = [
  'leadjin_token', 'leadjin_user_id', 'leadjin_leads', 'leadjin_contacted',
  'leadjin_company_profile', 'leadjin_gmail_email', 'leadjin_gmail_name',
  'leadjin_autonomous', 'leadjin_selected_template', 'leadjin_onboarded',
  'leadjin_hunt_job',
];

/** Logout/account-switch clear: every namespaced and legacy user key. */
export function clearUserStorage(): void {
  try {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith('leadjin:u:') || LEGACY_USER_KEYS.includes(k))) doomed.push(k);
    }
    doomed.forEach((k) => localStorage.removeItem(k));
  } catch { /* storage unavailable */ }
}

export class LeadJinApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body?: unknown;

  constructor(status: number, message: string, code?: string, body?: unknown) {
    super(message);
    this.name = 'LeadJinApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** Base URL for the LeadJin API, configured at build time via VITE_API_BASE. */
const API_BASE = (() => {
  const env =
    (globalThis as any).import?.meta?.env as
      | Record<string, string | undefined>
      | undefined;
  const base = env?.VITE_API_BASE ?? env?.LEADJIN_API_BASE ?? '';
  return base.replace(/\/+$/, '');
})();

function authHeaders(): Record<string, string> {
  let token = '';
  try {
    token = localStorage.getItem('leadjin_token') ?? '';
  } catch {
    /* localStorage unavailable in some environments — send no auth header */
  }
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function parseJson(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

/**
 * Single fetch entry point for the SPA.
 * - resolves relative paths against API_BASE
 * - injects the bearer auth header unless the caller opts out
 * - serialises object bodies as JSON
 * - normalises non-ok responses into a thrown LeadJinApiError
 */
export async function apiRequest<T = any>(
  input: string,
  init: RequestInit = {},
): Promise<T> {
  const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(input);
  const url = isAbsolute ? input : `${API_BASE}${input}`;

  const headers: Record<string, string> = {
    ...authHeaders(),
    ...(Object.prototype.hasOwnProperty.call(init, 'headers')
      ? (init.headers as Record<string, string>)
      : {}),
  };

  let body = init.body;
  if (
    body !== undefined &&
    typeof body !== 'string' &&
    !(body instanceof FormData) &&
    !(body instanceof URLSearchParams) &&
    !(body instanceof Blob)
  ) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }

  const res = await fetch(url, { ...init, headers, body, credentials: init.credentials ?? 'same-origin' });
  const parsed = await parseJson(res);

  if (!res.ok) {
    const errBody = parsed as Record<string, unknown> | undefined;
    const message =
      (errBody?.error ?? errBody?.message ?? res.statusText) as string;
    throw new LeadJinApiError(
      res.status,
      message,
      typeof errBody?.code === 'string' ? errBody.code : undefined,
      errBody,
    );
  }

  return parsed as T;
}

/**
 * Convenience methods. `api.get('/api/leads')`, `api.post('/api/leads', body)`, etc.
 * Headers passed in a call are merged over the injected auth header.
 */
export const api = {
  get: <T = any>(path: string, init?: RequestInit) =>
    apiRequest<T>(path, { ...init, method: 'GET' }),

  post: <T = any>(path: string, body?: unknown, init?: RequestInit) =>
    apiRequest<T>(path, { ...init, method: 'POST', body: body as BodyInit | null }),

  put: <T = any>(path: string, body?: unknown, init?: RequestInit) =>
    apiRequest<T>(path, { ...init, method: 'PUT', body: body as BodyInit | null }),

  del: <T = any>(path: string, init?: RequestInit) =>
    apiRequest<T>(path, { ...init, method: 'DELETE' }),
};

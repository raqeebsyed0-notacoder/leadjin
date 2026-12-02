/**
 * verificationProviders.ts — paid address verification beside the SMTP probe (F5).
 *
 * Three adapters: Reoon, ZeroBounce and Hunter. Each is key gated: without the
 * key the adapter returns a typed `unconfigured`, never a fake verdict. A
 * pattern match or a catch-all guess can never come out `deliverable` — that is
 * the rule the whole product rests on.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';

type Db = Database.Database;

export type Provider = 'reoon' | 'zerobounce' | 'hunter';
export type AddressVerdict = 'deliverable' | 'risky' | 'undeliverable' | 'unknown';

export interface VerificationResult {
  status: AddressVerdict | 'unconfigured';
  provider: Provider;
  score: number | null;
  reason: string;
  canSend: boolean;
  raw?: Record<string, unknown>;
}

export const PROVIDER_KEYS: Record<Provider, string> = {
  reoon: 'REOON_API_KEY',
  zerobounce: 'ZEROBOUNCE_API_KEY',
  hunter: 'HUNTER_API_KEY',
};

export const PROVIDER_ENDPOINTS: Record<Provider, string> = {
  reoon: 'https://emailverifier.reoon.com/api/v1/verify',
  zerobounce: 'https://api.zerobounce.net/v2/validate',
  hunter: 'https://api.hunter.io/v2/email-verifier',
};

export function providerStatus(provider: Provider, env: NodeJS.ProcessEnv): 'ready' | 'unconfigured' {
  return env[PROVIDER_KEYS[provider]] ? 'ready' : 'unconfigured';
}

export function allProviderStatus(env: NodeJS.ProcessEnv): Array<{ provider: Provider; status: 'ready' | 'unconfigured' }> {
  return (Object.keys(PROVIDER_KEYS) as Provider[]).map((provider) => ({ provider, status: providerStatus(provider, env) }));
}

/** Build the request a provider expects. Never includes the key in a log line. */
export function buildVerifyUrl(provider: Provider, email: string, key: string): string {
  const encoded = encodeURIComponent(email);
  switch (provider) {
    case 'reoon':
      return `${PROVIDER_ENDPOINTS.reoon}?email=${encoded}&key=${encodeURIComponent(key)}&mode=power`;
    case 'zerobounce':
      return `${PROVIDER_ENDPOINTS.zerobounce}?api_key=${encodeURIComponent(key)}&email=${encoded}&ip_address=`;
    case 'hunter':
      return `${PROVIDER_ENDPOINTS.hunter}?email=${encoded}&api_key=${encodeURIComponent(key)}`;
  }
}

const RISKY_STATUSES = new Set(['risky', 'accept_all', 'unknown', 'catch_all', 'greylisted', 'webmail', 'disposable']);
const DELIVERABLE_STATUSES = new Set(['valid', 'deliverable', 'ok', 'safe']);
const UNDELIVERABLE_STATUSES = new Set(['invalid', 'undeliverable', 'spamtrap', 'abuse', 'do_not_mail']);

/**
 * Map a provider payload onto our four verdicts. ZeroBounce answers
 * `status`; Reoon answers `status` too but with its own words; Hunter answers
 * `data.result` plus a score. Anything unrecognised reads `unknown`.
 */
export function normaliseVerdict(provider: Provider, payload: Record<string, any>): { status: AddressVerdict; score: number | null; reason: string } {
  const rawStatus = String(
    provider === 'hunter' ? payload?.data?.result ?? payload?.data?.status ?? '' : payload?.status ?? '',
  ).toLowerCase();
  const rawScore = payload?.data?.score ?? payload?.quality_score ?? payload?.score ?? null;
  const score = rawScore === null || rawScore === undefined ? null : Number(rawScore);

  if (DELIVERABLE_STATUSES.has(rawStatus)) {
    // A guess is never deliverable, whatever the provider says about a pattern match.
    const guess = Boolean(payload?.data?.pattern_match || payload?.pattern_match);
    if (guess) return { status: 'risky', score, reason: 'pattern_match_never_deliverable' };
    return { status: 'deliverable', score, reason: `provider:${rawStatus}` };
  }
  if (UNDELIVERABLE_STATUSES.has(rawStatus)) return { status: 'undeliverable', score, reason: `provider:${rawStatus}` };
  if (RISKY_STATUSES.has(rawStatus)) return { status: 'risky', score, reason: `provider:${rawStatus}` };
  return { status: 'unknown', score, reason: rawStatus ? `provider:${rawStatus}` : 'no_status_in_payload' };
}

export async function verifyEmail(
  email: string,
  provider: Provider,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<VerificationResult> {
  const env = options.env ?? process.env;
  const key = env[PROVIDER_KEYS[provider]];
  if (!key) {
    return { status: 'unconfigured', provider, score: null, reason: `missing:${PROVIDER_KEYS[provider]}`, canSend: false };
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email || ''))) {
    return { status: 'unconfigured', provider, score: null, reason: 'invalid_email_format', canSend: false };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  let payload: Record<string, any>;
  try {
    const res = await fetchImpl(buildVerifyUrl(provider, email, key));
    if (!res.ok) {
      return { status: 'unknown', provider, score: null, reason: `http_${res.status}`, canSend: false };
    }
    payload = (await res.json()) as Record<string, any>;
  } catch (error) {
    return { status: 'unknown', provider, score: null, reason: `fetch_failed:${(error as Error).message.slice(0, 80)}`, canSend: false };
  }
  const verdict = normaliseVerdict(provider, payload);
  return {
    status: verdict.status,
    provider,
    score: verdict.score,
    reason: verdict.reason,
    canSend: verdict.status === 'deliverable',
    raw: payload,
  };
}

export function ensureVerificationProviderTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      score REAL,
      reason TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(email, provider)
    )
  `);
}

/** Persist one verdict per address and provider. A guess is stored as risky. */
export function recordVerification(db: Db, email: string, result: VerificationResult): boolean {
  ensureVerificationProviderTable(db);
  if (result.status === 'unconfigured') return false;
  db.prepare(
    `INSERT INTO provider_verifications (email, provider, status, score, reason)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(email, provider) DO UPDATE SET
       status = excluded.status, score = excluded.score, reason = excluded.reason, created_at = CURRENT_TIMESTAMP`,
  ).run(String(email).toLowerCase(), result.provider, result.status, result.score, result.reason);
  return true;
}

export function latestVerification(db: Db, email: string): { provider: string; status: string; score: number | null } | null {
  ensureVerificationProviderTable(db);
  const row = db
    .prepare('SELECT provider, status, score FROM provider_verifications WHERE email = ? ORDER BY created_at DESC LIMIT 1')
    .get(String(email).toLowerCase()) as { provider: string; status: string; score: number | null } | undefined;
  return row ?? null;
}

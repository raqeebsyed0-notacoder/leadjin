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
import { initVerificationTable, recordVerification as recordVerificationRow, type VerificationRecordInput } from './verificationRecord.js';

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

// ---------------------------------------------------------------------------
// Lead provenance — the email half of the verified_real rule.
//
// `verified_real` is never set by a model, a guess or a presence check. It is
// set only when evaluateLeadProvenance() (leadDiscoveryPipeline.ts) sees,
// for every one of company/name/email/website, a URL this run actually
// fetched — and a conclusive `verified` row in verification_records for the
// email. This module owns the verification_records half: lookup and the
// single writer used when this pipeline itself performs a live SMTP check.
// ---------------------------------------------------------------------------

export type ProvenanceField = 'company' | 'name' | 'email' | 'website';

export interface LeadProvenanceInput {
  company?: string | null;
  name?: string | null;
  email?: string | null;
  website?: string | null;
  /** Per-field evidence URL. Every value must be a URL this run fetched. */
  field_sources?: Partial<Record<ProvenanceField, string | null | undefined>> | null;
}

export interface VerificationEvidenceRow {
  id: number;
  lead_id: string;
  email: string | null;
  stage: string;
  method: string;
  status: string;
  source_url: string | null;
  checked_at: string;
  reason: string | null;
}

export type VerificationRecordLookup =
  | { found: false; reason: string; row: null }
  | { found: true; reason: 'verified' | 'not_verified'; row: VerificationEvidenceRow };

export interface LeadProvenanceContext {
  /** True only when this run fetched the URL. A URL declared but not fetched is not evidence. */
  fetched: (url: string) => boolean;
  /** The verification_records row for this email, if any. */
  verification: (email: string) => VerificationRecordLookup;
}

export interface LeadProvenanceVerdict {
  verified_real: 0 | 1;
  missing_fields: ProvenanceField[];
  reasons: string[];
  email_verified: boolean;
  primary_url: string | null;
}

const PROVENANCE_FIELDS: ProvenanceField[] = ['company', 'name', 'email', 'website'];

const HTTPS_URL = /^https?:\/\/[^\s]+\..+$/i;

/**
 * The provenance rule. Pure and total: it never throws and never promotes a
 * lead. A lead is verified_real = 1 only when all four fields carry an
 * absolute http(s) URL that this run fetched, and the email has a
 * `verified` row in verification_records. Anything else returns 0 with the
 * missing fields and a named reason per gap.
 */
export function evaluateLeadProvenance(
  input: LeadProvenanceInput,
  ctx: LeadProvenanceContext,
): LeadProvenanceVerdict {
  const sources = input.field_sources ?? {};
  const missing_fields: ProvenanceField[] = [];
  const reasons: string[] = [];

  for (const field of PROVENANCE_FIELDS) {
    const url = sources[field];
    if (!url || !String(url).trim()) {
      missing_fields.push(field);
      reasons.push(`${field}:no_source_url`);
      continue;
    }
    const trimmed = String(url).trim();
    if (!HTTPS_URL.test(trimmed)) {
      missing_fields.push(field);
      reasons.push(`${field}:source_url_not_absolute_http`);
      continue;
    }
    if (!ctx.fetched(trimmed)) {
      missing_fields.push(field);
      reasons.push(`${field}:source_url_not_fetched_this_run`);
    }
  }

  const email = String(input.email ?? '').trim().toLowerCase();
  const verification = email ? ctx.verification(email) : { found: false, reason: 'no_email' as const, row: null };
  const email_verified = verification.found && verification.reason === 'verified';
  if (!email_verified) {
    const reason = verification.found ? `email:${verification.reason}` : `email:${verification.reason}`;
    reasons.push(reason);
  }

  const verified_real = missing_fields.length === 0 && email_verified ? 1 : 0;
  const primaryUrl = sources.website ?? sources.company ?? sources.email ?? sources.name ?? null;

  return { verified_real, missing_fields, reasons, email_verified, primary_url: primaryUrl ? String(primaryUrl) : null };
}

/** Read the newest verification_records row for an email (any status). */
export function lookupVerificationRecord(db: Db, email: string): VerificationRecordLookup {
  const key = String(email ?? '').trim().toLowerCase();
  if (!key) return { found: false, reason: 'no_email', row: null };
  try {
    initVerificationTable(db);
    const row = db.prepare(
      `SELECT id, lead_id, email, stage, method, status, source_url, checked_at, reason
         FROM verification_records
        WHERE lower(email) = ?
        ORDER BY checked_at DESC, id DESC
        LIMIT 1`,
    ).get(key) as VerificationEvidenceRow | undefined;
    if (!row) return { found: false, reason: 'no_row', row: null };
    return {
      found: true,
      reason: row.status === 'verified' ? 'verified' : 'not_verified',
      row,
    };
  } catch (e: any) {
    return { found: false, reason: `lookup_failed:${e?.message ?? String(e)}`, row: null };
  }
}

export interface RecordVerifiedEmailInput {
  lead_id: string;
  email: string;
  source_url: string;
  method: string;
  stage?: string;
  confidence?: number;
  evidence?: Record<string, unknown>;
}

/**
 * Persist one conclusive email verification. Only call this with a real
 * live probe (SMTP RCPT 250 on a non-catch-all domain); the pipeline does.
 * Returns false — and writes nothing — when the row cannot be stored.
 */
export function recordVerifiedEmail(db: Db, input: RecordVerifiedEmailInput): boolean {
  try {
    initVerificationTable(db);
    const row: VerificationRecordInput = {
      lead_id: String(input.lead_id),
      email: String(input.email).trim().toLowerCase(),
      stage: input.stage ?? 'email_smtp',
      method: input.method,
      status: 'verified',
      confidence: Number(input.confidence) > 0 ? Number(input.confidence) : 100,
      evidence_json: { ...(input.evidence ?? {}), source_url: input.source_url },
      source_url: input.source_url,
      checked_at: new Date().toISOString(),
      reason: 'conclusive_smtp_rcpt_250',
    };
    return recordVerificationRow(db, row) !== null;
  } catch {
    return false;
  }
}

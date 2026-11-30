/**
 * purposeGate.ts — G2 of the LeadJin gate-lane spec.
 *
 * Purpose limitation at the processing boundary, without touching company
 * discovery. This module owns one table, `processing_purposes`, and answers one
 * question: may a given purpose process data for a given jurisdiction right
 * now? It never reads a secret, never makes a network call, and never adds a
 * required key. All callers pass an explicit db and jurisdiction.
 *
 * SEEDING IS EXPLICIT AND OPT-IN (documented here as required by G2.3):
 *   - On a fresh database NOTHING is registered. A missing purpose refuses.
 *   - `seedDefaultPurposes(db, jurisdiction?)` is the ONLY place that may
 *     pre-register the two default postures: `discovery` as
 *     `legitimate_interest`, and `enrichment` as `legitimate_interest` with a
 *     365-day retention. It is a normal exported function: it is NOT called at
 *     import time, NOT called by `registerPurpose`, and NOT called by
 *     `isPurposeAllowed`. A caller must invoke it deliberately. Skipping it
 *     must and does leave enrichment writes refused.
 *
 * Dependency discipline: this file depends only on better-sqlite3 types,
 * node:crypto, and the app's dependency-free jurisdiction registry, so it
 * cannot form an import cycle with pdplGate or the contact services.
 */

import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_JURISDICTION,
  resolveJurisdiction,
  type JurisdictionEnv,
} from './jurisdiction.js';

export const PROCESSING_PURPOSES_TABLE = 'processing_purposes';

/** Closed purpose vocabulary (G2.1). */
export const PURPOSES = [
  'discovery',
  'enrichment',
  'outreach_reach',
  'outreach_service',
  'analytics',
] as const;
export type Purpose = (typeof PURPOSES)[number];

/** Closed lawful-basis vocabulary (G2.1). */
export const LAWFUL_BASES = [
  'consent',
  'contract',
  'legitimate_interest',
  'legal_obligation',
] as const;
export type LawfulBasis = (typeof LAWFUL_BASES)[number];

/** Retention guardrails: strictly positive integer, at most ten years. */
export const MAX_RETENTION_DAYS = 3650;
export const DEFAULT_ENRICHMENT_RETENTION_DAYS = 365;

export interface PurposeRow {
  id: string;
  purpose: Purpose;
  jurisdiction: string;
  lawful_basis: LawfulBasis;
  /** JSON-encoded string[] in the DB (`data_categories TEXT JSON`). */
  data_categories: string;
  retention_days: number;
  evidence_ref: string;
  active: number;
  created_at: string;
}

/** Idempotent schema; never alters or drops an existing table. */
export function ensureProcessingPurposesSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS processing_purposes (
      id              TEXT PRIMARY KEY,
      purpose         TEXT NOT NULL,
      jurisdiction    TEXT NOT NULL,
      lawful_basis    TEXT NOT NULL,
      data_categories TEXT NOT NULL DEFAULT '[]',
      retention_days  INTEGER NOT NULL,
      evidence_ref    TEXT NOT NULL,
      active          INTEGER NOT NULL DEFAULT 1,
      created_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_processing_purposes_lookup
      ON processing_purposes (purpose, jurisdiction, active);
  `);
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export interface RegisterPurposeInput {
  purpose: string;
  jurisdiction: string;
  lawful_basis: string;
  data_categories?: string[];
  retention_days: number;
  evidence_ref: string;
  active?: boolean;
  created_at?: string;
  id?: string;
}

export type RegisterPurposeReason =
  | 'missing_purpose'
  | 'invalid_purpose'
  | 'missing_jurisdiction'
  | 'invalid_lawful_basis'
  | 'invalid_retention_days'
  | 'missing_evidence_ref';

export type RegisterPurposeResult =
  | { ok: true; id: string }
  | { ok: false; reason: RegisterPurposeReason };

/** Validate and append one purpose registration row. Fail-closed, never throws. */
export function registerPurpose(
  db: Database.Database,
  input: RegisterPurposeInput,
): RegisterPurposeResult {
  ensureProcessingPurposesSchema(db);

  const purpose = text(input?.purpose);
  if (!purpose) return { ok: false, reason: 'missing_purpose' };
  if (!PURPOSES.includes(purpose as Purpose)) return { ok: false, reason: 'invalid_purpose' };

  const jurisdiction = text(input?.jurisdiction);
  if (!jurisdiction) return { ok: false, reason: 'missing_jurisdiction' };

  const lawfulBasis = text(input?.lawful_basis);
  if (!LAWFUL_BASES.includes(lawfulBasis as LawfulBasis)) {
    return { ok: false, reason: 'invalid_lawful_basis' };
  }

  const retentionDays = input?.retention_days;
  if (
    typeof retentionDays !== 'number' ||
    !Number.isInteger(retentionDays) ||
    retentionDays <= 0 ||
    retentionDays > MAX_RETENTION_DAYS
  ) {
    return { ok: false, reason: 'invalid_retention_days' };
  }

  const evidenceRef = text(input?.evidence_ref);
  if (!evidenceRef) return { ok: false, reason: 'missing_evidence_ref' };

  const categories = Array.isArray(input?.data_categories)
    ? input.data_categories.filter((c): c is string => typeof c === 'string')
    : [];

  const row: PurposeRow = {
    id: text(input?.id) || randomUUID(),
    purpose: purpose as Purpose,
    jurisdiction,
    lawful_basis: lawfulBasis as LawfulBasis,
    data_categories: JSON.stringify(categories),
    retention_days: retentionDays,
    evidence_ref: evidenceRef,
    active: input?.active === false ? 0 : 1,
    created_at: text(input?.created_at) || new Date().toISOString(),
  };

  db.prepare(
    `INSERT INTO processing_purposes
       (id, purpose, jurisdiction, lawful_basis, data_categories, retention_days, evidence_ref, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.purpose,
    row.jurisdiction,
    row.lawful_basis,
    row.data_categories,
    row.retention_days,
    row.evidence_ref,
    row.active,
    row.created_at,
  );

  return { ok: true, id: row.id };
}

/** Latest ACTIVE registration for (purpose, jurisdiction), or null. */
export function getPurpose(
  db: Database.Database,
  purpose: string,
  jurisdiction: string,
): PurposeRow | null {
  ensureProcessingPurposesSchema(db);
  const row = db
    .prepare(
      `SELECT id, purpose, jurisdiction, lawful_basis, data_categories, retention_days,
              evidence_ref, active, created_at
       FROM processing_purposes
       WHERE purpose = ? AND jurisdiction = ? AND active = 1
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
    )
    .get(text(purpose), text(jurisdiction)) as PurposeRow | undefined;
  return row ?? null;
}

export type PurposeDecisionReason = 'invalid_purpose' | 'missing_jurisdiction' | 'no_active_purpose';

export type PurposeDecision =
  | { allowed: true; purpose: Purpose; jurisdiction: string; row: PurposeRow }
  | { allowed: false; reason: PurposeDecisionReason };

/** Named, non-throwing decision — the single source of truth for callers. */
export function checkPurposeAllowed(
  db: Database.Database,
  purpose: string,
  jurisdiction: string,
): PurposeDecision {
  const p = text(purpose);
  if (!PURPOSES.includes(p as Purpose)) return { allowed: false, reason: 'invalid_purpose' };
  const j = text(jurisdiction);
  if (!j) return { allowed: false, reason: 'missing_jurisdiction' };
  const row = getPurpose(db, p, j);
  if (!row) return { allowed: false, reason: 'no_active_purpose' };
  return { allowed: true, purpose: p as Purpose, jurisdiction: j, row };
}

/** True only when an ACTIVE registration exists for the purpose+jurisdiction. */
export function isPurposeAllowed(
  db: Database.Database,
  purpose: string,
  jurisdiction: string,
): boolean {
  return checkPurposeAllowed(db, purpose, jurisdiction).allowed;
}

/** The exact named error line appended to `errors` when a person write is gated. */
export function purposeBlockedErrorLine(purpose: string, jurisdiction: string, reason: string): string {
  return `purpose_gate_block: ${purpose} not active for jurisdiction ${JSON.stringify(jurisdiction)} (${reason}); person row skipped`;
}

/**
 * Enforcement helper used by contactEnrichment / contactHarvest immediately
 * before any person-field write. Never throws. Company-level fields are not
 * passed through this gate, so discovery/company research keeps working.
 */
export function checkPersonWriteAllowed(
  db: Database.Database,
  jurisdiction: string,
  purpose = 'enrichment',
): { allowed: boolean; errorLine?: string } {
  const decision = checkPurposeAllowed(db, purpose, jurisdiction);
  if (decision.allowed) return { allowed: true };
  const reason = 'reason' in decision ? decision.reason : 'no_active_purpose';
  return {
    allowed: false,
    errorLine: purposeBlockedErrorLine(purpose, jurisdiction, reason),
  };
}

/**
 * EXPLICIT, OPT-IN default seeding. See the module header.
 * Idempotent: an already-active purpose is left untouched.
 */
export function seedDefaultPurposes(
  db: Database.Database,
  jurisdiction: string = DEFAULT_JURISDICTION,
): { seeded: number; skipped: number } {
  ensureProcessingPurposesSchema(db);
  const j = text(jurisdiction) || DEFAULT_JURISDICTION;
  const defaults: Array<{
    purpose: Purpose;
    data_categories: string[];
    retention_days: number;
    evidence_ref: string;
  }> = [
    {
      purpose: 'discovery',
      data_categories: ['company', 'website', 'city', 'sector', 'cr'],
      retention_days: DEFAULT_ENRICHMENT_RETENTION_DAYS,
      evidence_ref: 'g2-default-posture:discovery-legitimate-interest',
    },
    {
      purpose: 'enrichment',
      data_categories: ['name', 'title', 'email', 'phone', 'linkedin'],
      retention_days: DEFAULT_ENRICHMENT_RETENTION_DAYS,
      evidence_ref: 'g2-default-posture:enrichment-legitimate-interest',
    },
  ];
  let seeded = 0;
  let skipped = 0;
  for (const spec of defaults) {
    if (isPurposeAllowed(db, spec.purpose, j)) {
      skipped += 1;
      continue;
    }
    const result = registerPurpose(db, {
      ...spec,
      jurisdiction: j,
      lawful_basis: 'legitimate_interest',
    });
    if (result.ok) seeded += 1;
    else skipped += 1;
  }
  return { seeded, skipped };
}

/** Resolve the active jurisdiction from an env-like object via the G7 registry. */
export function activeJurisdiction(env: JurisdictionEnv = {}): string {
  return resolveJurisdiction(env);
}

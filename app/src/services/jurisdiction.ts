/**
 * Jurisdiction boundary — G7 of the LeadJin gate lane spec.
 *
 * One explicit boundary, KSA-first and GCC-ready. This module is a *registry*,
 * not a compliance engine: it names the codes we recognise, records verified
 * metadata for the two regimes that have a shipped rule pack (SA / PDPL and
 * AE / UAE PDPL), and refuses every other code with a named reason. The rules
 * themselves are data in rulePacks.ts; this module only decides WHICH pack a
 * subject resolves to.
 *
 * Resolution for a real subject is per tenant and per prospect country:
 *   tenant override  >  prospect country  >  process default
 * The process default is used only when the call truly has no subject — no
 * tenant setting and no prospect country. A country with no pack never falls
 * back to SA; it throws UnsupportedJurisdictionError naming the country.
 *
 * Dependency discipline: this file imports the dependency-free rulePacks module
 * and nothing else from the app. pdplGate and purposeGate may import it
 * without creating an import cycle. It also never reads `process.env` at module
 * load, so it is safe in both server and bundle contexts; callers pass an
 * env-like object explicitly.
 */

import { assertRulePack, type RulePack } from './rulePacks.js';

export type JurisdictionCode = 'SA' | 'AE' | 'BH' | 'KW' | 'OM' | 'QA';

export interface JurisdictionMetadata {
  code: JurisdictionCode;
  name: string;
  regime: string;
  enabled: boolean;
  data_residency: string;
  notes: string;
}

export type JurisdictionReason =
  | 'unknown_jurisdiction'
  | 'jurisdiction_disabled'
  | 'invalid_jurisdiction_override';

export type JurisdictionEnv = Readonly<Record<string, string | undefined>>;

export const DEFAULT_JURISDICTION: JurisdictionCode = 'SA';
export const JURISDICTION_ENV_KEY = 'LEADJIN_JURISDICTION';

/** Named, fail-closed error. `code` is the stable reason callers must branch on. */
export class JurisdictionError extends Error {
  readonly code: JurisdictionReason;

  constructor(code: JurisdictionReason, message: string) {
    super(message);
    this.name = 'JurisdictionError';
    this.code = code;
  }
}

/**
 * The complete registry. SA and AE carry shipped rule packs and are enabled;
 * the other four GCC codes are recognised so they can be named in errors, but
 * their rules are NOT shipped, so they can never pass the support assertion.
 * Keeping `enabled` in step with RULE_PACKS is covered by a test that fails if
 * the two drift apart.
 */
export const JURISDICTIONS = {
  SA: {
    code: 'SA',
    name: 'Saudi Arabia',
    regime: 'PDPL',
    enabled: true,
    data_residency: 'SA',
    notes: 'KSA-first baseline; PDPL controls enforced',
  },
  AE: {
    code: 'AE',
    name: 'United Arab Emirates',
    regime: 'UAE PDPL',
    enabled: true,
    data_residency: 'AE',
    notes: 'UAE PDPL pack shipped; consent-only, no mail to discovered contacts',
  },
  BH: {
    code: 'BH',
    name: 'Bahrain',
    regime: 'unverified',
    enabled: false,
    data_residency: 'unknown',
    notes: 'rules not verified',
  },
  KW: {
    code: 'KW',
    name: 'Kuwait',
    regime: 'unverified',
    enabled: false,
    data_residency: 'unknown',
    notes: 'rules not verified',
  },
  OM: {
    code: 'OM',
    name: 'Oman',
    regime: 'unverified',
    enabled: false,
    data_residency: 'unknown',
    notes: 'rules not verified',
  },
  QA: {
    code: 'QA',
    name: 'Qatar',
    regime: 'unverified',
    enabled: false,
    data_residency: 'unknown',
    notes: 'rules not verified',
  },
} as const satisfies Record<JurisdictionCode, JurisdictionMetadata>;

export const JURISDICTION_CODES: readonly JurisdictionCode[] = Object.keys(
  JURISDICTIONS,
) as JurisdictionCode[];

export function isJurisdictionCode(value: unknown): value is JurisdictionCode {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(JURISDICTIONS, value)
  );
}

/** Direct metadata lookup for an already-validated code. */
export function getJurisdictionMetadata(code: JurisdictionCode): JurisdictionMetadata {
  return JURISDICTIONS[code];
}

/**
 * Resolve the active jurisdiction. Absent/empty override => SA. A non-empty
 * override is accepted only if it is exactly one of the six known codes;
 * anything else throws `invalid_jurisdiction_override` (never silently used).
 * Being a known code is not the same as being supported — callers that act on
 * the result must still call `assertJurisdictionSupported`.
 */
export function resolveJurisdiction(env: JurisdictionEnv = {}): JurisdictionCode {
  const raw = env[JURISDICTION_ENV_KEY];
  if (raw === undefined || raw === null) return DEFAULT_JURISDICTION;
  const value = String(raw).trim();
  if (value === '') return DEFAULT_JURISDICTION;
  if (!isJurisdictionCode(value)) {
    throw new JurisdictionError(
      'invalid_jurisdiction_override',
      `${JURISDICTION_ENV_KEY} must be one of ${JURISDICTION_CODES.join(', ')}; received ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * The boundary itself: throws a named reason for both unknown codes and known
 * but disabled jurisdictions. Returns metadata only for an enabled code.
 */
export function assertJurisdictionSupported(code: unknown): JurisdictionMetadata {
  if (!isJurisdictionCode(code)) {
    throw new JurisdictionError(
      'unknown_jurisdiction',
      `Unknown jurisdiction: ${JSON.stringify(code)}`,
    );
  }
  const metadata: JurisdictionMetadata = JURISDICTIONS[code];
  if (!metadata.enabled) {
    throw new JurisdictionError(
      'jurisdiction_disabled',
      `Jurisdiction ${code} is recognised but ${metadata.notes}`,
    );
  }
  return metadata;
}

/** Non-throwing form for callers that prefer an envelope over an exception. */
export type JurisdictionSupport =
  | { supported: true; code: JurisdictionCode; metadata: JurisdictionMetadata }
  | { supported: false; reason: Exclude<JurisdictionReason, 'invalid_jurisdiction_override'> };

export function checkJurisdictionSupported(code: unknown): JurisdictionSupport {
  try {
    const metadata = assertJurisdictionSupported(code);
    return { supported: true, code: metadata.code, metadata };
  } catch (error) {
    if (error instanceof JurisdictionError) {
      return { supported: false, reason: error.code as Exclude<JurisdictionReason, 'invalid_jurisdiction_override'> };
    }
    throw error;
  }
}

/**
 * Boot-time validation: resolve the override and assert it is actually
 * supported. Call this once at startup so a bad LEADJIN_JURISDICTION fails
 * loudly instead of failing at first send.
 */
export function bootJurisdiction(env: JurisdictionEnv = {}): JurisdictionMetadata {
  return assertJurisdictionSupported(resolveJurisdiction(env));
}

// ---------------------------------------------------------------------------
// Subject resolution: tenant override > prospect country > process default.
// ---------------------------------------------------------------------------

export type JurisdictionSource = 'tenant_override' | 'prospect_country' | 'process_default';

export interface SubjectJurisdictionInput {
  /** The tenant's own jurisdiction setting, when it has one. */
  tenantJurisdiction?: string | null;
  /** The prospect's country, when the subject is a known country. */
  prospectCountry?: string | null;
  /** Process env, used only when neither subject value is present. */
  env?: JurisdictionEnv;
}

export interface ResolvedSubjectJurisdiction {
  code: JurisdictionCode;
  source: JurisdictionSource;
  pack: RulePack;
}

const nonEmpty = (value: string | null | undefined): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
};

/**
 * Resolve the jurisdiction for one subject (a tenant plus the prospect being
 * worked). The tenant override wins when set; otherwise the prospect country;
 * otherwise the process default. Every candidate must have a shipped pack —
 * an unknown or unsupported country throws UnsupportedJurisdictionError with
 * its name, and never silently becomes SA.
 */
export function resolveSubjectJurisdiction(
  input: SubjectJurisdictionInput = {},
): ResolvedSubjectJurisdiction {
  const tenant = nonEmpty(input.tenantJurisdiction);
  if (tenant) {
    const pack = assertRulePack(tenant);
    return { code: pack.country as JurisdictionCode, source: 'tenant_override', pack };
  }
  const prospect = nonEmpty(input.prospectCountry);
  if (prospect) {
    const pack = assertRulePack(prospect);
    return { code: pack.country as JurisdictionCode, source: 'prospect_country', pack };
  }
  const code = resolveJurisdiction(input.env);
  const pack = assertRulePack(code);
  return { code, source: 'process_default', pack };
}

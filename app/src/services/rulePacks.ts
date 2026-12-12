/**
 * rulePacks.ts — per-country PDPL rule packs as DATA, not branches (LJ-050).
 *
 * A pack is one record per country: retention days, the lawful bases the
 * country permits, the send restrictions that apply to every channel, and the
 * keys of the consent wording the country's notice must use. The gate
 * (pdplGate.ts) reads a pack and applies it; no country name appears in a
 * branch. Adding a country is adding one entry to RULE_PACKS plus, if the
 * country is not already a known jurisdiction code, one metadata row in the
 * jurisdiction registry.
 *
 * Fail closed: `getRulePack` returns undefined for anything not shipped, and
 * `assertRulePack` throws an error whose message names the country. There is
 * no default pack and no "treat unknown as SA" path.
 *
 * This module has no imports, so it is safe in server and bundle contexts and
 * cannot form a cycle with jurisdiction.ts.
 */

export type Basis = 'given' | 'found';

export interface SendRestrictions {
  /** Channels the pack permits for outbound contact. */
  channels: readonly string[];
  /** The country requires an Arabic notice on every consent record. */
  requiresArabicNotice: boolean;
  /** A `found` (no-consent) contact may not be mailed at all. */
  forbidFoundEmail: boolean;
}

export interface ConsentWordingKeys {
  consent: string;
  notice: string;
  withdrawal: string;
}

export interface RulePack {
  /** ISO country code, upper case. */
  country: string;
  countryName: string;
  regime: string;
  /** Pack version, bumped whenever a value changes so audits can cite it. */
  version: string;
  /** Days a recorded basis may be used before the retention run deletes it. */
  retentionDays: number;
  /** Lawful bases this country permits for the listed purposes. */
  allowedBases: readonly Basis[];
  sendRestrictions: SendRestrictions;
  consentWordingKeys: ConsentWordingKeys;
}

/**
 * The shipped packs. SA is the KSA-first baseline and keeps the behaviour the
 * gate had before per-country rules: both bases, every channel, Arabic notice
 * required, discovered contacts may be mailed. AE is stricter: consent-only,
 * no mail to a discovered contact, no Arabic notice requirement, 180-day
 * retention.
 */
export const RULE_PACKS: Readonly<Record<string, RulePack>> = {
  SA: {
    country: 'SA',
    countryName: 'Saudi Arabia',
    regime: 'PDPL',
    version: 'sa-1',
    retentionDays: 365,
    allowedBases: ['given', 'found'],
    sendRestrictions: {
      channels: ['email', 'reach', 'reach-email'],
      requiresArabicNotice: true,
      forbidFoundEmail: false,
    },
    consentWordingKeys: {
      consent: 'pdpl.consent',
      notice: 'pdpl.notice.arabic',
      withdrawal: 'pdpl.withdrawal',
    },
  },
  AE: {
    country: 'AE',
    countryName: 'United Arab Emirates',
    regime: 'UAE PDPL',
    version: 'ae-1',
    retentionDays: 180,
    allowedBases: ['given'],
    sendRestrictions: {
      channels: ['reach', 'reach-email'],
      requiresArabicNotice: false,
      forbidFoundEmail: true,
    },
    consentWordingKeys: {
      consent: 'ae.consent',
      notice: 'ae.notice',
      withdrawal: 'ae.withdrawal',
    },
  },
};

const CODE_RE = /^[A-Z]{2}$/;

/** Normalise a caller-supplied code: trim, upper-case, reject junk. */
export function normalizeCountryCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return CODE_RE.test(code) ? code : null;
}

/**
 * The pack for a country, or undefined when the country is not shipped.
 * Never returns a default and never falls back to another country.
 */
export function getRulePack(country: unknown): RulePack | undefined {
  const code = normalizeCountryCode(country);
  if (code === null) return undefined;
  return RULE_PACKS[code];
}

/** Named, fail-closed error. `code` is the stable reason; the message names the country. */
export class UnsupportedJurisdictionError extends Error {
  readonly code = 'unsupported_jurisdiction' as const;
  readonly country: string;

  constructor(country: string) {
    super(`No rule pack for jurisdiction ${JSON.stringify(country)}; refusing to process or send`);
    this.name = 'UnsupportedJurisdictionError';
    this.country = country;
  }
}

/**
 * The pack for a country, or a typed refusal that names it. Callers must stop
 * on the throw: there is no fallback to another pack.
 */
export function assertRulePack(country: unknown): RulePack {
  const code = normalizeCountryCode(country);
  const pack = code === null ? undefined : RULE_PACKS[code];
  if (!pack) {
    throw new UnsupportedJurisdictionError(
      code ?? (typeof country === 'string' && country.trim() !== '' ? country.trim() : 'unknown'),
    );
  }
  return pack;
}

/** Countries with a shipped pack, for operators and diagnostics. */
export const PACKED_COUNTRIES: readonly string[] = Object.keys(RULE_PACKS).sort();

/**
 * True when a pack exists. Used by callers that must distinguish "unsupported"
 * from "no subject" before they decide whether to fall back to the process
 * default — a country is never a fallback.
 */
export function hasRulePack(country: unknown): boolean {
  return getRulePack(country) !== undefined;
}
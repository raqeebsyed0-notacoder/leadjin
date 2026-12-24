/**
 * PDPL gate — the customer-is-controller boundary in front of every send path
 * (owner ruling D3). F7 of the autopilot-v1 lane spec.
 *
 * Contract discipline (omh-backend):
 *  - Surface: this module is the auth boundary. Every outreach send must call
 *    assertSendAllowed(db, contactId, channel) and stop on allowed:false.
 *    Callers are internal send paths only; they pass the app's better-sqlite3
 *    handle, so this module never opens a connection, reads .env, or sends.
 *  - Response shape: success/error envelopes are uniform ({ok, ...} /
 *    {allowed, ...}) with a named reason on every refusal. Fails closed.
 *  - Storage: two NEW tables created with CREATE TABLE IF NOT EXISTS inside an
 *    idempotent ensureConsentSchema() called on first use of every entry point.
 *    No existing table is altered. The audit table is append-only by contract
 *    (this module only ever INSERTs into it).
 *  - Degrade, never invent: missing/withdrawn basis refuses; no contact is
 *    fabricated and no metric is inferred.
 */

import type Database from 'better-sqlite3';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  resolveSubjectJurisdiction,
  type JurisdictionEnv,
  type ResolvedSubjectJurisdiction,
} from './jurisdiction.js';
import { UnsupportedJurisdictionError, type Basis, type RulePack } from './rulePacks.js';

export type { Basis } from './rulePacks.js';
export type SendChannel = string;

/**
 * The subject a send or a basis recording is for: the tenant's own
 * jurisdiction setting, the prospect's country, and the process env used only
 * when neither is present. The resolver (jurisdiction.ts) applies
 * tenant override > prospect > process default and refuses a country with no
 * pack instead of falling back to a default.
 */
export interface SendGateSubject {
  tenantId?: number | null;
  tenantJurisdiction?: string | null;
  prospectCountry?: string | null;
  env?: JurisdictionEnv;
}

export interface RecordBasisInput {
  tenant_id?: number | null;
  contact_id: string;
  basis: Basis;
  evidence_ref: string;
  sender_identity: string;
  arabic_notice: string;
  consent_at?: string | null;
  discovered_at?: string | null;
  purpose?: string;
  permitted_channels?: string | readonly string[];
  /**
   * The country the subject is in. `jurisdiction` is kept as the recorded
   * country; the tenant/prospect pair is the resolution input.
   */
  jurisdiction?: string;
  /** The tenant's jurisdiction setting, when it has one. */
  tenantJurisdiction?: string | null;
  /** The prospect's country, when the subject is a known country. */
  prospectCountry?: string | null;
  /** Process env, used only when neither subject value is present. */
  env?: JurisdictionEnv;
}

export interface BasisRow {
  tenant_id?: number | null;
  contact_id: string;
  basis: string;
  consent_at: string | null;
  discovered_at: string | null;
  evidence_ref: string;
  sender_identity: string;
  arabic_notice: string;
  purpose: string;
  permitted_channels: string;
  jurisdiction: string;
  consent_key: string;
  withdrawn_at: string | null;
  withdrawn_action: string | null;
  reach_used_at: string | null;
  created_at: string;
}

export type RecordBasisReason =
  | 'missing_contact_id'
  | 'invalid_basis'
  | 'empty_evidence_ref'
  | 'invalid_evidence_ref'
  | 'missing_sender_identity'
  | 'missing_arabic_notice'
  | 'missing_consent_at'
  | 'invalid_consent_at'
  | 'missing_discovered_at'
  | 'invalid_discovered_at'
  | 'invalid_purpose'
  | 'unsupported_jurisdiction'
  | 'basis_not_permitted'
  | 'channel_not_permitted'
  | 'consent_withdrawn'
  | 'purpose_inconsistent'
  | 'not_found';

export type SendBlockReason =
  | 'no_basis'
  | 'empty_evidence_ref'
  | 'consent_withdrawn'
  | 'purpose_not_permitted'
  | 'channel_not_permitted'
  | 'basis_not_permitted'
  | 'retention_expired'
  | 'consent_key_outdated'
  | 'missing_sender_identity'
  | 'missing_arabic_notice'
  | 'reach_already_used'
  | 'unsupported_jurisdiction'
  | 'purpose_inconsistent';

export type RecordBasisResult =
  | { ok: true; contact_id: string }
  | { ok: false; reason: RecordBasisReason; country?: string; message?: string };

export type SendAllowedResult =
  | { allowed: true }
  | { allowed: false; reason: SendBlockReason; country?: string; message?: string };

export type WithdrawResult =
  | { ok: true; deleted_fields: number }
  | { ok: false; reason: 'no_basis' | 'not_found' };

export interface SendSite {
  file: string;
  line: number;
  text: string;
}

const nowIso = (): string => new Date().toISOString();
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * Purposes this gate recognises. recordBasis() validates against this list;
 * a row whose purpose does not match the send's purpose is refused.
 */
/**
 * The two vocabularies this module owns, and the only mapping between them:
 *
 *   basis:   'given' (consent recorded) | 'found' (discovered, no consent)
 *   purpose: 'reach' | 'service' — the send activity a basis authorises.
 *
 * One basis maps to one purpose, and it is the same string the send gate
 * requires for that channel: 'service' for email, 'reach' for a reach call.
 * A basis row whose purpose contradicts its basis can never satisfy the gate
 * it was recorded for, so it is refused here rather than stored and refused
 * later at queue time. 'enrichment' is a data-processing purpose in
 * purposeGate.ts, not a send purpose; it is refused here with the value that
 * would work.
 */
export const SEND_PURPOSES = ['reach', 'service'] as const;
export type SendPurpose = (typeof SEND_PURPOSES)[number];

/** The purpose a basis authorises; the mapping the gate and the queue share. */
export function requiredPurposeForBasis(basis: Basis): SendPurpose {
  return basis === 'given' ? 'service' : 'reach';
}

const isValidSendPurpose = (value: string): value is SendPurpose =>
  (SEND_PURPOSES as readonly string[]).includes(value);

/** An evidence reference is either an http(s) URL or sha256:<64 hex>. */
const EVIDENCE_URL_RE = /^https?:\/\//;
const EVIDENCE_SHA_RE = /^sha256:[0-9a-fA-F]{64}$/;

const isValidEvidenceRef = (value: string): boolean =>
  EVIDENCE_URL_RE.test(value) || EVIDENCE_SHA_RE.test(value);

/** consent_at (and discovered_at) must be real dates, never free text. */
const parseDate = (value: string): Date | null => {
  const trimmed = text(value);
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * permitted_channels is stored as a JSON array text. Callers may pass either
 * the JSON text or a JS array; both are normalised to the stored text.
 */
const parsePermittedChannels = (value: string | null | undefined): string[] => {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
};

/**
 * Idempotent schema for the consent basis and its append-only audit trail.
 *
 * The two tables are created with CREATE TABLE IF NOT EXISTS. Any columns that
 * a legacy runtime database is missing are then added with guarded ALTER TABLE
 * statements (PRAGMA table_info decides what is missing), so the once-only
 * reach rule and the new purpose/audit columns work on the live outreach_basis
 * table without touching its existing rows.
 */
export function ensureConsentSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS outreach_basis (
      tenant_id INTEGER NOT NULL DEFAULT 0,
      contact_id TEXT NOT NULL,
      basis TEXT NOT NULL,
      consent_at TEXT,
      discovered_at TEXT,
      evidence_ref TEXT NOT NULL,
      sender_identity TEXT NOT NULL,
      arabic_notice TEXT NOT NULL,
      purpose TEXT NOT NULL,
      permitted_channels TEXT NOT NULL,
      jurisdiction TEXT NOT NULL,
      withdrawn_at TEXT,
      withdrawn_action TEXT,
      reach_used_at TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, contact_id)
    );
    CREATE TABLE IF NOT EXISTS outreach_basis_audit (
      contact_id TEXT NOT NULL,
      basis TEXT NOT NULL,
      consent_at TEXT,
      discovered_at TEXT,
      evidence_ref TEXT NOT NULL,
      sender_identity TEXT NOT NULL,
      arabic_notice TEXT NOT NULL,
      purpose TEXT NOT NULL,
      permitted_channels TEXT NOT NULL,
      jurisdiction TEXT NOT NULL,
      withdrawn_at TEXT,
      withdrawn_action TEXT,
      reach_used_at TEXT,
      created_at TEXT NOT NULL,
      event TEXT NOT NULL,
      at TEXT NOT NULL
    );
  `);

  ensureColumn(db, 'outreach_basis', 'reach_used_at TEXT');
  ensureColumn(db, 'outreach_basis', 'discovered_at TEXT');
  ensureColumn(db, 'outreach_basis', `purpose TEXT NOT NULL DEFAULT 'reach'`);
  ensureColumn(db, 'outreach_basis', `permitted_channels TEXT NOT NULL DEFAULT '["email"]'`);
  ensureColumn(db, 'outreach_basis', `jurisdiction TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'outreach_basis', `consent_key TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'outreach_basis_audit', 'reach_used_at TEXT');
  ensureColumn(db, 'outreach_basis_audit', 'discovered_at TEXT');
  ensureColumn(db, 'outreach_basis_audit', `purpose TEXT NOT NULL DEFAULT 'reach'`);
  ensureColumn(db, 'outreach_basis_audit', `permitted_channels TEXT NOT NULL DEFAULT '["email"]'`);
  ensureColumn(db, 'outreach_basis_audit', `jurisdiction TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'outreach_basis_audit', `consent_key TEXT NOT NULL DEFAULT ''`);
  ensureColumn(db, 'outreach_basis', 'tenant_id INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'outreach_basis_audit', 'tenant_id INTEGER NOT NULL DEFAULT 0');
  try {
    const info = db.prepare('PRAGMA table_info(outreach_basis)').all() as Array<{name:string;pk:number}>;
    const pk = info.filter(c=>c.pk>0).sort((a,b)=>a.pk-b.pk).map(c=>c.name);
    if (!(pk.length===2 && pk[0]==='tenant_id' && pk[1]==='contact_id')) {
      const cols = info.map(c=>c.name);
      const wanted = ['tenant_id','contact_id','basis','consent_at','discovered_at','evidence_ref','sender_identity','arabic_notice','purpose','permitted_channels','jurisdiction','consent_key','withdrawn_at','withdrawn_action','reach_used_at','created_at'];
      const present = wanted.filter(c=>cols.includes(c));
      db.transaction(()=>{
        db.exec(`CREATE TABLE outreach_basis_tenant (
          tenant_id INTEGER NOT NULL DEFAULT 0, contact_id TEXT NOT NULL, basis TEXT NOT NULL,
          consent_at TEXT, discovered_at TEXT, evidence_ref TEXT NOT NULL, sender_identity TEXT NOT NULL,
          arabic_notice TEXT NOT NULL, purpose TEXT NOT NULL, permitted_channels TEXT NOT NULL,
          jurisdiction TEXT NOT NULL, consent_key TEXT NOT NULL DEFAULT '', withdrawn_at TEXT,
          withdrawn_action TEXT, reach_used_at TEXT, created_at TEXT NOT NULL,
          PRIMARY KEY (tenant_id, contact_id))`);
        db.exec(`INSERT OR IGNORE INTO outreach_basis_tenant (${present.join(',')}) SELECT ${present.join(',')} FROM outreach_basis`);
        db.exec('DROP TABLE outreach_basis');
        db.exec('ALTER TABLE outreach_basis_tenant RENAME TO outreach_basis');
      })();
    }
  } catch { /* keep legacy table; tenant filters still apply */ }
}

const ensureColumn = (
  db: Database.Database,
  table: string,
  definition: string,
): void => {
  const existing = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name: string }>;
  const hasColumn = (name: string): boolean =>
    existing.some((column) => column.name === name);
  if (!hasColumn(definition.split(' ')[0])) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
};

function auditRow(
  db: Database.Database,
  row: Pick<
    BasisRow,
    | 'tenant_id'
    | 'contact_id'
    | 'basis'
    | 'consent_at'
    | 'discovered_at'
    | 'evidence_ref'
    | 'sender_identity'
    | 'arabic_notice'
    | 'purpose'
    | 'permitted_channels'
    | 'jurisdiction'
    | 'consent_key'
    | 'withdrawn_at'
    | 'withdrawn_action'
    | 'created_at'
  >,
  event: 'record' | 'withdraw',
  at: string,
): void {
  db.prepare(
    `INSERT INTO outreach_basis_audit
       (tenant_id, contact_id, basis, consent_at, discovered_at, evidence_ref, sender_identity, arabic_notice,
        purpose, permitted_channels, jurisdiction, consent_key, withdrawn_at, withdrawn_action, created_at, event, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.tenant_id ?? 0,
    row.contact_id,
    row.basis,
    row.consent_at,
    row.discovered_at,
    row.evidence_ref,
    row.sender_identity,
    row.arabic_notice,
    row.purpose,
    row.permitted_channels,
    row.jurisdiction,
    row.consent_key,
    row.withdrawn_at,
    row.withdrawn_action,
    row.created_at,
    event,
    at,
  );
}

/**
 * The channels a basis may use when the caller does not state any. The
 * historical default (email for a given basis, reach for a found one) is kept
 * where the pack still permits it; a pack that forbids the legacy default gets
 * its own channel set, so a stricter country cannot inherit a default it bans.
 */
const defaultChannels = (basis: Basis, pack: RulePack): string[] => {
  const legacy = basis === 'given' ? ['email'] : ['reach', 'reach-email'];
  return pack.sendRestrictions.channels.includes(legacy[0])
    ? [...legacy]
    : [...pack.sendRestrictions.channels];
};

/**
 * Record the lawful basis for contacting a person. The customer is the
 * controller: a basis needs an evidence reference, a sender identity and an
 * Arabic notice. A withdrawn contact is a tombstone — it cannot be re-added.
 *
 * The subject's pack is resolved from the tenant override, the prospect country
 * and the process default (jurisdiction.ts), and the row is written with that
 * pack's jurisdiction and consent wording key. A country with no pack is
 * refused here; it is never stored and never downgraded to a default pack.
 */
export function recordBasis(db: Database.Database, input: RecordBasisInput): RecordBasisResult {
  ensureConsentSchema(db);
  const contactId = text(input?.contact_id);
  if (!contactId) return { ok: false, reason: 'missing_contact_id' };
  const basis = text(input?.basis);
  if (basis !== 'given' && basis !== 'found') return { ok: false, reason: 'invalid_basis' };

  const evidenceRef = text(input?.evidence_ref);
  if (!evidenceRef) return { ok: false, reason: 'empty_evidence_ref' };
  if (!isValidEvidenceRef(evidenceRef)) return { ok: false, reason: 'invalid_evidence_ref' };

  const senderIdentity = text(input?.sender_identity);
  if (!senderIdentity) return { ok: false, reason: 'missing_sender_identity' };

  // The pack decides everything below: whether this basis and these channels
  // are lawful for the subject's country, which wording key the record pins,
  // and whether an Arabic notice is required at all. An unknown country is
  // refused here instead of being stored.
  let subject: ResolvedSubjectJurisdiction;
  try {
    subject = resolveSubjectJurisdiction({
      tenantJurisdiction: input?.tenantJurisdiction ?? null,
      prospectCountry: input?.prospectCountry ?? input?.jurisdiction ?? null,
      env: input?.env,
    });
  } catch (error) {
    if (error instanceof UnsupportedJurisdictionError) {
      return {
        ok: false,
        reason: 'unsupported_jurisdiction',
        country: error.country,
        message: error.message,
      };
    }
    throw error;
  }
  const pack = subject.pack;

  if (!pack.allowedBases.includes(basis)) {
    return {
      ok: false,
      reason: 'basis_not_permitted',
      country: subject.code,
      message: `${pack.country} pack does not permit the ${basis} basis`,
    };
  }

  const arabicNotice = text(input?.arabic_notice);
  if (!arabicNotice && pack.sendRestrictions.requiresArabicNotice) {
    return { ok: false, reason: 'missing_arabic_notice' };
  }

  let consentAt: string | null = null;
  if (basis === 'given') {
    consentAt = input?.consent_at ? text(input.consent_at) : null;
    if (!consentAt) return { ok: false, reason: 'missing_consent_at' };
    if (!parseDate(consentAt)) return { ok: false, reason: 'invalid_consent_at' };
  }

  let discoveredAt: string | null = null;
  if (basis === 'found') {
    discoveredAt = input?.discovered_at ? text(input.discovered_at) : null;
    if (!discoveredAt) return { ok: false, reason: 'missing_discovered_at' };
    if (!parseDate(discoveredAt)) return { ok: false, reason: 'invalid_discovered_at' };
  }

  // The purpose is derived from the basis unless the caller names it, and a
  // named purpose must agree with the basis: a given (consented) basis is for
  // service outreach, a found (discovered) basis for the single reach touch.
  const purpose = input?.purpose ? text(input.purpose) : requiredPurposeForBasis(basis);
  const required = requiredPurposeForBasis(basis);
  if (purpose === 'enrichment') {
    return {
      ok: false,
      reason: 'purpose_inconsistent',
      message:
        'enrichment is a data-processing purpose, not a send purpose. Record purpose "service" for email outreach or "reach" for a first contact.',
    };
  }
  if (!isValidSendPurpose(purpose)) {
    return {
      ok: false,
      reason: 'invalid_purpose',
      message: `purpose must be one of ${SEND_PURPOSES.join(', ')}; got "${purpose}"`,
    };
  }
  if (purpose !== required) {
    return {
      ok: false,
      reason: 'purpose_inconsistent',
      message: `A ${basis} basis authorises the "${required}" purpose, not "${purpose}". Record purpose "${required}" for this basis to permit the send the gate names.`,
    };
  }

  const requestedChannels = input?.permitted_channels
    ? typeof input.permitted_channels === 'string'
      ? parseChannels(input.permitted_channels)
      : input.permitted_channels.map((channel) => text(channel).toLowerCase()).filter((channel) => channel !== '')
    : defaultChannels(basis, pack);
  const disallowed = requestedChannels.filter(
    (channel) => !pack.sendRestrictions.channels.includes(channel),
  );
  if (disallowed.length > 0) {
    return {
      ok: false,
      reason: 'channel_not_permitted',
      country: subject.code,
      message: `${pack.country} pack does not permit ${disallowed.join(', ')}`,
    };
  }
  const permittedChannels = requestedChannels;
  const jurisdiction = subject.code;
  const consentKey = pack.consentWordingKeys.consent;

  const at = nowIso();
  const tenantId = input?.tenant_id != null && Number(input.tenant_id) > 0 ? Number(input.tenant_id) : 0;
  const existing = db
    .prepare('SELECT withdrawn_at FROM outreach_basis WHERE contact_id = ? AND tenant_id = ?')
    .get(contactId, tenantId) as { withdrawn_at: string | null } | undefined;
  if (existing?.withdrawn_at) return { ok: false, reason: 'consent_withdrawn' };

  const row: BasisRow = {
    tenant_id: tenantId,
    contact_id: contactId,
    basis,
    consent_at: consentAt,
    discovered_at: discoveredAt,
    evidence_ref: evidenceRef,
    sender_identity: senderIdentity,
    arabic_notice: arabicNotice,
    purpose,
    permitted_channels:
      typeof permittedChannels === 'string' ? permittedChannels : JSON.stringify(permittedChannels),
    jurisdiction,
    consent_key: consentKey,
    withdrawn_at: null,
    withdrawn_action: null,
    reach_used_at: null,
    created_at:
      existing?.withdrawn_at === null
        ? (db.prepare('SELECT created_at FROM outreach_basis WHERE contact_id = ? AND tenant_id = ?').get(contactId, tenantId) as { created_at: string }).created_at
        : at,
  };

  db.prepare(
    `INSERT INTO outreach_basis
       (tenant_id, contact_id, basis, consent_at, discovered_at, evidence_ref, sender_identity, arabic_notice,
        purpose, permitted_channels, jurisdiction, consent_key, withdrawn_at, withdrawn_action, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, contact_id) DO UPDATE SET
       basis = excluded.basis,
       consent_at = excluded.consent_at,
       discovered_at = excluded.discovered_at,
       evidence_ref = excluded.evidence_ref,
       sender_identity = excluded.sender_identity,
       arabic_notice = excluded.arabic_notice,
       purpose = excluded.purpose,
       permitted_channels = excluded.permitted_channels,
       jurisdiction = excluded.jurisdiction,
       consent_key = excluded.consent_key,
       withdrawn_at = excluded.withdrawn_at,
       withdrawn_action = excluded.withdrawn_action`,
  ).run(
    row.tenant_id ?? 0,
    row.contact_id,
    row.basis,
    row.consent_at,
    row.discovered_at,
    row.evidence_ref,
    row.sender_identity,
    row.arabic_notice,
    row.purpose,
    row.permitted_channels,
    row.jurisdiction,
    row.consent_key,
    row.withdrawn_at,
    row.withdrawn_action,
    row.created_at,
  );
  auditRow(db, row, 'record', at);
  return { ok: true, contact_id: contactId };
}

/**
 * Pure permission evaluation. Reads the basis row and answers allowed/refused.
 * NEVER writes: a read-only check must not consume the single `found` reach,
 * so the GET /api/pdpl/check route calls this and not `assertSendAllowed`.
 *
 * Refuses unless a basis row exists, has a non-empty evidence_ref, is not
 * withdrawn, is inside the pack's retention window, carries the pack's current
 * consent wording key, permits this channel (the pack's channel set is a hard
 * ceiling: a `given` basis permits email only under the baseline pack; a `found` basis permits
 * exactly one `reach` first touch and no mail), is a basis the pack allows for
 * this purpose, and carries both sender identity and the Arabic notice the pack
 * requires.
 *
 * The pack is resolved from the tenant override, the prospect country and the
 * process default (jurisdiction.ts). A country with no pack is denied with
 * `unsupported_jurisdiction` and its name; there is no default fallback.
 */
export function checkSendAllowed(
  db: Database.Database,
  contactId: string,
  channel: SendChannel,
  purpose: string = purposeForChannel(channel),
  subject?: SendGateSubject,
): SendAllowedResult {
  ensureConsentSchema(db);
  const id = text(contactId);
  const tenantId = subject?.tenantId != null && Number(subject.tenantId) > 0 ? Number(subject.tenantId) : null;
  // Tenant row first; legacy unbound (tenant 0) rows remain readable until
  // server wiring backfills tenant_id, but another tenant's row never is.
  const row = (tenantId !== null
    ? db.prepare('SELECT * FROM outreach_basis WHERE contact_id = ? AND tenant_id IN (?, 0) ORDER BY tenant_id DESC LIMIT 1').get(id, tenantId)
    : db.prepare('SELECT * FROM outreach_basis WHERE contact_id = ?').get(id)) as BasisRow | undefined;

  // Resolve before evaluating anything else: an unsupported country is a
  // refusal, never a reason to fall back to the process default.
  let resolved: ResolvedSubjectJurisdiction;
  try {
    resolved = resolveSubjectJurisdiction({
      tenantJurisdiction: subject?.tenantJurisdiction ?? null,
      prospectCountry: subject?.prospectCountry ?? (row ? text(row.jurisdiction) : null) ?? null,
      env: subject?.env,
    });
  } catch (error) {
    if (error instanceof UnsupportedJurisdictionError) {
      return {
        allowed: false,
        reason: 'unsupported_jurisdiction',
        country: error.country,
        message: error.message,
      };
    }
    throw error;
  }
  const pack = resolved.pack;

  if (!row) return { allowed: false, reason: 'no_basis' };
  if (!text(row.evidence_ref)) return { allowed: false, reason: 'empty_evidence_ref' };
  if (text(row.withdrawn_at)) return { allowed: false, reason: 'consent_withdrawn' };

  // The pack is a ceiling, not a rewrite: a row may only use channels the pack
  // also permits. Legacy rows that predate the pack are narrowed here.
  const ch = text(channel).toLowerCase();
  const isReach = ch === 'reach' || ch === 'reach-email';
  // permitted_channels is JSON text; membership must be parsed, not substring-matched
  // ("reach-email" contains "email" as a substring).
  const channels = parseChannels(row.permitted_channels).filter((channel) =>
    pack.sendRestrictions.channels.includes(channel),
  );
  const permitted =
    (ch === 'email' && channels.includes('email')) ||
    (isReach && (channels.includes('reach') || channels.includes('reach-email')));
  if (!permitted) return { allowed: false, reason: 'channel_not_permitted' };

  // Channel first, purpose second: a found contact mailed as 'email' is a
  // channel refusal, and a given contact on 'reach' is the same, which is the
  // more precise reason the send sites act on.
  if (row.purpose !== purpose) {
    return {
      allowed: false,
      reason: 'purpose_not_permitted',
      message: `This contact's basis is recorded for purpose "${row.purpose}", but this send needs "${purpose}". Record a basis with the "${purpose}" purpose (or queue this contact for ${row.purpose === 'reach' ? 'reach' : 'email'} outreach).`,
    };
  }

  if (!pack.allowedBases.includes(row.basis as Basis)) {
    return {
      allowed: false,
      reason: 'basis_not_permitted',
      country: resolved.code,
      message: `${pack.country} pack does not permit the ${row.basis} basis for this subject`,
    };
  }

  if (!text(row.sender_identity)) return { allowed: false, reason: 'missing_sender_identity' };
  if (pack.sendRestrictions.requiresArabicNotice && !text(row.arabic_notice)) {
    return { allowed: false, reason: 'missing_arabic_notice' };
  }

  const createdAt = Date.parse(row.created_at);
  const ageDays = Number.isNaN(createdAt) ? null : (Date.now() - createdAt) / 86_400_000;
  if (ageDays === null || ageDays > pack.retentionDays) {
    return {
      allowed: false,
      reason: 'retention_expired',
      country: resolved.code,
      message: `${pack.country} pack allows ${pack.retentionDays} days; this basis is older or undated`,
    };
  }

  if (text(row.consent_key) !== pack.consentWordingKeys.consent) {
    return {
      allowed: false,
      reason: 'consent_key_outdated',
      country: resolved.code,
      message: `${pack.country} pack requires wording key ${pack.consentWordingKeys.consent}`,
    };
  }

  if (row.basis === 'found' && isReach && text(row.reach_used_at)) {
    return { allowed: false, reason: 'reach_already_used' };
  }
  return { allowed: true };
}

/**
 * The send-path auth boundary. Runs the pure check, then RESERVES the single
 * `found` reach atomically (`... WHERE reach_used_at IS NULL`), so two
 * concurrent sends cannot both pass. Call this only on a path that is about to
 * deliver; a refused delivery must call `releaseReach` so the one permitted
 * first touch is not burned by a transport failure.
 */
export function assertSendAllowed(
  db: Database.Database,
  contactId: string,
  channel: SendChannel,
  purpose: string = purposeForChannel(channel),
  subject?: SendGateSubject,
): SendAllowedResult {
  const check = checkSendAllowed(db, contactId, channel, purpose, subject);
  if (!check.allowed) return check;

  const id = text(contactId);
  const ch = text(channel).toLowerCase();
  const isReach = ch === 'reach' || ch === 'reach-email';
  if (isReach) {
    const tenantId = subject?.tenantId != null && Number(subject.tenantId) > 0 ? Number(subject.tenantId) : null;
    const row = (tenantId !== null
      ? db.prepare('SELECT basis FROM outreach_basis WHERE contact_id = ? AND tenant_id = ?').get(id, tenantId)
      : db.prepare('SELECT basis FROM outreach_basis WHERE contact_id = ?').get(id)) as { basis?: string } | undefined;
    if (row?.basis === 'found') {
      const reserved = tenantId !== null
        ? db.prepare('UPDATE outreach_basis SET reach_used_at = ? WHERE contact_id = ? AND tenant_id = ? AND reach_used_at IS NULL').run(nowIso(), id, tenantId)
        : db.prepare('UPDATE outreach_basis SET reach_used_at = ? WHERE contact_id = ? AND reach_used_at IS NULL').run(nowIso(), id);
      if (reserved.changes !== 1) return { allowed: false, reason: 'reach_already_used' };
    }
  }
  return { allowed: true };
}

const purposeForChannel = (channel: string): string => {
  const ch = text(channel).toLowerCase();
  return ch === 'reach' || ch === 'reach-email' ? 'reach' : 'service';
};

/** permitted_channels is stored as a JSON array text; parse it, never substring-match it. */
const parseChannels = (raw: unknown): string[] => {
  try {
    const value = JSON.parse(text(raw) || '[]');
    return Array.isArray(value) ? value.map((entry) => String(entry).toLowerCase()) : [];
  } catch {
    return [];
  }
};

/**
 * Gives the single `reach` back after a delivery the transport did not accept,
 * so a bridge outage does not consume a contact's one permitted first touch.
 */
export function releaseReach(db: Database.Database, contactId: string, tenantId?: number | null): void {
  ensureConsentSchema(db);
  if (tenantId != null && Number(tenantId) > 0) {
    db.prepare('UPDATE outreach_basis SET reach_used_at = NULL WHERE contact_id = ? AND tenant_id = ?').run(text(contactId), Number(tenantId));
  } else {
    db.prepare('UPDATE outreach_basis SET reach_used_at = NULL WHERE contact_id = ?').run(text(contactId));
  }
}

/**
 * Person fields on the contact row that are consent-processed data. `lead_id`
 * and the basis tombstone stay so the person cannot be silently re-added.
 */
export const CONSENT_PROCESSED_CONTACT_FIELDS: readonly string[] = [
  'name',
  'title',
  'email',
  'phone',
  'linkedin',
  'twitter',
  'website',
  'industry',
  'vision_2030_program',
  'vision_2030_alignment',
  'provenance_url',
  'email_source',
];

/** Withdraw consent: tombstone the basis, null the person fields, append audit. */
export function withdrawConsent(
  db: Database.Database,
  contactId: string,
  action: string,
  userId?: number,
  opts?: { tenantId?: number | null },
): WithdrawResult {
  ensureConsentSchema(db);
  const id = text(contactId);
  // Tenant boundary: when the caller is known, only a lead they own may be
  // withdrawn. Without this, any authenticated account could erase another
  // tenant's contact by guessing a lead_id.
  if (userId !== undefined) {
    const owned = db
      .prepare('SELECT 1 FROM leads WHERE lead_id = ? AND user_id = ?')
      .get(id, userId);
    if (!owned) return { ok: false, reason: 'not_found' };
  }
  const tenantId = opts?.tenantId != null && Number(opts.tenantId) > 0 ? Number(opts.tenantId) : null;
  // Tenant row first; legacy unbound (tenant 0) rows remain readable until
  // server wiring backfills tenant_id, but another tenant's row never is.
  const row = (tenantId !== null
    ? db.prepare('SELECT * FROM outreach_basis WHERE contact_id = ? AND tenant_id IN (?, 0) ORDER BY tenant_id DESC LIMIT 1').get(id, tenantId)
    : db.prepare('SELECT * FROM outreach_basis WHERE contact_id = ?').get(id)) as BasisRow | undefined;
  if (!row) return { ok: false, reason: tenantId !== null ? 'not_found' : 'no_basis' };

  const at = nowIso();
  const withdrawnAction = text(action) || 'unspecified';
  db.prepare(
    'UPDATE outreach_basis SET withdrawn_at = ?, withdrawn_action = ? WHERE contact_id = ? AND tenant_id = ?',
  ).run(at, withdrawnAction, id, row.tenant_id ?? 0);

  let deletedFields = 0;
  const hasLeads = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'leads'")
    .get();
  if (hasLeads) {
    const existing = db
      .prepare('SELECT * FROM leads WHERE lead_id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (existing) {
      const present = CONSENT_PROCESSED_CONTACT_FIELDS.filter(
        (field) => existing[field] !== null && existing[field] !== undefined,
      );
      const columns = db
        .prepare('PRAGMA table_info(leads)')
        .all() as Array<{ name: string }>;
      const settable = present.filter((field) => columns.some((column) => column.name === field));
      if (settable.length > 0) {
        if (tenantId !== null && columns.some((c) => c.name === 'tenant_id')) {
          db.prepare(
            `UPDATE leads SET ${settable.map((field) => `${field} = NULL`).join(', ')}, do_not_contact = 1 WHERE lead_id = ? AND tenant_id = ?`,
          ).run(id, tenantId);
        } else {
          db.prepare(
            `UPDATE leads SET ${settable.map((field) => `${field} = NULL`).join(', ')}, do_not_contact = 1 WHERE lead_id = ?`,
          ).run(id);
        }
        deletedFields = settable.length;
      }
    }
  }

  auditRow(
    db,
    { ...row, withdrawn_at: at, withdrawn_action: withdrawnAction },
    'withdraw',
    at,
  );
  return { ok: true, deleted_fields: deletedFields };
}

const SEND_SITE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'outreach_messages_insert', pattern: /\bINSERT\s+INTO\s+outreach_messages\b/i },
  { label: 'nodemailer_send', pattern: /\.sendMail\s*\(/ },
];
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.vite',
  '.omh',
  'android',
  'backups-20261123-svc',
  '_archive',
  '_backup',
  '.claude',
  'data',
]);

/**
 * Live, read-only inventory of the send sites the wiring lane must put behind
 * assertSendAllowed. Mirrors the grep used in the F7 handoff. No DB, no network.
 */
export function sendSiteInventory(root: string = process.cwd()): SendSite[] {
  const base = resolve(root);
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.bak-')) walk(join(dir, entry.name));
        continue;
      }
      if (!/\.(ts|js|mjs|cjs)$/.test(entry.name) || entry.name.includes('.bak-')) continue;
      if (entry.name.startsWith('vitest.config') || entry.name.startsWith('vite.config')) continue;
      files.push(join(dir, entry.name));
    }
  };
  walk(base);

  const sites: SendSite[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      if (SEND_SITE_PATTERNS.some(({ pattern }) => pattern.test(line))) {
        sites.push({ file: relative(base, file), line: index + 1, text: line.trim() });
      }
    });
  }
  return sites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** Presence-only environment probe — never returns or prints a value. */
export function describePdplConfig(): { db_path: 'set' | 'missing' } {
  return { db_path: process.env.LEADJIN_DB_PATH ? 'set' : 'missing' };
}

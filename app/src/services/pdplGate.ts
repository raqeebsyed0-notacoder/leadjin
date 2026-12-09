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

export type Basis = 'given' | 'found';
export type SendChannel = string;

export interface RecordBasisInput {
  contact_id: string;
  basis: Basis;
  evidence_ref: string;
  sender_identity: string;
  arabic_notice: string;
  consent_at?: string | null;
  discovered_at?: string | null;
  purpose?: string;
  permitted_channels?: string | readonly string[];
  jurisdiction?: string;
}

export interface BasisRow {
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
  | 'consent_withdrawn';

export type SendBlockReason =
  | 'no_basis'
  | 'empty_evidence_ref'
  | 'consent_withdrawn'
  | 'purpose_not_permitted'
  | 'channel_not_permitted'
  | 'missing_sender_identity'
  | 'missing_arabic_notice'
  | 'reach_already_used';

export type RecordBasisResult =
  | { ok: true; contact_id: string }
  | { ok: false; reason: RecordBasisReason };

export type SendAllowedResult = { allowed: true } | { allowed: false; reason: SendBlockReason };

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
const VALID_PURPOSES = ['reach', 'service', 'enrichment'];

const isValidPurpose = (value: string): boolean => VALID_PURPOSES.includes(value);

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
      contact_id TEXT PRIMARY KEY,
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
      created_at TEXT NOT NULL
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
  ensureColumn(db, 'outreach_basis', `jurisdiction TEXT NOT NULL DEFAULT 'SA'`);
  ensureColumn(db, 'outreach_basis_audit', 'reach_used_at TEXT');
  ensureColumn(db, 'outreach_basis_audit', 'discovered_at TEXT');
  ensureColumn(db, 'outreach_basis_audit', `purpose TEXT NOT NULL DEFAULT 'reach'`);
  ensureColumn(db, 'outreach_basis_audit', `permitted_channels TEXT NOT NULL DEFAULT '["email"]'`);
  ensureColumn(db, 'outreach_basis_audit', `jurisdiction TEXT NOT NULL DEFAULT 'SA'`);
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
    | 'withdrawn_at'
    | 'withdrawn_action'
    | 'created_at'
  >,
  event: 'record' | 'withdraw',
  at: string,
): void {
  db.prepare(
    `INSERT INTO outreach_basis_audit
       (contact_id, basis, consent_at, discovered_at, evidence_ref, sender_identity, arabic_notice,
        purpose, permitted_channels, jurisdiction, withdrawn_at, withdrawn_action, created_at, event, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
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
    row.withdrawn_at,
    row.withdrawn_action,
    row.created_at,
    event,
    at,
  );
}

/**
 * Record the lawful basis for contacting a person. The customer is the
 * controller: a basis needs an evidence reference, a sender identity and an
 * Arabic notice. A withdrawn contact is a tombstone — it cannot be re-added.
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
  const arabicNotice = text(input?.arabic_notice);
  if (!arabicNotice) return { ok: false, reason: 'missing_arabic_notice' };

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

  const purpose = input?.purpose ? text(input.purpose) : (basis === 'given' ? 'service' : 'reach');
  if (!isValidPurpose(purpose)) return { ok: false, reason: 'invalid_purpose' };

  const permittedChannels =
    input?.permitted_channels ?? (basis === 'given' ? '["email"]' : '["reach","reach-email"]');
  const jurisdiction = input?.jurisdiction ? text(input.jurisdiction) : 'SA';

  const at = nowIso();
  const existing = db
    .prepare('SELECT withdrawn_at FROM outreach_basis WHERE contact_id = ?')
    .get(contactId) as { withdrawn_at: string | null } | undefined;
  if (existing?.withdrawn_at) return { ok: false, reason: 'consent_withdrawn' };

  const row: BasisRow = {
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
    withdrawn_at: null,
    withdrawn_action: null,
    reach_used_at: null,
    created_at:
      existing?.withdrawn_at === null
        ? (db.prepare('SELECT created_at FROM outreach_basis WHERE contact_id = ?').get(contactId) as { created_at: string }).created_at
        : at,
  };

  db.prepare(
    `INSERT INTO outreach_basis
       (contact_id, basis, consent_at, discovered_at, evidence_ref, sender_identity, arabic_notice,
        purpose, permitted_channels, jurisdiction, withdrawn_at, withdrawn_action, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(contact_id) DO UPDATE SET
       basis = excluded.basis,
       consent_at = excluded.consent_at,
       discovered_at = excluded.discovered_at,
       evidence_ref = excluded.evidence_ref,
       sender_identity = excluded.sender_identity,
       arabic_notice = excluded.arabic_notice,
       purpose = excluded.purpose,
       permitted_channels = excluded.permitted_channels,
       jurisdiction = excluded.jurisdiction,
       withdrawn_at = excluded.withdrawn_at,
       withdrawn_action = excluded.withdrawn_action`,
  ).run(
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
 * withdrawn, permits this channel (`given` permits email only; `found` permits
 * exactly one `reach` first touch and no mail), and carries both sender
 * identity and Arabic notice.
 */
export function checkSendAllowed(
  db: Database.Database,
  contactId: string,
  channel: SendChannel,
  purpose: string = purposeForChannel(channel),
): SendAllowedResult {
  ensureConsentSchema(db);
  const id = text(contactId);
  const row = db
    .prepare('SELECT * FROM outreach_basis WHERE contact_id = ?')
    .get(id) as BasisRow | undefined;
  if (!row) return { allowed: false, reason: 'no_basis' };
  if (!text(row.evidence_ref)) return { allowed: false, reason: 'empty_evidence_ref' };
  if (text(row.withdrawn_at)) return { allowed: false, reason: 'consent_withdrawn' };

  const ch = text(channel).toLowerCase();
  const isReach = ch === 'reach' || ch === 'reach-email';
  // permitted_channels is JSON text; membership must be parsed, not substring-matched
  // ("reach-email" contains "email" as a substring).
  const channels = parseChannels(row.permitted_channels);
  const permitted =
    (ch === 'email' && channels.includes('email')) ||
    (isReach && (channels.includes('reach') || channels.includes('reach-email')));
  if (!permitted) return { allowed: false, reason: 'channel_not_permitted' };

  // Channel first, purpose second: a found contact mailed as 'email' is a
  // channel refusal, and a given contact on 'reach' is the same, which is the
  // more precise reason the send sites act on.
  if (row.purpose !== purpose) return { allowed: false, reason: 'purpose_not_permitted' };

  if (!text(row.sender_identity)) return { allowed: false, reason: 'missing_sender_identity' };
  if (!text(row.arabic_notice)) return { allowed: false, reason: 'missing_arabic_notice' };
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
): SendAllowedResult {
  const check = checkSendAllowed(db, contactId, channel, purpose);
  if (!check.allowed) return check;

  const id = text(contactId);
  const ch = text(channel).toLowerCase();
  const isReach = ch === 'reach' || ch === 'reach-email';
  if (isReach) {
    const row = db
      .prepare('SELECT basis FROM outreach_basis WHERE contact_id = ?')
      .get(id) as { basis?: string } | undefined;
    if (row?.basis === 'found') {
      const reserved = db
        .prepare('UPDATE outreach_basis SET reach_used_at = ? WHERE contact_id = ? AND reach_used_at IS NULL')
        .run(nowIso(), id);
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
export function releaseReach(db: Database.Database, contactId: string): void {
  ensureConsentSchema(db);
  db.prepare('UPDATE outreach_basis SET reach_used_at = NULL WHERE contact_id = ?').run(text(contactId));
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
  const row = db
    .prepare('SELECT * FROM outreach_basis WHERE contact_id = ?')
    .get(id) as BasisRow | undefined;
  if (!row) return { ok: false, reason: 'no_basis' };

  const at = nowIso();
  const withdrawnAction = text(action) || 'unspecified';
  db.prepare(
    'UPDATE outreach_basis SET withdrawn_at = ?, withdrawn_action = ? WHERE contact_id = ?',
  ).run(at, withdrawnAction, id);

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
        db.prepare(
          `UPDATE leads SET ${settable.map((field) => `${field} = NULL`).join(', ')}, do_not_contact = 1 WHERE lead_id = ?`,
        ).run(id);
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

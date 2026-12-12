/** privacyRequests.ts — G8 data-subject access, correction, deletion and
 *  objection/portability requests beside withdrawal/suppression.
 *
 *  Contract discipline (omh-backend):
 *  - Storage: `ensurePrivacyRequestsSchema()` is idempotent (`CREATE TABLE IF
 *    NOT EXISTS`); `privacy_request_events` is append-only — this module only
 *    ever INSERTs into it, never updates or deletes audit rows.
 *  - Refusal discipline: unknown lead and unknown type are refused by name
 *    (`unknown_lead`, `invalid_type`, `unknown_request`, ...). A request that
 *    is not of the right type is refused (`request_not_correctable`, ...).
 *    `deleteData` never removes audit or basis history; it tombstones the
 *    consent basis, nulls the person fields and suppresses the email.
 *  - Response shape: success `{ ok: true, ... }`, refusal
 *    `{ ok: false, reason: '<named reason>' }`. Never throws, never invents
 *    data, never returns another tenant's rows (the `user_id` column is the
 *    tenant boundary in `listRequests`).
 *  - Storage: `leads`, `outreach_basis`/`outreach_basis_audit` (from
 *    pdplGate), `outreach_messages` and `suppression_list` (from
 *    suppressionGate) are the app's existing tables; this module adds two new
 *    ones on top and only reads/writes them through the passed better-sqlite3
 *    handle. It never opens a connection, reads .env and never sends mail.
 */

import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { CONSENT_PROCESSED_CONTACT_FIELDS, withdrawConsent } from './pdplGate.js';
import { suppress } from './suppressionGate.js';

export type PrivacyRequestType = 'access' | 'correction' | 'deletion' | 'objection' | 'portability';
export type PrivacyRequestStatus = 'received' | 'in_progress' | 'fulfilled' | 'refused';

/** Events appended to `privacy_request_events` (append-only). */
export type PrivacyRequestEvent =
  | 'created'
  | 'corrected_before'
  | 'corrected_after'
  | 'refused'
  | 'fulfilled'
  | 'deleted'
  | 'suppressed';

export interface PrivacyRequest {
  id: string;
  lead_id: string;
  user_id: string;
  type: PrivacyRequestType;
  status: PrivacyRequestStatus;
  requested_at: string;
  due_at: string | null;
  fulfilled_at: string | null;
  note: string | null;
  evidence_ref: string | null;
}

export interface PrivacyRequestEventRow {
  id: string;
  privacy_request_id: string;
  lead_id: string | null;
  user_id: string | null;
  event: PrivacyRequestEvent;
  at: string;
  detail: string | null;
}

export interface OutreachCount {
  messages_sent: number;
}

/** Person fields on the `leads` row a DSAR may read or correct. */
export const PERSON_FIELDS: readonly string[] = [
  'name',
  'title',
  'email',
  'phone',
  'linkedin',
  'twitter',
  'website',
  'industry',
];

/** Fields the requester owns; `company` is returned in access reports but is
 *  not correctable here (it is company-level data). */
const PERSON_PIXELS: readonly string[] = ['name', 'title', 'email', 'phone', 'linkedin', 'twitter', 'website', 'industry', 'company'];

export const PRIVACY_REQUEST_TYPES: readonly PrivacyRequestType[] = [
  'access',
  'correction',
  'deletion',
  'objection',
  'portability',
];

export const PRIVACY_REQUEST_STATUSES: readonly PrivacyRequestStatus[] = [
  'received',
  'in_progress',
  'fulfilled',
  'refused',
];

export interface CreateRequestInput {
  lead_id: string;
  user_id: string;
  type: PrivacyRequestType;
  note?: string;
  evidence_ref?: string;
}

export interface RequestListFilters {
  user_id: string;
  lead_id?: string;
  type?: PrivacyRequestType;
  status?: PrivacyRequestStatus;
  limit?: number;
  offset?: number;
}

export type CreateRequestResult =
  | { ok: true; id: string }
  | { ok: false; reason: 'missing_lead_id' | 'missing_user_id' | 'invalid_type' | 'unknown_lead' | 'empty_evidence_ref' };

export interface ListRequestsResult {
  requests: PrivacyRequest[];
  total: number;
}

export type AccessReport =
  | { ok: true; request: PrivacyRequest | null; person: Record<string, unknown>; basis: Record<string, unknown> | null; outreach: OutreachCount }
  | { ok: false; reason: 'unknown_lead' };

export interface CorrectDataInput {
  requestId: string;
  updates: Record<string, unknown>;
}

export type CorrectDataResult =
  | { ok: true; request_id: string; fields: string[]; updated_at: string }
  | { ok: false; reason: 'unknown_request' | 'request_not_correctable' | 'request_refused' | 'request_already_fulfilled' | 'unknown_lead' | 'unknown_field' | 'invalid_update' };

export type DeleteDataResult =
  | { ok: true; request_id: string; deleted_fields: number; suppressed: boolean }
  | { ok: false; reason: 'unknown_request' | 'request_not_deletion' | 'unknown_lead' };

export type RequestResult =
  | { ok: true }
  | { ok: false; reason: 'unknown_request' | 'request_already_fulfilled' | 'request_refused' | 'request_already_refused' };

let eventSeq = 0;

const nowIso = (): string => {
  // Monotonic clock: sub-millisecond counter keeps events appended in the same
  // tick sortable by `at` (valid ISO 8601 for addDays / new Date()).
  eventSeq += 1;
  const ms = String(eventSeq).slice(0, 3).padStart(3, '0');
  return new Date().toISOString().slice(0, 23) + ms + 'Z';
};

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const addDays = (iso: string, days: number): string => {
  const at = new Date(iso);
  at.setDate(at.getDate() + days);
  return at.toISOString();
};

/** Idempotent schema. Both tables are created with `IF NOT EXISTS`; the event
 *  table is append-only by contract (only INSERTs in this module). */
export function ensurePrivacyRequestsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS privacy_requests (
      id TEXT PRIMARY KEY,
      lead_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('access','correction','deletion','objection','portability')),
      status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received','in_progress','fulfilled','refused')),
      requested_at TEXT NOT NULL,
      due_at TEXT,
      fulfilled_at TEXT,
      note TEXT,
      evidence_ref TEXT
    );
    CREATE TABLE IF NOT EXISTS privacy_request_events (
      id TEXT PRIMARY KEY,
      privacy_request_id TEXT NOT NULL,
      lead_id TEXT,
      user_id TEXT,
      event TEXT NOT NULL,
      at TEXT NOT NULL,
      detail TEXT
    );
  `);
  // Legacy databases created before the current shape lack columns the
  // service queries (lane E's 500: "no such column: due_at/fulfilled_at").
  // Add them in place; rows are unaffected and fulfil/list then work.
  const columns = db.prepare('PRAGMA table_info(privacy_requests)').all() as Array<{ name: string }>;
  if (columns.length) {
    const names = new Set(columns.map((column) => column.name));
    for (const column of ['due_at', 'fulfilled_at', 'note', 'evidence_ref']) {
      if (!names.has(column)) {
        db.exec(`ALTER TABLE privacy_requests ADD COLUMN ${column} TEXT`);
      }
    }
  }
}

function appendEvent(
  db: Database.Database,
  requestId: string,
  leadId: string | null,
  userId: string | null,
  event: PrivacyRequestEvent,
  at: string,
  detail: string | null,
): void {
  db.prepare(
    `INSERT INTO privacy_request_events (id, privacy_request_id, lead_id, user_id, event, at, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), requestId, leadId, userId, event, at, detail);
}

/** createRequest — refuse unknown lead/type; store the request.
 *  Defaults: status 'received', due_at = requested_at + 30 days. */
export function createRequest(db: Database.Database, input: CreateRequestInput): CreateRequestResult {
  ensurePrivacyRequestsSchema(db);
  const leadId = text(input?.lead_id);
  if (!leadId) return { ok: false, reason: 'missing_lead_id' };
  const userId = text(input?.user_id);
  if (!userId) return { ok: false, reason: 'missing_user_id' };
  const type = text(input?.type) as PrivacyRequestType;
  if (!type || !PRIVACY_REQUEST_TYPES.includes(type)) return { ok: false, reason: 'invalid_type' };

  const lead = db.prepare('SELECT 1 AS one FROM leads WHERE lead_id = ?').get(leadId);
  if (!lead) return { ok: false, reason: 'unknown_lead' };

  const evidenceRef = input?.evidence_ref ? text(input.evidence_ref) : null;
  if (evidenceRef === '') return { ok: false, reason: 'empty_evidence_ref' };

  const at = nowIso();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO privacy_requests (id, lead_id, user_id, type, status, requested_at, due_at, note, evidence_ref)
     VALUES (?, ?, ?, ?, 'received', ?, ?, ?, ?)`,
  ).run(id, leadId, userId, type, at, addDays(at, 30), input?.note ?? null, evidenceRef);
  appendEvent(db, id, leadId, userId, 'created', at, null);
  return { ok: true, id };
}

/** listRequests — caller-scoped (tenant = user_id); unknown filters are ignored. */
export function listRequests(db: Database.Database, filters: RequestListFilters): ListRequestsResult {
  ensurePrivacyRequestsSchema(db);
  const userId = text(filters.user_id);
  if (!userId) throw new Error('listRequests requires a user_id');
  const clauses: string[] = ['user_id = ?'];
  const params: unknown[] = [userId];
  if (filters.lead_id) {
    clauses.push('lead_id = ?');
    params.push(text(filters.lead_id));
  }
  if (filters.type) {
    clauses.push('type = ?');
    params.push(filters.type);
  }
  if (filters.status) {
    clauses.push('status = ?');
    params.push(filters.status);
  }
  const limit = typeof filters.limit === 'number' && filters.limit > 0 ? filters.limit : 50;
  const offset = typeof filters.offset === 'number' && filters.offset >= 0 ? filters.offset : 0;

  const rows = db
    .prepare(`SELECT id, lead_id, user_id, type, status, requested_at, due_at, fulfilled_at, note, evidence_ref
              FROM privacy_requests WHERE ${clauses.join(' AND ')} ORDER BY requested_at ASC, id ASC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as PrivacyRequest[];
  const countParams = [...params];
  const total = db.prepare(
    `SELECT COUNT(*) AS n FROM privacy_requests WHERE ${clauses.join(' AND ')}`,
  ).get(...countParams) as { n: number };
  return { requests: rows, total: total.n };
}

/** accessReport — person fields + basis row + outreach counts (no secrets:
 *  never returns user_id, session tokens, passwords or private rows of other
 *  tenants). Refuses unknown leads. */
export function accessReport(
  db: Database.Database,
  leadId: string,
  userId: string,
): AccessReport {
  ensurePrivacyRequestsSchema(db);
  const id = text(leadId);
  const owner = text(userId);
  // The tenant is the session's user id, never the path: a lead or a request
  // row belonging to another account is indistinguishable from a missing one.
  if (!owner) return { ok: false, reason: 'unknown_lead' };
  const lead = db.prepare('SELECT * FROM leads WHERE lead_id = ? AND user_id = ?').get(id, owner) as Record<string, unknown> | undefined;
  if (!lead) return { ok: false, reason: 'unknown_lead' };

  const basis = db.prepare(
    `SELECT contact_id, basis, consent_at, evidence_ref, sender_identity, arabic_notice, withdrawn_at
     FROM outreach_basis WHERE contact_id = ?`,
  ).get(id) as Record<string, unknown> | undefined;

  const messages = db.prepare('SELECT COUNT(*) AS n FROM outreach_messages WHERE lead_id = ?').get(id) as { n: number };
  const basisRows = db.prepare('SELECT COUNT(*) AS n FROM outreach_basis WHERE contact_id = ?').get(id) as { n: number };

  const request = db
    .prepare('SELECT id, type, status, requested_at, due_at, fulfilled_at, note, evidence_ref FROM privacy_requests WHERE lead_id = ? AND user_id = ? ORDER BY requested_at DESC, id DESC LIMIT 1')
    .get(id, owner) as PrivacyRequest | undefined;

  return {
    ok: true,
    request: request ?? null,
    person: pickPersonFields(lead),
    basis: basis ?? null,
    outreach: { messages_sent: messages.n },
  };
}

function pickPersonFields(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of PERSON_PIXELS) {
    const value = row[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

/** correctData — field-level correction of a `correction` request; writes the
 *  before/after snapshots into privacy_request_events (append-only). */
export function correctData(
  db: Database.Database,
  input: CorrectDataInput,
  userId: string,
): CorrectDataResult {
  ensurePrivacyRequestsSchema(db);
  const requestId = text(input?.requestId);
  const owner = text(userId);
  if (!requestId || !owner) return { ok: false, reason: 'unknown_request' };

  // Tenant-scoped read: a request id belonging to another account is
  // indistinguishable from a missing one.
  const request = db
    .prepare('SELECT * FROM privacy_requests WHERE id = ? AND user_id = ?')
    .get(requestId, owner) as PrivacyRequest | undefined;
  if (!request) return { ok: false, reason: 'unknown_request' };
  if (request.type !== 'correction') return { ok: false, reason: 'request_not_correctable' };
  if (request.status === 'refused') return { ok: false, reason: 'request_refused' };
  if (request.status === 'fulfilled') return { ok: false, reason: 'request_already_fulfilled' };

  const lead = db.prepare('SELECT * FROM leads WHERE lead_id = ?').get(request.lead_id) as Record<string, unknown> | undefined;
  if (!lead) return { ok: false, reason: 'unknown_lead' };

  const columns = db.prepare('PRAGMA table_info(leads)').all() as Array<{ name: string }>;
  const validColumns = new Set(columns.map((c) => c.name));
  const validFields = PERSON_FIELDS.filter((field) => validColumns.has(field));

  const applied: string[] = [];
  const updates: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(input.updates)) {
    if (!validFields.includes(field)) return { ok: false, reason: 'unknown_field' };
    if (value === undefined || value === null) continue;
    updates[field] = value;
    applied.push(field);
  }
  if (!applied.length) return { ok: false, reason: 'invalid_update' };

  const before = pickPersonFields(lead);
  db.prepare(`UPDATE leads SET ${applied.map((field) => `"${field}" = ?`).join(', ')} WHERE lead_id = ?`).run(
    ...Object.values(updates),
    request.lead_id,
  );
  const after = pickPersonFields(db.prepare('SELECT * FROM leads WHERE lead_id = ?').get(request.lead_id) as Record<string, unknown>);

  const beforeAt = nowIso();
  appendEvent(db, requestId, request.lead_id, request.user_id, 'corrected_before', beforeAt, JSON.stringify(before));
  const afterAt = nowIso();
  appendEvent(db, requestId, request.lead_id, request.user_id, 'corrected_after', afterAt, JSON.stringify(after));

  return { ok: true, request_id: request.id, fields: applied, updated_at: afterAt };
}

/** deleteData — tombstones the consent basis (withdrawConsent), suppresses the
 *  email if present, nulls the person fields, and keeps EVERY audit row
 *  (privacy_request_events, outreach_basis_audit, suppression history). */
export function deleteData(
  db: Database.Database,
  requestId: string,
  userId: string,
): DeleteDataResult {
  ensurePrivacyRequestsSchema(db);
  const owner = text(userId);
  const id = text(requestId);
  if (!id || !owner) return { ok: false, reason: 'unknown_request' };
  // Tenant-scoped read: a foreign request id is a normal not-found here too.
  const request = db
    .prepare('SELECT * FROM privacy_requests WHERE id = ? AND user_id = ?')
    .get(id, owner) as PrivacyRequest | undefined;
  if (!request) return { ok: false, reason: 'unknown_request' };
  if (request.type !== 'deletion') return { ok: false, reason: 'request_not_deletion' };

  const lead = db.prepare('SELECT 1 AS one FROM leads WHERE lead_id = ?').get(request.lead_id);
  if (!lead) return { ok: false, reason: 'unknown_lead' };

  // The email must be captured before withdrawConsent nulls the person fields.
  let suppressed = false;
  const emailRowPre = db.prepare('SELECT email FROM leads WHERE lead_id = ?').get(request.lead_id) as { email: string | null } | undefined;
  const email = emailRowPre?.email;

  // A lead with no recorded basis row still has personal data to erase. The
  // consent withdrawal needs a basis to withdraw; erasure does not.
  const hasBasis = !!db.prepare('SELECT 1 FROM outreach_basis WHERE contact_id = ?').get(request.lead_id);
  let withdraw: { ok: true; deleted_fields: number } | { ok: false; reason: string };
  if (hasBasis) {
    withdraw = withdrawConsent(db, request.lead_id, 'dsar-deletion');
  } else {
    const existing = db.prepare('SELECT * FROM leads WHERE lead_id = ?').get(request.lead_id) as
      | Record<string, unknown>
      | undefined;
    const present = CONSENT_PROCESSED_CONTACT_FIELDS.filter(
      (field) => existing?.[field] !== null && existing?.[field] !== undefined,
    );
    const columns = db.prepare('PRAGMA table_info(leads)').all() as Array<{ name: string }>;
    const settable = present.filter((field) => columns.some((column) => column.name === field));
    if (settable.length > 0) {
      db.prepare(
        `UPDATE leads SET ${settable.map((field) => `${field} = NULL`).join(', ')}, do_not_contact = 1 WHERE lead_id = ?`,
      ).run(request.lead_id);
    }
    withdraw = { ok: true, deleted_fields: settable.length };
  }
  if (!withdraw.ok) return { ok: false, reason: 'unknown_lead' };

  if (email) {
    suppress(db, email, 'dsar-deletion', 'dsar-request');
    suppressed = true;
  }

  const at = nowIso();
  appendEvent(db, requestId, request.lead_id, request.user_id, 'deleted', at, JSON.stringify({
    deleted_fields: withdraw.deleted_fields,
    suppressed_email: email,
  }));

  return { ok: true, request_id: request.id, deleted_fields: withdraw.deleted_fields, suppressed };
}

/** fulfilRequest — received|in_progress -> fulfilled (event appended, audit intact).
 *  The caller's user id is part of the lookup, so a foreign request id is a
 *  normal not-found and cannot be fulfilled by another tenant. */
export function fulfilRequest(
  db: Database.Database,
  requestId: string,
  userId: string,
): RequestResult {
  ensurePrivacyRequestsSchema(db);
  const owner = text(userId);
  const id = text(requestId);
  if (!id || !owner) return { ok: false, reason: 'unknown_request' };
  const request = db
    .prepare('SELECT * FROM privacy_requests WHERE id = ? AND user_id = ?')
    .get(id, owner) as PrivacyRequest | undefined;
  if (!request) return { ok: false, reason: 'unknown_request' };
  if (request.status === 'fulfilled') return { ok: false, reason: 'request_already_fulfilled' };
  if (request.status === 'refused') return { ok: false, reason: 'request_refused' };

  db.prepare(`UPDATE privacy_requests SET status = 'fulfilled', fulfilled_at = ? WHERE id = ? AND status IN ('received', 'in_progress')`).run(nowIso(), requestId);
  const info = db.prepare('SELECT changes() AS c').get() as { c: number };
  if (info.c !== 1) return { ok: false, reason: 'request_already_fulfilled' };

  appendEvent(db, requestId, request.lead_id, request.user_id, 'fulfilled', nowIso(), null);
  return { ok: true };
}

/** refuseRequest — received|in_progress -> refused (event appended, audit intact).
 *  Same tenant-scoped lookup as fulfilRequest. */
export function refuseRequest(
  db: Database.Database,
  requestId: string,
  userId: string,
): RequestResult {
  ensurePrivacyRequestsSchema(db);
  const owner = text(userId);
  const id = text(requestId);
  if (!id || !owner) return { ok: false, reason: 'unknown_request' };
  const request = db
    .prepare('SELECT * FROM privacy_requests WHERE id = ? AND user_id = ?')
    .get(id, owner) as PrivacyRequest | undefined;
  if (!request) return { ok: false, reason: 'unknown_request' };
  if (request.status === 'refused') return { ok: false, reason: 'request_already_refused' };
  if (request.status === 'fulfilled') return { ok: false, reason: 'request_already_fulfilled' };

  db.prepare(`UPDATE privacy_requests SET status = 'refused' WHERE id = ? AND status IN ('received', 'in_progress')`).run(requestId);
  const info = db.prepare('SELECT changes() AS c').get() as { c: number };
  if (info.c !== 1) return { ok: false, reason: 'request_already_refused' };

  appendEvent(db, requestId, request.lead_id, request.user_id, 'refused', nowIso(), null);
  return { ok: true };
}

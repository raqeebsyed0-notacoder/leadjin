/**
 * publicInbound.ts — inbound on our own domain (F7) and a public booking page (F8).
 *
 * A form submission is a lead we did not have to buy, so it is stored with its
 * consent basis before a lead row is written. A booking token is single-use.
 *
 * Synchronous better-sqlite3 helpers over an existing Database handle. Note:
 * `db.exec` here is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { tenantIdForUser } from './tenantContext.js';

type Db = Database.Database;

export interface FormField {
  name: string;
  label: string;
  required?: boolean;
  type?: 'text' | 'email' | 'tel' | 'textarea';
}

export interface SubmitResult {
  ok: boolean;
  submissionId?: number;
  leadId?: string;
  reason?: string;
}

export interface BookingSlot {
  slot: string;
  available: boolean;
}

export interface ConsumeResult {
  ok: boolean;
  slot?: string;
  leadId?: string;
  reason?: string;
}

export function ensurePublicInboundTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS public_forms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      fields TEXT NOT NULL DEFAULT '[]',
      user_id INTEGER,
      active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS public_form_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      form_slug TEXT NOT NULL,
      payload TEXT NOT NULL,
      consent_basis TEXT NOT NULL,
      lead_id TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS public_booking_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT NOT NULL UNIQUE,
      lead_id TEXT,
      slot TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      used_at DATETIME
    );
    CREATE INDEX IF NOT EXISTS idx_public_submissions_slug ON public_form_submissions (form_slug);
  `);
}

export function createForm(
  db: Db,
  input: { slug: string; title: string; fields: FormField[]; userId?: number | null },
): { id: number; slug: string } {
  ensurePublicInboundTables(db);
  const slug = String(input.slug || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(slug)) throw new Error('slug must be lowercase letters, digits or hyphens');
  db.prepare(
    `INSERT INTO public_forms (slug, title, fields, user_id)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(slug) DO UPDATE SET title = excluded.title, fields = excluded.fields, updated_at = CURRENT_TIMESTAMP`,
  ).run(slug, input.title, JSON.stringify(input.fields ?? []), input.userId ?? null);
  const row = db.prepare('SELECT id, slug FROM public_forms WHERE slug = ?').get(slug) as { id: number; slug: string };
  return row;
}

export function getPublicForm(db: Db, slug: string): { slug: string; title: string; fields: FormField[] } | null {
  ensurePublicInboundTables(db);
  const row = db
    .prepare('SELECT slug, title, fields FROM public_forms WHERE slug = ? AND active = 1')
    .get(slug) as { slug: string; title: string; fields: string } | undefined;
  if (!row) return null;
  return { slug: row.slug, title: row.title, fields: JSON.parse(row.fields) as FormField[] };
}

/**
 * Store a submission with its consent basis, then create the lead it earns.
 * A submission without a stated basis is refused: consent is recorded before
 * any lead is created.
 */
export function submitForm(
  db: Db,
  slug: string,
  payload: Record<string, unknown>,
  consentBasis: string,
  userId?: number | null,
): SubmitResult {
  ensurePublicInboundTables(db);
  const form = getPublicForm(db, slug);
  if (!form) return { ok: false, reason: 'form_not_found' };
  const basis = String(consentBasis || '').trim();
  if (!basis) return { ok: false, reason: 'consent_basis_required' };
  const email = typeof payload.email === 'string' ? payload.email.trim() : '';
  if (!email || !email.includes('@')) return { ok: false, reason: 'email_required' };

  // The lead belongs to the form owner (or the authenticated caller). A public
  // form with no owner cannot attribute the lead, so it is refused rather
  // than written with a null user/tenant: a tenant-less lead is invisible to
  // every tenant-scoped query and to erasure.
  const owner = db.prepare('SELECT user_id FROM public_forms WHERE slug = ?').get(slug) as { user_id: number | null } | undefined;
  const ownerId = userId ?? owner?.user_id ?? null;
  if (ownerId === null || ownerId === undefined) return { ok: false, reason: 'form_has_no_owner' };
  const tenantId = tenantIdForUser(db, Number(ownerId));

  const leadId = `pub_${randomBytes(6).toString('hex')}`;
  const company = typeof payload.company === 'string' ? payload.company : null;
  const name = typeof payload.name === 'string' ? payload.name : null;

  const info = db
    .prepare(
      `INSERT INTO public_form_submissions (form_slug, payload, consent_basis, lead_id)
       VALUES (?, ?, ?, ?)`,
    )
    .run(slug, JSON.stringify(payload ?? {}), basis, leadId);

  db.prepare(
    `INSERT INTO leads (lead_id, user_id, tenant_id, name, company, email, status, email_source, provenance_url)
     VALUES (?, ?, ?, ?, ?, ?, 'NEW', 'inbound_form', ?)`,
  ).run(leadId, Number(ownerId), tenantId, name, company, email, `form:${slug}`);

  return { ok: true, submissionId: Number(info.lastInsertRowid), leadId };
}

/** Next N days of hourly slots, 09:00 to 16:00 Riyadh time, skipping Friday and Saturday. */
export function offerBookingSlots(db: Db, input: { days?: number; from?: Date } = {}): BookingSlot[] {
  ensurePublicInboundTables(db);
  const days = Math.min(Math.max(input.days ?? 5, 1), 14);
  const start = input.from ?? new Date();
  const slots: BookingSlot[] = [];
  for (let d = 1; d <= days; d += 1) {
    const day = new Date(start.getTime() + d * 86400000);
    const dow = day.getUTCDay(); // 5 = Friday, 6 = Saturday (KSA weekend)
    if (dow === 5 || dow === 6) continue;
    const date = day.toISOString().slice(0, 10);
    for (let hour = 9; hour <= 16; hour += 1) {
      slots.push({ slot: `${date}T${String(hour).padStart(2, '0')}:00:00+03:00`, available: true });
    }
  }
  return slots;
}

export function createBookingToken(
  db: Db,
  input: { leadId?: string | null; slot: string },
): { token: string; slot: string } {
  ensurePublicInboundTables(db);
  const token = randomBytes(16).toString('hex');
  db.prepare('INSERT INTO public_booking_tokens (token, lead_id, slot) VALUES (?, ?, ?)').run(
    token,
    input.leadId ?? null,
    input.slot,
  );
  return { token, slot: input.slot };
}

export function getBooking(
  db: Db,
  token: string,
): { token: string; slot: string; leadId: string | null; used: boolean } | null {
  ensurePublicInboundTables(db);
  const row = db
    .prepare('SELECT token, slot, lead_id, used FROM public_booking_tokens WHERE token = ?')
    .get(token) as { token: string; slot: string; lead_id: string | null; used: number } | undefined;
  if (!row) return null;
  return { token: row.token, slot: row.slot, leadId: row.lead_id, used: row.used === 1 };
}

/** Consume a booking token exactly once. */
export function consumeBookingToken(db: Db, token: string): ConsumeResult {
  ensurePublicInboundTables(db);
  const info = db
    .prepare('UPDATE public_booking_tokens SET used = 1, used_at = CURRENT_TIMESTAMP WHERE token = ? AND used = 0')
    .run(token);
  if (info.changes !== 1) {
    const existing = getBooking(db, token);
    return { ok: false, reason: existing ? 'already_used' : 'unknown_token' };
  }
  const row = getBooking(db, token);
  if (!row) return { ok: false, reason: 'unknown_token' };
  return { ok: true, slot: row.slot, leadId: row.leadId ?? undefined };
}

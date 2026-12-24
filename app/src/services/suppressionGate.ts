/**
 * Hard suppression gate. Zero retention: suppression is stored as
 * hash + date only (suppression_hashes), never a plain address list.
 * Legacy plain suppression_list rows are read (so old suppressions still
 * block) but never written; purgeLegacySuppression() removes them after
 * hashing. The hash key is LEADJIN_OPT_OUT_KEY when set, else a fixed
 * domain separator (still one-way; keyed is stronger, boot report flags it).
 */
import { createHash, createHmac } from 'node:crypto';
import type Database from 'better-sqlite3';
import { ensureOptOutSchema, optOut, resolveOptOutKey } from './optOuts.js';
import { withdrawConsent } from './pdplGate.js';

export interface SuppressionCheck { suppressed: boolean; reason?: string }
export type SendBlockReason = 'suppressed' | 'do_not_contact' | 'invalid_email';
export interface SendableCheck { ok: boolean; reason?: SendBlockReason }

export function suppressionHash(email: string, key?: string): string {
  const norm = String(email ?? '').trim().toLowerCase();
  const k = key ?? resolveOptOutKey();
  return k ? createHmac('sha256', k).update(`suppression:${norm}`).digest('hex')
           : createHash('sha256').update(`leadjin-suppression:${norm}`).digest('hex');
}
export function ensureSuppressionSchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS suppression_hashes (
      email_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS suppression_list (
      email TEXT PRIMARY KEY COLLATE NOCASE, reason TEXT, source TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));`);
}
function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}
export function isSuppressed(db: Database.Database, email: unknown, key?: string): SuppressionCheck {
  const address = typeof email === 'string' ? email.trim() : '';
  if (!address) return { suppressed: false };
  ensureSuppressionSchema(db);
  const hit = db.prepare('SELECT 1 FROM suppression_hashes WHERE email_hash IN (?,?)')
    .get(suppressionHash(address, key), createHash('sha256').update(`leadjin-suppression:${address.trim().toLowerCase()}`).digest('hex'));
  if (hit) return { suppressed: true, reason: 'suppressed' };
  if (tableExists(db, 'suppression_list')) {
    const legacy = db.prepare('SELECT reason FROM suppression_list WHERE email = ? COLLATE NOCASE LIMIT 1').get(address) as any;
    if (legacy) return { suppressed: true, reason: legacy.reason ?? 'suppressed' };
  }
  return { suppressed: false };
}
export function assertSendable(db: Database.Database, email: unknown, opts?: { tenantId?: number | null; optOutKey?: string }): SendableCheck {
  const address = typeof email === 'string' ? email.trim() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return { ok: false, reason: 'invalid_email' };
  if (isSuppressed(db, address, opts?.optOutKey).suppressed) return { ok: false, reason: 'suppressed' };
  try {
    const lead = opts?.tenantId != null
      ? db.prepare('SELECT do_not_contact FROM leads WHERE email = ? COLLATE NOCASE AND tenant_id = ? LIMIT 1').get(address, opts.tenantId) as any
      : db.prepare('SELECT do_not_contact FROM leads WHERE email = ? COLLATE NOCASE LIMIT 1').get(address) as any;
    if (lead && Number(lead.do_not_contact) === 1) return { ok: false, reason: 'do_not_contact' };
  } catch (error: any) {
    if (!String(error?.message || error).includes('no such table: leads') &&
        !String(error?.message || error).includes('no such column')) throw error;
  }
  return { ok: true };
}
/** Store hash+date only. Reason/source are deliberately not retained. */
export function suppress(db: Database.Database, email: unknown, _reason = '', _source = '', key?: string): void {
  const address = typeof email === 'string' ? email.trim() : '';
  if (!address) return;
  ensureSuppressionSchema(db);
  // Store keyed (when available) and unkeyed hashes so every send path,
  // keyed or not, sees the suppression. Both are one-way hash+date rows.
  const ins = db.prepare('INSERT OR IGNORE INTO suppression_hashes (email_hash) VALUES (?)');
  ins.run(suppressionHash(address, key));
  ins.run(createHash('sha256').update(`leadjin-suppression:${address.trim().toLowerCase()}`).digest('hex'));
}
export function unsuppress(db: Database.Database, email: unknown, key?: string): void {
  const address = typeof email === 'string' ? email.trim() : '';
  if (!address) return;
  ensureSuppressionSchema(db);
  db.prepare('DELETE FROM suppression_hashes WHERE email_hash=?').run(suppressionHash(address, key));
  try { db.prepare('DELETE FROM suppression_list WHERE email = ? COLLATE NOCASE').run(address); } catch { /* */ }
}
/** Hash legacy plain rows, then delete the plain list contents. */
export function purgeLegacySuppression(db: Database.Database, key?: string): number {
  ensureSuppressionSchema(db);
  const rows = db.prepare('SELECT email FROM suppression_list').all() as Array<{ email: string }>;
  const tx = db.transaction(() => {
    for (const r of rows) suppress(db, r.email, '', '', key);
    db.exec('DELETE FROM suppression_list');
  });
  tx();
  return rows.length;
}
/**
 * Confirmed unsubscribe withdrawal (call only on confirmed action, never a
 * prefetch GET): tenant opt-out hash, suppression hash+date, PDPL basis
 * withdrawn, pending queue cancelled, lead do_not_contact. One transaction.
 */
export function applyUnsubscribeWithdrawal(db: Database.Database, input: {
  tenantId: number; email: string; leadId?: string; optOutKey: string;
}): { ok: true; cancelled: number; basisWithdrawn: boolean } {
  ensureSuppressionSchema(db); ensureOptOutSchema(db);
  let cancelled = 0; let basisWithdrawn = false;
  db.transaction(() => {
    optOut(db, input.tenantId, input.email, input.optOutKey);
    suppress(db, input.email, 'unsubscribed', 'unsubscribe', input.optOutKey);
    if (input.leadId) {
      const w = withdrawConsent(db, input.leadId, 'unsubscribe', undefined, { tenantId: input.tenantId });
      basisWithdrawn = w.ok;
    }
    if (tableExists(db, 'email_queue')) {
      cancelled = db.prepare(
        "UPDATE email_queue SET status='CANCELLED' WHERE to_email = ? COLLATE NOCASE AND status IN ('PENDING','QUEUED')",
      ).run(input.email).changes;
    }
    if (tableExists(db, 'leads')) {
      try {
        db.prepare('UPDATE leads SET do_not_contact=1 WHERE email = ? COLLATE NOCASE AND tenant_id = ?')
          .run(input.email, input.tenantId);
      } catch { /* leads shape varies */ }
    }
  })();
  return { ok: true, cancelled, basisWithdrawn };
}

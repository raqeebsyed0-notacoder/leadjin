/***
 * WhatsApp Business Cloud API Service — per-tenant credential resolution
 *
 * Credentials are resolved per-tenant at call time from the
 * integration_credentials table via resolveCredential().  There
 * are no process‑wide WHATSAPP_* environment fallbacks; a missing
 * credential throws a typed error naming the tenant and integration.
 *
 * Resolution happens at call time (every send/revalidate re-reads the row),
 * so rotating or revoking a credential takes effect on the next call with no
 * restart.  Revocation sets revoked_at; the row is kept for audit but is never
 * returned.
 */

import { createHash, createHmac } from 'node:crypto';
import type Database from 'better-sqlite3';
import { resolveCredential, MissingIntegrationCredentialError } from './integrationCredentials.js';
import { resolveOptOutKey } from './optOuts.js';

// --- Send gate: approval + suppression (hash+date) + do_not_contact + rate ---
export interface WhatsAppGateInput {
  tenantId: number; phone: string; leadId?: string;
  approvalStatus?: string; approved?: boolean; optOutKey?: string;
}
export type WhatsAppGateResult = { ok: true } | { ok: false; reason: string };
function phoneHash(phone: string, key?: string): string {
  const digits = formatPhone(phone);
  const k = key ?? resolveOptOutKey();
  return k ? createHmac('sha256', k).update(`whatsapp:${digits}`).digest('hex')
           : createHash('sha256').update(`leadjin-whatsapp:${digits}`).digest('hex');
}
export function ensureWhatsAppSuppressionSchema(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS whatsapp_suppression_hashes (
    tenant_id INTEGER NOT NULL, phone_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (tenant_id, phone_hash))`);
}
export function suppressPhone(db: Db, tenantId: number, phone: string, key?: string): void {
  ensureWhatsAppSuppressionSchema(db);
  const ins = db.prepare('INSERT OR IGNORE INTO whatsapp_suppression_hashes (tenant_id, phone_hash) VALUES (?,?)');
  ins.run(tenantId, phoneHash(phone, key));
  ins.run(tenantId, createHash('sha256').update(`leadjin-whatsapp:${formatPhone(phone)}`).digest('hex'));
}
const rateWindows = new Map<string, number[]>();
export function checkWhatsAppRate(tenantId: number, limit = 30, windowMs = 86_400_000, now = Date.now()): boolean {
  const key = String(tenantId);
  const hits = (rateWindows.get(key) ?? []).filter(t => now - t < windowMs);
  if (hits.length >= limit) { rateWindows.set(key, hits); return false; }
  hits.push(now); rateWindows.set(key, hits); return true;
}
export function assertWhatsAppSendable(db: Db, input: WhatsAppGateInput): WhatsAppGateResult {
  if (!(input.approved === true || input.approvalStatus === 'APPROVED')) {
    return { ok: false, reason: 'whatsapp_not_approved' };
  }
  if (!formatPhone(input.phone || '')) return { ok: false, reason: 'whatsapp_invalid_phone' };
  ensureWhatsAppSuppressionSchema(db);
  const hit = db.prepare('SELECT 1 FROM whatsapp_suppression_hashes WHERE tenant_id=? AND phone_hash IN (?,?)')
    .get(input.tenantId, phoneHash(input.phone, input.optOutKey),
      createHash('sha256').update(`leadjin-whatsapp:${formatPhone(input.phone)}`).digest('hex'));
  if (hit) return { ok: false, reason: 'whatsapp_suppressed' };
  try {
    const lead = input.leadId
      ? db.prepare('SELECT do_not_contact FROM leads WHERE lead_id=? AND tenant_id=?').get(input.leadId, input.tenantId) as any
      : db.prepare('SELECT do_not_contact FROM leads WHERE tenant_id=? AND replace(replace(phone,\'+\',\'\'),\' \',\'\') LIKE ? LIMIT 1')
          .get(input.tenantId, `%${formatPhone(input.phone).slice(-9)}`) as any;
    if (lead && Number(lead.do_not_contact) === 1) return { ok: false, reason: 'whatsapp_do_not_contact' };
  } catch { /* leads shape varies; suppression above already ran */ }
  return { ok: true };
}
export interface WhatsAppSendOptions { approvalStatus?: string; approved?: boolean; leadId?: string }


type Db = Database.Database;

const WA_API_VERSION = 'v21.0';
const WA_BASE_URL = `https://graph.facebook.com/${WA_API_VERSION}`;

export interface WhatsAppConfig {
  phoneNumberId: string;
  accessToken: string;
  businessAccountId: string;
  webhookVerifyToken: string;
}

export interface WhatsAppMessageResult {
  success: boolean;
  messageId?: string;
  error?: string;
  raw?: any;
}

/** Format a phone number for the WhatsApp API (no +, no spaces, country code prefix). */
export function formatPhone(phone: string): string {
  if (!phone) return '';
  // Strip all non-digit characters except leading +
  let cleaned = phone.replace(/[\s-().]/g, '');

  // Remove leading +
  if (cleaned.startsWith('+')) {
    cleaned = cleaned.slice(1);
  }

  // Already has country code (11+ digits starting with known country code)
  if (cleaned.startsWith('966') || cleaned.startsWith('971') || cleaned.startsWith('974') || cleaned.startsWith('973')) {
    return cleaned;
  }

  // Leading 0 — assume KSA local
  if (cleaned.startsWith('0')) {
    return '966' + cleaned.slice(1);
  }

  // 9-digit number starting with 5 — assume KSA mobile
  if (cleaned.length === 9 && cleaned.startsWith('5')) {
    return '966' + cleaned;
  }

  // 10-digit number — likely KSA with leading 0 already stripped by previous step
  if (cleaned.length === 10 && cleaned.startsWith('05')) {
    return '966' + cleaned.slice(1);
  }

  // Fallback — return as‑is (may be an already‑formatted international number)
  return cleaned;
}

/** Module‑level per‑tenant message status cache. */
const messageStatusCache: Record<number, Map<string, string>> = {};

/** Per‑tenant WhatsApp service.  Credentials are resolved from the
 * integration_credentials table at call time; there is no process‑wide
 * fallback.  A missing credential throws MissingIntegrationCredentialError.
 * The accessToken is stored in credential.secret; supplementary fields
 * (phoneNumberId, businessAccountId, webhookVerifyToken) are stored in
 * credential.meta as a JSON object. */
export class WhatsAppService {
  private db: Db;
  private tenantId: number;
  private fetchImpl: typeof fetch;
  private optOutKey?: string;
  private rateLimit: { limit: number; windowMs: number };

  constructor(db: Db, tenantId: number, opts: { fetchImpl?: typeof fetch; optOutKey?: string; rateLimit?: { limit: number; windowMs: number } } = {}) {
    this.db = db;
    this.tenantId = tenantId;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.optOutKey = opts.optOutKey;
    this.rateLimit = opts.rateLimit ?? { limit: 30, windowMs: 86_400_000 };
  }
  private gate(to: string, opts?: WhatsAppSendOptions): WhatsAppGateResult {
    const g = assertWhatsAppSendable(this.db, {
      tenantId: this.tenantId, phone: to, leadId: opts?.leadId,
      approvalStatus: opts?.approvalStatus, approved: opts?.approved, optOutKey: this.optOutKey,
    });
    if (!g.ok) return g;
    if (!checkWhatsAppRate(this.tenantId, this.rateLimit.limit, this.rateLimit.windowMs)) {
      return { ok: false, reason: 'whatsapp_rate_limited' };
    }
    return { ok: true };
  }

  /** Factory: create a WhatsAppService scoped to a tenant. */
  static create(db: Db, tenantId: number): WhatsAppService {
    return new WhatsAppService(db, tenantId);
  }

  /** Resolve the active credential for this tenant, or throw a typed error. */
  private getConfig(): WhatsAppConfig {
    const credential = resolveCredential(this.db, this.tenantId, 'whatsapp');
    if (!credential) {
      throw new MissingIntegrationCredentialError(this.tenantId, 'whatsapp');
    }
    const meta = credential.meta as { phoneNumberId?: string; businessAccountId?: string; webhookVerifyToken?: string };
    return {
      phoneNumberId: meta.phoneNumberId ?? '',
      accessToken: credential.secret,
      businessAccountId: meta.businessAccountId ?? '',
      webhookVerifyToken: meta.webhookVerifyToken ?? '',
    } as WhatsAppConfig;
  }

  /** Check whether the service has a credential for this tenant. */
  isConfigured(): boolean {
    try {
      this.getConfig();
      return true;
    } catch {
      return false;
    }
  }

  /** Format a phone number for the WhatsApp API (no +, no spaces, country code prefix). */
  formatPhone(phone: string): string {
    return formatPhone(phone);
  }

  /** Validate a phone number via the WhatsApp Cloud API. */
  async validatePhone(phone: string): Promise<boolean> {
    const config = this.getConfig();
    const formatted = formatPhone(phone);
    try {
      const response = await this.fetchImpl(
        `${WA_BASE_URL}/${config.phoneNumberId}/contacts`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            blocking: 'wait',
            contacts: [`+${formatted}`],
            force_check: true,
          }),
        }
      );
      const data: any = await response.json();
      return data?.contacts?.[0]?.status === 'valid';
    } catch (err: any) {
      console.error('[WhatsApp] validatePhone error:', err.message);
      return false;
    }
  }

  /** Send a plain text message to a phone number. */
  async sendMessage(to: string, text: string, opts?: WhatsAppSendOptions): Promise<WhatsAppMessageResult> {
    const g = this.gate(to, opts);
    if (g.ok === false) return { success: false, error: g.reason };
    const formatted = formatPhone(to);
    const body = {
      messaging_product: 'whatsapp',
      to: formatted,
      type: 'text',
      text: { body: text },
    };

    return this._post(body);
  }

  /** Send a template message. Required for the first outbound message to a contact
   * (outside the 24-hour customer service window). */
  async sendTemplate(
    to: string,
    templateName: string,
    params: string[],
    languageCode = 'ar',
    opts?: WhatsAppSendOptions
  ): Promise<WhatsAppMessageResult> {
    const g = this.gate(to, opts);
    if (g.ok === false) return { success: false, error: g.reason };
    const formatted = formatPhone(to);
    const components: any[] = [];

    if (params.length > 0) {
      components.push({
        type: 'body',
        parameters: params.map((text) => ({ type: 'text', text })),
      });
    }

    const body = {
      messaging_product: 'whatsapp',
      to: formatted,
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
        ...(components.length > 0 && { components }),
      },
    };

    return this._post(body);
  }

  /** Send an image or document by URL. */
  async sendMedia(
    to: string,
    type: 'image' | 'document',
    url: string,
    caption?: string,
    opts?: WhatsAppSendOptions
  ): Promise<WhatsAppMessageResult> {
    const g = this.gate(to, opts);
    if (g.ok === false) return { success: false, error: g.reason };
    const formatted = formatPhone(to);
    const mediaPayload: any = { link: url };
    if (caption) mediaPayload.caption = caption;

    const body = {
      messaging_product: 'whatsapp',
      to: formatted,
      type,
      [type]: mediaPayload,
    };

    return this._post(body);
  }

  /** Mark an incoming message as read (shows double blue ticks to the sender). */
  async markAsRead(messageId: string): Promise<void> {
    const config = this.getConfig();
    try {
      await this.fetchImpl(`${WA_BASE_URL}/${config.phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: messageId,
        }),
      });
    } catch (err: any) {
      console.error('[WhatsApp] markAsRead error:', err.message);
    }
  }

  /** Get the last known delivery status for a message ID. */
  getMessageStatus(messageId: string): string {
    return messageStatusCache[this.tenantId]?.get(messageId) || 'unknown';
  }

  /** Update message status in the per‑tenant cache (called from webhook handler). */
  updateMessageStatus(messageId: string, status: string): void {
    if (!messageStatusCache[this.tenantId]) {
      messageStatusCache[this.tenantId] = new Map<string, string>();
    }
    messageStatusCache[this.tenantId].set(messageId, status);
  }

  // ---- private helpers ----

  private async _post(body: object): Promise<WhatsAppMessageResult> {
    try {
      const config = this.getConfig();
      const response = await this.fetchImpl(
        `${WA_BASE_URL}/${config.phoneNumberId}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        }
      );

      const data: any = await response.json();
      if (!response.ok) {
        const errMsg = data?.error?.message || `HTTP ${response.status}`;
        console.error('[WhatsApp] API error:', errMsg, JSON.stringify(data));
        return { success: false, error: errMsg, raw: data };
      }

      const messageId = data?.messages?.[0]?.id;
      if (messageId) {
        this.updateMessageStatus(messageId, 'sent');
      }
      return { success: true, messageId, raw: data };
    } catch (err: any) {
      console.error('[WhatsApp] Fetch error:', err.message);
      return { success: false, error: err.message };
    }
  }
}
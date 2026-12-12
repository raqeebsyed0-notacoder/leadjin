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

import type Database from 'better-sqlite3';
import { resolveCredential, MissingIntegrationCredentialError } from './integrationCredentials.js';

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

  constructor(db: Db, tenantId: number) {
    this.db = db;
    this.tenantId = tenantId;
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
      const response = await fetch(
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
  async sendMessage(to: string, text: string): Promise<WhatsAppMessageResult> {
    const config = this.getConfig();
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
    languageCode = 'ar'
  ): Promise<WhatsAppMessageResult> {
    const config = this.getConfig();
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
    caption?: string
  ): Promise<WhatsAppMessageResult> {
    const config = this.getConfig();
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
      await fetch(`${WA_BASE_URL}/${config.phoneNumberId}/messages`, {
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
      const response = await fetch(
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
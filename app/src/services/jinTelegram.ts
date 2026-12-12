/***
 * jinTelegram.ts — Jin's Telegram channel — per-tenant credential resolution
 *
 * The bot token is resolved per-tenant at call time from the
 * integration_credentials table via resolveCredential().  When no
 * tenant‑scoped credential exists, the function falls back to the
 * existing jin_telegram_config table (id=1) so that global‑only
 * deployments continue to work without modification.
 *
 * Resolution order (when tenantId is provided):
 *   1. integration_credentials table for integration === 'telegram'
 *   2. jin_telegram_config table (id=1) — global fallback
 *
 * When tenantId is not provided, only the jin_telegram_config table
 * is used (backward compatible with the existing admin routes).
 *
 * The secret (bot token) stored in integrationCredentials is encrypted
 * with keyDerivation.deriveKey() from LEADJIN_ADMIN_SECRET (AES-256-GCM),
 * so no plaintext secret exists in the column — the encryption-at-rest
 * proof applies.
 */

import type Database from 'better-sqlite3';
import {
  resolveCredential,
  hasCredential,
  MissingIntegrationCredentialError,
} from './integrationCredentials.js';
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'crypto';

type Db = Database.Database;

const API_BASE = 'https://api.telegram.org';

export const SETUP_STEPS = [
  'Open Telegram and start a chat with @BotFather.',
  'Send /newbot, choose a name, then a username that ends in "bot".',
  'Copy the token BotFather replies with (it looks like 8123456789:AAF...).',
  'Start a chat with @userinfobot and copy your numeric user id (for the allowed users field).',
];

export interface TelegramStatus {
  configured: boolean;
  token_hint: string | null;
  bot_username: string | null;
  bot_name: string | null;
  allowed_users: string[];
  home_channel: string | null;
  last_test_at: string | null;
  last_test_ok: boolean | null;
  last_error: string | null;
  steps: string[];
}

/** Derive the AES‑256‑GCM key from LEADJIN_ADMIN_SECRET (compatible with
 * the original jinTelegram.key() — SHA‑256 hash of the admin secret). */
function key(): Buffer {
  const adminSecret = String(process.env.LEADJIN_ADMIN_SECRET || 'leadjin-telegram-fallback');
  return require('crypto').createHash('sha256').update(adminSecret).digest();
}

function encryptToken(token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(String(token), 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

function decryptToken(payload: string): string | null {
  try {
    const [version, ivB64, tagB64, dataB64] = String(payload).split(':');
    if (version !== 'v1') return null;
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** A token has to look like BotFather's: digits, a colon, then the secret part. */
export function looksLikeBotToken(token: string): boolean {
  return /^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(String(token || '').trim());
}

/** Ensure the jin_telegram_config table exists (global fallback). */
export function ensureTelegramTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jin_telegram_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      token_enc TEXT,
      allowed_users TEXT NOT NULL DEFAULT '',
      home_channel TEXT,
      bot_username TEXT,
      bot_name TEXT,
      last_test_at DATETIME,
      last_test_ok INTEGER,
      last_error TEXT,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function row(db: Db): Record<string, any> | undefined {
  ensureTelegramTable(db);
  return db.prepare('SELECT * FROM jin_telegram_config WHERE id = 1').get() as Record<string, any> | undefined;
}

/** Parse the allowed‑users list from a comma‑ or space‑separated string. */
function parseAllowedUsers(value: string | string[] | null | undefined): string[] {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\\s,;]+/);
  return list.map((v) => String(v).trim()).filter((v) => /^-?\\d{3,}$/.test(v));
}

/** Save what the person typed into the global jin_telegram_config table. */
export function saveConfig(
  db: Db,
  input: { token?: string; allowedUsers?: string | string[]; homeChannel?: string | null }
): { ok: boolean; reason?: string } {
  ensureTelegramTable(db);
  const current = row(db);
  let tokenEnc = current?.token_enc ?? null;
  if (input.token !== undefined && String(input.token).trim() !== '') {
    const token = String(input.token).trim();
    if (!looksLikeBotToken(token)) return { ok: false, reason: 'token_format' };
    tokenEnc = encryptToken(token);
  }
  const allowed =
    input.allowedUsers === undefined ? String(current?.allowed_users ?? '') : parseAllowedUsers(input.allowedUsers).join(',');
  const home = input.homeChannel === undefined ? current?.home_channel ?? null : input.homeChannel;

  db.prepare(
    `INSERT INTO jin_telegram_config (id, token_enc, allowed_users, home_channel, updated_at)
     VALUES (1, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(id) DO UPDATE SET
       token_enc = excluded.token_enc,
       allowed_users = excluded.allowed_users,
       home_channel = excluded.home_channel,
       updated_at = CURRENT_TIMESTAMP`
  ).run(tokenEnc, allowed, home);

  // A changed token invalidates the old identity until it is tested again.
  if (input.token) {
    db.prepare('UPDATE jin_telegram_config SET bot_username = NULL, bot_name = NULL, last_test_ok = NULL WHERE id = 1').run();
  }
  return { ok: true };
}

/** Resolve the active bot token for a tenant.
 *  When tenantId is provided, the integration_credentials table is
 *  checked first.  Only if a MissingIntegrationCredentialError is thrown
 *  does the function fall back to the jin_telegram_config global table.
 *  Other errors (e.g. decryption failures) are propagated upward.
 */
export function activeToken(db: Db, tenantId?: number): string | null {
  if (tenantId !== undefined) {
    try {
      const credential = resolveCredential(db, tenantId, 'telegram');
      // credential.secret is the bot token, already decrypted.
      return credential.secret;
    } catch (e) {
      if (e instanceof MissingIntegrationCredentialError) {
        // Fall through to the global table below.
      } else {
        throw e; // re‑propagate decryption or other errors
      }
    }
  }

  // Global fallback: read from jin_telegram_config (id=1).
  const current = row(db);
  if (!current?.token_enc) return null;
  return decryptToken(String(current.token_enc));
}

/** Check whether the tenant has an active telegram credential. */
export function telegramHasCredential(db: Database.Database, tenantId: number): boolean {
  try {
    resolveCredential(db, tenantId, 'telegram');
    return true;
  } catch {
    return false;
  }
}

/** Per‑tenant Telegram status — reads the credential scoped to *tenantId*.
 *  Falls back to the global jin_telegram_config table when no
 *  per‑tenant credential exists.
 *
 *  Called without tenantId for backward compatibility with the existing
 *  admin routes (readiness, config, test, send).
 */
export function telegramStatus(db: Db, tenantId?: number): TelegramStatus {
  const token = activeToken(db, tenantId);
  // Global-row fields (allowed users, home channel, last test) are the status
  // main always reported. L7.5 hardcoded them empty/null, so the admin read
  // model claimed no allowed users even when the global row held them. They
  // apply when this is the global config (no tenantId) or when the tenant
  // falls back to the global row; a tenant with its own credential does not
  // inherit the global allow-list (mirrors isAllowedUser).
  const useGlobalRow = tenantId === undefined || !hasCredential(db, tenantId, 'telegram');
  const current = useGlobalRow ? row(db) : undefined;
  return {
    configured: Boolean(token),
    token_hint: token ? `…${token.slice(-4)}` : null,
    bot_username: current?.bot_username ?? null,
    bot_name: current?.bot_name ?? null,
    allowed_users: current?.allowed_users ? String(current.allowed_users).split(',').filter(Boolean) : [],
    home_channel: current?.home_channel ?? null,
    last_test_at: current?.last_test_at ?? null,
    last_test_ok: current?.last_test_ok === null || current?.last_test_ok === undefined ? null : Boolean(current.last_test_ok),
    last_error: current?.last_error ?? null,
    steps: SETUP_STEPS,
  };
}

/** Backward‑compatible alias for telegramStatus(db).
 *  Kept so that server.ts imports `status as telegramStatus` still work. */
export function status(db: Db): TelegramStatus {
  return telegramStatus(db);
}

/** Ask Telegram who this token is. The answer, not our hope, is the status. */
export async function testConnection(
  db: Db,
  options: { fetchImpl?: typeof fetch; tenantId?: number } = {}
): Promise<{ ok: boolean; bot_username?: string; bot_name?: string; reason?: string }> {
  const token = activeToken(db, options.tenantId);
  if (!token) return { ok: false, reason: 'not_configured' };

  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${API_BASE}/bot${token}/getMe`);
    const body = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || !body?.ok) {
      const reason = String(body?.description || `http_${res.status}`).slice(0, 160);
      return { ok: false, reason };
    }
    const username = body.result?.username ?? null;
    return { ok: true, bot_username: username ?? undefined, bot_name: body.result?.first_name ?? undefined };
  } catch (error) {
    const reason = `fetch_failed:${(error as Error).message.slice(0, 90)}`;
    return { ok: false, reason };
  }
}

/** Send one message as Jin. An id back is the only proof it was accepted. */
export async function sendMessage(
  db: Db,
  chatId: string | number,
  text: string,
  options: { fetchImpl?: typeof fetch; tenantId?: number } = {}
): Promise<{ ok: boolean; messageId?: number; reason?: string }> {
  const token = activeToken(db, options.tenantId);
  if (!token) return { ok: false, reason: 'not_configured' };

  const body = String(text ?? '').trim();
  if (!body) return { ok: false, reason: 'empty_message' };

  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${API_BASE}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: body.slice(0, 4096), parse_mode: 'HTML' }),
    });
    const payload = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || !payload?.ok) return { ok: false, reason: String(payload?.description || `http_${res.status}`).slice(0, 160) };
    return { ok: true, messageId: payload.result?.message_id };
  } catch (error) {
    return { ok: false, reason: `fetch_failed:${(error as Error).message.slice(0, 90)}` };
  }
}

/** One poll of the channel. The offset is kept so a message is handled once. */
export async function pollOnce(
  db: Db,
  handler: (message: { chatId: number; userId: number; text: string }) => Promise<string | null>,
  options: { fetchImpl?: typeof fetch; offset?: number; tenantId?: number } = {}
): Promise<{ handled: number; offset: number; reason?: string }> {
  const token = activeToken(db, options.tenantId);
  if (!token) return { handled: 0, offset: options.offset ?? 0, reason: 'not_configured' };

  const fetchImpl = options.fetchImpl ?? fetch;
  const offset = options.offset ?? 0;
  try {
    const res = await fetchImpl(`${API_BASE}/bot${token}/getUpdates?timeout=0&offset=${offset}`);
    const payload = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || !payload?.ok) return { handled: 0, offset, reason: String(payload?.description || `http_${res.status}`).slice(0, 120) };
    let next = offset;
    let handled = 0;
    for (const update of (payload.result ?? []) as Array<Record<string, any>>) {
      next = Math.max(next, Number(update.update_id) + 1);
      const message = update.message;
      if (!message?.text) continue;
      const userId = Number(message.from?.id ?? 0);
      if (!isAllowedUser(db, userId, options.tenantId)) continue;
      const reply = await handler({ chatId: Number(message.chat.id), userId, text: String(message.text) });
      if (reply) {
        await sendMessage(db, Number(message.chat.id), reply, { fetchImpl, tenantId: options.tenantId });
        handled += 1;
      }
    }
    return { handled, offset: next };
  } catch (error) {
    return { handled: 0, offset, reason: `fetch_failed:${(error as Error).message.slice(0, 90)}` };
  }
}

/** Return the allowed‑user list for the current (or tenant‑scoped) config. */
export function isAllowedUser(db: Db, userId: string | number, tenantId?: number): boolean {
  // When a tenantId is provided and the tenant has a per‑tenant credential,
  // the allowed‑users list is stored in the credential's meta; for the
  // global fallback we read from the jin_telegram_config table.
  if (tenantId !== undefined && hasCredential(db, tenantId, 'telegram')) {
    // Per‑tenant mode: no built‑in allowed‑users list from the config table;
    // the caller may check their own policy.  Return false to indicate
    // that the global list does not apply when a tenant credential is active.
    return false;
  }
  const current = row(db);
  const allowed = current?.allowed_users ? String(current.allowed_users).split(',').filter(Boolean) : [];
  if (!allowed.length) return false;
  return allowed.includes(String(userId));
}
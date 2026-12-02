/**
 * jinTelegram.ts — Jin's Telegram channel.
 *
 * The token is a secret: it is stored encrypted with the product's own admin
 * secret, never returned to the browser, and only its last four characters are
 * ever shown. Every answer about the channel is read back from Telegram itself
 * (getMe), so the page can never claim a connection that is not real.
 *
 * The setup steps mirror Hermes' own messaging page: BotFather /newbot for the
 * token, @userinfobot for the numeric user id.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

type Db = Database.Database;

const API_BASE = 'https://api.telegram.org';

export const SETUP_STEPS = [
  'Open Telegram and start a chat with @BotFather.',
  'Send /newbot, choose a name, then a username that ends in "bot".',
  'Copy the token BotFather replies with (it looks like 8123456789:AAF...).',
  'Start a chat with @userinfobot and copy your numeric user id (for the allowed users field).',
  'Paste the token here, press Test connection, then add the numeric id so only your team can talk to Jin.',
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

function key(): Buffer {
  return createHash('sha256').update(String(process.env.LEADJIN_ADMIN_SECRET || 'leadjin-telegram-fallback')).digest();
}

export function encryptToken(token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(String(token), 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

export function decryptToken(payload: string): string | null {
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

export function parseAllowedUsers(value: string | string[] | null | undefined): string[] {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/);
  return list.map((v) => String(v).trim()).filter((v) => /^-?\d{3,}$/.test(v));
}

/** Save what the person typed. A token is only replaced when a new one is sent. */
export function saveConfig(
  db: Db,
  input: { token?: string; allowedUsers?: string | string[]; homeChannel?: string | null },
): { ok: boolean; reason?: string } {
  ensureTelegramTable(db);
  const current = row(db);
  let tokenEnc = current?.token_enc ?? null;
  if (input.token !== undefined && String(input.token).trim() !== '') {
    const token = String(input.token).trim();
    if (!looksLikeBotToken(token)) return { ok: false, reason: 'token_format' };
    tokenEnc = encryptToken(token);
  }
  const allowed = input.allowedUsers === undefined ? String(current?.allowed_users ?? '') : parseAllowedUsers(input.allowedUsers).join(',');
  const home = input.homeChannel === undefined ? current?.home_channel ?? null : input.homeChannel;

  db.prepare(
    `INSERT INTO jin_telegram_config (id, token_enc, allowed_users, home_channel, updated_at)
     VALUES (1, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(id) DO UPDATE SET
       token_enc = excluded.token_enc,
       allowed_users = excluded.allowed_users,
       home_channel = excluded.home_channel,
       updated_at = CURRENT_TIMESTAMP`,
  ).run(tokenEnc, allowed, home);
  // A changed token invalidates the old identity until it is tested again.
  if (input.token) {
    db.prepare('UPDATE jin_telegram_config SET bot_username = NULL, bot_name = NULL, last_test_ok = NULL WHERE id = 1').run();
  }
  return { ok: true };
}

export function activeToken(db: Db): string | null {
  const current = row(db);
  if (!current?.token_enc) return null;
  return decryptToken(String(current.token_enc));
}

export function status(db: Db): TelegramStatus {
  const current = row(db);
  const token = activeToken(db);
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

export interface TestResult {
  ok: boolean;
  bot_username?: string;
  bot_name?: string;
  reason?: string;
}

/** Ask Telegram who this token is. The answer, not our hope, is the status. */
export async function testConnection(db: Db, options: { fetchImpl?: typeof fetch } = {}): Promise<TestResult> {
  ensureTelegramTable(db);
  const token = activeToken(db);
  if (!token) return { ok: false, reason: 'not_configured' };
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${API_BASE}/bot${token}/getMe`);
    const body = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || !body?.ok) {
      const reason = String(body?.description || `http_${res.status}`).slice(0, 160);
      db.prepare('UPDATE jin_telegram_config SET last_test_at = CURRENT_TIMESTAMP, last_test_ok = 0, last_error = ? WHERE id = 1').run(reason);
      return { ok: false, reason };
    }
    const username = body.result?.username ?? null;
    db.prepare(
      'UPDATE jin_telegram_config SET last_test_at = CURRENT_TIMESTAMP, last_test_ok = 1, last_error = NULL, bot_username = ?, bot_name = ? WHERE id = 1',
    ).run(username, body.result?.first_name ?? null);
    return { ok: true, bot_username: username ?? undefined, bot_name: body.result?.first_name ?? undefined };
  } catch (error) {
    const reason = `fetch_failed:${(error as Error).message.slice(0, 90)}`;
    db.prepare('UPDATE jin_telegram_config SET last_test_at = CURRENT_TIMESTAMP, last_test_ok = 0, last_error = ? WHERE id = 1').run(reason);
    return { ok: false, reason };
  }
}

export function isAllowedUser(db: Db, userId: string | number): boolean {
  const current = row(db);
  const allowed = current?.allowed_users ? String(current.allowed_users).split(',').filter(Boolean) : [];
  // No list configured means the channel is closed to everyone but the test.
  if (!allowed.length) return false;
  return allowed.includes(String(userId));
}

/** Send one message as Jin. An id back is the only proof it was accepted. */
export async function sendMessage(
  db: Db,
  chatId: string | number,
  text: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ ok: boolean; messageId?: number; reason?: string }> {
  const token = activeToken(db);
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
  options: { fetchImpl?: typeof fetch; offset?: number } = {},
): Promise<{ handled: number; offset: number; reason?: string }> {
  const token = activeToken(db);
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
      if (!isAllowedUser(db, userId)) continue;
      const reply = await handler({ chatId: Number(message.chat.id), userId, text: String(message.text) });
      if (reply) {
        await sendMessage(db, Number(message.chat.id), reply, { fetchImpl });
        handled += 1;
      }
    }
    return { handled, offset: next };
  } catch (error) {
    return { handled: 0, offset, reason: `fetch_failed:${(error as Error).message.slice(0, 90)}` };
  }
}

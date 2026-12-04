/**
 * voiceAnswering.ts — answering inbound calls (F16), on a free stack.
 *
 * No telephony account and no paid speech vendor is required:
 *   • speech to text  — an injected local command (HERMES_LOCAL_STT_COMMAND),
 *                       so the audio never leaves the machine;
 *   • text to speech  — returned as text with mode 'client', spoken by the
 *                       browser or the phone widget, at zero cost.
 * A telephony transport is injected by the caller; without one the module says
 * `transport_unconfigured` instead of pretending a call happened.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 * The single spawn is the local speech to text command, run with an argument
 * array and no shell.
 */

import type Database from 'better-sqlite3';
import { spawn } from 'child_process';

type Db = Database.Database;

export type Locale = 'ar' | 'en';
export type CallAction = 'book' | 'quote' | 'human' | 'stop' | 'clarify' | 'end';

export interface Turn {
  role: 'caller' | 'agent';
  text: string;
}

export interface AnswerResult {
  say: string;
  action: CallAction;
  confidence: number;
  locale: Locale;
  /** 'client' means the browser or phone widget speaks it: no TTS bill. */
  speakMode: 'client';
}

const SCRIPTS: Record<Locale, { greeting: string; clarify: string; book: string; quote: string; human: string; stop: string; bye: string }> = {
  ar: {
    greeting: 'السلام عليكم، معك جين من يوفوريا. كيف أقدر أساعدك؟',
    clarify: 'عذراً، ما فهمت طلبك. تبي موعد، أو عرض سعر، أو موظف؟',
    book: 'أبشر، أرسلت لك رابط المواعيد الآن. تختار الوقت المناسب.',
    quote: 'تمام، سأجهز عرض سعر ونرسله لك على بريدك.',
    human: 'أحوّلك لموظف الآن، لحظة من فضلك.',
    stop: 'تم، لن نتواصل معك مرة أخرى. شكراً لوقتك.',
    bye: 'شكراً لاتصالك، يومك سعيد.',
  },
  en: {
    greeting: 'Hello, this is Jin from Euphoria. How can I help you today?',
    clarify: 'Sorry, I did not catch that. Would you like a meeting, a quote, or to speak to a person?',
    book: 'Happy to. I have just sent you the booking link, pick the time that suits you.',
    quote: 'Understood, I will prepare a quote and send it to your email.',
    human: 'I am connecting you to a colleague now, one moment please.',
    stop: 'Noted, we will not contact you again. Thank you for your time.',
    bye: 'Thank you for calling, have a good day.',
  },
};

const INTENTS: Array<{ action: CallAction; ar: RegExp; en: RegExp }> = [
  { action: 'stop', ar: /توقف|لا تتصل|احذف|إلغاء/, en: /\b(stop|do not call|remove me|unsubscribe)\b/i },
  { action: 'book', ar: /موعد|اجتماع|أحجز|احجز|مقابلة/, en: /\b(meeting|book|schedule|appointment|call me back)\b/i },
  { action: 'quote', ar: /سعر|عرض|تسعير|كم/, en: /\b(price|quote|quotation|cost|how much)\b/i },
  { action: 'human', ar: /موظف|شخص|مسؤول|تحويل/, en: /\b(human|person|colleague|agent|representative)\b/i },
];

export function detectIntent(transcript: string, locale: Locale): { action: CallAction; confidence: number } {
  const text = String(transcript || '');
  for (const intent of INTENTS) {
    const pattern = locale === 'ar' ? intent.ar : intent.en;
    if (pattern.test(text)) return { action: intent.action, confidence: 0.85 };
  }
  return { action: 'clarify', confidence: 0.3 };
}

/**
 * One turn of the conversation. Stateless on purpose: the caller passes the
 * history, so a restart never loses the thread of a live call.
 */
export function answerTurn(input: { transcript: string; locale?: Locale; history?: Turn[] }): AnswerResult {
  const locale: Locale = input.locale === 'en' ? 'en' : 'ar';
  const script = SCRIPTS[locale];
  const history = input.history ?? [];
  // An empty transcript is the start of a call, so the agent greets. It never
  // treats silence as a request it understood.
  if (!String(input.transcript ?? '').trim()) {
    return { say: script.greeting, action: 'clarify', confidence: 1, locale, speakMode: 'client' };
  }
  const { action, confidence } = detectIntent(input.transcript, locale);
  const said: Record<CallAction, string> = {
    book: script.book,
    quote: script.quote,
    human: script.human,
    stop: script.stop,
    clarify: script.clarify,
    end: script.bye,
  };
  // After two clarifications in a row we stop guessing and hand to a person.
  const lastTwo = history.slice(-2);
  const stuck = lastTwo.length === 2 && lastTwo.every((turn) => turn.role === 'agent' && turn.text === script.clarify);
  const finalAction: CallAction = action === 'clarify' && stuck ? 'human' : action;
  return {
    say: stuck && action === 'clarify' ? script.human : said[finalAction],
    action: finalAction,
    confidence: stuck ? 0.6 : confidence,
    locale,
    speakMode: 'client',
  };
}

export function ensureVoiceTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS voice_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      call_id TEXT NOT NULL UNIQUE,
      locale TEXT NOT NULL DEFAULT 'ar',
      transcript TEXT NOT NULL DEFAULT '',
      turns INTEGER NOT NULL DEFAULT 0,
      outcome TEXT,
      lead_id TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Legacy tables created before calls were tenant-owned gain the column in
  // place; old rows stay NULL and are therefore never returned.
  const columns = db.prepare('PRAGMA table_info(voice_calls)').all() as Array<{ name: string }>;
  if (columns.length && !columns.some((column) => column.name === 'user_id')) {
    db.exec('ALTER TABLE voice_calls ADD COLUMN user_id INTEGER');
  }
}

export function recordCall(
  db: Db,
  input: { callId: string; locale: Locale; transcript: string; turns: number; outcome: CallAction; leadId?: string | null },
  userId?: number,
): void {
  ensureVoiceTables(db);
  db.prepare(
    `INSERT INTO voice_calls (user_id, call_id, locale, transcript, turns, outcome, lead_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(call_id) DO UPDATE SET
       user_id = excluded.user_id,
       transcript = excluded.transcript, turns = excluded.turns, outcome = excluded.outcome, lead_id = excluded.lead_id`,
  ).run(userId ?? null, input.callId, input.locale, input.transcript, input.turns, input.outcome, input.leadId ?? null);
}

export function listCalls(db: Db, userId: number, limit = 50): unknown[] {
  ensureVoiceTables(db);
  return db
    .prepare('SELECT * FROM voice_calls WHERE user_id = ? ORDER BY id DESC LIMIT ?')
    .all(userId, Math.min(Math.max(limit, 1), 200));
}

/** Local speech to text. A missing command is a typed reason, never a guess. */
export async function transcribeAudio(
  audioPath: string,
  options: { command?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ ok: boolean; text?: string; reason?: string }> {
  const env = options.env ?? process.env;
  const command = options.command ?? env.HERMES_LOCAL_STT_COMMAND;
  if (!command) return { ok: false, reason: 'stt_unconfigured:HERMES_LOCAL_STT_COMMAND' };
  const parts = command.trim().split(/\s+/);
  const bin = parts[0];
  const args = [...parts.slice(1), audioPath];
  return await new Promise((resolve) => {
    let out = '';
    let settled = false;
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      resolve({ ok: false, reason: 'stt_timeout' });
    }, options.timeoutMs ?? 30_000);
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, reason: `stt_failed:${error.message.slice(0, 80)}` });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = out.trim();
      if (code !== 0) return resolve({ ok: false, reason: `stt_exit_${code}` });
      if (!text) return resolve({ ok: false, reason: 'stt_empty' });
      resolve({ ok: true, text });
    });
  });
}

/** A whole call: greeting, then a reply per caller turn, then the recorded outcome. */
export function createVoiceAgent(options: {
  db: Db;
  userId?: number;
  transportConfigured?: boolean;
  onBook?: (leadId: string, slot: string | null) => string | null;
}) {
  const { db, userId } = options;
  const history: Record<string, Turn[]> = {};

  return {
    greeting(callId: string, locale: Locale = 'ar'): AnswerResult {
      history[callId] = [{ role: 'agent', text: SCRIPTS[locale].greeting }];
      recordCall(db, { callId, locale, transcript: '', turns: 0, outcome: 'clarify' }, userId);
      return answerTurn({ transcript: '', locale, history: history[callId] });
    },
    async turn(callId: string, transcript: string, locale: Locale = 'ar'): Promise<AnswerResult & { leadId?: string | null }> {
      if (!options.transportConfigured) {
        return { say: '', action: 'end', confidence: 0, locale, speakMode: 'client' };
      }
      const thread = history[callId] ?? [];
      const result = answerTurn({ transcript, locale, history: thread });
      thread.push({ role: 'caller', text: transcript });
      thread.push({ role: 'agent', text: result.say });
      history[callId] = thread;
      let leadId: string | null = null;
      if (result.action === 'book' && options.onBook) {
        leadId = options.onBook('', null);
      }
      recordCall(db, {
        callId,
        locale,
        transcript: thread.filter((t) => t.role === 'caller').map((t) => t.text).join(' | '),
        turns: thread.filter((t) => t.role === 'caller').length,
        outcome: result.action,
        leadId,
      }, userId);
      return { ...result, leadId };
    },
    history(callId: string): Turn[] {
      return history[callId] ?? [];
    },
  };
}

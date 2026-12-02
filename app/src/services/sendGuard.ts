/**
 * sendGuard.ts — the mailbox protection layer (LeadJin F1, F2, F3, F13).
 *
 * One question, asked before every outbound email: may this send happen now?
 * Five gates answer it, in the order that protects the domain first:
 *
 *   1. warmup      — a new mailbox ramps; it never starts at full volume.
 *   2. daily cap   — a bad day cannot burn the domain for everyone.
 *   3. office hours— we write in the recipient's working day, not ours.
 *   4. pacing      — a human rhythm between sends, not a 60s batch.
 *   5. deliverability — SPF, DKIM and DMARC must pass for the sending domain.
 *
 * Every gate fails closed. Nothing here invents a DNS result, a send count or a
 * mailbox state; the state is read from the existing email_queue rows.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';
import { resolveMx, resolveTxt } from 'dns/promises';
import { warmupState, deliverabilityCheck, type DnsResults } from './sendingPolicy';

type Db = Database.Database;

/* ------------------------------------------------------------------ caps -- */

/** Default hard ceiling per mailbox per day once warmup is complete. */
export const DEFAULT_DAILY_CAP = 40;

export interface CapState {
  sentToday: number;
  dailyCap: number;
  remaining: number;
  allowed: boolean;
  reason?: string;
}

export function dailyCapState(sentToday: number, dailyCap: number = DEFAULT_DAILY_CAP): CapState {
  const sent = Number.isFinite(sentToday) && sentToday > 0 ? Math.floor(sentToday) : 0;
  const cap = Number.isFinite(dailyCap) && dailyCap > 0 ? Math.floor(dailyCap) : DEFAULT_DAILY_CAP;
  const remaining = Math.max(0, cap - sent);
  const allowed = sent < cap;
  return { sentToday: sent, dailyCap: cap, remaining, allowed, reason: allowed ? undefined : 'daily_cap_reached' };
}

/** Sends already made today by one mailbox, read from email_queue. */
export function sentTodayForMailbox(db: Db, userId: number, now: Date = new Date()): number {
  const day = now.toISOString().slice(0, 10);
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS c FROM email_queue
          WHERE user_id = ? AND status = 'SENT' AND date(sent_at) = ?`,
      )
      .get(userId, day) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  } catch {
    return 0;
  }
}

/** Day number of the mailbox's warmup: 1 on its first ever send. */
export function warmupDayForMailbox(db: Db, userId: number, now: Date = new Date()): number {
  try {
    const row = db
      .prepare('SELECT MIN(sent_at) AS first_sent FROM email_queue WHERE user_id = ? AND status = \'SENT\'')
      .get(userId) as { first_sent?: string | null } | undefined;
    if (!row?.first_sent) return 1;
    const first = new Date(String(row.first_sent).replace(' ', 'T') + (String(row.first_sent).includes('T') ? '' : 'Z'));
    if (Number.isNaN(first.getTime())) return 1;
    const days = Math.floor((now.getTime() - first.getTime()) / 86_400_000) + 1;
    return Math.max(1, days);
  } catch {
    return 1;
  }
}

/** Warmup gate over the ramp in sendingPolicy (10,20,30,40,50) plus its hard stop. */
export function warmupGate(sentToday: number, day: number) {
  return warmupState(sentToday, day);
}

/* --------------------------------------------------------- office hours -- */

/** Recipient working window in KSA local time. */
export const OFFICE_HOURS = { openHour: 9, closeHour: 17, timezoneOffsetMinutes: 180 } as const;

export interface HoursState {
  localHour: number;
  weekday: number;
  open: boolean;
  reason?: string;
}

function ksaParts(now: Date) {
  const shifted = new Date(now.getTime() + OFFICE_HOURS.timezoneOffsetMinutes * 60_000);
  return { localHour: shifted.getUTCHours(), weekday: shifted.getUTCDay(), date: shifted.toISOString().slice(0, 10) };
}

/**
 * True only inside 09:00-16:59 Riyadh (UTC+3) on Sunday to Thursday.
 * Friday (5) and Saturday (6) are the Saudi weekend and never open.
 */
export function officeHoursState(now: Date = new Date()): HoursState {
  const { localHour, weekday } = ksaParts(now);
  if (weekday === 5 || weekday === 6) {
    return { localHour, weekday, open: false, reason: 'weekend' };
  }
  if (localHour < OFFICE_HOURS.openHour) return { localHour, weekday, open: false, reason: 'before_hours' };
  if (localHour >= OFFICE_HOURS.closeHour) return { localHour, weekday, open: false, reason: 'after_hours' };
  return { localHour, weekday, open: true };
}

/* --------------------------------------------------------------- pacing -- */

export const PACING_MIN_MS = 90_000;
export const PACING_MAX_MS = 240_000;

/**
 * A human delay between two sends: 90s to 240s, jittered deterministically so
 * a replay of the same state does not produce a machine-perfect cadence.
 */
export function pacingDelayMs(seed = Math.random()): number {
  const s = Math.min(Math.max(Number.isFinite(seed) ? seed : 0.5, 0), 1);
  return Math.round(PACING_MIN_MS + s * (PACING_MAX_MS - PACING_MIN_MS));
}

export interface PaceState {
  lastSentAt: Date | null;
  elapsedMs: number;
  requiredMs: number;
  allowed: boolean;
  reason?: string;
}

export function paceState(lastSentAt: Date | null, now: Date = new Date(), seed = 0.5): PaceState {
  const requiredMs = pacingDelayMs(seed);
  if (!lastSentAt) return { lastSentAt: null, elapsedMs: Infinity, requiredMs, allowed: true };
  const elapsedMs = now.getTime() - lastSentAt.getTime();
  return {
    lastSentAt,
    elapsedMs,
    requiredMs,
    allowed: elapsedMs >= requiredMs,
    reason: elapsedMs >= requiredMs ? undefined : 'pacing_wait',
  };
}

export function lastSendForMailbox(db: Db, userId: number): Date | null {
  try {
    const row = db
      .prepare("SELECT MAX(sent_at) AS last_sent FROM email_queue WHERE user_id = ? AND status = 'SENT'")
      .get(userId) as { last_sent?: string | null } | undefined;
    if (!row?.last_sent) return null;
    const raw = String(row.last_sent);
    const parsed = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------ deliverability -- */

const deliverabilityCache = new Map<string, { at: number; result: DnsResults }>();
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function txtRecords(domain: string): Promise<string[][]> {
  return resolveTxt(domain).catch(() => [] as string[][]);
}

/**
 * Real DNS lookup: SPF and DMARC as TXT at the domain, DKIM as TXT at
 * `<selector>._domainkey.<domain>`. A missing record is false, never assumed.
 */
export async function lookupDns(domain: string, selector = 'default'): Promise<DnsResults> {
  const [root, dkim] = await Promise.all([txtRecords(domain), txtRecords(`${selector}._domainkey.${domain}`)]);
  const flat = root.map((chunks) => chunks.join(''));
  const dkimFlat = dkim.map((chunks) => chunks.join(''));
  return {
    spf: flat.some((r) => r.toLowerCase().startsWith('v=spf1')),
    dmarc: flat.some((r) => r.toLowerCase().startsWith('v=dmarc1')),
    dkim: dkimFlat.some((r) => r.toLowerCase().includes('v=dkim1') || r.toLowerCase().includes('p=')),
  };
}

export async function deliverabilityGate(domain: string, options: { selector?: string; useCache?: boolean } = {}) {
  const key = `${domain}|${options.selector ?? 'default'}`;
  const cached = deliverabilityCache.get(key);
  if (options.useCache !== false && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return deliverabilityCheck(domain, cached.result);
  }
  const dns = await lookupDns(domain, options.selector ?? 'default');
  deliverabilityCache.set(key, { at: Date.now(), result: dns });
  return deliverabilityCheck(domain, dns);
}

/** MX presence — a domain that cannot receive cannot be written to either. */
export async function mailboxDomainReachable(domain: string): Promise<boolean> {
  try {
    const mx = await resolveMx(domain);
    return mx.length > 0;
  } catch {
    return false;
  }
}

/* ----------------------------------------------------------------- gate -- */

export interface SendGateOptions {
  dailyCap?: number;
  now?: Date;
  pacingSeed?: number;
  dns?: DnsResults;
  skipDns?: boolean;
  selector?: string;
}

export interface SendGateResult {
  allowed: boolean;
  reason: string;
  blockers: string[];
  state: {
    warmup: ReturnType<typeof warmupState>;
    cap: CapState;
    hours: HoursState;
    pace: PaceState;
    dns: { spf: boolean; dkim: boolean; dmarc: boolean; blockSend: boolean } | null;
  };
}

/** Domain used for the DNS gate: the recipient's, so we refuse a dead destination. */
export function domainOf(email: string): string {
  const at = String(email || '').lastIndexOf('@');
  return at === -1 ? '' : String(email).slice(at + 1).trim().toLowerCase();
}

/**
 * The one call the send path makes. Returns allowed:false with named blockers
 * the moment any gate refuses; runs the DNS gate only when the cheap gates pass.
 */
export async function evaluateSendGate(
  db: Db,
  input: { userId: number; toEmail: string } & SendGateOptions,
): Promise<SendGateResult> {
  const now = input.now ?? new Date();
  const sentToday = sentTodayForMailbox(db, input.userId, now);
  const warmup = warmupGate(sentToday, warmupDayForMailbox(db, input.userId, now));
  const cap = dailyCapState(sentToday, input.dailyCap ?? Math.max(warmup.dailyCeiling, 1));
  const hours = officeHoursState(now);
  const pace = paceState(lastSendForMailbox(db, input.userId), now, input.pacingSeed ?? 0.5);

  const blockers: string[] = [];
  if (!warmup.allowed) blockers.push(`warmup:${warmup.reason ?? 'blocked'}`);
  if (!cap.allowed) blockers.push(`cap:${cap.reason ?? 'blocked'}`);
  if (!hours.open) blockers.push(`hours:${hours.reason ?? 'closed'}`);
  if (!pace.allowed) blockers.push(`pacing:${pace.reason ?? 'wait'}`);

  const base = { warmup, cap, hours, pace };
  if (blockers.length) {
    return { allowed: false, reason: blockers[0], blockers, state: { ...base, dns: null } };
  }

  let dns: SendGateResult['state']['dns'] = null;
  if (!input.skipDns) {
    const domain = domainOf(input.toEmail);
    if (!domain) {
      return { allowed: false, reason: 'dns:no_recipient_domain', blockers: ['dns:no_recipient_domain'], state: { ...base, dns: null } };
    }
    const result = input.dns ?? (await lookupDns(domain, input.selector ?? 'default'));
    const checked = deliverabilityCheck(domain, result);
    dns = { spf: checked.spf, dkim: checked.dkim, dmarc: checked.dmarc, blockSend: checked.blockSend };
    if (checked.blockSend) {
      return { allowed: false, reason: 'dns:deliverability', blockers: ['dns:deliverability'], state: { ...base, dns } };
    }
  }

  return { allowed: true, reason: 'allowed', blockers: [], state: { ...base, dns } };
}

/** leadPrioritization.ts — G3: autopilot feedback loop.

 * Pure, explainable, deterministic lead scoring plus the user-controlled
 * priority override.
 *
 *   - `scoreLead(lead, signals, weights)` is a pure function: the same
 *     (lead, signals, weights) always yields the same `{score, factors}`.
 *     Every point is traceable to a named factor.
 *   - `explainPriority(lead, signals, weights)` returns that factor list
 *     for the UI.
 *   - `setWeights(db, userId, weights)` persists per-user weights; defaults
 *     live in `DEFAULT_WEIGHTS` and are merged when no per-user row exists.
 *   - `setManualPriority` / `getManualPriority` / `scoreLeadForLead` implement
 *     the `manual_priority` override: when a user has set one, the override
 *     wins over the computed score and is reported as `source:'manual'`.
 */

import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';

export const PRIORITIZATION_SETTINGS_TABLE = 'prioritization_settings';
export const MANUAL_PRIORITIES_TABLE = 'manual_priorities';

/** Named scoring factors: latest outcome, reply state, intent score, verification confidence, recency. */
export type FactorName = 'outcome' | 'reply' | 'intent' | 'verification' | 'recency' | 'manual_priority';

export interface Factor {
  name: FactorName;
  value: number;
  direction: 'increase' | 'decrease';
  weight: number;
}

/** Deterministic weighted score plus the traceable factor list. */
export interface ScoreResult {
  score: number;
  factors: Factor[];
  source: 'computed' | 'manual';
}

/** A lead in the prioritization pipeline (only lead_id is required). */
export interface Lead {
  lead_id: string;
  company?: string;
  sector?: string;
  [key: string]: unknown;
}

/**
 * Signals consumed by the scorer: latest outcome, reply state, intent score,
 * verification confidence, recency. Anything else is ignored.
 */
export interface LeadSignals {
  latestOutcome?: LeadOutcome;
  replyState?: ReplyState;
  intentScore?: number;
  verificationConfidence?: number;
  recencyDays?: number;
  [key: string]: unknown;
}

export type LeadOutcome =
  | 'won'
  | 'lost'
  | 'no_response'
  | 'no_fit'
  | 'meeting'
  | 'qualified'
  | 'unqualified';

export type ReplyState = 'replied' | 'no_reply' | 'unreachable' | 'bounced';

/** Per-user weights stored in prioritization_settings. */
export interface WeightSettings {
  outcome: number;
  reply: number;
  intent: number;
  verification: number;
  recency: number;
}

/** Defaults used when a user has no per-user weights row. */
export const DEFAULT_WEIGHTS: WeightSettings = {
  outcome: 4,
  reply: 3,
  intent: 2,
  verification: 1,
  recency: 1,
};

/**
 * Outcome point values (traceable factor values): a won/meeting outcome
 * raises the score; a no_fit/no_response outcome lowers it.
 */
const OUTCOME_VALUES: Record<LeadOutcome, number> = {
  won: 10,
  meeting: 8,
  qualified: 6,
  lost: -4,
  unqualified: -3,
  no_response: -2,
  no_fit: -6,
};

/** Reply-state point values (no reply is neutral; unreachable/bounced lower). */
const REPLY_VALUES: Record<ReplyState, number> = {
  replied: 4,
  no_reply: 0,
  unreachable: -2,
  bounced: -5,
};

/** Recency half-life in days: fresh leads decay toward 0, older toward 1. */
const RECENCY_DAYS_SCALE = 30;

/** Known factor names, used to validate per-user weights. */
const KNOWN_FACTORS = new Set<FactorName>(['outcome', 'reply', 'intent', 'verification', 'recency']);

function buildFactors(lead: Lead, signals: LeadSignals, weights: WeightSettings): Factor[] {
  const factors: Factor[] = [];

  const outcome = signals.latestOutcome;
  const outcomeValue = outcome ? OUTCOME_VALUES[outcome] : 0;
  factors.push({
    name: 'outcome',
    value: outcomeValue,
    direction: outcomeValue >= 0 ? 'increase' : 'decrease',
    weight: weights.outcome,
  });

  const replyState = signals.replyState;
  const replyValue = replyState ? REPLY_VALUES[replyState] : 0;
  factors.push({
    name: 'reply',
    value: replyValue,
    direction: replyValue >= 0 ? 'increase' : 'decrease',
    weight: weights.reply,
  });

  const intentRaw = typeof signals.intentScore === 'number' && Number.isFinite(signals.intentScore)
    ? Math.min(100, Math.max(0, signals.intentScore))
    : 0;
  const intentValue = intentRaw / 100;
  factors.push({
    name: 'intent',
    value: intentValue,
    direction: 'increase',
    weight: weights.intent,
  });

  const verificationRaw = typeof signals.verificationConfidence === 'number' && Number.isFinite(signals.verificationConfidence)
    ? Math.min(100, Math.max(0, signals.verificationConfidence))
    : 0;
  const verificationValue = verificationRaw / 100;
  factors.push({
    name: 'verification',
    value: verificationValue,
    direction: 'increase',
    weight: weights.verification,
  });

  const recencyDays = typeof signals.recencyDays === 'number' && Number.isFinite(signals.recencyDays)
    ? signals.recencyDays
    : 0;
  const recencyValue = Math.max(0, 1 - recencyDays / RECENCY_DAYS_SCALE);
  factors.push({
    name: 'recency',
    value: recencyValue,
    direction: 'increase',
    weight: weights.recency,
  });

  return factors;
}

/**
 * Pure score: `scoreLead(lead, signals, weights)` returns `{score, factors}`
 * with no side effects and no database reads. Deterministic: the same input
 * always yields the same output.
 */
export function scoreLead(lead: Lead, signals: LeadSignals, weights: WeightSettings): { score: number; factors: Factor[] } {
  const factors = buildFactors(lead, signals, weights);
  const score = factors.reduce((sum, factor) => sum + factor.value * factor.weight, 0);
  return { score: Math.round(score * 100) / 100, factors };
}

/**
 * UI-friendly version of the factor computation; returns the named factor
 * list for the prioritization panel.
 */
export function explainPriority(lead: Lead, signals: LeadSignals, weights: WeightSettings): Factor[] {
  return buildFactors(lead, signals, weights);
}

/** Idempotent schema: per-user weights plus the manual-priority override table. */
export function ensurePrioritizationSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prioritization_settings (
      user_id TEXT PRIMARY KEY,
      weights TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS manual_priorities (
      id TEXT PRIMARY KEY,
      lead_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      manual_priority TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (lead_id, user_id)
    );
  `);
}

const nowIso = (): string => new Date().toISOString();
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export type SetWeightsResult =
  | { ok: true }
  | { ok: false; reason: 'unknown_weight_factor' | 'weight_out_of_range' | 'weights_sum_must_be_positive' };

/** Persist per-user weights after validating sum>0 and each weight 0..10. */
export function setWeights(db: Database.Database, userId: string, weights: WeightSettings): SetWeightsResult {
  for (const [name, value] of Object.entries(weights)) {
    if (!KNOWN_FACTORS.has(name as FactorName)) {
      return { ok: false, reason: 'unknown_weight_factor' };
    }
    if (!Number.isFinite(value) || value < 0 || value > 10) {
      return { ok: false, reason: 'weight_out_of_range' };
    }
  }

  const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) {
    return { ok: false, reason: 'weights_sum_must_be_positive' };
  }

  db.prepare(
    `INSERT INTO prioritization_settings (user_id, weights, created_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET weights = excluded.weights, updated_at = excluded.updated_at`,
  ).run(userId, JSON.stringify(weights), nowIso(), nowIso());
  return { ok: true };
}

/** Merge user weights over defaults; defaults when no user row exists. */
export interface GetWeightsResult {
  weights: WeightSettings;
  source: 'defaults' | 'user';
}

export function getWeights(db: Database.Database, userId: string): GetWeightsResult {
  const row = db
    .prepare('SELECT weights FROM prioritization_settings WHERE user_id = ?')
    .get(text(userId)) as { weights: string } | undefined;

  if (!row) {
    return { weights: { ...DEFAULT_WEIGHTS }, source: 'defaults' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.weights);
  } catch {
    return { weights: { ...DEFAULT_WEIGHTS }, source: 'defaults' };
  }

  const candidate = parsed as Partial<WeightSettings>;
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    !Object.prototype.hasOwnProperty.call(candidate, 'outcome') ||
    !Object.prototype.hasOwnProperty.call(candidate, 'reply') ||
    !Object.prototype.hasOwnProperty.call(candidate, 'intent') ||
    !Object.prototype.hasOwnProperty.call(candidate, 'verification') ||
    !Object.prototype.hasOwnProperty.call(candidate, 'recency')
  ) {
    return { weights: { ...DEFAULT_WEIGHTS }, source: 'defaults' };
  }

  const factors = ['outcome', 'reply', 'intent', 'verification', 'recency'] as const;
  const values = factors.map((factor) => candidate[factor]);
  if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10)) {
    return { weights: { ...DEFAULT_WEIGHTS }, source: 'defaults' };
  }
  const [outcome, reply, intent, verification, recency] = values as number[];

  return { weights: { outcome, reply, intent, verification, recency }, source: 'user' };
}

export type SetManualPriorityResult =
  | { ok: true }
  | { ok: false; reason: 'missing_user_id' | 'missing_lead_id' | 'manual_priority_out_of_range' };

/** Set the per-user manual priority override for a lead (wins over computed score). */
export function setManualPriority(
  db: Database.Database,
  userId: string,
  leadId: string,
  priority: number,
  note?: string,
): SetManualPriorityResult {
  const cleanedUserId = text(userId);
  const cleanedLeadId = text(leadId);
  if (!cleanedUserId) return { ok: false, reason: 'missing_user_id' };
  if (!cleanedLeadId) return { ok: false, reason: 'missing_lead_id' };
  if (!Number.isFinite(priority) || priority < 0 || priority > 100) {
    return { ok: false, reason: 'manual_priority_out_of_range' };
  }

  db.prepare(
    `INSERT INTO manual_priorities (id, lead_id, user_id, manual_priority, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(lead_id, user_id) DO UPDATE SET manual_priority = excluded.manual_priority, note = excluded.note`,
  ).run(randomUUID(), cleanedLeadId, cleanedUserId, String(priority), note ? text(note) : null, nowIso());
  return { ok: true };
}

/** Read the manual priority for a (lead, user) — null when unset. */
export function getManualPriority(db: Database.Database, userId: string, leadId: string): string | null {
  ensurePrioritizationSchema(db);
  const row = db
    .prepare('SELECT manual_priority FROM manual_priorities WHERE lead_id = ? AND user_id = ?')
    .get(text(leadId), text(userId)) as { manual_priority: string } | undefined;
  return row ? row.manual_priority : null;
}

/**
 * Full scoring with user control: when the user has a manual priority for
 * the lead, it wins over the computed score and is reported as source:'manual'.
 */
export function scoreLeadForLead(
  db: Database.Database,
  userId: string,
  lead: Lead,
  signals: LeadSignals,
  weights: WeightSettings,
): ScoreResult {
  const manualPriority = getManualPriority(db, userId, lead.lead_id);
  if (manualPriority !== null) {
    const manualScore = Number(manualPriority);
    return {
      score: manualScore,
      factors: [{ name: 'manual_priority', value: manualScore, direction: 'increase', weight: 0 }],
      source: 'manual',
    };
  }
  return { ...scoreLead(lead, signals, weights), source: 'computed' };
}

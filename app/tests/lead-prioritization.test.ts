/** lead-prioritization.test.ts — G3 acceptance tests.

 * All tests use an in-memory database; no live DB, no network, no secrets.
 * Acceptance: test files pass with printed counts; tsc --noEmit 0.
 */

import Database from 'better-sqlite3';
import { describe, expect, it, beforeEach } from 'vitest';
import {
  DEFAULT_WEIGHTS,
  explainPriority,
  getWeights,
  scoreLead,
  scoreLeadForLead,
  setManualPriority,
  setWeights,
  ensurePrioritizationSchema,
  type WeightSettings,
} from '../src/services/leadPrioritization.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  ensurePrioritizationSchema(db);
  return db;
}

const baseSignals = {
  latestOutcome: 'no_response' as const,
  replyState: 'no_reply' as const,
  intentScore: 40,
  verificationConfidence: 80,
  recencyDays: 5,
};

describe('scoreLead (pure, deterministic)', () => {
  it('records every factor with name, value, direction and weight', () => {
    const { score, factors } = scoreLead({ lead_id: 'lead-1' }, baseSignals, DEFAULT_WEIGHTS);
    expect(factors).toEqual([
      { name: 'outcome', value: -2, direction: 'decrease', weight: DEFAULT_WEIGHTS.outcome },
      { name: 'reply', value: 0, direction: 'increase', weight: DEFAULT_WEIGHTS.reply },
      { name: 'intent', value: 0.4, direction: 'increase', weight: DEFAULT_WEIGHTS.intent },
      { name: 'verification', value: 0.8, direction: 'increase', weight: DEFAULT_WEIGHTS.verification },
      { name: 'recency', value: 1 - 5 / 30, direction: 'increase', weight: DEFAULT_WEIGHTS.recency },
    ]);
    expect(typeof score).toBe('number');
    const expectedTotal = factors.reduce((sum, factor) => sum + factor.value * factor.weight, 0);
    expect(score).toBe(Math.round(expectedTotal * 100) / 100);
  });

  it('a won/meeting outcome raises the score over no_fit and no_response', () => {
    const weights = { ...DEFAULT_WEIGHTS, outcome: 5, reply: 2, intent: 1, verification: 1, recency: 1 };
    const baseLead = { lead_id: 'lead-1', company: 'Alpha Co', sector: 'tech' };

    const won = scoreLead(baseLead, { ...baseSignals, latestOutcome: 'won' }, weights);
    const meeting = scoreLead(baseLead, { ...baseSignals, latestOutcome: 'meeting' }, weights);
    const qualified = scoreLead(baseLead, { ...baseSignals, latestOutcome: 'qualified' }, weights);
    const lost = scoreLead(baseLead, { ...baseSignals, latestOutcome: 'lost' }, weights);
    const noFit = scoreLead(baseLead, { ...baseSignals, latestOutcome: 'no_fit' }, weights);
    const noResponse = scoreLead(baseLead, { ...baseSignals, latestOutcome: 'no_response' }, weights);

    expect(won.score).toBeGreaterThan(meeting.score);
    expect(meeting.score).toBeGreaterThan(qualified.score);
    expect(qualified.score).toBeGreaterThan(noResponse.score);
    expect(noResponse.score).toBeGreaterThan(lost.score);
    expect(lost.score).toBeGreaterThan(noFit.score);
  });

  it('scores leads sharing company/sector identically', () => {
    const weights = { ...DEFAULT_WEIGHTS, outcome: 4, reply: 2, intent: 1, verification: 1, recency: 1 };
    const leadA = { lead_id: 'lead-a', company: 'Alpha Co', sector: 'tech' };
    const leadB = { lead_id: 'lead-b', company: 'Alpha Co', sector: 'tech' };

    const scoredA = scoreLead(leadA, { ...baseSignals, latestOutcome: 'won' }, weights);
    const scoredB = scoreLead(leadB, { ...baseSignals, latestOutcome: 'won' }, weights);

    expect(scoredA.score).toBe(scoredB.score);
  });
});

describe('explainPriority', () => {
  it('returns the named factor list', () => {
    const factors = explainPriority({ lead_id: 'lead-1' }, baseSignals, DEFAULT_WEIGHTS);
    expect(factors.map((factor) => factor.name)).toEqual(['outcome', 'reply', 'intent', 'verification', 'recency']);
  });
});

describe('weights (prioritization_settings)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeDb();
  });

  it('persists per-user weights and merges them over defaults', () => {
    expect(getWeights(db, 'nobody').weights).toEqual(DEFAULT_WEIGHTS);
    expect(getWeights(db, 'nobody').source).toBe('defaults');

    expect(setWeights(db, 'alice', { ...DEFAULT_WEIGHTS, outcome: 7 })).toEqual({ ok: true });
    const stored = getWeights(db, 'alice');
    expect(stored.weights.outcome).toBe(7);
    expect(stored.weights.reply).toBe(DEFAULT_WEIGHTS.reply);
    expect(stored.source).toBe('user');
  });

  it('refuses a zero total weight', () => {
    expect(
      setWeights(db, 'alice', { outcome: 0, reply: 0, intent: 0, verification: 0, recency: 0 }),
    ).toEqual({ ok: false, reason: 'weights_sum_must_be_positive' });
  });

  it('refuses weights outside 0..10', () => {
    expect(setWeights(db, 'alice', { ...DEFAULT_WEIGHTS, outcome: 11 })).toEqual({ ok: false, reason: 'weight_out_of_range' });
    expect(setWeights(db, 'alice', { ...DEFAULT_WEIGHTS, intent: -1 })).toEqual({ ok: false, reason: 'weight_out_of_range' });
  });

  it('refuses unknown factor names', () => {
    const weightsWithBonus = { ...DEFAULT_WEIGHTS, bonus: 1 } as WeightSettings;
    expect(setWeights(db, 'alice', weightsWithBonus)).toEqual({ ok: false, reason: 'unknown_weight_factor' });
  });
});

describe('manual priority override', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeDb();
  });

  it('reports source manual when the user overrode the lead', () => {
    setManualPriority(db, 'alice', 'lead-1', 82, 'big win');
    const result = scoreLeadForLead(db, 'alice', { lead_id: 'lead-1' }, baseSignals, DEFAULT_WEIGHTS);

    expect(result.source).toBe('manual');
    expect(result.score).toBe(82);
    expect(result.factors.some((factor) => factor.name === 'manual_priority')).toBe(true);
  });

  it('the override wins over the computed score', () => {
    setManualPriority(db, 'alice', 'lead-1', 95);
    const withOverride = scoreLeadForLead(db, 'alice', { lead_id: 'lead-1' }, { ...baseSignals, latestOutcome: 'won' }, DEFAULT_WEIGHTS);

    expect(withOverride.source).toBe('manual');
    expect(withOverride.score).toBe(95);
    expect(withOverride.score).not.toBe(
      Math.round(scoreLead({ lead_id: 'lead-1' }, { ...baseSignals, latestOutcome: 'won' }, DEFAULT_WEIGHTS).score * 100) / 100,
    );
  });

  it('falls back to computed when there is no override', () => {
    const result = scoreLeadForLead(db, 'alice', { lead_id: 'lead-1' }, baseSignals, DEFAULT_WEIGHTS);
    expect(result.source).toBe('computed');
  });
});

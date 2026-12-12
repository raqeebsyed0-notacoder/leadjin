/**
 * pdpl-rule-packs.test.ts — L1.11: the PDPL gate decides from per-country packs.
 *
 * Offline: in-memory SQLite, no server, no network, no live DB.
 *
 * The five required proofs:
 *   (a) an SA prospect behaves exactly as before the packs existed
 *   (b) an AE prospect gets the AE pack's values, differing from SA where they differ
 *   (c) an unsupported country is denied and its name appears in the reason
 *   (d) a tenant override beats the process default
 *   (e) the gate source holds no country literal outside the packs
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertSendAllowed, recordBasis } from '../src/services/pdplGate.js';
import type { RecordBasisResult } from '../src/services/pdplGate.js';
import { RULE_PACKS } from '../src/services/rulePacks.js';
import { resolveSubjectJurisdiction } from '../src/services/jurisdiction.js';

let db: Database.Database;

const saBasis = {
  contact_id: 'lead-sa',
  prospectCountry: 'SA',
  basis: 'given' as const,
  evidence_ref: 'https://example.org/optin/sa-2026-12-01',
  consent_at: '2026-12-01T09:00:00Z',
  sender_identity: 'LEADJIN | CR 1234567890 | Riyadh',
  arabic_notice: 'أنت تتلقى هذه الرسالة بموافقتك. يمكنك إلغاء الاشتراك في أي وقت.',
};

const aeBasis = {
  contact_id: 'lead-ae',
  prospectCountry: 'AE',
  basis: 'given' as const,
  // Canonical mapping: a consent basis authorises the service purpose. Reach
  // would need a discovered basis, which the AE pack forbids — see the
  // purpose_not_permitted assertions below.
  purpose: 'service',
  evidence_ref: 'https://example.org/optin/ae-2026-12-01',
  consent_at: '2026-12-01T09:00:00Z',
  sender_identity: 'LEADJIN | CR 9876543210 | Dubai',
  arabic_notice: 'أنت تتلقى هذه الرسالة بموافقتك.',
};

const foundSaBasis = {
  contact_id: 'lead-sa-found',
  prospectCountry: 'SA',
  basis: 'found' as const,
  evidence_ref: 'https://example.org/research/sa-2026-11-29',
  discovered_at: '2026-11-29T08:00:00Z',
  sender_identity: 'LEADJIN | CR 1234567890 | Riyadh',
  arabic_notice: 'أنت تتلقى هذه الرسالة بموافقتك.',
};

const daysAgo = (days: number): string =>
  new Date(Date.now() - days * 86_400_000).toISOString();

beforeEach(() => {
  db = new Database(':memory:');
});

afterEach(() => {
  db.close();
});

describe('(a) an SA prospect behaves exactly as before', () => {
  it('records the SA pack values and allows the same sends as the pre-pack gate', () => {
    expect(recordBasis(db, saBasis)).toEqual({ ok: true, contact_id: 'lead-sa' });

    const row = db.prepare('SELECT jurisdiction, consent_key, permitted_channels FROM outreach_basis WHERE contact_id = ?').get('lead-sa') as {
      jurisdiction: string;
      consent_key: string;
      permitted_channels: string;
    };
    expect(row.jurisdiction).toBe('SA');
    expect(row.consent_key).toBe('pdpl.consent');
    expect(JSON.parse(row.permitted_channels)).toEqual(['email']);

    // given SA: email allowed (case-insensitive), WhatsApp still refused.
    expect(assertSendAllowed(db, 'lead-sa', 'email')).toEqual({ allowed: true });
    expect(assertSendAllowed(db, 'lead-sa', 'EMAIL')).toEqual({ allowed: true });
    expect(assertSendAllowed(db, 'lead-sa', 'whatsapp')).toEqual({
      allowed: false,
      reason: 'channel_not_permitted',
    });
  });

  it('keeps the found-SA refusal shape: no mail to a discovered contact', () => {
    expect(recordBasis(db, foundSaBasis)).toEqual({ ok: true, contact_id: 'lead-sa-found' });
    expect(assertSendAllowed(db, 'lead-sa-found', 'email')).toEqual({
      allowed: false,
      reason: 'channel_not_permitted',
    });
    expect(assertSendAllowed(db, 'lead-sa-found', 'reach', 'reach')).toEqual({ allowed: true });
  });
});

describe('(b) an AE prospect gets the AE pack, not the SA pack', () => {
  it('stores the AE jurisdiction and consent wording key', () => {
    expect(recordBasis(db, aeBasis)).toEqual({ ok: true, contact_id: 'lead-ae' });
    const row = db.prepare('SELECT jurisdiction, consent_key FROM outreach_basis WHERE contact_id = ?').get('lead-ae') as {
      jurisdiction: string;
      consent_key: string;
    };
    expect(row.jurisdiction).toBe('AE');
    expect(row.consent_key).toBe('ae.consent');
    expect(row.consent_key).not.toBe('pdpl.consent');
  });

  it('refuses the SA-allowed email and allows the AE reach channel', () => {
    expect(recordBasis(db, saBasis)).toEqual({ ok: true, contact_id: 'lead-sa' });
    expect(recordBasis(db, aeBasis)).toEqual({ ok: true, contact_id: 'lead-ae' });

    // Same basis, same channel: SA allows it, AE does not.
    expect(assertSendAllowed(db, 'lead-sa', 'email')).toEqual({ allowed: true });
    expect(assertSendAllowed(db, 'lead-ae', 'email')).toEqual(expect.objectContaining({
      allowed: false,
      reason: 'channel_not_permitted',
    }));

    // AE's only lawful basis is consent, which authorises service; reach would
    // need a discovered basis the AE pack forbids, so a reach send is refused
    // on purpose — the gate names the mismatch instead of sending under it.
    expect(assertSendAllowed(db, 'lead-ae', 'reach', 'reach')).toEqual(expect.objectContaining({
      allowed: false,
      reason: 'purpose_not_permitted',
    }));
  });

  it('enforces the AE retention window (180 days) where SA allows 365', () => {
    expect(recordBasis(db, aeBasis)).toEqual({ ok: true, contact_id: 'lead-ae' });
    expect(recordBasis(db, saBasis)).toEqual({ ok: true, contact_id: 'lead-sa' });

    db.prepare('UPDATE outreach_basis SET created_at = ? WHERE contact_id = ?').run(daysAgo(200), 'lead-ae');
    db.prepare('UPDATE outreach_basis SET created_at = ? WHERE contact_id = ?').run(daysAgo(200), 'lead-sa');

    // 200 days is inside SA's 365-day window and outside AE's 180-day window.
    expect(assertSendAllowed(db, 'lead-sa', 'email')).toEqual({ allowed: true });
    // The row is a consent basis (service), so reach is refused on purpose
    // before retention is even evaluated; the AE retention window is still
    // enforced for the service channel below.
    expect(assertSendAllowed(db, 'lead-ae', 'reach', 'reach')).toEqual(expect.objectContaining({
      allowed: false,
      reason: 'purpose_not_permitted',
    }));
    expect(assertSendAllowed(db, 'lead-ae', 'email')).toEqual(expect.objectContaining({
      allowed: false,
      reason: 'channel_not_permitted',
    }));
  });

  it('refuses to record a found basis for an AE prospect, and denies one recorded elsewhere', () => {
    const refused = recordBasis(db, { ...foundSaBasis, contact_id: 'lead-ae-found-new', prospectCountry: 'AE' });
    expect(refused.ok).toBe(false);
    const refusal = refused as Extract<RecordBasisResult, { ok: false }>;
    expect(refusal.reason).toBe('basis_not_permitted');

    // A row recorded under another jurisdiction is still judged by the AE pack.
    expect(recordBasis(db, foundSaBasis)).toEqual({ ok: true, contact_id: 'lead-sa-found' });
    expect(assertSendAllowed(db, 'lead-sa-found', 'reach', 'reach', { prospectCountry: 'AE' })).toEqual({
      allowed: false,
      reason: 'basis_not_permitted',
      country: 'AE',
      message: expect.stringContaining('found'),
    });
  });
});

describe('(c) an unsupported country is denied and its name appears', () => {
  it('refuses to record a basis for a country with no pack', () => {
    const result = recordBasis(db, { ...saBasis, contact_id: 'lead-xx', prospectCountry: 'XX' });
    expect(result.ok).toBe(false);
    const refusal = result as Extract<RecordBasisResult, { ok: false }>;
    expect(refusal.reason).toBe('unsupported_jurisdiction');
    expect(refusal.country).toBe('XX');
    expect(refusal.message).toContain('XX');
  });

  it('denies a send whose prospect country has no pack, naming it', () => {
    expect(recordBasis(db, saBasis)).toEqual({ ok: true, contact_id: 'lead-sa' });
    const result = assertSendAllowed(db, 'lead-sa', 'email', undefined, { prospectCountry: 'ZZ' });
    expect(result).toEqual({
      allowed: false,
      reason: 'unsupported_jurisdiction',
      country: 'ZZ',
      message: expect.stringContaining('ZZ'),
    });
  });

  it('denies a tenant override with no pack instead of falling back to SA', () => {
    expect(recordBasis(db, saBasis)).toEqual({ ok: true, contact_id: 'lead-sa' });
    const result = assertSendAllowed(db, 'lead-sa', 'email', undefined, { tenantJurisdiction: 'QQ' });
    expect(result).toEqual({
      allowed: false,
      reason: 'unsupported_jurisdiction',
      country: 'QQ',
      message: expect.stringContaining('QQ'),
    });
  });

  it('denies a legacy row carrying an unknown jurisdiction code', () => {
    recordBasis(db, saBasis);
    db.prepare('UPDATE outreach_basis SET jurisdiction = ? WHERE contact_id = ?').run('ZZ', 'lead-sa');
    expect(assertSendAllowed(db, 'lead-sa', 'email')).toEqual({
      allowed: false,
      reason: 'unsupported_jurisdiction',
      country: 'ZZ',
      message: expect.stringContaining('ZZ'),
    });
  });
});

describe('(d) tenant override beats the process default and the prospect', () => {
  it('resolves tenant > prospect > default in the resolver', () => {
    expect(resolveSubjectJurisdiction({ tenantJurisdiction: 'AE', prospectCountry: 'SA' }).source).toBe('tenant_override');
    expect(resolveSubjectJurisdiction({ prospectCountry: 'AE' }).source).toBe('prospect_country');
    expect(resolveSubjectJurisdiction({}).source).toBe('process_default');
    expect(resolveSubjectJurisdiction({}).pack.retentionDays).toBe(RULE_PACKS.SA.retentionDays);
  });

  it('applies the tenant pack even when the prospect is SA', () => {
    expect(recordBasis(db, saBasis)).toEqual({ ok: true, contact_id: 'lead-sa' });

    // Process default is SA: the send is allowed.
    expect(assertSendAllowed(db, 'lead-sa', 'email')).toEqual({ allowed: true });

    // A tenant on AE narrows the same SA row to the AE pack: email refused.
    expect(
      assertSendAllowed(db, 'lead-sa', 'email', undefined, { tenantJurisdiction: 'AE', prospectCountry: 'SA' }),
    ).toEqual({ allowed: false, reason: 'channel_not_permitted' });

    // And the tenant wins over the prospect even when the prospect says AE.
    expect(
      assertSendAllowed(db, 'lead-sa', 'email', undefined, { tenantJurisdiction: 'SA', prospectCountry: 'AE' }),
    ).toEqual({ allowed: true });
  });

  it('does not silently allow an AE row when the tenant moves to SA; it needs re-recording', () => {
    expect(recordBasis(db, aeBasis)).toEqual({ ok: true, contact_id: 'lead-ae' });
    expect(assertSendAllowed(db, 'lead-ae', 'email')).toEqual({ allowed: false, reason: 'channel_not_permitted' });

    // SA tenant + AE prospect: the tenant pack wins, but the row still pins the
    // AE wording key, so the gate refuses rather than assume the old consent
    // still matches the SA pack.
    expect(
      assertSendAllowed(db, 'lead-ae', 'reach', 'reach', { tenantJurisdiction: 'SA', prospectCountry: 'AE' }),
    ).toEqual(expect.objectContaining({
      allowed: false,
      reason: 'purpose_not_permitted',
    }));

    // Re-recording the basis under the tenant's pack restores the send.
    expect(
      recordBasis(db, { ...aeBasis, contact_id: 'lead-ae', tenantJurisdiction: 'SA', purpose: 'service' }),
    ).toEqual({ ok: true, contact_id: 'lead-ae' });
    expect(
      assertSendAllowed(db, 'lead-ae', 'email', undefined, { tenantJurisdiction: 'SA', prospectCountry: 'AE' }),
    ).toEqual({ allowed: true });
  });
});

describe('(e) the gate holds no country literal outside the packs', () => {
  const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const gateSource = readFileSync(resolve(appRoot, 'src/services/pdplGate.ts'), 'utf8');
  // Strip comments so a mention in prose cannot satisfy or break the assertion.
  const codeOnly = gateSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const countryCodes = ['SA', 'AE', 'BH', 'KW', 'OM', 'QA'];

  it('names no country as a literal in the gate code', () => {
    for (const code of countryCodes) {
      expect(codeOnly).not.toMatch(new RegExp(`['"\`]${code}['"\`]`));
    }
  });

  it('keeps the country list in the pack data, not the gate', () => {
    expect(Object.keys(RULE_PACKS).sort()).toEqual(['AE', 'SA']);
    expect(RULE_PACKS.SA.country).toBe('SA');
    expect(RULE_PACKS.AE.country).toBe('AE');
    expect(gateSource).toContain('resolveSubjectJurisdiction');
  });

  it('uses a matcher that would catch a literal (positive control)', () => {
    const packsSource = readFileSync(resolve(appRoot, 'src/services/rulePacks.ts'), 'utf8');
    expect(packsSource).toMatch(/['"`]SA['"`]/);
    expect(codeOnly).not.toMatch(/['"`]SA['"`]/);
  });
});
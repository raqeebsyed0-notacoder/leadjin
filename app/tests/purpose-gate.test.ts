/**
 * purpose-gate.test.ts — G2 acceptance (offline: in-memory SQLite, no network).
 *
 * Run: npx vitest run tests/purpose-gate.test.ts
 *
 * Proves: register -> allowed; missing -> refused; enrichment writes skip the
 * person row without an active purpose; company-level fields are still
 * written; validation refuses bad evidence_ref / retention / vocabularies.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';

import {
  PURPOSES,
  LAWFUL_BASES,
  MAX_RETENTION_DAYS,
  registerPurpose,
  getPurpose,
  isPurposeAllowed,
  checkPurposeAllowed,
  seedDefaultPurposes,
  ensureProcessingPurposesSchema,
} from '../src/services/purposeGate.js';
import {
  persistEnrichment,
  ensureEnrichmentPersistSchema,
} from '../src/services/contactEnrichment.js';
import {
  persistHarvestedContacts,
  ensureHarvestPersistSchema,
  type HarvestedContact,
} from '../src/services/contactHarvest.js';

const J = 'SA';

function freshDb(): Database.Database {
  return new Database(':memory:');
}

const validPurpose = {
  purpose: 'enrichment',
  jurisdiction: J,
  lawful_basis: 'legitimate_interest',
  data_categories: ['name', 'email', 'phone'],
  retention_days: 365,
  evidence_ref: 'g2-test:documented-basis-001',
};

const person: HarvestedContact = {
  name: 'Aisha Al-Fahad',
  title: 'Procurement Lead',
  email: 'aisha@example.sa',
  phone: '+966****0000',
  whatsapp: '',
  linkedin: 'https://linkedin.com/in/aisha-example',
  source: 'company-site',
  evidence_url: 'https://example.sa/team',
  discovered_at: new Date().toISOString(),
  email_status: 'unverified',
  email_verified: false,
  is_role_address: false,
  social_links: [],
} as HarvestedContact;

describe('G2 — purposeGate vocabulary, schema and validation', () => {
  it('exposes the exact purpose and lawful-basis vocabularies', () => {
    expect([...PURPOSES]).toEqual([
      'discovery', 'enrichment', 'outreach_reach', 'outreach_service', 'analytics',
    ]);
    expect([...LAWFUL_BASES]).toEqual([
      'consent', 'contract', 'legitimate_interest', 'legal_obligation',
    ]);
    expect(MAX_RETENTION_DAYS).toBe(3650);
  });

  it('creates processing_purposes with all nine required columns', () => {
    const db = freshDb();
    ensureProcessingPurposesSchema(db);
    const cols = db.prepare('PRAGMA table_info(processing_purposes)').all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual([
      'id', 'purpose', 'jurisdiction', 'lawful_basis', 'data_categories',
      'retention_days', 'evidence_ref', 'active', 'created_at',
    ]);
  });

  it('register -> get -> allowed, with data_categories stored as JSON', () => {
    const db = freshDb();
    const reg = registerPurpose(db, validPurpose);
    expect(reg.ok).toBe(true);
    if (!reg.ok) throw new Error('unexpected registration refusal');

    const row = getPurpose(db, 'enrichment', J);
    expect(row).not.toBeNull();
    expect(row!.id).toBe(reg.id);
    expect(row!.purpose).toBe('enrichment');
    expect(row!.jurisdiction).toBe(J);
    expect(row!.lawful_basis).toBe('legitimate_interest');
    expect(JSON.parse(row!.data_categories)).toEqual(['name', 'email', 'phone']);
    expect(row!.retention_days).toBe(365);
    expect(row!.evidence_ref).toBe(validPurpose.evidence_ref);
    expect(row!.active).toBe(1);

    expect(isPurposeAllowed(db, 'enrichment', J)).toBe(true);
    expect(checkPurposeAllowed(db, 'enrichment', J).allowed).toBe(true);
  });

  it('missing purpose -> refused (no default registration at import time)', () => {
    const db = freshDb();
    expect(isPurposeAllowed(db, 'enrichment', J)).toBe(false);
    expect(checkPurposeAllowed(db, 'enrichment', J)).toEqual({
      allowed: false, reason: 'no_active_purpose',
    });
    expect(getPurpose(db, 'enrichment', J)).toBeNull();
  });

  it('refuses empty evidence_ref, bad retention and out-of-vocabulary values', () => {
    const db = freshDb();
    expect(registerPurpose(db, { ...validPurpose, evidence_ref: '   ' })).toEqual({
      ok: false, reason: 'missing_evidence_ref',
    });
    for (const bad of [0, -1, 3651, 1.5, Number.NaN]) {
      expect(registerPurpose(db, { ...validPurpose, retention_days: bad })).toEqual({
        ok: false, reason: 'invalid_retention_days',
      });
    }
    expect(registerPurpose(db, { ...validPurpose, retention_days: MAX_RETENTION_DAYS }).ok).toBe(true);
    expect(registerPurpose(db, { ...validPurpose, purpose: 'harvest_everything' })).toEqual({
      ok: false, reason: 'invalid_purpose',
    });
    expect(registerPurpose(db, { ...validPurpose, lawful_basis: 'because' })).toEqual({
      ok: false, reason: 'invalid_lawful_basis',
    });
    expect(registerPurpose(db, { ...validPurpose, jurisdiction: '' })).toEqual({
      ok: false, reason: 'missing_jurisdiction',
    });
  });

  it('seeding is explicit, idempotent, and uses 365-day legitimate_interest', () => {
    const db = freshDb();
    // Still nothing registered before the caller opts in.
    expect(isPurposeAllowed(db, 'discovery', J)).toBe(false);
    expect(isPurposeAllowed(db, 'enrichment', J)).toBe(false);

    expect(seedDefaultPurposes(db, J)).toEqual({ seeded: 2, skipped: 0 });
    for (const purpose of ['discovery', 'enrichment']) {
      const row = getPurpose(db, purpose, J);
      expect(row!.lawful_basis).toBe('legitimate_interest');
      expect(row!.retention_days).toBe(365);
      expect(isPurposeAllowed(db, purpose, J)).toBe(true);
    }
    expect(seedDefaultPurposes(db, J)).toEqual({ seeded: 0, skipped: 2 });
  });

  it('an inactive purpose is not allowed', () => {
    const db = freshDb();
    registerPurpose(db, { ...validPurpose, active: false });
    expect(isPurposeAllowed(db, 'enrichment', J)).toBe(false);
  });
});

describe('G2 — enrichment write gating', () => {
  const input = {
    name: 'Aisha Al-Fahad',
    company: 'Acme Saudi Co',
    website: 'acme.sa',
    city: 'Riyadh',
    sector: 'logistics',
    cr: '1010000000',
  };
  const enriched = {
    email: 'aisha@example.sa',
    email_rung: 'public' as const,
    email_sources: ['https://example.sa/team'],
    phone: '+966500000000',
    phone_source: 'site',
    notes: 'public page',
  };

  let db: Database.Database;
  beforeEach(() => {
    db = freshDb();
    ensureEnrichmentPersistSchema(db);
  });

  function rows(kind: string) {
    return db.prepare('SELECT * FROM contact_enrichment_persist WHERE kind = ?').all(kind) as Array<Record<string, unknown>>;
  }

  it('skips the person row without an active enrichment purpose and appends a named error', () => {
    const result = persistEnrichment(db, input, enriched, J);
    expect(result.company_written).toBe(true);
    expect(result.person_written).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('purpose_gate_block');
    expect(result.errors[0]).toContain('enrichment');
    expect(result.errors[0]).toContain(J);

    // Company fields are still written; no person was invented.
    const companyRows = rows('company');
    expect(companyRows).toHaveLength(1);
    expect(companyRows[0].company).toBe('Acme Saudi Co');
    expect(companyRows[0].website).toBe('acme.sa');
    expect(companyRows[0].city).toBe('Riyadh');
    expect(companyRows[0].sector).toBe('logistics');
    expect(companyRows[0].cr).toBe('1010000000');
    expect(companyRows[0].name).toBeNull();
    expect(companyRows[0].email).toBeNull();
    expect(rows('person')).toHaveLength(0);
  });

  it('writes the person row once an enrichment purpose is registered', () => {
    registerPurpose(db, validPurpose);
    const result = persistEnrichment(db, input, enriched, J);
    expect(result.company_written).toBe(true);
    expect(result.person_written).toBe(true);
    expect(result.errors).toHaveLength(0);

    const personRows = rows('person');
    expect(personRows).toHaveLength(1);
    expect(personRows[0].name).toBe('Aisha Al-Fahad');
    expect(personRows[0].email).toBe('aisha@example.sa');
    expect(personRows[0].phone).toBe('+966500000000');
    expect(rows('company')).toHaveLength(1);
  });
});

describe('G2 — harvest write gating', () => {
  const input = {
    company: 'Acme Saudi Co',
    website: 'acme.sa',
    city: 'Riyadh',
    sector: 'logistics',
    cr: '1010000000',
  };

  let db: Database.Database;
  beforeEach(() => {
    db = freshDb();
    ensureHarvestPersistSchema(db);
  });

  function rows(kind: string) {
    return db.prepare('SELECT * FROM contact_harvest_persist WHERE kind = ?').all(kind) as Array<Record<string, unknown>>;
  }

  it('skips all harvested person rows without a purpose but keeps company fields', () => {
    const upstreamErrors = ['site: page 2 unreachable'];
    const result = persistHarvestedContacts(
      db, input, { contacts: [person], errors: upstreamErrors }, J,
    );
    expect(result.company_written).toBe(true);
    expect(result.person_rows_written).toBe(0);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toBe(upstreamErrors[0]); // existing errors preserved
    expect(result.errors[1]).toContain('purpose_gate_block');

    const companyRows = rows('company');
    expect(companyRows).toHaveLength(1);
    expect(companyRows[0].company).toBe('Acme Saudi Co');
    expect(companyRows[0].city).toBe('Riyadh');
    expect(companyRows[0].cr).toBe('1010000000');
    expect(rows('person')).toHaveLength(0);
  });

  it('writes harvested person rows and preserves all five person fields when allowed', () => {
    registerPurpose(db, validPurpose);
    const result = persistHarvestedContacts(
      db, input, { contacts: [person], errors: [] }, J,
    );
    expect(result.company_written).toBe(true);
    expect(result.person_rows_written).toBe(1);
    expect(result.errors).toHaveLength(0);

    const row = rows('person')[0];
    for (const field of ['name', 'title', 'email', 'phone', 'linkedin']) {
      expect(String(row[field])).toBe(String((person as unknown as Record<string, unknown>)[field]));
    }
    expect(rows('company')).toHaveLength(1);
  });

  it('does not mistake a discovery-only purpose for enrichment permission', () => {
    registerPurpose(db, { ...validPurpose, purpose: 'discovery' });
    const result = persistHarvestedContacts(
      db, input, { contacts: [person], errors: [] }, J,
    );
    expect(result.person_rows_written).toBe(0);
    expect(result.errors[0]).toContain('purpose_gate_block');
    expect(rows('company')).toHaveLength(1);
  });
});

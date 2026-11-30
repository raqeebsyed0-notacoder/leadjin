import { describe, it, expect } from 'vitest';

import {
  datasetStats,
  searchCompanies,
  getCompany,
  type Licence,
} from '../src/services/companyDataset';

/**
 * G4 acceptance: one definition per licence term, counts measured live from
 * the intelligence/ dataset, and the default search restricted to CC0 only.
 */
describe('G4 — dataset licensing counts, terminology, statistics', () => {
  it('exposes one live count per licence term', () => {
    const { stats, reason } = datasetStats();
    expect(reason).toBeNull();

    expect(stats.canonical_records).toBe(6701);
    expect(stats.cc0).toBe(6520);
    expect(stats.attribution_bound).toBe(48);
    expect(stats.restricted).toBe(133);
    expect(stats.reuse_cleared).toBe(6568);
    expect(stats.default_retrievable).toBe(6520);

    // The definitions hold as identities, not just as literals.
    expect(stats.reuse_cleared).toBe(stats.cc0 + stats.attribution_bound);
    expect(stats.default_retrievable).toBe(stats.cc0);
    expect(stats.canonical_records).toBe(
      stats.cc0 + stats.attribution_bound + stats.restricted
    );
  });

  it('default search returns licence cc0 only (CC0-only default filter)', () => {
    const { hits, reason } = searchCompanies({ limit: 100000 });
    expect(reason).toBeNull();
    expect(hits.length).toBeGreaterThan(0);

    const licences = Array.from(new Set(hits.map((h) => h.licence)));
    expect(licences).toEqual(['cc0']);

    // The whole default-retrievable set is returned, and nothing else.
    expect(hits.length).toBe(datasetStats().stats.default_retrievable);
  });

  it('includeRestricted keeps the default filter behaviour unchanged', () => {
    const { hits, reason } = searchCompanies({
      limit: 100000,
      includeRestricted: true,
    });
    expect(reason).toBeNull();
    expect(hits.length).toBe(datasetStats().stats.canonical_records);

    const licences = new Set<Licence>(hits.map((h) => h.licence));
    expect(licences.has('cc0')).toBe(true);
    expect(licences.has('dbpedia-cc-by-sa')).toBe(true);
    expect(licences.has('research-only')).toBe(true);
  });

  it('getCompany still refuses non-cc0 records by default', () => {
    const all = searchCompanies({ limit: 100000, includeRestricted: true });
    const restrictedHit = all.hits.find((h) => h.licence !== 'cc0');
    expect(restrictedHit).toBeDefined();

    const denied = getCompany(restrictedHit!.cr);
    expect(denied.record).toBeNull();
    expect(denied.reason).toBe('restricted record not requested');

    const allowed = getCompany(restrictedHit!.cr, { includeRestricted: true });
    expect(allowed.record?.cr).toBe(restrictedHit!.cr);
  });
});

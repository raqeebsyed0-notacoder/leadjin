import { describe, it, expect } from 'vitest';
import { DATASET_DISABLED_REASON, datasetStats, getDataset, resolveDatasetDir, searchCompanies, getCompany } from '../src/services/companyDataset';

/**
 * Locked zero retention: no LeadJin company database/pool/dataset (no
 * 6,700-company claim). Jin finds live with provenance; discovered data stays
 * in the subscribing user's space only. Every dataset surface answers
 * disabled with zero counts, including includeRestricted.
 */
describe('company dataset pool disabled (zero retention)', () => {
  it('exposes zero counts for every licence term, with the disabled reason', () => {
    const { stats, reason } = datasetStats();
    expect(reason).toBe(DATASET_DISABLED_REASON);
    expect(stats).toEqual({
      canonical_records: 0, cc0: 0, attribution_bound: 0, restricted: 0,
      reuse_cleared: 0, default_retrievable: 0, retrieval_rows: 0, decisions: 0,
      training: { train: 0, dev: 0, test: 0 },
    });
    expect(stats.reuse_cleared).toBe(stats.cc0 + stats.attribution_bound);
    expect(stats.canonical_records).toBe(stats.cc0 + stats.attribution_bound + stats.restricted);
  });

  it('default search returns no pooled hits', () => {
    const { hits, reason } = searchCompanies({ limit: 100000 });
    expect(reason).toBe(DATASET_DISABLED_REASON);
    expect(hits).toEqual([]);
  });

  it('includeRestricted does not unlock a pool either', () => {
    const { hits, reason } = searchCompanies({ limit: 100000, includeRestricted: true });
    expect(reason).toBe(DATASET_DISABLED_REASON);
    expect(hits).toEqual([]);
    expect(getDataset()).toEqual({ records: [], stats: datasetStats().stats, reason: DATASET_DISABLED_REASON });
    expect(resolveDatasetDir('/anywhere')).toBe('');
  });

  it('getCompany refuses every id, restricted or not', () => {
    for (const options of [undefined, { includeRestricted: true }]) {
      const result = getCompany('any-company-id', options);
      expect(result.record).toBeNull();
      expect(result.reason).toBe(DATASET_DISABLED_REASON);
    }
  });
});

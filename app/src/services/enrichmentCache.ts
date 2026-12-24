/**
 * Enrichment cache — DISABLED under locked zero retention (2026-12-24).
 * Discovered person/company data is never pooled LeadJin-side. Enrichment
 * results belong in the subscribing user's space (their lead row), written
 * by the caller, not in a shared cache keyed by lead/domain.
 */
import type { EnrichmentOutput } from './enrichmentEngine.js';

export function purgeEnrichmentCache(db: any): void {
  try { db.exec('DROP TABLE IF EXISTS enrichment_cache'); } catch { /* absent */ }
  try { db.exec('DROP TABLE IF EXISTS domain_patterns'); } catch { /* absent */ }
}
/** No-op: creates no pool tables. Legacy tables are purged on boot wiring. */
export function initEnrichmentTables(_db: any): void { /* zero retention */ }
export function getCachedResult(_db: any, _leadId: string): EnrichmentOutput | null { return null; }
export function setCachedResult(_db: any, _leadId: string, _result: EnrichmentOutput): void { /* not persisted */ }
export function getDomainPatternFromDb(_db: any, _domain: string): { pattern: string; mxProvider: string } | null { return null; }
export function setDomainPatternInDb(_db: any, _domain: string, _pattern: string, _mxProvider: string): void { /* not persisted */ }
export function normalizeDomain(domain: string): string {
  return domain.toLowerCase().replace(/^www\./, '');
}
export function getCachedResultByDomain(_db: any, _domain: string): EnrichmentOutput | null { return null; }
export function setCachedResultByDomain(_db: any, _domain: string, _result: EnrichmentOutput): void { /* not persisted */ }

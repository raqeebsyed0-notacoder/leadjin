/**
 * companyDataset.ts — DISABLED under locked zero retention (2026-12-24).
 * No LeadJin company database/pool/dataset. Jin finds live with provenance;
 * discovered data stays in the subscribing user's space only.
 *
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The licence / clearance tier of a company record. */
export type Licence = 'cc0' | 'research-only' | 'dbpedia-cc-by-sa';

export interface CompanyHit {
  /** Canonical record id (`company_id`). */
  cr: string;
  /** Company trading or legal name. */
  name: string;
  /** Taxonomy level 2. */
  sector: string;
  /** Primary city of the registered address. */
  city: string;
  /** Licence / clearance tier of this record. */
  licence: Licence;
  /** Flat text fed to the retrieval index (name, categories, city, website). */
  retrieval_text?: string;
  /** Simple relevance score (0 = no match, higher = better). */
  score?: number;
}

export interface DatasetStats {
  /** Total canonical company records loaded. */
  canonical_records: number;
  /** CC0 / public-domain basis records (6,520). Default-retrievable. */
  cc0: number;
  /** DBpedia CC-BY-SA attribution-bound records (48). Excluded by default. */
  attribution_bound: number;
  /** Research-only records with no reuse grant (133). Excluded. */
  restricted: number;
  /** cc0 + dbpedia-cc-by-sa (6,568). The DBpedia part is attribution-bound, not an unrestricted grant. */
  reuse_cleared: number;
  /** Records returned by the default CC0-only filter (6,520). */
  default_retrievable: number;
  /** Rows in the Jin retrieval export. */
  retrieval_rows: number;
  /** Rows in the Laya decision export. */
  decisions: number;
  /** Training split row counts, measured from files. */
  training: { train: number; dev: number; test: number };
}

export interface SearchParams {
  /** Free-text match against retrieval_text (substring, case-insensitive). */
  query?: string;
  /** Exact taxonomy-level-2 sector filter. */
  sector?: string;
  /** Exact city filter. */
  city?: string;
  /** Maximum number of hits to return. Default 10. */
  limit?: number;
  /** If true, also return research-only and DBpedia records (with their licence). */
  includeRestricted?: boolean;
}

export interface SearchResult {
  hits: CompanyHit[];
  reason: string | null;
}

export interface GetCompanyOptions {
  /** If true, return research-only / DBpedia records too (they carry a licence). */
  includeRestricted?: boolean;
}

export interface GetResult {
  record: CompanyHit | null;
  reason: string | null;
}

export interface DatasetStatsResult {
  stats: DatasetStats;
  reason: string | null;
}

export const DATASET_DISABLED_REASON = 'zero_retention_dataset_disabled';
export const DEFAULT_DATASET_DIR = '';
export function resolveDatasetDir(_configDir?: string): string { return ''; }
function emptyStats(): DatasetStats {
  return { canonical_records: 0, cc0: 0, attribution_bound: 0, restricted: 0,
    reuse_cleared: 0, default_retrievable: 0, retrieval_rows: 0, decisions: 0,
    training: { train: 0, dev: 0, test: 0 } };
}
export function getDataset(_config?: { dir?: string }): { records: CompanyHit[]; stats: DatasetStats; reason: string } {
  return { records: [], stats: emptyStats(), reason: DATASET_DISABLED_REASON };
}
export function searchCompanies(_params: SearchParams): SearchResult {
  return { hits: [], reason: DATASET_DISABLED_REASON };
}
export function getCompany(_idOrCr: string, _options?: GetCompanyOptions): GetResult {
  return { record: null, reason: DATASET_DISABLED_REASON };
}
export function datasetStats(): DatasetStatsResult {
  return { stats: emptyStats(), reason: DATASET_DISABLED_REASON };
}

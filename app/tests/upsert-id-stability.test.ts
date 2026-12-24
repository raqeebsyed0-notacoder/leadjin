/**
 * L1.9 / LJ-021 — upserts keep ids.
 *
 * INSERT OR REPLACE deletes the conflicting row and inserts a new one, so
 * AUTOINCREMENT ids change on every re-crawl / re-save and break references
 * to those rows. ON CONFLICT ... DO UPDATE updates in place and keeps the id.
 *
 * Exercises the real entry points (crawlCityIndustry with the JinModel client
 * and DNS mocked, and saveStakeholder) against in-memory SQLite only:
 * no network, no server, no shared/live database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

const hoisted = vi.hoisted(() => ({ payload: [] as unknown[] }));

vi.mock('../src/services/userBrainClient.js', () => ({
  getJinModel: () => ({
    models: {
      generateContent: async () => ({ text: JSON.stringify(hoisted.payload) }),
    },
  }),
}));

vi.mock('dns/promises', () => ({
  default: {
    resolveMx: async () => [{ exchange: 'mx.example.com', priority: 10 }],
  },
}));

import { crawlCityIndustry, initPreCrawlTables, lookupCompany, lookupPerson, purgeDiscoveredPool } from '../src/services/preCrawler.js';
import { initJinTables, saveStakeholder } from '../src/services/jinLedger.js';

let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  initPreCrawlTables(db);
  initJinTables(db);
});

afterEach(() => {
  db.close();
});

function entry(overrides: Record<string, unknown> = {}) {
  return {
    company: 'Acme Industrial',
    domain: 'acme.example.com',
    company_phone: '+966100000000',
    company_x: null,
    company_snapchat: null,
    company_tiktok: null,
    headquarters: 'Riyadh',
    company_size: '10-50',
    description: 'first crawl',
    person_name: 'Jane Doe',
    person_title: 'CEO',
    person_email: null,
    person_linkedin: null,
    ...overrides,
  };
}

describe('LJ-021 id-stable upserts', () => {
  it('zero retention: pre-crawl pool is disabled, no person/company cache is retained', async () => {
    hoisted.payload = [entry()];
    const first = await crawlCityIndustry(db, 'Riyadh', 'Oil & Gas', 'test-key');
    expect(first.companies).toEqual([]);
    expect(first.people).toEqual([]);
    hoisted.payload = [entry({ description: 'second crawl' })];
    const second = await crawlCityIndustry(db, 'Riyadh', 'Oil & Gas', 'test-key');
    expect(second.companies).toEqual([]);
    // No discovered-business/person pool tables exist or are recreated.
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((r) => r.name);
    expect(tables).not.toContain('person_cache');
    expect(tables).not.toContain('company_cache');
    expect(lookupCompany(db, 'acme.example.com')).toBeNull();
    expect(lookupPerson(db, 'Jane Doe', 'acme.example.com')).toBeNull();
    // Legacy pool tables, if present from an old deployment, are purged.
    db.exec('CREATE TABLE person_cache (id INTEGER); CREATE TABLE company_cache (id INTEGER);');
    purgeDiscoveredPool(db);
    const after = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((r) => r.name);
    expect(after).not.toContain('person_cache');
    expect(after).not.toContain('company_cache');
  });

  it('keeps jin_stakeholder_cache id stable on re-save', () => {
    const base = {
      stakeholder_id: 'stake-1',
      name: 'Jane Doe',
      company: 'Acme Industrial',
      domain: 'acme.example.com',
      title: 'CEO',
    };
    saveStakeholder(db, base);
    const first = db.prepare(`SELECT id, title FROM jin_stakeholder_cache WHERE stakeholder_id=?`).get('stake-1') as any;
    expect(first?.id).toBeDefined();

    saveStakeholder(db, { ...base, title: 'Chair' });
    const second = db.prepare(`SELECT id, title FROM jin_stakeholder_cache WHERE stakeholder_id=?`).get('stake-1') as any;

    expect(second.id).toBe(first.id);
    expect(second.title).toBe('Chair');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM jin_stakeholder_cache`).get()).toEqual({ n: 1 });
  });
});

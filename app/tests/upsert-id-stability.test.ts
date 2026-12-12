/**
 * L1.9 / LJ-021 — upserts keep ids.
 *
 * INSERT OR REPLACE deletes the conflicting row and inserts a new one, so
 * AUTOINCREMENT ids change on every re-crawl / re-save and break references
 * to those rows. ON CONFLICT ... DO UPDATE updates in place and keeps the id.
 *
 * Exercises the real entry points (crawlCityIndustry with the GenAI client
 * and DNS mocked, and saveStakeholder) against in-memory SQLite only:
 * no network, no server, no shared/live database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

const hoisted = vi.hoisted(() => ({ payload: [] as unknown[] }));

vi.mock('../src/services/genaiClient.js', () => ({
  getGenAI: () => ({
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

import { crawlCityIndustry, initPreCrawlTables } from '../src/services/preCrawler.js';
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
  it('keeps crawl_jobs, person_cache and company_cache rowids stable on re-crawl', async () => {
    hoisted.payload = [entry()];
    await crawlCityIndustry(db, 'Riyadh', 'Oil & Gas', 'test-key');

    const job1 = db.prepare(`SELECT id, status FROM crawl_jobs WHERE city=? AND industry=?`).get('Riyadh', 'Oil & Gas') as any;
    const person1 = db.prepare(`SELECT id, title FROM person_cache WHERE name=? AND domain=?`).get('Jane Doe', 'acme.example.com') as any;
    const company1 = db.prepare(`SELECT rowid AS rowid, phone, description FROM company_cache WHERE domain=?`).get('acme.example.com') as any;
    expect(job1?.id).toBeDefined();
    expect(person1?.id).toBeDefined();
    expect(company1?.rowid).toBeDefined();

    hoisted.payload = [entry({
      company_phone: '+966199999999',
      description: 'second crawl',
      person_title: 'Chair',
    })];
    await crawlCityIndustry(db, 'Riyadh', 'Oil & Gas', 'test-key');

    const job2 = db.prepare(`SELECT id FROM crawl_jobs WHERE city=? AND industry=?`).get('Riyadh', 'Oil & Gas') as any;
    const person2 = db.prepare(`SELECT id, title FROM person_cache WHERE name=? AND domain=?`).get('Jane Doe', 'acme.example.com') as any;
    const company2 = db.prepare(`SELECT rowid AS rowid, phone, description FROM company_cache WHERE domain=?`).get('acme.example.com') as any;

    expect(job2.id).toBe(job1.id);
    expect(person2.id).toBe(person1.id);
    expect(person2.title).toBe('Chair');
    expect(company2.rowid).toBe(company1.rowid);
    expect(company2.phone).toBe('+966199999999');
    expect(company2.description).toBe('second crawl');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM crawl_jobs`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT COUNT(*) AS n FROM person_cache`).get()).toEqual({ n: 1 });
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

/**
 * LeadJin Pre-Crawler — DISABLED pool under locked zero retention (2026-12-24). No company/person cache; Jin finds live per hunt in user space.
 *
 * NEVER STOPS. Crawls the world phase by phase:
 *   Phase 1: Saudi Arabia (20 cities)
 *   Phase 2: GCC + Middle East (14 cities)
 *   Phase 3: Asia (19 cities)
 *   Phase 4: Africa (8 cities)
 *   Phase 5: Europe (13 cities)
 *   Phase 6: Americas (10 cities)
 *   Phase 7: Oceania (3 cities)
 *
 * After completing all phases, starts over — refreshing stale data.
 * Daily cron: triple-verifies all cached leads (SMTP + wa.me + LinkedIn HEAD).
 * All data is 100% from public sources. Legitimate. No scraping private data.
 */


import dns from 'dns/promises';
import { getJinModel } from './userBrainClient.js';
import net from 'net';
import { safeFetch, SafeFetchRefusal } from './safeFetch.js';

// ---------------------------------------------------------------------------
// Saudi Arabia Geography
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Global Geography — Phase-based expansion
// ---------------------------------------------------------------------------

export const CRAWL_PHASES: { name: string; cities: string[] }[] = [
  // Phase 1: Saudi Arabia (priority)
  { name: 'KSA-Major', cities: ['Riyadh', 'Jeddah', 'Dammam', 'Khobar', 'Dhahran', 'Makkah', 'Madinah'] },
  { name: 'KSA-Secondary', cities: ['Tabuk', 'Abha', 'Hail', 'Jazan', 'Najran', 'Jubail', 'Yanbu', 'Taif', 'Buraidah', 'Khamis Mushait', 'Al Ahsa', 'NEOM', 'KAEC'] },

  // Phase 2: GCC / Middle East
  { name: 'UAE', cities: ['Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Ras Al Khaimah'] },
  { name: 'Gulf', cities: ['Doha Qatar', 'Manama Bahrain', 'Kuwait City', 'Muscat Oman'] },
  { name: 'Levant', cities: ['Amman Jordan', 'Beirut Lebanon', 'Baghdad Iraq', 'Cairo Egypt', 'Alexandria Egypt'] },

  // Phase 3: Asia
  { name: 'South-Asia', cities: ['Mumbai India', 'Delhi India', 'Bangalore India', 'Hyderabad India', 'Karachi Pakistan', 'Lahore Pakistan', 'Dhaka Bangladesh', 'Colombo Sri Lanka'] },
  { name: 'Southeast-Asia', cities: ['Singapore', 'Kuala Lumpur Malaysia', 'Jakarta Indonesia', 'Bangkok Thailand', 'Manila Philippines', 'Ho Chi Minh City Vietnam'] },
  { name: 'East-Asia', cities: ['Tokyo Japan', 'Seoul South Korea', 'Hong Kong', 'Shanghai China', 'Taipei Taiwan'] },

  // Phase 4: Africa
  { name: 'North-Africa', cities: ['Casablanca Morocco', 'Tunis Tunisia', 'Algiers Algeria'] },
  { name: 'Sub-Saharan', cities: ['Lagos Nigeria', 'Nairobi Kenya', 'Johannesburg South Africa', 'Accra Ghana', 'Addis Ababa Ethiopia'] },

  // Phase 5: Europe
  { name: 'West-Europe', cities: ['London UK', 'Paris France', 'Berlin Germany', 'Amsterdam Netherlands', 'Zurich Switzerland'] },
  { name: 'South-Europe', cities: ['Istanbul Turkey', 'Milan Italy', 'Madrid Spain', 'Barcelona Spain', 'Lisbon Portugal'] },
  { name: 'North-Europe', cities: ['Stockholm Sweden', 'Oslo Norway', 'Copenhagen Denmark', 'Helsinki Finland', 'Dublin Ireland'] },

  // Phase 6: Americas
  { name: 'North-America', cities: ['New York USA', 'San Francisco USA', 'Los Angeles USA', 'Toronto Canada', 'Mexico City Mexico'] },
  { name: 'South-America', cities: ['Sao Paulo Brazil', 'Buenos Aires Argentina', 'Bogota Colombia', 'Santiago Chile', 'Lima Peru'] },

  // Phase 7: Oceania
  { name: 'Oceania', cities: ['Sydney Australia', 'Melbourne Australia', 'Auckland New Zealand'] },
];

// Flat list for backward compatibility
export const KSA_CITIES = [
  'Riyadh',
  'Jeddah',
  'Dammam',
  'Khobar',
  'Dhahran',
  'Makkah',
  'Madinah',
  'Tabuk',
  'Abha',
  'Hail',
  'Jazan',
  'Najran',
  'Jubail',
  'Yanbu',
  'Taif',
  'Buraidah',
  'Khamis Mushait',
  'Al Ahsa',
  'NEOM',
  'KAEC',
];

// ---------------------------------------------------------------------------
// Industries (universal — not limited to 4 niches)
// ---------------------------------------------------------------------------

export const INDUSTRIES = [
  'Oil & Gas',
  'Real Estate & Property Development',
  'Fintech & Banking',
  'Fashion & Retail',
  'Healthcare & Pharma',
  'Education & EdTech',
  'Logistics & Supply Chain',
  'Construction & Engineering',
  'Food & Beverage',
  'IT & Software',
  'Manufacturing',
  'Tourism & Hospitality',
  'Agriculture & AgriTech',
  'Legal Services',
  'Management Consulting',
  'Telecommunications',
  'Automotive',
  'E-commerce',
  'Media & Advertising',
  'Renewable Energy',
  'Mining & Metals',
  'Insurance',
  'Defense & Aerospace',
  'Sports & Entertainment',
  'Environmental Services',
];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PreCrawlCompany {
  company_name: string;
  domain: string;
  city: string;
  industry: string;
  phone: string | null;
  email_pattern: string | null;
  x_handle: string | null;
  snapchat: string | null;
  tiktok: string | null;
  linkedin_url: string | null;
  headquarters: string | null;
  company_size: string | null;
  description: string | null;
}

export interface PreCrawlPerson {
  name: string;
  title: string;
  company_name: string;
  domain: string;
  email: string | null;
  email_verified: boolean;
  linkedin_url: string | null;
  phone: string | null;
  city: string;
  industry: string;
}

export interface CrawlJobResult {
  city: string;
  industry: string;
  companies: PreCrawlCompany[];
  people: PreCrawlPerson[];
  duration_ms: number;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// Database Schema
// ---------------------------------------------------------------------------

export function purgeDiscoveredPool(db: any): void {
  for (const t of ['company_cache', 'person_cache']) {
    try { db.exec(`DROP TABLE IF EXISTS ${t}`); } catch { /* absent */ }
  }
}
export function initPreCrawlTables(db: any): void {
  db.exec(`

    CREATE TABLE IF NOT EXISTS crawl_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      city TEXT NOT NULL,
      industry TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      companies_found INTEGER DEFAULT 0,
      people_found INTEGER DEFAULT 0,
      error TEXT,
      started_at TEXT,
      completed_at TEXT,
      tenant_id INTEGER NOT NULL DEFAULT 0,
      user_id INTEGER
    );

    -- L4.6: one row per admitted pre-crawl operation (start batch or verify),
    -- written synchronously at admission. This is the per-tenant counter the
    -- daily ceiling and the concurrency cap read: units are crawl jobs for a
    -- start and 1 for a verify. Refusals happen before the insert, so a
    -- refused operation leaves no row here and no crawl_jobs row.
    CREATE TABLE IF NOT EXISTS precrawl_ops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL,
      user_id INTEGER,
      kind TEXT NOT NULL CHECK (kind IN ('start', 'verify')),
      job_id INTEGER,
      units INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'running',
      created_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_precrawl_ops_tenant_created ON precrawl_ops(tenant_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_precrawl_ops_tenant_status ON precrawl_ops(tenant_id, status);
  `);

  // L4.6 migration for pre-existing crawl_jobs tables: add the tenant columns,
  // then rebuild the table without the legacy global UNIQUE(city, industry)
  // when that constraint is still present (it would otherwise stop two
  // tenants owning the same city×industry job). Legacy rows become tenant 0
  // (platform/perpetual crawl) and stay invisible to tenant-scoped lookups.
  try {
    const cols = (db.prepare(`PRAGMA table_info(crawl_jobs)`).all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('tenant_id')) db.exec(`ALTER TABLE crawl_jobs ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 0`);
    if (!cols.includes('user_id')) db.exec(`ALTER TABLE crawl_jobs ADD COLUMN user_id INTEGER`);

    const indexes = db.prepare(`PRAGMA index_list(crawl_jobs)`).all() as Array<{ name: string; unique: number; origin: string }>;
    const hasLegacyUnique = indexes
      .filter((i) => i.unique === 1 && i.origin === 'u')
      .some((i) => {
        const names = (db.prepare(`PRAGMA index_info(${i.name})`).all() as Array<{ name: string }>).map((c) => c.name);
        return names.length === 2 && names[0] === 'city' && names[1] === 'industry';
      });
    if (hasLegacyUnique) {
      const rebuild = db.transaction(() => {
        db.exec(`
          CREATE TABLE crawl_jobs_tenant_scoped (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            city TEXT NOT NULL,
            industry TEXT NOT NULL,
            status TEXT DEFAULT 'pending',
            companies_found INTEGER DEFAULT 0,
            people_found INTEGER DEFAULT 0,
            error TEXT,
            started_at TEXT,
            completed_at TEXT,
            tenant_id INTEGER NOT NULL DEFAULT 0,
            user_id INTEGER
          );
          INSERT INTO crawl_jobs_tenant_scoped
            (id, city, industry, status, companies_found, people_found, error, started_at, completed_at, tenant_id, user_id)
          SELECT id, city, industry, status, companies_found, people_found, error, started_at, completed_at, 0, NULL FROM crawl_jobs;
          DROP TABLE crawl_jobs;
          ALTER TABLE crawl_jobs_tenant_scoped RENAME TO crawl_jobs;
        `);
      });
      rebuild();
    }
  } catch (e: any) {
    console.warn('[PreCrawler] tenant-scope migration skipped:', e?.message);
  }


  // LJ-021: unique index backing the person_cache ON CONFLICT target, for
  // databases created before the UNIQUE constraints entered the CREATE
  // TABLEs. Guarded: a legacy table with duplicate keys keeps working (the
  // upsert then falls back to failing loudly on prepare) instead of init
  // throwing. L4.6: crawl_jobs uniqueness is per tenant (see above), so the
  // old global (city, industry) index is dropped and replaced.
  try {
    db.exec(`DROP INDEX IF EXISTS idx_crawl_jobs_city_industry_uq`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_crawl_jobs_tenant_city_industry_uq ON crawl_jobs(tenant_id, city, industry)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_crawl_jobs_tenant_status ON crawl_jobs(tenant_id, status)`);
  } catch (e: any) {
    console.warn('[PreCrawler] unique-index migration skipped:', e?.message);
  }

  console.log('[PreCrawler] Tables initialized');
}

// ---------------------------------------------------------------------------
// L4.6 — tenant scope and per-tenant operation counter
// ---------------------------------------------------------------------------
// Tenant 0 is the platform/internal scope (perpetual crawl, legacy rows). A
// caller-facing lookup only ever matches the caller's own tenant id (> 0),
// so a foreign job id is indistinguishable from a missing one.

export interface PreCrawlScope {
  tenantId?: number | null;
  userId?: number | null;
}

export function precrawlTenantId(scope?: PreCrawlScope | null): number {
  const tenant = Number(scope?.tenantId ?? 0);
  return Number.isFinite(tenant) && tenant > 0 ? Math.floor(tenant) : 0;
}

export function precrawlDayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export interface CrawlJobRow {
  id: number;
  city: string;
  industry: string;
  status: string | null;
  tenant_id: number;
  user_id: number | null;
  [key: string]: unknown;
}

/** The caller's own crawl job, or undefined when it does not exist or
 *  belongs to another tenant — the two cases are indistinguishable. */
export function ownedCrawlJob(db: any, jobId: unknown, tenantId: number): CrawlJobRow | undefined {
  const id = Number(jobId);
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(tenantId) || tenantId <= 0) return undefined;
  return db
    .prepare('SELECT * FROM crawl_jobs WHERE id = ? AND tenant_id = ?')
    .get(id, tenantId) as CrawlJobRow | undefined;
}

/** Units (crawl jobs for starts, 1 per verify) admitted for a tenant on a
 *  UTC day. Reads precrawl_ops — the counter written at admission. */
export function tenantDailyUnits(db: any, tenantId: number, day: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(units), 0) AS units FROM precrawl_ops
        WHERE tenant_id = ? AND substr(created_at, 1, 10) = ?`,
    )
    .get(tenantId, day) as { units: number };
  return Number(row?.units ?? 0);
}

/** Operations of this tenant still running (admitted, not yet finished). */
export function tenantRunningOps(db: any, tenantId: number): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM precrawl_ops WHERE tenant_id = ? AND status = 'running'`)
    .get(tenantId) as { c: number };
  return Number(row?.c ?? 0);
}

/** Record an admitted operation. Callers run every refusal check before
 *  this, so a refusal writes no ops row and no crawl row. */
export function beginPreCrawlOp(
  db: any,
  input: { tenantId: number; userId?: number | null; kind: 'start' | 'verify'; jobId?: number | null; units: number },
): number {
  const info = db
    .prepare(
      `INSERT INTO precrawl_ops (tenant_id, user_id, kind, job_id, units, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'running', ?)`,
    )
    .run(
      input.tenantId,
      input.userId ?? null,
      input.kind,
      input.jobId ?? null,
      Math.max(1, Math.floor(input.units)),
      new Date().toISOString(),
    );
  return Number(info.lastInsertRowid);
}

export function finishPreCrawlOp(db: any, opId: number, status: 'done' | 'failed'): void {
  try {
    db.prepare(`UPDATE precrawl_ops SET status = ?, completed_at = ? WHERE id = ?`)
      .run(status, new Date().toISOString(), opId);
  } catch (e: any) {
    console.warn('[PreCrawler] finishPreCrawlOp skipped:', e?.message);
  }
}

// ---------------------------------------------------------------------------
// KSA Niche-Specific Search Templates
// ---------------------------------------------------------------------------

const KSA_NICHE_PROMPTS: Record<string, string> = {
  'Oil & Gas': `Search for real companies in Saudi Arabia's Oil & Gas sector in ${'city'}. Focus on:
- Saudi Aramco suppliers and contractors (Tier 1 and Tier 2 vendors)
- Oilfield services companies (drilling, well services, maintenance)
- Engineering & EPC contractors licensed by Saudi Aramco or SABIC
- Downstream petrochemicals and refining companies
- Energy technology providers with KSA offices
Search both English and Arabic: شركات النفط والغاز, موردي أرامكو, خدمات الحقول النفطية
Find senior decision-makers: VP Procurement, Head of Contracts, Operations Director, Technical Director`,

  'Real Estate & Property Development': `Search for real estate developers and property companies in ${'city'}, Saudi Arabia. Focus on:
- Vision 2030 giga-project contractors (NEOM, Red Sea Project, Qiddiya, Diriyah Gate)
- Licensed real estate developers (REGA-registered companies)
- Luxury residential and commercial developers
- PropTech companies operating in KSA
- Real estate investment funds (REITs) and management companies
Arabic: شركات التطوير العقاري, المطورون العقاريون, الاستثمار العقاري
Find: CEO, Managing Director, Head of Development, Chief Investment Officer`,

  'Fintech & Banking': `Search for fintech companies and financial services firms in ${'city'}, Saudi Arabia. Focus on:
- SAMA-licensed fintechs (payment, lending, BNPL, WealthTech)
- Digital banking and neobanks operating in KSA
- Islamic finance technology companies
- Fintech companies backed by Saudi Venture Capital or PIF
- Payment gateway and POS solution providers
Arabic: شركات التقنية المالية, الفنتك, الدفع الإلكتروني, التمويل الإسلامي
Find: CEO, CTO, Head of Business Development, Chief Product Officer`,

  'Fashion & Retail': `Search for fashion brands and luxury retail companies in ${'city'}, Saudi Arabia. Focus on:
- Saudi-owned fashion and apparel brands
- Luxury fashion retailers operating in KSA malls (not just franchises — find the local operators)
- E-commerce fashion platforms targeting MENA
- Modest fashion and abaya designers with commercial operations
- Retail holding groups managing fashion brands in KSA
Arabic: شركات الأزياء, العلامات التجارية للأزياء, الأزياء السعودية, تجزئة الفاشن
Find: CEO, Brand Manager, Head of Retail Operations, Chief Commercial Officer`,
};

function buildCrawlPrompt(industry: string, city: string): string {
  const nicheTemplate = KSA_NICHE_PROMPTS[industry];
  const searchText = nicheTemplate
    ? nicheTemplate.replace(/\$\{'city'\}/g, city)
    : `Search Google for real companies in the ${industry} sector located in ${city}, Saudi Arabia. Search both English and Arabic. Find 10-15 verified companies.`;

  return `${searchText}

For each company found, provide:
1. Company name (real, verified — no made-up names)
2. Website domain (e.g. aramco.com)
3. A senior decision-maker (CEO, CTO, VP, Director, Manager) — full name and title
4. That person's work email (personal: firstname.lastname@domain, NOT info@ or contact@)
5. That person's LinkedIn profile URL
6. Company phone number (Saudi +966 format preferred)
7. Company's X/Twitter handle
8. Company's Snapchat handle (if any — very common in KSA B2B)
9. Company's TikTok handle (if any)
10. Company HQ area/district
11. Company size (employee estimate)
12. One-line description

Only include REAL, ACTIVE companies verifiable via Google Search. Return ONLY valid JSON array (no markdown):
[{
  "company": "string",
  "domain": "string",
  "person_name": "string",
  "person_title": "string",
  "person_email": "personal email or null",
  "person_linkedin": "URL or null",
  "company_phone": "+966... or null",
  "company_x": "@handle or null",
  "company_snapchat": "@handle or null",
  "company_tiktok": "@handle or null",
  "headquarters": "area/district or null",
  "company_size": "estimate or null",
  "description": "one line or null"
}]`;
}

// ---------------------------------------------------------------------------
// Crawl a single city + industry combination
// ---------------------------------------------------------------------------

export async function crawlCityIndustry(
  _db: any, city: string, industry: string, _apiKey: string, _scope?: PreCrawlScope,
): Promise<CrawlJobResult> {
  // Zero retention: pre-crawl pooling discovered companies/people is disabled.
  return { city, industry, companies: [], people: [], duration_ms: 0, timestamp: new Date().toISOString() };
}

export async function runPreCrawlBatch(
  db: any,
  apiKey: string,
  cities?: string[],
  industries?: string[],
  delayBetweenMs: number = 3000,
  onProgress?: (completed: number, total: number, current: string) => void,
  scope?: PreCrawlScope,
): Promise<{ total_companies: number; total_people: number; duration_ms: number }> {
  const tenantId = precrawlTenantId(scope);
  const targetCities = cities || KSA_CITIES.slice(0, 5); // Default: top 5 cities
  const targetIndustries = industries || INDUSTRIES.slice(0, 10); // Default: top 10 industries

  const jobs: { city: string; industry: string }[] = [];

  // Skip already-completed jobs (this tenant's rows only)
  for (const city of targetCities) {
    for (const industry of targetIndustries) {
      const existing = db.prepare(`SELECT status FROM crawl_jobs WHERE tenant_id=? AND city=? AND industry=?`).get(tenantId, city, industry) as any;
      if (existing?.status === 'done') {
        console.log(`[PreCrawler] Skipping ${city} × ${industry} (already done)`);
        continue;
      }
      jobs.push({ city, industry });
    }
  }

  console.log(`[PreCrawler] Starting batch: ${jobs.length} crawl jobs (${targetCities.length} cities × ${targetIndustries.length} industries)`);

  const startTime = Date.now();
  let totalCompanies = 0;
  let totalPeople = 0;

  for (let i = 0; i < jobs.length; i++) {
    const { city, industry } = jobs[i];

    onProgress?.(i, jobs.length, `${city} × ${industry}`);

    const result = await crawlCityIndustry(db, city, industry, apiKey, { tenantId, userId: scope?.userId ?? null });
    totalCompanies += result.companies.length;
    totalPeople += result.people.length;

    // Rate limit between Jin calls
    if (i < jobs.length - 1) {
      await new Promise(r => setTimeout(r, delayBetweenMs));
    }
  }

  console.log(`[PreCrawler] Batch complete: ${totalCompanies} companies, ${totalPeople} people in ${((Date.now() - startTime) / 1000).toFixed(0)}s`);

  return {
    total_companies: totalCompanies,
    total_people: totalPeople,
    duration_ms: Date.now() - startTime,
  };
}

// ---------------------------------------------------------------------------
// Fast lookup functions (used by enrichment engine)
// ---------------------------------------------------------------------------

export function lookupCompany(_db: any, _domain: string): PreCrawlCompany | null { return null; } // zero-retention pool disabled

export function lookupPerson(_db: any, _name: string, _domain: string): PreCrawlPerson | null { return null; }

export function searchPeople(_db: any, _query: string, _limit: number = 20): PreCrawlPerson[] { return []; }

export function getPreCrawlStats(db: any): any {
  let jobs: any[] = [];
  try { jobs = db.prepare(`SELECT status, COUNT(*) as count FROM crawl_jobs GROUP BY status`).all() as any[]; } catch { /* no table */ }
  return { total_companies: 0, total_people: 0, verified_people: 0, stale_records: 0,
    crawl_jobs: Object.fromEntries(jobs.map((j: any) => [j.status, j.count])),
    top_cities: [], top_industries: [], disabled: 'zero_retention',
    phases: CRAWL_PHASES.map(p => p.name),
    total_cities_worldwide: CRAWL_PHASES.reduce((sum, p) => sum + p.cities.length, 0) };
}

export async function startPerpetualCrawl(
  db: any,
  apiKey: string,
  delayBetweenMs: number = 3000,
): Promise<void> {
  console.log('[PreCrawler] perpetual crawl disabled (zero retention)');
  return;
  console.log(`[PreCrawler] PERPETUAL CRAWL starting — ${CRAWL_PHASES.length} phases, ${CRAWL_PHASES.reduce((s, p) => s + p.cities.length, 0)} cities worldwide`);

  let cycleCount = 0;

  while (true) {
    cycleCount++;
    console.log(`[PreCrawler] ═══ CYCLE ${cycleCount} START ═══`);

    for (const phase of CRAWL_PHASES) {
      console.log(`[PreCrawler] Phase: ${phase.name} (${phase.cities.length} cities)`);

      try {
        const TARGET_INDUSTRIES = ['Oil & Gas', 'Real Estate & Property Development', 'Fintech & Banking', 'Fashion & Retail'];
        const result = await runPreCrawlBatch(
          db, apiKey, phase.cities, TARGET_INDUSTRIES, delayBetweenMs,
          (done, total, current) => {
            if (done % 10 === 0) console.log(`[PreCrawler][${phase.name}] ${done}/${total} — ${current}`);
          },
        );

        console.log(`[PreCrawler] Phase ${phase.name} done: +${result.total_companies} companies, +${result.total_people} people`);
      } catch (err: any) {
        console.error(`[PreCrawler] Phase ${phase.name} error: ${err.message}`);
      }

      // Brief pause between phases
      await new Promise(r => setTimeout(r, 5000));
    }

    // Cycle complete — reset failed jobs so they retry next cycle
    try {
      db.prepare(`UPDATE crawl_jobs SET status='pending' WHERE status='failed'`).run();
      // Mark old "done" jobs as pending if data is older than 7 days (refresh stale data)
      db.prepare(`UPDATE crawl_jobs SET status='pending' WHERE status='done' AND completed_at < datetime('now', '-7 days')`).run();
    } catch (e: any) {
      console.warn(`[PreCrawler] Cleanup error: ${e.message}`);
    }

    const stats = getPreCrawlStats(db);
    console.log(`[PreCrawler] ═══ CYCLE ${cycleCount} COMPLETE ═══`);
    console.log(`[PreCrawler] Total: ${stats.total_companies} companies, ${stats.total_people} people, ${stats.verified_people} verified`);
    console.log(`[PreCrawler] Sleeping 30 minutes before next cycle...`);

    // Wait 30 minutes before starting next cycle
    await new Promise(r => setTimeout(r, 30 * 60 * 1000));
  }
}

// ---------------------------------------------------------------------------
// Daily Verification Cron — Triple-verify all cached leads
// ---------------------------------------------------------------------------

// MX record cache — most leads share the same domains
const mxCache = new Map<string, { records: { exchange: string; priority: number }[] | null; cachedAt: number }>();
const MX_CACHE_TTL = 60 * 60 * 1000; // 1 hour

async function getCachedMX(domain: string): Promise<{ exchange: string; priority: number }[] | null> {
  const cached = mxCache.get(domain);
  if (cached && Date.now() - cached.cachedAt < MX_CACHE_TTL) {
    return cached.records;
  }
  try {
    const records = await dns.resolveMx(domain);
    if (!records?.length) {
      mxCache.set(domain, { records: null, cachedAt: Date.now() });
      return null;
    }
    records.sort((a, b) => a.priority - b.priority);
    mxCache.set(domain, { records, cachedAt: Date.now() });
    return records;
  } catch {
    mxCache.set(domain, { records: null, cachedAt: Date.now() });
    return null;
  }
}

async function smtpVerifyQuick(email: string): Promise<boolean> {
  try {
    const domain = email.split('@')[1];
    if (!domain) return false;
    const mxRecords = await getCachedMX(domain);
    if (!mxRecords?.length) return false;

    return new Promise<boolean>((resolve) => {
      const socket = net.createConnection(25, mxRecords[0].exchange);
      let stage = 0;
      let done = false;

      const finish = (result: boolean) => { if (!done) { done = true; socket.destroy(); resolve(result); } };

      socket.setTimeout(5000);
      socket.on('timeout', () => finish(false));
      socket.on('error', () => finish(false));
      socket.on('data', (data: Buffer) => {
        const line = data.toString();
        if (stage === 0 && line.startsWith('220')) { socket.write('EHLO leadjin.app\r\n'); stage = 1; }
        else if (stage === 1 && line.includes('250')) { socket.write(`MAIL FROM:<verify@leadjin.app>\r\n`); stage = 2; }
        else if (stage === 2 && line.startsWith('250')) { socket.write(`RCPT TO:<${email}>\r\n`); stage = 3; }
        else if (stage === 3) { finish(parseInt(line.slice(0, 3)) === 250); }
      });
    });
  } catch { return false; }
}

async function isCatchAll(domain: string): Promise<boolean> {
  try {
    const mx = await getCachedMX(domain);
    if (!mx) return false;
    // Test with a random address that should not exist
    const randomEmail = `verify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@${domain}`;
    return await smtpVerifyQuick(randomEmail);
  } catch { return false; }
}

async function waVerifyQuick(phone: string): Promise<boolean> {
  try {
    const digits = phone.replace(/\D/g, '');
    const res = await safeFetch(`https://wa.me/${digits}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
      headers: { 'User-Agent': 'Mozilla/5.0' },
    }, { timeoutMs: 3000 });
    return res.status === 302 || (res.ok && (await res.text()).includes('send'));
  } catch { return false; }
}

async function linkedinCheckQuick(url: string): Promise<boolean> {
  try {
    const res = await safeFetch(
      url,
      {
        redirect: 'manual',
        signal: AbortSignal.timeout(3000),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LeadJin/1.0)' },
      },
      { timeoutMs: 3000 },
    );
    // LinkedIn returns 200 or 302 for valid profiles, 404/999 for invalid
    return res.status === 200 || res.status === 302 || res.status === 301;
  } catch (error) {
    if (error instanceof SafeFetchRefusal) {
      // A refused target is "not verified", never a silent pass.
      console.warn(`[Verify] LinkedIn URL refused by outbound guard: ${error.code} — ${url}`);
      return false;
    }
    return false;
  }
}

export async function runDailyVerification(
  _db: any, _batchSize: number = 100,
  _onProgress?: (verified: number, total: number) => void,
  _opts?: { job?: { city: string; industry: string } | null },
): Promise<{ total: number; email_valid: number; email_invalid: number; wa_verified: number; linkedin_valid: number }> {
  return { total: 0, email_valid: 0, email_invalid: 0, wa_verified: 0, linkedin_valid: 0 };
}

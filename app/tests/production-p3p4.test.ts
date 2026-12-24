/**
 * P3 hunt/provenance/zero-retention + P4 service gates (team C).
 * Mock SMTP/fetch only. No live send, no network.
 */
import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { LiveFetchRegistry, personLikeName, shippingBlockReasons } from '../src/services/leadDiscoveryPipeline.js';
import {
  evaluateLeadProvenance, lookupVerificationRecord, recordVerifiedEmail,
  consumeVerificationQuota, sanitizeImportedLead,
} from '../src/services/verificationProviders.js';
import { verifyEmailSMTP } from '../src/services/jinHandsVerifier.js';
import { safeFetch } from '../src/services/safeFetch.js';
import { searchCompanies, getCompany, datasetStats } from '../src/services/companyDataset.js';
import { initEnrichmentTables, getCachedResult, setCachedResult, getDomainPatternFromDb, setDomainPatternInDb, purgeEnrichmentCache } from '../src/services/enrichmentCache.js';
import { initPreCrawlTables, lookupCompany, lookupPerson, searchPeople, crawlCityIndustry, runDailyVerification, purgeDiscoveredPool } from '../src/services/preCrawler.js';
import {
  normalizeHarvestParams, createHarvestJob, getHarvestJobView, setHarvestStage,
  persistHarvestLeads, reserveHarvestQuota, refundHarvestQuota, failHarvestJob,
  excludeSeededLeads, MAX_HARVEST_LIMIT,
} from '../src/services/harvestJobs.js';
import { recordBasis, checkSendAllowed, withdrawConsent } from '../src/services/pdplGate.js';
import { optOutBootReport, resolveOptOutKey, OPT_OUT_ENV_KEY } from '../src/services/optOuts.js';
import { suppress, isSuppressed, applyUnsubscribeWithdrawal } from '../src/services/suppressionGate.js';
import { claimEmailQueueRow, assertRecipientMatchesLead } from '../src/services/emailSendGate.js';
import { WhatsAppService, assertWhatsAppSendable, suppressPhone } from '../src/services/whatsappService.js';

const KEY = 'test-opt-out-key-0123456789';
function db() { return new Database(':memory:'); }
const basis = (contact_id: string, tenant_id: number) => ({
  contact_id, tenant_id, basis: 'given' as const, evidence_ref: 'https://example.com/consent',
  sender_identity: 'Acme', arabic_notice: 'إشعار', consent_at: '2026-12-01T00:00:00Z',
  jurisdiction: 'SA',
});

describe('P3 provenance + shipping', () => {
  it('registry marks only after successful fetch and keeps page text', async () => {
    const reg = new LiveFetchRegistry();
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await expect(reg.fetch('https://example.com/team', undefined, {
      lookup, fetchImpl: (async () => { throw new Error('boom'); }) as any,
    })).rejects.toThrow('boom');
    expect(reg.has('https://example.com/team')).toBe(false);
    const res = await reg.fetch('https://example.com/team', undefined, {
      lookup, fetchImpl: (async () => new Response('Jane Example jane@example.com Acme', { status: 200 })) as any,
    });
    expect(await res.text()).toContain('Jane');
    expect(reg.has('https://example.com/team')).toBe(true);
    expect(reg.pageText('https://example.com/team')).toContain('jane@example.com');
    // non-2xx is not evidence
    await reg.fetch('https://example.com/missing', undefined, {
      lookup, fetchImpl: (async () => new Response('nope', { status: 404 })) as any,
    });
    expect(reg.has('https://example.com/missing')).toBe(false);
  });

  it('value-on-page: fetched page without values proves nothing', () => {
    const url = 'https://example.com/team';
    const v = evaluateLeadProvenance(
      { company: 'Acme', name: 'Jane Example', title: 'Head of Sales', email: 'jane@example.com', phone: '+966551234567', website: 'https://example.com',
        field_sources: { company: url, name: url, title: url, email: url, phone: url, website: url } },
      { fetched: () => true, pageText: () => 'unrelated page about weather',
        verification: () => ({ found: true, reason: 'verified', row: {} as any }) },
    );
    expect(v.verified_real).toBe(0);
    expect(v.reasons.join(' ')).toContain('value_not_on_page');
    const ok = evaluateLeadProvenance(
      { company: 'Acme', name: 'Jane Example', title: 'Head of Sales', email: 'jane@example.com', phone: '+966551234567', website: 'https://example.com',
        field_sources: { company: url, name: url, title: url, email: url, phone: url, website: url } },
      { fetched: () => true, pageText: () => 'Acme — Jane Example — Head of Sales — jane@example.com — +966 55 123 4567 — example.com',
        verification: () => ({ found: true, reason: 'verified', row: {} as any }) },
    );
    expect(ok.verified_real).toBe(1);
  });

  it('shipping gate: unverified never ships; Arabic person passes, Arabic role blocked', () => {
    const row: any = { email: 'jane@example.com', name: 'Jane Example', title: 'Head of Sales', phone: '+966551234567', verified_real: 0, missing_provenance: [] };
    expect(shippingBlockReasons(row)).toContain('email_not_verified');
    expect(shippingBlockReasons({ ...row, verified_real: 1 })).toEqual([]);
    expect(personLikeName('محمد العتيبي')).toBe(true);
    expect(personLikeName('سارة الحربي')).toBe(true);
    expect(personLikeName('إدارة التسويق')).toBe(false);
    expect(personLikeName('Press Office')).toBe(false);
  });

  it('CSV/sync import can never manufacture verified', () => {
    const clean = sanitizeImportedLead({ email: 'a@b.sa', email_verified: true, verified_real: 1 });
    expect(clean.email_verified).toBe(0);
    expect(clean.verified_real).toBe(0);
  });

  it('verification is tenant-bound, expires, and rate-limits', () => {
    const d = db();
    recordVerifiedEmail(d, { lead_id: 'l1', email: 'jane@example.com', source_url: 'https://example.com', method: 'SMTP', tenant_id: 1 });
    expect(lookupVerificationRecord(d, 'jane@example.com', { tenantId: 1 }).reason).toBe('verified');
    expect(lookupVerificationRecord(d, 'jane@example.com', { tenantId: 2 }).found).toBe(false);
    const old = new Date(Date.now() - 100 * 86400000).toISOString();
    d.prepare('UPDATE verification_records SET checked_at=?').run(old);
    expect(lookupVerificationRecord(d, 'jane@example.com', { tenantId: 1 }).reason).toBe('expired');
    for (let i = 0; i < 3; i++) expect(consumeVerificationQuota(d, 1, { limit: 3 }).allowed).toBe(true);
    expect(consumeVerificationQuota(d, 1, { limit: 3 }).allowed).toBe(false);
    expect(consumeVerificationQuota(d, 2, { limit: 3 }).allowed).toBe(true);
  });

  it('SMTP catch-all probe: random mailbox accepted => never verified', async () => {
    const catchAll = await verifyEmailSMTP('jane@example.com', undefined, {
      resolveMx: async () => [{ exchange: 'mx.example.com', priority: 10 }],
      smtpProbe: async () => 250,
    });
    expect(catchAll.status).toBe('catch_all');
    expect(catchAll.catchAll).toBe(true);
    const real = await verifyEmailSMTP('real@example.org', undefined, {
      resolveMx: async () => [{ exchange: 'mx.example.org', priority: 10 }],
      smtpProbe: async (addr: string) => (addr.startsWith('real@') ? 250 : 550),
    });
    expect(real.status).toBe('verified');
  });

  it('safeFetch refuses redirect to metadata address, one outbound call', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } }));
    await expect(safeFetch('https://example.com/', {}, {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }], fetchImpl: fetchImpl as any,
    })).rejects.toThrow(/BLOCKED/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(safeFetch('http://127.0.0.1/admin', {}, { fetchImpl: fetchImpl as any })).rejects.toThrow(/BLOCKED/);
  });
});

describe('P3 zero retention', () => {
  it('dataset pool disabled', () => {
    expect(searchCompanies({ query: 'acme' }).hits).toEqual([]);
    expect(searchCompanies({}).reason).toContain('zero_retention');
    expect(getCompany('x').record).toBeNull();
    expect(datasetStats().stats.canonical_records).toBe(0);
  });
  it('enrichment cache persists no discovered data', () => {
    const d = db(); initEnrichmentTables(d);
    setCachedResult(d, 'lead1', { email: 'jane@example.com', phone: '+9665' } as any);
    setDomainPatternInDb(d, 'example.com', 'first.last', 'google');
    expect(getCachedResult(d, 'lead1')).toBeNull();
    expect(getDomainPatternFromDb(d, 'example.com')).toBeNull();
    const tables = d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[];
    expect(tables.map(t => t.name)).not.toContain('enrichment_cache');
    // legacy rows purged
    d.exec("CREATE TABLE enrichment_cache (lead_id TEXT, email TEXT); INSERT INTO enrichment_cache VALUES ('l','jane@example.com')");
    purgeEnrichmentCache(d);
    expect(d.prepare("SELECT name FROM sqlite_master WHERE name='enrichment_cache'").get()).toBeUndefined();
  });
  it('pre-crawl pool disabled and purgeable', async () => {
    const d = db(); initPreCrawlTables(d);
    expect(lookupCompany(d, 'example.com')).toBeNull();
    expect(lookupPerson(d, 'Jane', 'example.com')).toBeNull();
    expect(searchPeople(d, 'Jane')).toEqual([]);
    const crawl = await crawlCityIndustry(d, 'Riyadh', 'Tech', '');
    expect(crawl.companies).toEqual([]); expect(crawl.people).toEqual([]);
    expect((await runDailyVerification(d)).total).toBe(0);
    d.exec("CREATE TABLE person_cache (name TEXT,email TEXT); INSERT INTO person_cache VALUES ('Jane','jane@example.com')");
    purgeDiscoveredPool(d);
    expect(d.prepare("SELECT name FROM sqlite_master WHERE name='person_cache'").get()).toBeUndefined();
  });
});

describe('P3 harvest limits, stages, persistence, quota', () => {
  function harvestDb() {
    const d = db();
    d.exec(`CREATE TABLE harvest_jobs (id TEXT PRIMARY KEY,user_id INTEGER,status TEXT,params TEXT,leads_json TEXT,leads_count INTEGER DEFAULT 0,engines_used TEXT,errors TEXT,started_at TEXT,finished_at TEXT,updated_at TEXT);
      CREATE TABLE users (id INTEGER PRIMARY KEY, monthly_searches_used INTEGER DEFAULT 0, monthly_searches_limit INTEGER DEFAULT 10);
      INSERT INTO users VALUES (1,0,10),(2,0,10);
      CREATE TABLE leads (lead_id TEXT PRIMARY KEY,user_id INTEGER,tenant_id INTEGER,name TEXT,title TEXT,company TEXT,industry TEXT,email TEXT,phone TEXT,linkedin TEXT,twitter TEXT,website TEXT,lead_score INTEGER,email_source TEXT,created_at TEXT);`);
    return d;
  }
  it('limit capped and stage visible in job view', () => {
    expect(normalizeHarvestParams({ targetIndustry: 'x', userServices: 'y', limit: MAX_HARVEST_LIMIT + 1 }).ok).toBe(false);
    const d = harvestDb();
    const p = normalizeHarvestParams({ targetIndustry: 'x', userServices: 'y' });
    if (!p.ok) throw new Error('params');
    createHarvestJob(d, 'job1', 1, p.value);
    setHarvestStage(d, 'job1', 'contact-harvest');
    const view = getHarvestJobView(d, 'job1', 1)!;
    expect(view.stage).toBe('contact-harvest');
    expect(view.blocked).toEqual([]);
    expect(getHarvestJobView(d, 'job1', 2)).toBeNull();
  });
  it('persist keeps provenance, tenant-scoped, unverified and seed excluded', () => {
    const d = harvestDb();
    const lead: any = { lead_id: 'l1', name: 'Jane Example', title: 'CEO', company: 'Acme', industry: 'Tech',
      email: 'jane@example.com', phone: '+966551234567', linkedin: '', twitter: '', website: 'https://example.com',
      lead_score: 9, email_source: 'smtp_verified', verified_real: 1, provenance_url: 'https://example.com/team',
      field_sources: { company: 'https://example.com/team', name: 'https://example.com/team', title: 'https://example.com/team', email: 'https://example.com/team', phone: 'https://example.com/team', website: 'https://example.com' },
      source_engine: 'contact-harvest', discovered_at: new Date().toISOString() };
    persistHarvestLeads(d, 1, [lead, { ...lead, lead_id: 'l2', verified_real: 0 }, { ...lead, lead_id: 'l3', is_demo: 1 }]);
    const rows = d.prepare('SELECT * FROM leads').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].provenance_url).toBe('https://example.com/team');
    expect(JSON.parse(rows[0].field_sources).email).toContain('team');
    expect(rows[0].verified_real).toBe(1); expect(rows[0].email_verified).toBe(1);
    expect(excludeSeededLeads([{ is_demo: 1 }, { is_demo: 0 }, {}]).length).toBe(2);
  });
  it('free lead no charge; charged failure refunds once', () => {
    const d = harvestDb();
    const free = reserveHarvestQuota(d, { jobId: 'j-free', userId: 1 });
    expect(free).toMatchObject({ ok: true, freeLead: true, charged: false });
    expect((d.prepare('SELECT monthly_searches_used u FROM users WHERE id=1').get() as any).u).toBe(0);
    const paid = reserveHarvestQuota(d, { jobId: 'j-paid', userId: 1 });
    expect(paid).toMatchObject({ ok: true, charged: true });
    expect((d.prepare('SELECT monthly_searches_used u FROM users WHERE id=1').get() as any).u).toBe(1);
    const p = normalizeHarvestParams({ targetIndustry: 'x', userServices: 'y' }); if (!p.ok) throw new Error();
    createHarvestJob(d, 'j-paid', 1, p.value);
    expect(failHarvestJob(d, 'j-paid', 'boom')).toBe(true);
    expect((d.prepare('SELECT monthly_searches_used u FROM users WHERE id=1').get() as any).u).toBe(0);
    expect(refundHarvestQuota(d, 'j-paid').refunded).toBe(false); // idempotent
  });
});

describe('P4 service gates', () => {
  it('opt-out env/boot interface names missing key, never value', () => {
    expect(OPT_OUT_ENV_KEY).toBe('LEADJIN_OPT_OUT_KEY');
    expect(optOutBootReport({}).missing).toContain('LEADJIN_OPT_OUT_KEY');
    expect(optOutBootReport({ LEADJIN_OPT_OUT_KEY: KEY }).ok).toBe(true);
    expect(resolveOptOutKey({ LEADJIN_OPT_OUT_KEY: KEY })).toBe(KEY);
    expect(resolveOptOutKey({ LEADJIN_OPT_OUT_KEY: 'short' })).toBeUndefined();
  });
  it('PDPL basis tenant-bound: same contact, independent tenants', () => {
    const d = db();
    expect(recordBasis(d, basis('lead-1', 1)).ok).toBe(true);
    expect(checkSendAllowed(d, 'lead-1', 'email', 'service', { tenantId: 2 }).allowed).toBe(false);
    expect(recordBasis(d, basis('lead-1', 2)).ok).toBe(true);
    expect(checkSendAllowed(d, 'lead-1', 'email', 'service', { tenantId: 1 }).allowed).toBe(true);
    expect(withdrawConsent(d, 'lead-1', 'unsubscribe', undefined, { tenantId: 2 }).ok).toBe(true);
    expect(checkSendAllowed(d, 'lead-1', 'email', 'service', { tenantId: 1 }).allowed).toBe(true);
    expect(checkSendAllowed(d, 'lead-1', 'email', 'service', { tenantId: 2 }).allowed).toBe(false);
  });
  it('suppression stores hash+date only; unsubscribe withdraws basis and cancels queue', () => {
    const d = db();
    d.exec(`CREATE TABLE leads (lead_id TEXT PRIMARY KEY,user_id INTEGER,tenant_id INTEGER,name TEXT,email TEXT,do_not_contact INTEGER DEFAULT 0);
      INSERT INTO leads VALUES ('lead-1',1,1,'Jane','jane@example.com',0);
      CREATE TABLE email_queue (id INTEGER PRIMARY KEY,lead_id TEXT,to_email TEXT,status TEXT);
      INSERT INTO email_queue VALUES (1,'lead-1','jane@example.com','PENDING');`);
    recordBasis(d, basis('lead-1', 1));
    const out = applyUnsubscribeWithdrawal(d, { tenantId: 1, email: 'jane@example.com', leadId: 'lead-1', optOutKey: KEY });
    expect(out.ok).toBe(true);
    expect(isSuppressed(d, 'jane@example.com').suppressed).toBe(true);
    expect(checkSendAllowed(d, 'lead-1', 'email', 'service', { tenantId: 1 }).allowed).toBe(false);
    expect((d.prepare('SELECT status FROM email_queue WHERE id=1').get() as any).status).toBe('CANCELLED');
    const dump = JSON.stringify(d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all());
    for (const t of ['suppression_hashes', 'opt_outs']) {
      if (dump.includes(t)) {
        const rows = JSON.stringify(d.prepare(`SELECT * FROM ${t}`).all());
        expect(rows).not.toContain('jane@example.com');
      }
    }
    suppress(d, 'other@example.com', 'complaint', 'test');
    const plain = d.prepare("SELECT * FROM suppression_list").all() as any[];
    expect(JSON.stringify(plain)).not.toContain('other@example.com');
  });
  it('email worker atomic claim: second worker loses; recipient lock', () => {
    const d = db();
    d.exec("CREATE TABLE email_queue (id INTEGER PRIMARY KEY,lead_id TEXT,to_email TEXT,status TEXT DEFAULT 'PENDING',scheduled_at TEXT,last_attempt_at TEXT); INSERT INTO email_queue VALUES (1,'l1','jane@example.com','PENDING',NULL,NULL)");
    expect(claimEmailQueueRow(d, 1, 'worker-a')).toBe(true);
    expect(claimEmailQueueRow(d, 1, 'worker-b')).toBe(false);
    expect(assertRecipientMatchesLead('jane@example.com', 'other@example.com').ok).toBe(false);
    expect(assertRecipientMatchesLead('Jane@Example.com', 'jane@example.com').ok).toBe(true);
  });
  it('WhatsApp suppression/approval/rate gate, zero bridge calls when blocked', async () => {
    const d = db();
    d.exec("CREATE TABLE leads (lead_id TEXT PRIMARY KEY,tenant_id INTEGER,phone TEXT,do_not_contact INTEGER DEFAULT 0); INSERT INTO leads VALUES ('l1',1,'+966500000001',0)");
    expect(assertWhatsAppSendable(d, { tenantId: 1, phone: '+966500000001', approvalStatus: 'PENDING' }).ok).toBe(false);
    expect(assertWhatsAppSendable(d, { tenantId: 1, phone: '+966500000001', approvalStatus: 'APPROVED' }).ok).toBe(true);
    suppressPhone(d, 1, '+966500000001', KEY);
    const blocked = assertWhatsAppSendable(d, { tenantId: 1, phone: '+966500000001', approvalStatus: 'APPROVED', optOutKey: KEY });
    expect(blocked).toMatchObject({ ok: false, reason: 'whatsapp_suppressed' });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), { status: 200 }));
    const svc = new WhatsAppService(d, 1, { fetchImpl: fetchImpl as any, optOutKey: KEY, rateLimit: { limit: 1, windowMs: 60000 } });
    const denied = await svc.sendMessage('+966500000001', 'hi', { approvalStatus: 'APPROVED' });
    expect(denied.success).toBe(false); expect(fetchImpl).not.toHaveBeenCalled();
  });
});

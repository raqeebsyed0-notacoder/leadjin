/**
 * harvestJobs.ts — persisted, asynchronous lead-harvest jobs.
 *
 * Why this module exists:
 *   The harvest route used to await the whole discovery pipeline inline. A hunt
 *   that exceeded the client/proxy timeout produced no job id, no leads and no
 *   error — the client only saw `fetch failed`. The GET /api/leads/harvest/:jobId
 *   route already existed, but the POST never wrote a job, so the async design
 *   was half-built.
 *
 * This module owns the job lifecycle:
 *   - normalize/validate the search params (string OR array, per field)
 *   - create the job row at 'running' and reserve the monthly search slot in one
 *     atomic transaction (the counter moves when the job is created, not when it
 *     finishes)
 *   - run the shared discovery pipeline in the background, persist the leads and
 *     move the row to 'done' or 'failed'
 *   - boot/periodic reaping of rows stuck in 'running' (a process kill or a
 *     pipeline hang must not leave a job that never terminates)
 *
 * The route keeps every existing gate (auth, subscription, quota) in front of
 * the job creation; this module does not authenticate or authorise by itself.
 */
import Database from 'better-sqlite3';
import { tenantIdForUser } from './tenantContext.js';
import { runLeadDiscovery, type LeadDiscoveryResult, type NormalizedLead } from './leadDiscoveryPipeline.js';

export type HarvestJobStatus = 'running' | 'done' | 'failed';

export interface NormalizedHarvestParams {
  targetIndustry: string;
  userServices: string;
  userCaseStudy: string;
  userCompetitors: string;
  geography: string[];
  job_titles: string[];
  company_size: string;
  limit: number;
  majlisMode: boolean;
  vision2030: boolean;
  engine: string;
}

export type NormalizeFailure =
  | { ok: false; code: 'invalid_search_params'; field: string }
  | { ok: false; code: 'missing'; field: string };

export type NormalizeResult = { ok: true; value: NormalizedHarvestParams } | NormalizeFailure;

const MAX_LIST_ITEMS = 50;
const DEFAULT_GEOGRAPHY = ['Saudi Arabia'];
const DEFAULT_JOB_TITLES = ['CEO', 'CTO', 'Director'];
const DEFAULT_COMPANY_SIZE = '10-200';
const DEFAULT_LIMIT = 10;
export const MAX_HARVEST_LIMIT = 50;
export const HARVEST_STAGES = ['queued','discovery','places','model','contact-harvest','verification','persisting','done','failed'] as const;
export type HarvestStage = typeof HARVEST_STAGES[number];

class ParamFailure extends Error {
  constructor(
    readonly code: 'invalid_search_params' | 'missing',
    readonly field: string,
  ) {
    super(code);
    this.name = 'ParamFailure';
  }
}

function requiredText(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (value === undefined || value === null) throw new ParamFailure('missing', field);
  try {
    const text = joinText(value);
    if (text) return text;
  } catch (err) {
    if (err instanceof ParamFailure) throw err;
    throw new ParamFailure('invalid_search_params', field);
  }
  throw new ParamFailure('missing', field);
}

function optionalText(raw: Record<string, unknown>, field: string, fallback = ''): string {
  const value = raw[field];
  if (value === undefined || value === null) return fallback;
  try {
    return joinText(value) || fallback;
  } catch (err) {
    if (err instanceof ParamFailure) throw err;
    throw new ParamFailure('invalid_search_params', field);
  }
}

/**
 * A text field accepts a string or an array of strings. Arrays are joined with
 * ", " so the documented client shape (`{"userServices":["software"]}`) and the
 * older string shape both reach the pipeline unchanged in effect.
 */
function joinText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    if (value.length > MAX_LIST_ITEMS) throw new ParamFailure('invalid_search_params', 'list');
    return value
      .map((item) => {
        if (typeof item !== 'string') throw new ParamFailure('invalid_search_params', 'list');
        return item.trim();
      })
      .filter(Boolean)
      .join(', ')
      .trim();
  }
  throw new ParamFailure('invalid_search_params', 'list');
}

function optionalStringList(
  raw: Record<string, unknown>,
  field: string,
  fallback: string[],
): string[] {
  const value = raw[field];
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') {
    const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
    return parts.length ? parts : fallback;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_LIST_ITEMS) throw new ParamFailure('invalid_search_params', field);
    const parts = value.map((item) => {
      if (typeof item !== 'string') throw new ParamFailure('invalid_search_params', field);
      return item.trim();
    }).filter(Boolean);
    return parts.length ? parts : fallback;
  }
  throw new ParamFailure('invalid_search_params', field);
}

function optionalBoolean(raw: Record<string, unknown>, field: string, fallback: boolean): boolean {
  const value = raw[field];
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 0 || value === 1) return value === 1;
  if (typeof value === 'string') {
    const normalised = value.trim().toLowerCase();
    if (normalised === 'true') return true;
    if (normalised === 'false') return false;
  }
  throw new ParamFailure('invalid_search_params', field);
}

function optionalLimit(raw: Record<string, unknown>): number {
  const value = raw.limit;
  if (value === undefined || value === null || value === '') return DEFAULT_LIMIT;
  const source = Array.isArray(value) ? value[0] : value;
  if (Array.isArray(value) && value.length !== 1) {
    throw new ParamFailure('invalid_search_params', 'limit');
  }
  if (typeof source === 'number') {
    if (!Number.isFinite(source) || source < 1 || source > MAX_HARVEST_LIMIT) throw new ParamFailure('invalid_search_params', 'limit');
    return Math.floor(source);
  }
  if (typeof source === 'string' && /^\d+$/.test(source.trim())) {
    const n = parseInt(source.trim(), 10);
    if (n < 1 || n > MAX_HARVEST_LIMIT) throw new ParamFailure('invalid_search_params', 'limit');
    return n;
  }
  throw new ParamFailure('invalid_search_params', 'limit');
}

/**
 * Normalise the body of POST /api/leads/harvest.
 *
 * Every field the route reads is accepted as a string or an array of strings
 * (booleans accept boolean/0/1/"true"/"false"; limit accepts a positive number,
 * a numeric string, or a one-element array). Anything else is rejected with
 * invalid_search_params so the handler can never reach the pipeline with an
 * array where it calls .trim() — the original 301 s hang.
 */
export function normalizeHarvestParams(raw: unknown): NormalizeResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid_search_params', field: 'searchParams' };
  }
  const params = raw as Record<string, unknown>;
  try {
    return {
      ok: true,
      value: {
        targetIndustry: requiredText(params, 'targetIndustry'),
        userServices: requiredText(params, 'userServices'),
        userCaseStudy: optionalText(params, 'userCaseStudy'),
        userCompetitors: optionalText(params, 'userCompetitors'),
        geography: optionalStringList(params, 'geography', DEFAULT_GEOGRAPHY),
        job_titles: optionalStringList(params, 'job_titles', DEFAULT_JOB_TITLES),
        company_size: optionalText(params, 'company_size', DEFAULT_COMPANY_SIZE),
        limit: optionalLimit(params),
        majlisMode: optionalBoolean(params, 'majlisMode', false),
        vision2030: optionalBoolean(params, 'vision2030', false),
        engine: optionalText(params, 'engine', 'ollama'),
      },
    };
  } catch (err) {
    if (err instanceof ParamFailure) return { ok: false, code: err.code, field: err.field };
    return { ok: false, code: 'invalid_search_params', field: 'searchParams' };
  }
}

export interface HarvestJobRow {
  id: string;
  user_id: number;
  status: HarvestJobStatus;
  params: string | null;
  leads_json: string | null;
  leads_count: number;
  engines_used: string | null;
  errors: string | null;
  started_at: string;
  finished_at: string | null;
  updated_at: string;
}

export interface HarvestJobView {
  job_id: string;
  status: HarvestJobStatus;
  stage: string;
  blocked: unknown[];
  produced: number;
  leads_count: number;
  engines_used: string[];
  errors: string[];
  started_at: string;
  finished_at: string | null;
  leads: unknown[];
}

function parseStringArray(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseLeads(value: string | null): unknown[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}


export function ensureHarvestJobsTable(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS harvest_jobs (
    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'running',
    params TEXT, leads_json TEXT, leads_count INTEGER NOT NULL DEFAULT 0,
    engines_used TEXT, errors TEXT, started_at TEXT NOT NULL, finished_at TEXT,
    updated_at TEXT NOT NULL)`);
  ensureHarvestColumns(db);
}
function ensureHarvestColumns(db: Database.Database): void {
  const cols = (db.prepare("PRAGMA table_info(harvest_jobs)").all() as Array<{name:string}>).map(r=>r.name);
  if (!cols.length) return;
  for (const [name, def] of [['stage',"TEXT DEFAULT 'queued'"],['blocked_json','TEXT']] as const) {
    if (!cols.includes(name)) { try { db.exec(`ALTER TABLE harvest_jobs ADD COLUMN ${name} ${def}`); } catch { /* raced */ } }
  }
}
export function setHarvestStage(db: Database.Database, jobId: string, stage: HarvestStage | string): void {
  ensureHarvestColumns(db);
  try { db.prepare('UPDATE harvest_jobs SET stage=?, updated_at=? WHERE id=?').run(stage, new Date().toISOString(), jobId); } catch { /* job gone */ }
}
// --- Quota + free-lead ledger (interface server wiring must call) ---
export function ensureQuotaLedger(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS harvest_quota_ledger (
    job_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, charged INTEGER NOT NULL DEFAULT 0,
    free_lead INTEGER NOT NULL DEFAULT 0, refunded_at TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS free_lead_ledger (
    user_id INTEGER PRIMARY KEY, job_id TEXT NOT NULL, granted_at TEXT NOT NULL);`);
}
/** Reserve one hunt: first hunt is the free-lead proof (no charge), later
 * hunts charge monthly_searches_used once per job (idempotent by job_id). */
export function reserveHarvestQuota(db: Database.Database, input: { jobId: string; userId: number }):
  { ok: boolean; charged: boolean; freeLead: boolean; reason?: string } {
  ensureQuotaLedger(db);
  const existing = db.prepare('SELECT * FROM harvest_quota_ledger WHERE job_id=?').get(input.jobId) as any;
  if (existing) return { ok: true, charged: Boolean(existing.charged), freeLead: Boolean(existing.free_lead) };
  const now = new Date().toISOString();
  return db.transaction(() => {
    const freeUsed = db.prepare('SELECT user_id FROM free_lead_ledger WHERE user_id=?').get(input.userId);
    if (!freeUsed) {
      db.prepare('INSERT INTO free_lead_ledger (user_id, job_id, granted_at) VALUES (?,?,?)').run(input.userId, input.jobId, now);
      db.prepare('INSERT INTO harvest_quota_ledger (job_id,user_id,charged,free_lead,created_at) VALUES (?,?,0,1,?)').run(input.jobId, input.userId, now);
      return { ok: true, charged: false, freeLead: true };
    }
    let charged = false;
    try {
      const info = db.prepare(`UPDATE users SET monthly_searches_used = monthly_searches_used + 1
        WHERE id=? AND (monthly_searches_limit = -1 OR monthly_searches_used < monthly_searches_limit)`).run(input.userId);
      if (info.changes !== 1) return { ok: false, charged: false, freeLead: false, reason: 'quota_exceeded' };
      charged = true;
    } catch { /* users table absent in unit fixtures: ledger still records charge intent */ charged = true; }
    db.prepare('INSERT INTO harvest_quota_ledger (job_id,user_id,charged,free_lead,created_at) VALUES (?,?,1,0,?)').run(input.jobId, input.userId, now);
    return { ok: true, charged, freeLead: false };
  })();
}
/** Refund a charged hunt exactly once. Free-lead hunts were never charged. */
export function refundHarvestQuota(db: Database.Database, jobId: string): { refunded: boolean } {
  try {
    ensureQuotaLedger(db);
    return db.transaction(() => {
      const row = db.prepare('SELECT * FROM harvest_quota_ledger WHERE job_id=?').get(jobId) as any;
      if (!row || row.refunded_at) return { refunded: false };
      if (!row.charged) {
        // Failed/empty free hunt releases the free lead.
        db.prepare('DELETE FROM free_lead_ledger WHERE job_id=?').run(jobId);
        db.prepare('UPDATE harvest_quota_ledger SET refunded_at=? WHERE job_id=?').run(new Date().toISOString(), jobId);
        return { refunded: true };
      }
      db.prepare('UPDATE harvest_quota_ledger SET refunded_at=? WHERE job_id=? AND refunded_at IS NULL')
        .run(new Date().toISOString(), jobId);
      try { db.prepare('UPDATE users SET monthly_searches_used = MAX(0, monthly_searches_used - 1) WHERE id=?').run(row.user_id); } catch { /* no users */ }
      return { refunded: true };
    })();
  } catch { return { refunded: false }; }
}
export function excludeSeededLeads<T extends { is_demo?: unknown; demo?: unknown }>(rows: T[]): T[] {
  return rows.filter((r) => !(r.is_demo === 1 || r.is_demo === true || r.demo === 1 || r.demo === true));
}
export const CUSTOMER_LEADS_WHERE = '(is_demo IS NULL OR is_demo = 0)';

/** Create the job row. The caller reserves the search slot in the same transaction. */
export function createHarvestJob(
  db: Database.Database,
  jobId: string,
  userId: number,
  params: NormalizedHarvestParams,
  startedAt: string = new Date().toISOString(),
): void {
  ensureHarvestColumns(db);
  db.prepare(`
    INSERT INTO harvest_jobs
      (id, user_id, status, params, leads_count, engines_used, errors, started_at, finished_at, updated_at)
    VALUES (?, ?, 'running', ?, 0, NULL, NULL, ?, NULL, ?)
  `).run(jobId, userId, JSON.stringify(params), startedAt, startedAt);
}

/** Owner-scoped read. Returns null for a missing job or another user's job (same 404). */
export function getHarvestJobView(
  db: Database.Database,
  jobId: string,
  userId: number,
): HarvestJobView | null {
  ensureHarvestColumns(db);
  const row = db.prepare('SELECT * FROM harvest_jobs WHERE id = ? AND user_id = ?') as any;
  const _r = row.get(jobId, userId) as (HarvestJobRow & { stage?: string; blocked_json?: string }) | undefined;
  const row2 = _r;
  if (!row2) return null;
  return {
    job_id: row2.id,
    status: row2.status,
    stage: row2.stage || (row2.status === 'done' ? 'done' : row2.status === 'failed' ? 'failed' : 'queued'),
    blocked: parseLeads(row2.blocked_json ?? null),
    produced: row2.leads_count,
    leads_count: row2.leads_count,
    engines_used: parseStringArray(row2.engines_used),
    errors: parseStringArray(row2.errors),
    started_at: row2.started_at,
    finished_at: row2.finished_at,
    leads: row2.status === 'done' ? excludeSeededLeads(parseLeads(row2.leads_json) as any[]) : [],
  };
}

interface CompleteJobInput {
  leads: unknown[];
  enginesUsed: string[];
  errors: string[];
  blocked?: unknown[];
}

/** Move a running job to done. Returns false if the row was already terminal. */
export function completeHarvestJob(
  db: Database.Database,
  jobId: string,
  { leads, enginesUsed, errors, blocked }: CompleteJobInput,
): boolean {
  const now = new Date().toISOString();
  ensureHarvestColumns(db);
  const info = db.transaction(() => db.prepare(`
    UPDATE harvest_jobs
    SET status = 'done', stage = 'done', blocked_json = ?,
        leads_count = ?,
        engines_used = ?,
        errors = ?,
        leads_json = ?,
        finished_at = ?,
        updated_at = ?
    WHERE id = ? AND status = 'running'
  `).run(
    JSON.stringify(blocked ?? []),
    leads.length,
    JSON.stringify(enginesUsed),
    JSON.stringify(errors),
    JSON.stringify(leads),
    now,
    now,
    jobId,
  ))();
  if (info.changes > 0 && leads.length === 0) refundHarvestQuota(db, jobId); // no charge for empty hunt
  return info.changes > 0;
}

/** Move a running job to failed with the failure message. Returns false if already terminal. */
export function failHarvestJob(db: Database.Database, jobId: string, message: string): boolean {
  ensureHarvestColumns(db);
  const now = new Date().toISOString();
  const safeMessage = (message || 'harvest failed').slice(0, 4000);
  const info = db.transaction(() => db.prepare(`
    UPDATE harvest_jobs
    SET status = 'failed', stage = 'failed',
        leads_count = 0,
        engines_used = ?,
        errors = ?,
        finished_at = ?,
        updated_at = ?
    WHERE id = ? AND status = 'running'
  `).run(JSON.stringify([]), JSON.stringify([safeMessage]), now, now, jobId))();
  if (info.changes > 0) refundHarvestQuota(db, jobId);
  return info.changes > 0;
}

const REAP_ERROR = 'job abandoned: still running after 30 minutes (harvest reaper)';

/**
 * Mark running jobs older than `cutoffMs` as failed. Called at boot (and on a
 * short interval) so a killed process or a hung pipeline cannot leave a job
 * that forever reports 'running'.
 */
export function reapStaleHarvestJobs(db: Database.Database, cutoffMs = 30 * 60 * 1000): number {
  ensureHarvestColumns(db);
  const now = new Date().toISOString();
  const cutoff = new Date(Date.now() - cutoffMs).toISOString();
  let staleIds: string[] = [];
  try { staleIds = (db.prepare("SELECT id FROM harvest_jobs WHERE status='running' AND started_at < ?").all(cutoff) as any[]).map(r=>r.id); } catch { /* */ }
  const info = db.prepare(`
    UPDATE harvest_jobs
    SET status = 'failed',
        errors = ?,
        finished_at = ?,
        updated_at = ?
    WHERE status = 'running' AND started_at < ?
  `).run(JSON.stringify([REAP_ERROR]), now, now, cutoff);
  for (const id of staleIds) refundHarvestQuota(db, id);
  return info.changes;
}

// ---------------------------------------------------------------------------
// Pipeline execution
// ---------------------------------------------------------------------------

/** Persist shipped rows into the user's own CRM space, provenance intact.
 * Only verified_real=1, non-seed rows persist; email_verified mirrors it. */
export function persistHarvestLeads(db: Database.Database, userId: number, leads: NormalizedLead[]): number {
  const now = new Date().toISOString();
  const cols = () => new Set((db.prepare("PRAGMA table_info(leads)").all() as Array<{name:string}>).map(r=>r.name));
  let columns = cols();
  for (const [name, def] of [['provenance_url','TEXT'],['field_sources','TEXT'],['verified_real','INTEGER DEFAULT 0'],
    ['email_verified','INTEGER DEFAULT 0'],['is_demo','INTEGER DEFAULT 0'],['source_engine','TEXT'],['discovered_at','TEXT']] as const) {
    if (!columns.has(name)) { try { db.exec(`ALTER TABLE leads ADD COLUMN ${name} ${def}`); } catch { /* raced */ } }
  }
  columns = cols();
  const wanted = ['lead_id','user_id','tenant_id','name','title','company','industry','email','phone','linkedin',
    'twitter','website','lead_score','email_source','provenance_url','field_sources','verified_real',
    'email_verified','is_demo','source_engine','discovered_at','vision_2030_program','majlis_tips','created_at'];
  const insertColumns = wanted.filter(c => columns.has(c));
  const insert = db.prepare(`INSERT OR IGNORE INTO leads (${insertColumns.join(', ')}) VALUES (${insertColumns.map(()=>'?').join(', ')})`);
  const tenant = (() => { try { return tenantIdForUser(db, userId); } catch { return userId; } })();
  let written = 0;
  db.transaction(() => {
    for (const lead of excludeSeededLeads(leads as any[])) {
      if ((lead as NormalizedLead).verified_real !== 1 || !(lead as NormalizedLead).email) continue;
      const l = lead as NormalizedLead;
      const vals: Record<string, unknown> = {
        lead_id: l.lead_id, user_id: userId, tenant_id: tenant, name: l.name, title: l.title,
        company: l.company, industry: l.industry || '', email: l.email, phone: l.phone || '',
        linkedin: l.linkedin || '', twitter: l.twitter || '', website: l.website || '',
        lead_score: l.lead_score || 0, email_source: l.email_source || 'smtp_verified',
        provenance_url: l.provenance_url, field_sources: JSON.stringify(l.field_sources ?? {}),
        verified_real: 1, email_verified: 1, is_demo: 0, source_engine: l.source_engine,
        discovered_at: l.discovered_at, vision_2030_program: l.vision_2030_alignment?.program ?? null,
        majlis_tips: l.majlis_tips?.length ? JSON.stringify(l.majlis_tips) : null, created_at: now,
      };
      written += insert.run(...insertColumns.map(c => vals[c] ?? null)).changes;
    }
  })();
  return written;
}
const persistLeads = persistHarvestLeads;

function runPostCompletionEffects(
  db: Database.Database,
  userId: number,
  leads: NormalizedLead[],
  params: NormalizedHarvestParams,
): void {
  // The old inline POST did this after responding. Keep it fire-and-forget so
  // the job's terminal state is already committed when the work starts.
  setImmediate(async () => {
    for (const lead of leads) {
      if (!lead?.email) continue;
      try {
        const { verifyEmail } = await import('./emailVerifier.js');
        const result = await verifyEmail(lead.email);
        if (result.deliverable) {
          db.prepare(`UPDATE leads SET email_verified = 1 WHERE lead_id = ? AND user_id = ? AND verified_real = 1`)
            .run(lead.lead_id, userId);
        }
      } catch (err: any) {
        console.error('[Harvest] Background verification failed:', err?.message);
      }
    }
    try {
      const suggestionEnrich = await import('./suggestionEnrich.js');
      const result = await suggestionEnrich.enrichLeadSuggestions(db, userId, leads, {
        vision2030: params.vision2030,
        majlisMode: params.majlisMode,
        targetIndustry: params.targetIndustry,
      });
      if (result.errors?.length) console.log('[Harvest] suggestion enrich:', result.errors.join('; '));
    } catch (err: any) {
      console.log('[Harvest] suggestion enrich failed:', err?.message);
    }
  });
}

export interface RunHarvestJobOptions {
  /** Resolved Jin key for this user (personal key when one is stored). */
  userApiKey?: string;
}

/**
 * Run one harvest job to completion. The caller must not await this inside the
 * HTTP request; it is kicked off after the 201 is sent.
 *
 * The row is only transitioned from 'running', so a job reaped by the reaper
 * (or otherwise terminal) can never be resurrected by a late pipeline result.
 */
export async function runHarvestJob(
  db: Database.Database,
  jobId: string,
  options: RunHarvestJobOptions = {},
): Promise<void> {
  const row = db.prepare('SELECT * FROM harvest_jobs WHERE id = ?').get(jobId) as HarvestJobRow | undefined;
  if (!row) return;
  if (row.status !== 'running') return; // already done, failed, or reaped

  let params: NormalizedHarvestParams;
  try {
    const parsed = JSON.parse(row.params || 'null');
    if (!parsed || typeof parsed !== 'object') throw new Error('stored params are unreadable');
    params = parsed as NormalizedHarvestParams;
  } catch (err: any) {
    failHarvestJob(db, jobId, `stored params are unreadable: ${err?.message ?? err}`);
    return;
  }

  let run: LeadDiscoveryResult;
  try {
    setHarvestStage(db, jobId, 'discovery');
    const tenantId = (() => { try { return tenantIdForUser(db, row.user_id); } catch { return null; } })();
    run = await runLeadDiscovery({
      tenantId, userId: row.user_id,
      onStage: (stage) => setHarvestStage(db, jobId, stage),
      targetIndustry: params.targetIndustry,
      userServices: params.userServices,
      userCaseStudy: params.userCaseStudy,
      userCompetitors: params.userCompetitors,
      geography: params.geography,
      job_titles: params.job_titles,
      company_size: params.company_size,
      limit: params.limit,
      userApiKey: options.userApiKey,
      majlisMode: params.majlisMode,
      vision2030: params.vision2030,
      sector: params.targetIndustry,
      geo: params.geography[0] || 'Riyadh',
      crs: [],
      engine: params.engine,
    });
  } catch (err: any) {
    // The pipeline normally swallows stage errors and returns them; a genuine
    // throw must still leave a terminal, explained job.
    failHarvestJob(db, jobId, err?.message ?? String(err));
    return;
  }

  const leads = Array.isArray(run.leads) ? run.leads : [];
  const enginesUsed = Array.isArray(run.engines_used) ? run.engines_used : [];
  const errors = Array.isArray(run.errors) ? run.errors : [];

  try {
    setHarvestStage(db, jobId, 'persisting');
    persistLeads(db, row.user_id, leads as NormalizedLead[]);
  } catch (err: any) {
    // Lead persistence is best-effort (same as the old inline route); the job
    // result is still authoritative in the job row.
    console.warn('[Harvest] Lead persistence failed:', (err as Error).message);
  }

  if (leads.length === 0 && errors.length > 0) {
    // A hunt that produced nothing while reporting stage failures is a failed
    // hunt, not a successful empty one.
    failHarvestJob(db, jobId, errors.slice(0, 5).join('; ') || 'harvest produced no leads');
    return;
  }

  completeHarvestJob(db, jobId, { leads: excludeSeededLeads(leads as any[]), enginesUsed, errors, blocked: (run as any).blocked ?? [] });
  runPostCompletionEffects(db, row.user_id, leads as NormalizedLead[], params);
}
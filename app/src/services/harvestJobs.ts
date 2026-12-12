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
    if (!Number.isFinite(source) || source < 1) throw new ParamFailure('invalid_search_params', 'limit');
    return Math.floor(source);
  }
  if (typeof source === 'string' && /^\d+$/.test(source.trim())) {
    return Math.max(1, parseInt(source.trim(), 10));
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

/** Create the job row. The caller reserves the search slot in the same transaction. */
export function createHarvestJob(
  db: Database.Database,
  jobId: string,
  userId: number,
  params: NormalizedHarvestParams,
  startedAt: string = new Date().toISOString(),
): void {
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
  const row = db.prepare('SELECT * FROM harvest_jobs WHERE id = ? AND user_id = ?')
    .get(jobId, userId) as HarvestJobRow | undefined;
  if (!row) return null;
  return {
    job_id: row.id,
    status: row.status,
    produced: row.leads_count,
    leads_count: row.leads_count,
    engines_used: parseStringArray(row.engines_used),
    errors: parseStringArray(row.errors),
    started_at: row.started_at,
    finished_at: row.finished_at,
    leads: row.status === 'done' ? parseLeads(row.leads_json) : [],
  };
}

interface CompleteJobInput {
  leads: unknown[];
  enginesUsed: string[];
  errors: string[];
}

/** Move a running job to done. Returns false if the row was already terminal. */
export function completeHarvestJob(
  db: Database.Database,
  jobId: string,
  { leads, enginesUsed, errors }: CompleteJobInput,
): boolean {
  const now = new Date().toISOString();
  const info = db.transaction(() => db.prepare(`
    UPDATE harvest_jobs
    SET status = 'done',
        leads_count = ?,
        engines_used = ?,
        errors = ?,
        leads_json = ?,
        finished_at = ?,
        updated_at = ?
    WHERE id = ? AND status = 'running'
  `).run(
    leads.length,
    JSON.stringify(enginesUsed),
    JSON.stringify(errors),
    JSON.stringify(leads),
    now,
    now,
    jobId,
  ))();
  return info.changes > 0;
}

/** Move a running job to failed with the failure message. Returns false if already terminal. */
export function failHarvestJob(db: Database.Database, jobId: string, message: string): boolean {
  const now = new Date().toISOString();
  const safeMessage = (message || 'harvest failed').slice(0, 4000);
  const info = db.transaction(() => db.prepare(`
    UPDATE harvest_jobs
    SET status = 'failed',
        leads_count = 0,
        engines_used = ?,
        errors = ?,
        finished_at = ?,
        updated_at = ?
    WHERE id = ? AND status = 'running'
  `).run(JSON.stringify([]), JSON.stringify([safeMessage]), now, now, jobId))();
  return info.changes > 0;
}

const REAP_ERROR = 'job abandoned: still running after 30 minutes (harvest reaper)';

/**
 * Mark running jobs older than `cutoffMs` as failed. Called at boot (and on a
 * short interval) so a killed process or a hung pipeline cannot leave a job
 * that forever reports 'running'.
 */
export function reapStaleHarvestJobs(db: Database.Database, cutoffMs = 30 * 60 * 1000): number {
  const now = new Date().toISOString();
  const cutoff = new Date(Date.now() - cutoffMs).toISOString();
  const info = db.prepare(`
    UPDATE harvest_jobs
    SET status = 'failed',
        errors = ?,
        finished_at = ?,
        updated_at = ?
    WHERE status = 'running' AND started_at < ?
  `).run(JSON.stringify([REAP_ERROR]), now, now, cutoff);
  return info.changes;
}

// ---------------------------------------------------------------------------
// Pipeline execution
// ---------------------------------------------------------------------------

function persistLeads(db: Database.Database, userId: number, leads: NormalizedLead[]): void {
  const now = new Date().toISOString();
  const columns = new Set(
    (db.prepare("PRAGMA table_info(leads)").all() as Array<{ name: string }>).map((row) => row.name),
  );
  const insertColumns = [
    'lead_id', 'user_id', 'tenant_id', 'name', 'title', 'company', 'industry', 'email', 'phone',
    'linkedin', 'twitter', 'website', 'lead_score', 'email_source',
  ];
  if (columns.has('vision_2030_program')) insertColumns.push('vision_2030_program');
  if (columns.has('majlis_tips')) insertColumns.push('majlis_tips');
  insertColumns.push('created_at');

  const placeholders = insertColumns.map(() => '?').join(', ');
  const insert = db.prepare(`
    INSERT OR IGNORE INTO leads (${insertColumns.join(', ')})
    VALUES (${placeholders})
  `);

  const valuesFor = (lead: NormalizedLead): unknown[] => insertColumns.map((column) => {
    switch (column) {
      case 'lead_id': return lead.lead_id;
      case 'user_id': return userId;
      case 'tenant_id': return tenantIdForUser(db, userId);
      case 'name': return lead.name;
      case 'title': return lead.title;
      case 'company': return lead.company;
      case 'industry': return lead.industry || '';
      case 'email': return lead.email || '';
      case 'phone': return lead.phone || '';
      case 'linkedin': return lead.linkedin || '';
      case 'twitter': return lead.twitter || '';
      case 'website': return lead.website || '';
      case 'lead_score': return lead.lead_score || 0;
      case 'email_source': return lead.email_source || (lead.email ? 'precrawl' : '');
      case 'vision_2030_program': return lead.vision_2030_alignment?.program ?? null;
      case 'majlis_tips':
        return Array.isArray(lead.majlis_tips) && lead.majlis_tips.length
          ? JSON.stringify(lead.majlis_tips)
          : null;
      case 'created_at': return now;
      default: return null;
    }
  });

  db.transaction(() => {
    for (const lead of leads) insert.run(...valuesFor(lead));
  })();
}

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
        db.prepare(`UPDATE leads SET email_verified = ?, email_source = ? WHERE lead_id = ? AND user_id = ?`)
          .run(result.deliverable ? 1 : 0, result.deliverable ? 'smtp_verified' : 'unverified', lead.lead_id, userId);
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
  /** Resolved Gemini key for this user (personal key when one is stored). */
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
    run = await runLeadDiscovery({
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

  completeHarvestJob(db, jobId, { leads, enginesUsed, errors });
  runPostCompletionEffects(db, row.user_id, leads as NormalizedLead[], params);
}
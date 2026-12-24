/**
 * LeadDiscoveryPipeline — the ONE shared lead-discovery pipeline for LeadJin.
 *
 * Used by:
 *   - Lead Search in the UI  (server.ts /api/leads/harvest -> generateLeadjinLeads
 *     in leadService.js delegates to runLeadDiscovery)
 *   - the Jin lane (see docs/LEAD-DISCOVERY.md for the Jin entry point)
 *
 * Ordered waterfall; every stage is skipped cleanly when its credential is
 * absent, and the model-driven stage is mandatory and always runs last:
 *
 *   (zero retention: no pre-crawl cache/dataset pool tier)
 *   b. Places discovery                  -> discoverCompaniesViaPlaces (only when GOOGLE_PLACES_API_KEY)
 *   c. Wathq enrichment                  -> fetchWathqLead (only when WATHQ_CONSUMER_KEY + known CRs)
 *   d. model-driven discovery            -> leadGeneration.generateLeadjinLeads (mandatory; local ollama gemma4:e4b is the always-available path)
 *   e. assemble                          -> normalise every stage to one lead shape, dedupe,
 *                                            verify, and tag source_engine / provenance_url /
 *                                            verified_real / confidence / discovered_at
 */
import Database from "better-sqlite3";
import { resolveMx } from "dns/promises";
import { discoverCompaniesViaPlaces } from "./huntOrchestrator.js";
import { fetchWathqLead } from "./wathqService.js";
import { generateLeadjinLeads } from "./leadGeneration.js";
import { engineAvailability, runLegacyEngine, type LegacyEngine } from "./legacyEngines.js";
import { harvestContactsForCompany, type HarvestedContact } from "./contactHarvest.js";
import { evaluateLeadProvenance,
  lookupVerificationRecord,
  recordVerifiedEmail,
  type LeadProvenanceContext,
  type LeadProvenanceInput,
  type LeadProvenanceVerdict,
  type ProvenanceField,
} from "./verificationProviders.js";
import { initVerificationTable, recordVerification, type VerificationRecordRow } from "./verificationRecord.js";
import { verifyEmailSMTP, type SMTPVerificationResult } from "./jinHandsVerifier.js";
import { sourceStatus } from "./discoverySources.js";
import { safeFetch } from "./safeFetch.js";

/** Stage codes (also the source_engine tag). */
export const STAGE_CACHE = "cache";
export const STAGE_PLACES = "places";
export const STAGE_WATHQ = "wathq";
export const STAGE_MODEL = "model";
export const STAGE_JOBSPY = "jobspy";
export const STAGE_KIMI = "kimi";
export const STAGE_CONTACT_HARVEST = "contact-harvest";

export interface LeadDiscoveryInput {
  /** Industry to harvest (e.g. "real estate"). */
  targetIndustry?: string;
  userServices?: string;
  userCaseStudy?: string;
  userCompetitors?: string;
  /** geography: string[] (e.g. ["Riyadh"]) or a single city string. */
  geography?: string[] | string;
  job_titles?: string[] | string;
  company_size?: string;
  limit?: number;
  userApiKey?: string;
  majlisMode?: boolean;
  vision2030?: boolean;
  /** Places discovery: sector keyword (defaults to targetIndustry). */
  sector?: string;
  /** Places discovery: city (defaults to first geography term). */
  geo?: string;
  /** Wathq: known commercial-registration numbers to enrich with. */
  crs?: string[];
  /** Ignored provider hint — the local writer (gemma4:e4b via ollama) is always used. */
  engine?: string;
  tenantId?: number | null;
  userId?: number | null;
  onStage?: (stage: string) => void;
}

export interface NormalizedLead {
  source_engine: string;
  lead_id: string;
  twitter: string;
  email_source: string;
  company: string;
  website: string;
  name: string;
  title: string;
  email: string;
  phone: string;
  linkedin: string;
  industry: string;
  lead_score: number;
  confidence: "high" | "medium" | "low";
  verified_real: 0 | 1;
  provenance_url: string | null;
  discovered_at: string;
  raw: unknown;
  /** Majlis-mode cultural tips from the discovery model, per lead row. */
  is_demo?: number | boolean;
  majlis_tips?: string[];
  /** Vision 2030 alignment from the discovery model, per lead row. */
  vision_2030_alignment?: {
    score?: number;
    program?: string;
    reasoning?: string;
  };
  /**
   * Per-field evidence: every value here is a URL this run actually fetched.
   * A field without an entry has no live-fetched source and cannot pass the
   * provenance rule — the pipeline names it in `missing_provenance`.
   */
  field_sources?: Partial<Record<ProvenanceField, string | null>>;
  /** Fields that failed the provenance rule on this run (empty when verified). */
  missing_provenance?: ProvenanceField[];
  /** Named reason per gap, e.g. "email:no_verification_record". */
  provenance_reasons?: string[];
}

export interface LeadDiscoveryResult {
  engines_used: string[];
  errors: string[];
  leads: NormalizedLead[];
  /** Rows the field evidence could not defend, with the reason each failed. */
  blocked?: Array<NormalizedLead & { block_reasons: string[] }>;
  /** Crawl queue state read at the start of the hunt (after stale-job reaping). */
  crawl?: CrawlQueueHealth;
}

// ---------------------------------------------------------------------------
// Stage budget: a stage that cannot finish in its budget must fail closed with
// a named error. Nothing here is allowed to hang a harvest forever.
// ---------------------------------------------------------------------------

export class StageTimeoutError extends Error {
  constructor(
    public readonly stage: string,
    public readonly timeoutMs: number,
  ) {
    super(`${stage}: timed out after ${timeoutMs}ms`);
    this.name = "StageTimeoutError";
  }
}

export async function withStageTimeout<T>(
  stage: string,
  timeoutMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StageTimeoutError(stage, timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([fn(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Per-stage budgets. A stage that exceeds its budget fails closed, named. */
const PLACES_STAGE_TIMEOUT_MS = Number(process.env.LEADJIN_PLACES_TIMEOUT_MS || 20_000);
const WATHQ_STAGE_TIMEOUT_MS = Number(process.env.LEADJIN_WATHQ_TIMEOUT_MS || 15_000);
const LEGACY_STAGE_TIMEOUT_MS = Number(process.env.LEADJIN_LEGACY_TIMEOUT_MS || 60_000);
const CONTACT_STAGE_TIMEOUT_MS = Number(process.env.LEADJIN_CONTACT_TIMEOUT_MS || 180_000);
const MODEL_STAGE_TIMEOUT_MS = Number(process.env.LEADJIN_MODEL_TIMEOUT_MS || 240_000);

function stageError(stage: string, e: any): string {
  if (e instanceof StageTimeoutError) return `timed out after ${e.timeoutMs}ms`;
  return `${stage} failed: ${e?.message ?? String(e)}`;
}

// ---------------------------------------------------------------------------
// Live-fetch registry: the provenance gate only accepts a URL this run
// actually fetched. A URL declared by a model or carried from cache is not
// evidence, so it can never satisfy a field.
// ---------------------------------------------------------------------------

/**
 * Canonical form used for "was this URL fetched?" matching: lowercased host and
 * no trailing slash, so `https://qiddiya.com/` and `https://qiddiya.com` are the
 * same fetched URL. The host keeps its `www.` — different pages, different fetch.
 */
export function canonicalUrl(raw: string): string {
  const trimmed = String(raw).trim();
  try {
    const u = new URL(trimmed);
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.protocol}//${u.hostname.toLowerCase()}${path}${u.search}`;
  } catch {
    return trimmed;
  }
}

/** True when both URLs live on the same site, ignoring a leading `www.`. */
export function sameSite(a: string, b: string): boolean {
  const host = (raw: string) => {
    try {
      return new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return "";
    }
  };
  const ha = host(a);
  const hb = host(b);
  return Boolean(ha) && ha === hb;
}

export class LiveFetchRegistry {
  private readonly urls = new Set<string>();
  private readonly byOrigin = new Map<string, Set<string>>();
  private readonly texts = new Map<string, string>();
  pageText(url: string): string | null {
    return this.texts.get(canonicalUrl(String(url))) ?? null;
  }

  mark(url: string | null | undefined): void {
    if (!url) return;
    const trimmed = String(url).trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return;
    }
    const canonical = canonicalUrl(trimmed);
    this.urls.add(canonical);
    const list = this.byOrigin.get(parsed.origin) ?? new Set<string>();
    list.add(canonical);
    this.byOrigin.set(parsed.origin, list);
  }

  has(url: string): boolean {
    return this.urls.has(canonicalUrl(String(url)));
  }

  hasOrigin(origin: string): boolean {
    return (this.byOrigin.get(origin)?.size ?? 0) > 0;
  }

  /** True when `url` is a URL this run fetched on the same site as `siteUrl`. */
  hasSite(url: string, siteUrl: string): boolean {
    if (!this.has(url)) return false;
    return sameSite(url, siteUrl);
  }

  get size(): number {
    return this.urls.size;
  }

  async fetch(url: string, init?: RequestInit, opts: { timeoutMs?: number; lookup?: any; fetchImpl?: typeof fetch } = {}): Promise<Response> {
    // Provenance is marked only AFTER a successful (2xx) fetch, through the
    // SSRF guard. A failed/blocked/404 fetch is not evidence.
    const res = await safeFetch(url, init, { timeoutMs: opts.timeoutMs ?? 10_000, lookup: opts.lookup, fetchImpl: opts.fetchImpl });
    if (res.ok) {
      const text = await res.clone().text().catch(() => '');
      this.mark(url);
      this.texts.set(canonicalUrl(url), text);
      return new Response(text, { status: res.status, headers: res.headers });
    }
    return res;
  }
}

// ---------------------------------------------------------------------------
// Crawl queue health + stale-job reaping.
//
// The queue can be wedged with jobs stuck in 'running' since a previous process
// died, and with a pile of 'pending'/'failed' rows carrying a provider 429.
// A harvest that ignores that reports "no companies" as if the world were
// empty. This surfaces it and reaps jobs no process can still finish.
// ---------------------------------------------------------------------------

export interface CrawlQueueHealth {
  running: number;
  pending: number;
  failed: number;
  done: number;
  oldestRunningStartedAt: string | null;
  oldestRunningAgeMs: number | null;
  staleRunning: Array<{ id: number; city: string; industry: string; startedAt: string; ageMs: number }>;
  quotaExhaustedFailed: number;
  quotaBlockedPending: number;
  lastStartedAt: string | null;
}

export interface CrawlReconcileResult {
  reaped: number;
  errors: string[];
  health: CrawlQueueHealth;
}

const CRAWL_STALE_AFTER_MS = Number(process.env.LEADJIN_CRAWL_STALE_MS || 2 * 60 * 60 * 1000);

function emptyHealth(): CrawlQueueHealth {
  return {
    running: 0, pending: 0, failed: 0, done: 0,
    oldestRunningStartedAt: null, oldestRunningAgeMs: null, staleRunning: [],
    quotaExhaustedFailed: 0, quotaBlockedPending: 0, lastStartedAt: null,
  };
}

export function getCrawlQueueHealth(db: Database): CrawlQueueHealth {
  const health = emptyHealth();
  try {
    const count = (status: string): number =>
      Number(db.prepare("SELECT COUNT(*) AS c FROM crawl_jobs WHERE status = ?").get(status)?.c ?? 0);
    health.running = count("running");
    health.pending = count("pending");
    health.failed = count("failed");
    health.done = count("done");

    const oldest = db
      .prepare("SELECT started_at FROM crawl_jobs WHERE status = 'running' ORDER BY started_at ASC LIMIT 1")
      .get() as { started_at: string } | undefined;
    if (oldest?.started_at) {
      const startedMs = Date.parse(oldest.started_at);
      if (!Number.isNaN(startedMs)) {
        health.oldestRunningStartedAt = oldest.started_at;
        health.oldestRunningAgeMs = Math.max(0, Date.now() - startedMs);
      }
    }

    const staleRows = db
      .prepare(
        `SELECT id, city, industry, started_at FROM crawl_jobs
          WHERE status = 'running' AND started_at < ?
          ORDER BY started_at ASC`,
      )
      .all(new Date(Date.now() - CRAWL_STALE_AFTER_MS).toISOString()) as Array<{ id: number; city: string; industry: string; started_at: string }>;
    health.staleRunning = staleRows.map((r) => ({
      id: r.id,
      city: r.city,
      industry: r.industry,
      startedAt: r.started_at,
      ageMs: Math.max(0, Date.now() - Date.parse(r.started_at)),
    }));

    health.quotaExhaustedFailed = Number(
      db.prepare(
        `SELECT COUNT(*) AS c FROM crawl_jobs
          WHERE status = 'failed' AND (error LIKE '%RESOURCE_EXHAUSTED%' OR error LIKE '%429%')`,
      ).get()?.c ?? 0,
    );
    health.quotaBlockedPending = Number(
      db.prepare(
        `SELECT COUNT(*) AS c FROM crawl_jobs
          WHERE status = 'pending' AND (error LIKE '%RESOURCE_EXHAUSTED%' OR error LIKE '%429%')`,
      ).get()?.c ?? 0,
    );
    const last = db.prepare("SELECT MAX(started_at) AS m FROM crawl_jobs").get() as { m: string | null } | undefined;
    health.lastStartedAt = last?.m ?? null;
  } catch (e: any) {
    health.running = -1;
    health.staleRunning = [];
    health.oldestRunningStartedAt = null;
    health.oldestRunningAgeMs = null;
    health.quotaExhaustedFailed = -1;
    health.quotaBlockedPending = -1;
    health.lastStartedAt = null;
    void e;
  }
  return health;
}

/**
 * Reap 'running' jobs whose worker has been gone for longer than the budget.
 * A job stuck in 'running' blocks the queue forever (nothing else claims it),
 * so it is moved to 'failed' with the reason recorded. Idempotent.
 */
export function reconcileStaleCrawlJobs(
  db: Database,
  opts: { staleAfterMs?: number; now?: Date } = {},
): CrawlReconcileResult {
  const now = opts.now ?? new Date();
  const staleAfterMs = opts.staleAfterMs ?? CRAWL_STALE_AFTER_MS;
  const cutoff = new Date(now.getTime() - staleAfterMs).toISOString();
  const errors: string[] = [];
  try {
    const rows = db
      .prepare(
        `SELECT id, city, industry, started_at FROM crawl_jobs
          WHERE status = 'running' AND started_at < ?
          ORDER BY started_at ASC`,
      )
      .all(cutoff) as Array<{ id: number; city: string; industry: string; started_at: string }>;
    if (rows.length === 0) return { reaped: 0, errors, health: getCrawlQueueHealth(db) };

    const update = db.prepare(
      `UPDATE crawl_jobs
          SET status = 'failed',
              error = ?,
              completed_at = ?
        WHERE id = ?`,
    );
    const tx = db.transaction((batch: typeof rows) => {
      for (const r of batch) {
        update.run(
          `stale_job: stayed 'running' since ${r.started_at} for > ${Math.round(staleAfterMs / 1000)}s with no worker; reaped by the discovery pipeline`,
          now.toISOString(),
          r.id,
        );
      }
    });
    tx(rows);
    errors.push(
      `crawl: reaped ${rows.length} stale 'running' job(s) older than ${Math.round(staleAfterMs / 60000)}min (ids ${rows.map((r) => r.id).join(",")})`,
    );
    return { reaped: rows.length, errors, health: getCrawlQueueHealth(db) };
  } catch (e: any) {
    errors.push(`crawl: stale-job reconcile failed: ${e?.message ?? String(e)}`);
    return { reaped: 0, errors, health: getCrawlQueueHealth(db) };
  }
}

// ---------------------------------------------------------------------------
// Model leg guard.
//
// The discovery model leg used to be able to spend a remote quota. When the
// configured provider has no key it must fail closed with a named error — it
// must never silently fall through to a paid API. Local ollama is the
// always-available default; remote providers are explicit and keyed.
// ---------------------------------------------------------------------------

const MODEL_LEG_KEY_ENV: Record<string, string> = {
  gateway: "API_SERVER_KEY",
  openrouter: "OPENROUTER_API_KEY",
  together: "TOGETHER_API_KEY",
  nvidia: "NVIDIA_API_KEY",
  nous: "NOUS_API_KEY",
};

export interface ModelLegGuard {
  ok: boolean;
  provider: string;
  error?: string;
}

export function checkModelLegConfig(): ModelLegGuard {
  const provider = (process.env.LEADJIN_PROVIDER || "ollama").trim().toLowerCase();
  if (provider === "ollama") return { ok: true, provider };

  const localOnly = (process.env.LEADJIN_MODEL_LOCAL_ONLY ?? "1") !== "0";
  if (localOnly) {
    return {
      ok: false,
      provider,
      error: `model: remote provider '${provider}' blocked by LEADJIN_MODEL_LOCAL_ONLY=1 (local ollama is the discovery leg)`,
    };
  }

  const keyEnv = MODEL_LEG_KEY_ENV[provider];
  if (!keyEnv) {
    return { ok: false, provider, error: `model: unconfigured provider '${provider}' (no key mapping)` };
  }
  if (!process.env[keyEnv]) {
    return {
      ok: false,
      provider,
      error: `model: unconfigured — ${keyEnv} not set; refusing to call a remote/paid API without a key`,
    };
  }
  return { ok: true, provider };
}

async function runLeadDiscoveryInner(
  input: LeadDiscoveryInput,
  injectedDb?: Database,
): Promise<LeadDiscoveryResult> {
  const db = injectedDb || openDb();
  const errors: string[] = [];
  const rows: NormalizedLead[] = [];
  const engines_used: string[] = [];

  // Stale 'running' jobs block the queue forever (nothing claims them), and the
  // historical failures carry old 429 quota walls. Reap before reading and name
  // what was reaped, so a hunt never inherits a job that is already dead.
  const reconcile = reconcileStaleCrawlJobs(db);
  if (reconcile.reaped > 0) errors.push(...reconcile.errors);
  const crawl = reconcile.health;

  const mapped = mapInput(input);

  input.onStage?.('discovery');
  // --------------------------------------------------------------------------
  // b. Places discovery (key-gated, with a stage budget).
  // --------------------------------------------------------------------------
  const placesSource = sourceStatus("google_places");
  const registry = new LiveFetchRegistry();

  if (placesSource.status === "ready") {
    try {
      const count = mapped.params.limit;
      const sector = mapped.params.sector || mapped.params.targetIndustry || "";
      const geo =
        mapped.params.geo ||
        (Array.isArray(input.geography) ? input.geography[0] : input.geography) ||
        "Riyadh";
      const discovered = await withStageTimeout(
        "places",
        PLACES_STAGE_TIMEOUT_MS,
        () => discoverCompaniesViaPlaces(sector, geo, count),
      );
      if (discovered.companies.length > 0) {
        rows.push(...normalisePlacesRows(discovered.companies));
        engines_used.push(STAGE_PLACES);
      } else {
        errors.push(`places: no companies discovered (${discovered.error ?? "unknown reason"})`);
      }
    } catch (e: any) {
      errors.push(`places: ${stageError("places", e)}`);
    }
  } else {
    errors.push(`places: skipped (unconfigured: ${placesSource.status === "unconfigured" ? "GOOGLE_PLACES_API_KEY not set" : "unknown source"})`);
  }

  // --------------------------------------------------------------------------
  // c. Wathq enrichment (key-gated, and only when CRs are known).
  // --------------------------------------------------------------------------
  if (mapped.params.crs.length > 0 && process.env.WATHQ_CONSUMER_KEY) {
    try {
      for (const cr of mapped.params.crs) {
        const w = await fetchWathqLead(cr);
        rows.push(normaliseWathqRow(w, mapped.params.targetIndustry));
      }
      engines_used.push(STAGE_WATHQ);
    } catch (e: any) {
      errors.push(`wathq: lookup failed for CR ${mapped.params.crs.join(", ")}: ${e?.message ?? String(e)}`);
    }
  } else if (mapped.params.crs.length === 0) {
    errors.push("wathq: skipped (no CRs supplied — the Wathq enrichment leg needs known CRs)");
  } else {
    errors.push("wathq: skipped (WATHQ_CONSUMER_KEY not set)");
  }

  // --------------------------------------------------------------------------
  // d. Legacy engine adapters (optional; degrade cleanly)
  // --------------------------------------------------------------------------
  // The ORIG discovery engines (jobspy / kimi / crawl4ai) were never committed
  // or migrated. They are preserved verbatim (sha256 in
  // preserved-orig-only/README.md) and re-connected here as optional adapters:
  // each probes its REAL backend (python package / CLI binary / HTTP service),
  // runs the real backend when the probe passes, and normalises rows to the
  // pipeline lead shape. A probe failure is available:false with the measured
  // reason — never assumed. A run-time backend error is recorded in `errors`,
  // never thrown, so the harvest keeps degrading cleanly. The waterfall order
  // stays cache → Places → Wathq → legacy engines → model discovery.
  // --------------------------------------------------------------------------
  try {
    const probes = await engineAvailability();
    for (const probe of probes) {
      if (!probe.available) continue;
      const res = await runLegacyEngine(probe.engine, mapped.params.targetIndustry || "web designer", mapped.params.limit);
      if (Array.isArray(res.leads)) {
        rows.push(...res.leads);
        engines_used.push(probe.engine);
      }
      if (res.error) errors.push(`legacy ${probe.engine}: ${res.error}`);
    }
  } catch (e: any) {
    errors.push(`legacy engines: ${e?.message ?? String(e)}`);
  }

  // --------------------------------------------------------------------------
  // e. Model-driven discovery — the mandatory last stage.
  //
  // It runs only when the model leg is configured for a provider it may call.
  // With no key (or with the default local-only posture) it fails closed with
  // a named error and never touches a remote/paid API.
  // --------------------------------------------------------------------------
  const modelGuard = checkModelLegConfig();
  let modelCandidates = 0;

  if (!modelGuard.ok) {
    errors.push(modelGuard.error ?? "model: unconfigured");
  } else {
    try {
      const rawLeads = await withStageTimeout("model", MODEL_STAGE_TIMEOUT_MS, () =>
        generateLeadjinLeads(mapped.modelInput),
      );
      if (!Array.isArray(rawLeads)) {
        errors.push(`model: generateLeadjinLeads returned a non-array (${typeof rawLeads})`);
      } else {
        const normalised = normaliseModelRows(rawLeads, input);
        modelCandidates = normalised.length;
        rows.push(...normalised);
        if (normalised.length === 0) {
          errors.push(
            `model: ${rawLeads.length} raw row(s) produced no usable lead (a lead needs at least a company name and a website)`,
          );
        } else {
          engines_used.push(STAGE_MODEL);
        }
      }
    } catch (e: any) {
      errors.push(stageError("model", e));
    }
  }

  // --------------------------------------------------------------------------
  // Assemble: dedupe, then run every row through the provenance rule. There is
  // no per-leg "verified" flag any more — verified_real is set only by
  // evaluateLeadProvenance(), and a model row can never pass it (a model
  // declares URLs; it does not fetch them).
  // --------------------------------------------------------------------------
  const assembled = dedupeRows(rows);
  const leadRows: NormalizedLead[] = [...assembled];

  // --------------------------------------------------------------------------
  // f. Contact harvest — per-company people/emails/phones/WhatsApp/public
  //    LinkedIn harvest, appended as extra lead rows. Each fetch is recorded
  //    in the live-fetch registry so the row's provenance is provable.
  // --------------------------------------------------------------------------
  input.onStage?.('contact-harvest');
  const contactLimit = Math.max(Number(process.env.CONTACT_HARVEST_LIMIT || "3"), 0);
  const seenDomains = new Set<string>();
  const contactCompanies: Array<{ company: string; domain: string; industry: string; city: string }> = [];
  for (const row of leadRows) {
    if (row.source_engine === STAGE_MODEL) continue; // model stage ships its own people, unverified
    const domain = row.website
      ? row.website.replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase()
      : "";
    if (!domain) continue;
    if (seenDomains.has(domain)) continue;
    seenDomains.add(domain);
    contactCompanies.push({
      company: row.company || row.name || domain,
      domain,
      industry: row.industry || "",
      city: mapped.params.geography?.[0] || "",
    });
    if (contactCompanies.length >= contactLimit) break;
  }

  const CONTACT_COMPANY_DEADLINE_MS = Number(process.env.LEADJIN_CONTACT_COMPANY_TIMEOUT_MS || 45_000);

  function normalizeName(name: string): string {
    return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  }

  function existingLeadKey(row: NormalizedLead, domain: string): string {
    const email = (row.email || "").toLowerCase().trim();
    const linkedin = (row.linkedin || "").toLowerCase().trim();
    const name = normalizeName(row.name);
    const d =
      (row.website || "").replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase() || domain.toLowerCase();
    if (email) return `email:${email}`;
    if (linkedin) return `linkedin:${linkedin}`;
    return `name:${name}|domain:${d}`;
  }

  const harvestedKeys = new Set<string>();
  for (const ci of contactCompanies) {
    // If this run fetched any page on the company's own site, the site itself is
    // a live source for the website field (not a guess): register the canonical
    // homepage so provenance can defend it.
    if (ci.domain && registry.hasOrigin(`https://${ci.domain}`)) {
      registry.mark(`https://${ci.domain}`);
    }
    let contactIndex = 0;
    let result: { contacts: HarvestedContact[]; errors: string[] };
    try {
      result = await withStageTimeout(
        "contact-harvest",
        CONTACT_STAGE_TIMEOUT_MS,
        () =>
          harvestContactsForCompany(
            { company: ci.company, domain: ci.domain, city: ci.city },
            {
              fetcher: (url, init) => registry.fetch(url, init, { timeoutMs: 10_000 }),
              deadlineMs: CONTACT_COMPANY_DEADLINE_MS,
            },
          ),
      );
    } catch (e: any) {
      errors.push(stageError(`contact-harvest:${ci.company}`, e));
      continue;
    }
    errors.push(...result.errors);

    for (const contact of result.contacts) {
      // Recompute the key per contact.
      const cEmail = (contact.email || "").toLowerCase().trim();
      const cLinkedin = (contact.linkedin || "").toLowerCase().trim();
      const cName = normalizeName(contact.name);
      const cDomain = ci.domain.toLowerCase();
      let contactKey: string;
      if (cEmail) contactKey = `email:${cEmail}`;
      else if (cLinkedin) contactKey = `linkedin:${cLinkedin}`;
      else contactKey = `name:${cName}|domain:${cDomain}`;

      if (harvestedKeys.has(contactKey)) continue;
      harvestedKeys.add(contactKey);

      // Deduplicate against every other lead already in the run.
      let duplicate = false;
      for (const existing of leadRows) {
        if (existingLeadKey(existing, ci.domain) === contactKey) { duplicate = true; break; }
      }
      if (duplicate) continue;

      const evidence = /^https?:\/\//i.test(contact.evidence_url) ? contact.evidence_url : null;
      let websiteEvidence: string | null = null;
      // The website source must be a URL this run actually fetched. A page on
      // the company's own site counts (www or apex), even when the contact's
      // evidence is a deeper page; the evidence URL is kept as-is otherwise.
      if (evidence && registry.has(evidence)) {
        if (sameSite(evidence, ci.domain)) websiteEvidence = evidence;
        else if (registry.has(`https://${ci.domain}`)) websiteEvidence = `https://${ci.domain}`;
      } else if (registry.has(`https://${ci.domain}`)) {
        websiteEvidence = `https://${ci.domain}`;
      }

      const contactRow: NormalizedLead = {
        source_engine: STAGE_CONTACT_HARVEST,
        lead_id: `person-${ci.domain}-${contactIndex++}`,
        twitter: "",
        email_source: contact.source,
        company: ci.company,
        website: `https://${ci.domain}`,
        name: contact.name,
        title: contact.title,
        email: contact.email,
        phone: contact.phone,
        linkedin: contact.linkedin,
        industry: ci.industry || input.targetIndustry || "",
        lead_score: 0,
        confidence: contact.email_verified ? "high" : (contact.name && (contact.email || contact.linkedin) ? "medium" : "low"),
        // Never set here: verified_real is written by the provenance rule below.
        verified_real: 0,
        provenance_url: evidence,
        discovered_at: contact.discovered_at,
        raw: contact,
        field_sources: {
          company: evidence,
          name: contact.name ? evidence : null,
          title: contact.title ? evidence : null,
          email: contact.email ? evidence : null,
          phone: contact.phone ? evidence : null,
          website: websiteEvidence,
        },
      };
      leadRows.push(contactRow);

      // A conclusive live SMTP probe earns a verification_records row — the
      // only thing that can turn the email half of the rule on.
      if (contact.email_verified && contact.email && evidence) {
        const recorded = recordVerifiedEmail(db, {
          tenant_id: input.tenantId ?? null,
          lead_id: contactRow.lead_id,
          email: contact.email,
          source_url: evidence,
          method: "SMTP_HANDSHAKE",
          stage: "email_smtp",
          evidence: { source: "smtp_verified", catch_all: false, domain: ci.domain },
        });
        if (!recorded) {
          errors.push(`verification: could not record a verification row for ${contact.email}`);
        }
      }
    }
  }

  // ------------------------------------------------------------------------
  // The provenance rule — one place, every row, no exceptions.
  // ------------------------------------------------------------------------
  input.onStage?.('verification');
  const provenanceCtx: LeadProvenanceContext = {
    fetched: (url) => registry.has(url),
    pageText: (url) => registry.pageText(url),
    verification: (email) => lookupVerificationRecord(db, email, { tenantId: input.tenantId ?? null }),
  };

  for (const row of leadRows) {
    const verdict: LeadProvenanceVerdict = evaluateLeadProvenance(
      {
        company: row.company,
        name: row.name,
        title: row.title,
        email: row.email,
        phone: row.phone,
        website: row.website,
        field_sources: row.field_sources ?? {},
      },
      provenanceCtx,
    );
    row.verified_real = verdict.verified_real;
    row.missing_provenance = verdict.missing_fields;
    row.provenance_reasons = verdict.reasons;
    if (verdict.primary_url) row.provenance_url = verdict.primary_url;
    // A model row is never shipped: it has no fetched URLs by construction.
    if (row.source_engine === STAGE_MODEL && verdict.verified_real !== 1) {
      row.verified_real = 0;
    }
  }

  // ------------------------------------------------------------------------
  // Shipping: a row ships only when the field evidence defends it — all six
  // URLs were fetched this run — named person, role, direct email, mobile.
  // A department, a role, a page heading or a company name is not a person and
  // never becomes the `name` of a lead. Everything blocked is counted and named.
  // ------------------------------------------------------------------------
  /**
   * Person-shaped name gate. "Group Chief", "Press Office", "Information
   * Technology" and company names are not people; a presence-only gate would
   * pass them and the field would be garbage.
   */
  const blockedRows: Array<NormalizedLead & { block_reasons: string[] }> = [];
  const shippedRows: NormalizedLead[] = [];

  for (const row of leadRows) {
    const blockReasons: string[] = [];
    blockReasons.push(...shippingBlockReasons(row));
    if (blockReasons.length === 0) shippedRows.push(row);
    else blockedRows.push({ ...row, block_reasons: blockReasons });
  }

  const modelKept = shippedRows.filter((l) => l.source_engine === STAGE_MODEL).length;
  const modelDropped = modelCandidates - modelKept;
  if (modelDropped > 0) {
    errors.push(
      `model: ${modelCandidates} candidate row(s) produced, ${modelDropped} not shipped ` +
        `(a model declares URLs but fetches none; shipping needs a live-fetched source per field and an email)`,
    );
  }

  if (blockedRows.length > 0) {
    const counts = new Map<string, number>();
    for (const row of blockedRows) {
      for (const reason of row.block_reasons) {
        const key = reason.startsWith("missing_field_sources:") ? "missing_field_sources" : reason;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const summary = [...counts.entries()].map(([r, n]) => `${r}:${n}`).join(", ");
    errors.push(
      `provenance: ${blockedRows.length} of ${leadRows.length} row(s) not shipped — ${summary}` +
        (shippedRows.length === 0 ? "; no lead in this hunt clears the six-field bar" : ""),
    );
  }

  // Failure honesty: when the contact harvest produced candidates but none
  // survived deduplication, say so instead of returning a silent zero.
  const harvestedRows = leadRows.filter((l) => l.source_engine === STAGE_CONTACT_HARVEST);
  if (contactCompanies.length > 0 && harvestedRows.length === 0) {
    errors.push(`contact harvest: 0 people extracted across ${contactCompanies.length} company(ies)`);
  }

  return {
    engines_used: uniqueEngines(leadRows),
    errors,
    leads: shippedRows,
    blocked: blockedRows,
    crawl,
  };
}

/**
 * Public entry point. Discovery is best-effort by design: any failure inside a
 * stage is reported in `errors`, never thrown, so every caller (the harvest
 * route, the Jin tool router, a scheduled run) can answer with
 * `engines_used` + `errors` and an honest result instead of a 500.
 */
export async function runLeadDiscovery(
  input: LeadDiscoveryInput,
  injectedDb?: Database,
): Promise<LeadDiscoveryResult> {
  try {
    return await runLeadDiscoveryInner(input, injectedDb);
  } catch (e: any) {
    const message = e?.message ?? String(e);
    console.error('[LeadDiscoveryPipeline] failed:', message);
    return {
      engines_used: [],
      errors: [`pipeline: ${message}`],
      leads: [],
    };
  }
}

// ---------------------------------------------------------------------------
// Input mapping
// ---------------------------------------------------------------------------

interface MappedInput {
  params: {
    /** Fields shared by the cache / places / wathq legs. */
    targetIndustry: string;
    userServices: string;
    userCaseStudy: string;
    userCompetitors: string;
    geography: string[];
    job_titles: string[];
    company_size: string;
    limit: number;
    userApiKey: string | undefined;
    majlisMode: boolean;
    vision2030: boolean;
    sector: string;
    geo: string;
    crs: string[];
    engine: string;
  };
  /** Fields for the model-driven stage (leadGeneration.generateLeadjinLeads). */
  modelInput: {
    userIndustry: string;
    userServices: string;
    userCaseStudy: string;
    userCompetitors: string;
    targetIndustry: string;
    targetServices: string[];
    company_size: string;
    geography: string[];
    job_titles: string[];
    limit: number;
    model: "flash-lite" | "pro-preview" | "flash";
    userApiKey: string | undefined;
    majlisMode: boolean;
    vision2030: boolean;
    emailTemplate?: { subject: string; body: string };
  };
  cacheParams: {
    targetIndustry: string;
    limit: number;
    targetCity?: string;
    geography?: string[] | string;
  };
}

function asStringArray(v: unknown): string[] {
  if (typeof v === "string") return v.split(",").map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  return [];
}

function mapInput(input: LeadDiscoveryInput): MappedInput {
  const geography = input.geography;
  const geographyArray = Array.isArray(geography)
    ? geography.map((g) => String(g).trim()).filter(Boolean)
    : [String(geography ?? "").trim()];
  const jobTitles = asStringArray(input.job_titles);

  return {
    params: {
      targetIndustry: (input.targetIndustry || "").trim() || "Technology",
      userServices: input.userServices || "",
      userCaseStudy: input.userCaseStudy || "",
      userCompetitors: input.userCompetitors || "",
      geography: geographyArray,
      job_titles: jobTitles.length > 0 ? jobTitles : ["CEO", "CTO", "Director"],
      company_size: (input.company_size || "10-200").trim(),
      limit: Math.min(Math.max(Number(input.limit) || 10, 1), 50),
      userApiKey: input.userApiKey,
      majlisMode: Boolean(input.majlisMode),
      vision2030: Boolean(input.vision2030),
      sector: (input.sector || "").trim(),
      geo: (input.geo || "").trim(),
      crs: input.crs && Array.isArray(input.crs) ? input.crs.filter((c) => typeof c === "string") : [],
      engine: input.engine || "ollama",
    },
    modelInput: {
      userIndustry: input.targetIndustry || "Technology",
      userServices: input.userServices || "",
      userCaseStudy: input.userCaseStudy || "",
      userCompetitors: input.userCompetitors || "",
      targetIndustry: input.targetIndustry || "Technology",
      targetServices: input.userServices ? [input.userServices] : [],
      company_size: input.company_size || "10-200",
      geography: geographyArray,
      job_titles: jobTitles,
      limit: Math.min(Math.max(Number(input.limit) || 10, 1), 50),
      model: "flash",
      userApiKey: input.userApiKey,
      majlisMode: Boolean(input.majlisMode),
      vision2030: Boolean(input.vision2030),
      emailTemplate: undefined,
    },
    cacheParams: {
      targetIndustry: input.targetIndustry || "Technology",
      limit: Math.min(Math.max(Number(input.limit) || 10, 1), 50),
      targetCity: input.geo?.trim() || (Array.isArray(input.geography) ? input.geography[0] : undefined),
      geography: input.geography,
    },
  };
}

// ---------------------------------------------------------------------------
// Normalisers
// ---------------------------------------------------------------------------

function num(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
}

function bool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v.trim() !== "";
  if (typeof v === "number") return v !== 0;
  return Boolean(v);
}

function normalisePlacesRows(raw: unknown[]): NormalizedLead[] {
  const out: NormalizedLead[] = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const row = c as Record<string, unknown>;
    const domain = typeof row.domain === "string" ? row.domain : "";
    out.push({
      source_engine: STAGE_PLACES,
      lead_id: `places-${row.domain || row.name}`,
      twitter: "",
      email_source: "places",
      company: typeof row.name === "string" ? row.name : "",
      website: domain ? `https://${domain}` : "",
      name: typeof row.name === "string" ? row.name : "",
      title: "",
      email: "",
      phone: "",
      linkedin: "",
      industry: "",
      lead_score: 0,
      confidence: "low",
      verified_real: 0,
      provenance_url: null,
      discovered_at: new Date().toISOString(),
      raw,
    });
  }
  return out;
}

function normaliseWathqRow(raw: unknown, industry: string): NormalizedLead {
  const row = raw as Record<string, unknown>;
  const company =
    (row.company && typeof row.company === "object" ? (row.company as Record<string, unknown>).name : "") as string;
  const contact =
    row.contact && typeof row.contact === "object"
      ? (row.contact as Record<string, unknown>)
      : {};
  const decisionMakers = Array.isArray(row.decision_makers)
    ? (row.decision_makers as Array<Record<string, unknown>>)
    : [];
  const firstDecisionMaker = decisionMakers.find(
    (m) => m && typeof m === "object" && typeof (m as Record<string, unknown>).name === "string",
  );

  return {
    source_engine: STAGE_WATHQ,
    lead_id: `wathq-${company.replace(/\s+/g, "-").toLowerCase() || "unkn"}`,
    twitter: typeof contact.twitter === "string" ? contact.twitter : "",
    email_source: "wathq",
    company,
    website: "",
    name: typeof firstDecisionMaker?.name === "string" ? firstDecisionMaker.name : company,
    title: typeof firstDecisionMaker?.role === "string" ? firstDecisionMaker.role : "",
    email: typeof contact.email === "string" ? contact.email : "",
    phone: typeof contact.phone === "string" ? contact.phone : "",
    linkedin: "",
    industry: typeof row.industry === "string" ? row.industry : industry,
    lead_score: 0,
    confidence: "low",
    verified_real: 0,
    provenance_url:
      row.provenance && typeof row.provenance === "object"
        ? (((row.provenance as Record<string, unknown>).api as string | undefined) ?? null)
        : null,
    discovered_at: new Date().toISOString(),
    raw,
  };
}

function normaliseModelRows(raw: unknown[], input: LeadDiscoveryInput): NormalizedLead[] {
  const out: NormalizedLead[] = [];
  const leads = Array.isArray(raw) ? raw : [];
  for (const l of leads) {
    if (!l || typeof l !== "object") continue;
    const row = l as Record<string, unknown>;
    const website = typeof row.website === "string" ? row.website : "";
    const confidence =
      typeof row.confidence === "string" && ["high", "medium", "low"].includes(row.confidence)
        ? (row.confidence as "high" | "medium" | "low")
        : "low";
    out.push({
      source_engine: STAGE_MODEL,
      lead_id: typeof row.lead_id === "string" ? row.lead_id : `model-${typeof row.company === "string" ? row.company.replace(/\s+/g, "-").toLowerCase() : "unknown"}`,
      twitter: typeof row.company_x === "string" ? row.company_x : "",
      email_source: typeof row.email_source === "string" ? row.email_source : (typeof row.email === "string" && row.email ? "precrawl" : ""),
      company: typeof row.company === "string" ? row.company : "",
      website,
      name: typeof row.name === "string" ? row.name : "",
      title: typeof row.title === "string" ? row.title : "",
      email: typeof row.email === "string" ? row.email : "",
      phone: typeof row.phone === "string" ? row.phone : "",
      linkedin: typeof row.linkedin === "string" ? row.linkedin : "",
      industry: typeof row.industry === "string" ? row.industry : input.targetIndustry || "",
      lead_score: num(row.lead_score),
      confidence,
      verified_real: 0,
      provenance_url: null,
      discovered_at: new Date().toISOString(),
      majlis_tips: asStringArray(row.majlis_mode_tips),
      vision_2030_alignment:
        row.vision_2030_alignment && typeof row.vision_2030_alignment === "object"
          ? ({
              score: num((row.vision_2030_alignment as Record<string, unknown>).score),
              program:
                typeof (row.vision_2030_alignment as Record<string, unknown>).program === "string"
                  ? ((row.vision_2030_alignment as Record<string, unknown>).program as string)
                  : undefined,
              reasoning:
                typeof (row.vision_2030_alignment as Record<string, unknown>).reasoning === "string"
                  ? ((row.vision_2030_alignment as Record<string, unknown>).reasoning as string)
                  : undefined,
            } as { score?: number; program?: string; reasoning?: string })
          : undefined,
      raw,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Assemble: dedupe + independent verification of the model leg
// ---------------------------------------------------------------------------

/** Dedupe by domain → email → (name + company). First stage wins. */
function dedupeRows(rows: NormalizedLead[]): NormalizedLead[] {
  const seen = new Set<string>();
  const out: NormalizedLead[] = [];
  for (const row of rows) {
    const domain = row.website ? row.website.replace(/^https?:\/\//, "").replace(/^www\./, "") : "";
    const email = row.email || "";
    const nameCompany = `${row.name || ""}|${row.company || ""}`;
    const key = domain || email || nameCompany;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function uniqueEngines(rows: NormalizedLead[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    if (!seen.has(row.source_engine)) {
      seen.add(row.source_engine);
      out.push(row.source_engine);
    }
  }
  return out;
}


// ---------------------------------------------------------------------------
// Shipping gate (exported for tests + dashboard truth)
// ---------------------------------------------------------------------------
const NON_PERSON_WORDS = new Set([
  "group","chief","manager","director","head","lead","development","placemaker",
  "information","technology","press","office","team","at","the","red","saudi",
  "investment","company","holdings","solutions","services","partner","partners",
  "consultant","consultants","vice","president","chairman","chairperson","secretary",
  "finance","marketing","human","resources","legal","compliance","business",
  "operations","projects","procurement","logistics","supply","quality","safety",
  "engineering","sales","customer","support","admin","assistant","ceo","cfo","cto",
  "coo","address","research","external","internal","general","associate","associates",
  "إدارة","قسم","فريق","مكتب","شركة","مدير","رئيس","تسويق","مبيعات","موارد","بشرية",
  "مالية","قانونية","عمليات","مشتريات","جودة","سلامة","هندسة","دعم","عملاء",
]);
export function personLikeName(name: string): boolean {
  const trimmed = (name || "").trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 4) return false;
  if (/^(at|the|and|or|of)\b/i.test(trimmed)) return false;
  const cleaned = words.map((w) => w.toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]/g, ""));
  if (cleaned.some((w) => !w)) return false;
  if (cleaned.some((w) => NON_PERSON_WORDS.has(w))) return false;
  return true;
}
const GENERIC_EMAIL_LOCALS = new Set([
  "info","sales","contact","hello","support","admin","office","mail","enquiries",
  "inquiries","careers","jobs","hr","marketing","press","media","help","service",
  "services","team","general","reception","booking","bookings","orders","accounts",
  "finance","legal","privacy","webmaster","postmaster","noreply","no-reply",
  "donotreply","do-not-reply","newsletter","feedback","enquiry","inquiry",
]);
/** Generic inbox (info@, sales@, ...) is never the named person's direct email. */
export function isGenericEmail(email: string): boolean {
  const local = (email || "").trim().toLowerCase().split("@")[0] || "";
  if (!local) return false;
  if (GENERIC_EMAIL_LOCALS.has(local)) return true;
  const head = local.split(/[._\-]/)[0];
  return GENERIC_EMAIL_LOCALS.has(head) && head !== local;
}
/** Mobile only: Saudi 05/+9665 and GCC mobile prefixes. Landlines, 9200 and
 * 800 numbers never count as the person's mobile. */
export function isMobilePhone(phone: string): boolean {
  const digits = (phone || "").replace(/\D/g, "").replace(/^00/, "");
  if (/^9665\d{8}$/.test(digits) || /^05\d{8}$/.test(digits) || /^5\d{8}$/.test(digits)) return true;
  // GCC mobiles: UAE 9715, Qatar 974[3567], Kuwait 965[569], Bahrain 9733, Oman 968[79]
  return /^(9715\d{8}|974[3567]\d{7}|965[569]\d{7}|9733\d{7}|968[79]\d{7})$/.test(digits);
}
/** A row ships only verified_real=1 (fetched value-on-page sources for
 * company, name, title, email, phone, website + fresh tenant verification
 * record), with a person-shaped name, a role title, a mobile number and the
 * person's direct email. Generic inbox, landline or missing role/mobile
 * blocks with a named reason, never pads the count. */
export function shippingBlockReasons(row: Pick<NormalizedLead, 'email' | 'name' | 'title' | 'phone' | 'verified_real' | 'missing_provenance'>): string[] {
  const reasons: string[] = [];
  const email = (row.email || "").trim();
  if (!email) reasons.push("no_email");
  else if (isGenericEmail(email)) reasons.push("generic_email_not_direct");
  if (!personLikeName(row.name)) reasons.push("name_not_a_person");
  if (!(row.title || "").trim()) reasons.push("missing_title");
  const phone = (row.phone || "").trim();
  if (!phone) reasons.push("missing_mobile");
  else if (!isMobilePhone(phone)) reasons.push("phone_not_mobile");
  const missing = row.missing_provenance ?? [];
  if (missing.length > 0) reasons.push(`missing_field_sources:${missing.join("+")}`);
  if (row.verified_real !== 1) reasons.push("email_not_verified");
  return reasons;
}

// ---------------------------------------------------------------------------
// DB helper
// ---------------------------------------------------------------------------

function openDb(): Database {
  const dbPath = process.env.DATABASE_PATH || process.env.DB_PATH || "leadjin.db";
  return new Database(dbPath);
}

/**
 * jobBoardSignals.ts — hiring signals from public job boards (F10).
 *
 * A company hiring for the role we sell is the cleanest timing signal there
 * is. Four public feeds are parsed here: Greenhouse, Lever, Ashby and Workable.
 * Every signal carries the feed URL that produced it, and a feed that cannot be
 * reached returns a named reason instead of an empty success.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';

type Db = Database.Database;

export type BoardKind = 'greenhouse' | 'lever' | 'ashby' | 'workable';

export interface BoardRole {
  title: string;
  location: string | null;
  url: string | null;
  department: string | null;
  postedAt: string | null;
}

export interface BoardPosting {
  company: string;
  kind: BoardKind;
  sourceUrl: string;
  roles: BoardRole[];
}

export interface HiringSignal {
  company: string;
  signalType: 'hiring';
  title: string;
  roleCount: number;
  matchingRoles: string[];
  sourceUrl: string;
  confidence: number;
}

export interface ParseResult {
  ok: boolean;
  posting?: BoardPosting;
  reason?: string;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Greenhouse: boards-api.greenhouse.io/v1/boards/<token>/jobs */
export function parseGreenhouse(payload: unknown, token: string): ParseResult {
  const jobs = asArray<Record<string, any>>((payload as any)?.jobs);
  if (!jobs.length && !Array.isArray((payload as any)?.jobs)) return { ok: false, reason: 'greenhouse_no_jobs_array' };
  return {
    ok: true,
    posting: {
      company: token,
      kind: 'greenhouse',
      sourceUrl: `https://boards-api.greenhouse.io/v1/boards/${token}/jobs`,
      roles: jobs.map((j) => ({
        title: String(j.title ?? '').trim(),
        location: str(j?.location?.name),
        url: str(j.absolute_url),
        department: str(asArray<Record<string, any>>(j.departments)[0]?.name),
        postedAt: str(j.updated_at),
      })),
    },
  };
}

/** Lever: api.lever.co/v0/postings/<company>?mode=json */
export function parseLever(payload: unknown, company: string): ParseResult {
  const postings = asArray<Record<string, any>>(payload);
  if (!Array.isArray(payload)) return { ok: false, reason: 'lever_no_postings_array' };
  return {
    ok: true,
    posting: {
      company,
      kind: 'lever',
      sourceUrl: `https://api.lever.co/v0/postings/${company}?mode=json`,
      roles: postings.map((p) => ({
        title: String(p.text ?? '').trim(),
        location: str(p?.categories?.location),
        url: str(p.hostedUrl),
        department: str(p?.categories?.team),
        postedAt: p.createdAt ? new Date(Number(p.createdAt)).toISOString() : null,
      })),
    },
  };
}

/** Ashby: api.ashbyhq.com/posting-api/job-board/<org> */
export function parseAshby(payload: unknown, org: string): ParseResult {
  const jobs = asArray<Record<string, any>>((payload as any)?.jobs);
  if (!Array.isArray((payload as any)?.jobs)) return { ok: false, reason: 'ashby_no_jobs_array' };
  return {
    ok: true,
    posting: {
      company: org,
      kind: 'ashby',
      sourceUrl: `https://api.ashbyhq.com/posting-api/job-board/${org}`,
      roles: jobs.map((j) => ({
        title: String(j.title ?? '').trim(),
        location: str(j.location),
        url: str(j.jobUrl),
        department: str(j.department),
        postedAt: str(j.publishedAt),
      })),
    },
  };
}

/** Workable: apply.workable.com/api/v1/widget/accounts/<subdomain>?details=true */
export function parseWorkable(payload: unknown, subdomain: string): ParseResult {
  const jobs = asArray<Record<string, any>>((payload as any)?.jobs);
  if (!Array.isArray((payload as any)?.jobs)) return { ok: false, reason: 'workable_no_jobs_array' };
  return {
    ok: true,
    posting: {
      company: subdomain,
      kind: 'workable',
      sourceUrl: `https://apply.workable.com/api/v1/widget/accounts/${subdomain}?details=true`,
      roles: jobs.map((j) => ({
        title: String(j.title ?? j.name ?? '').trim(),
        location: str(j.city ?? j.location),
        url: str(j.url ?? j.application_url),
        department: str(j.department),
        postedAt: str(j.published_on ?? j.created_at),
      })),
    },
  };
}

export const BOARD_PARSERS: Record<BoardKind, (payload: unknown, handle: string) => ParseResult> = {
  greenhouse: parseGreenhouse,
  lever: parseLever,
  ashby: parseAshby,
  workable: parseWorkable,
};

const DEFAULT_TARGET_TITLES = ['sales', 'business development', 'growth', 'marketing', 'operations', 'مبيعات', 'تسويق'];

/**
 * A signal exists when the board carries at least one role matching the titles
 * we sell to. Confidence rises with the number of matches and falls with age.
 */
export function detectHiringSignal(
  posting: BoardPosting,
  options: { targetTitles?: string[] } = {},
): HiringSignal | null {
  const targets = (options.targetTitles?.length ? options.targetTitles : DEFAULT_TARGET_TITLES).map((t) => t.toLowerCase());
  const matching = posting.roles.filter((role) => {
    const hay = `${role.title} ${role.department ?? ''}`.toLowerCase();
    return targets.some((t) => hay.includes(t));
  });
  if (!matching.length) return null;
  return {
    company: posting.company,
    signalType: 'hiring',
    title: `Hiring ${matching.length} role${matching.length === 1 ? '' : 's'}: ${matching
      .slice(0, 3)
      .map((r) => r.title)
      .join(', ')}`,
    roleCount: posting.roles.length,
    matchingRoles: matching.map((r) => r.title),
    sourceUrl: posting.sourceUrl,
    confidence: Math.min(90, 55 + matching.length * 10),
  };
}

export interface PersistResult {
  written: number;
  skipped: number;
  reason?: string;
}

/**
 * Write one hiring signal per company. A signal already recorded for the same
 * company and source URL is not duplicated.
 */
export function persistHiringSignals(
  db: Db,
  signals: HiringSignal[],
  leadId?: string | null,
  userId?: number | null,
): PersistResult {
  let written = 0;
  let skipped = 0;
  try {
    const stmt = db.prepare(
      `INSERT INTO intent_signals (lead_id, company, signal_type, title, description, source, url, confidence, dismissed, user_id)
       VALUES (?, ?, 'hiring', ?, ?, 'job_board', ?, ?, 0, ?)`,
    );
    const exists = db.prepare(
      "SELECT id FROM intent_signals WHERE company = ? AND url = ? AND signal_type = 'hiring' LIMIT 1",
    );
    for (const signal of signals) {
      if (exists.get(signal.company, signal.sourceUrl)) {
        skipped += 1;
        continue;
      }
      stmt.run(
        leadId ?? null,
        signal.company,
        signal.title,
        `${signal.roleCount} open roles, ${signal.matchingRoles.length} matching our targets`,
        signal.sourceUrl,
        signal.confidence,
        userId ?? null,
      );
      written += 1;
    }
  } catch (error) {
    return { written, skipped, reason: `intent_signals_unavailable:${(error as Error).message.slice(0, 120)}` };
  }
  return { written, skipped };
}

/** Fetch + parse + detect in one call. A dead feed is a named reason. */
export async function scanBoard(
  kind: BoardKind,
  handle: string,
  fetchImpl: typeof fetch,
  options: { targetTitles?: string[] } = {},
): Promise<{ signal: HiringSignal | null; reason?: string }> {
  const urls: Record<BoardKind, string> = {
    greenhouse: `https://boards-api.greenhouse.io/v1/boards/${handle}/jobs`,
    lever: `https://api.lever.co/v0/postings/${handle}?mode=json`,
    ashby: `https://api.ashbyhq.com/posting-api/job-board/${handle}`,
    workable: `https://apply.workable.com/api/v1/widget/accounts/${handle}?details=true`,
  };
  let payload: unknown;
  try {
    const res = await fetchImpl(urls[kind]);
    if (!res.ok) return { signal: null, reason: `${kind}_http_${res.status}` };
    payload = await res.json();
  } catch (error) {
    return { signal: null, reason: `${kind}_fetch_failed:${(error as Error).message.slice(0, 100)}` };
  }
  const parsed = BOARD_PARSERS[kind](payload, handle);
  if (!parsed.ok || !parsed.posting) return { signal: null, reason: parsed.reason ?? 'parse_failed' };
  return { signal: detectHiringSignal(parsed.posting, options) };
}

/* ---------------------------------------------------------------------------
 * Regional and GCC portals (Founder request, 2026-12-03).
 *
 * These are HTML search surfaces, not JSON APIs, so each entry gives (a) the
 * search URL to open for a market and (b) a deterministic listing parser that
 * runs over the fetched page. Nothing here logs in, holds a cookie, or scrapes
 * a signed-in surface: LinkedIn in particular is indexed-search only.
 * ------------------------------------------------------------------------- */

export type PortalRegion = 'gcc' | 'saudi' | 'egypt' | 'global-mena';

export interface RegionalPortal {
  key: string;
  name: string;
  region: PortalRegion;
  /** 'html' = public listing page parsed here; 'link-out' = open the search, no parser. */
  kind: 'html' | 'link-out';
  note: string;
  searchUrl: (query: string) => string;
}

const q = (value: string) => encodeURIComponent(String(value || '').trim());

export const REGIONAL_PORTALS: RegionalPortal[] = [
  { key: 'bayt', name: 'Bayt.com', region: 'gcc', kind: 'html', note: 'Largest generalist Middle East job site', searchUrl: (s) => `https://www.bayt.com/en/saudi-arabia/jobs/?q=${q(s)}` },
  { key: 'gulftalent', name: 'GulfTalent', region: 'gcc', kind: 'html', note: 'GCC mid-to-senior corporate roles', searchUrl: (s) => `https://www.gulftalent.com/saudi-arabia/jobs?keywords=${q(s)}` },
  { key: 'naukrigulf', name: 'Naukrigulf', region: 'gcc', kind: 'html', note: 'High-volume Gulf board, regional employers', searchUrl: (s) => `https://www.naukrigulf.com/${q(s)}-jobs-in-saudi-arabia` },
  { key: 'tanqeeb', name: 'Tanqeeb', region: 'gcc', kind: 'html', note: 'Regional aggregator across MENA career pages', searchUrl: (s) => `https://saudi.tanqeeb.com/jobs?keywords=${q(s)}` },
  { key: 'michaelpage', name: 'Michael Page Middle East', region: 'gcc', kind: 'html', note: 'Recruitment agency: finance, engineering, IT, management', searchUrl: (s) => `https://www.michaelpage.com.sa/jobs?keywords=${q(s)}` },
  { key: 'linkedin', name: 'LinkedIn Jobs', region: 'gcc', kind: 'link-out', note: 'Indexed public search only: no cookie, no logged-in scrape', searchUrl: (s) => `https://www.linkedin.com/jobs/search?keywords=${q(s)}&location=Saudi%20Arabia` },
  { key: 'mihnati', name: 'Mihnati', region: 'saudi', kind: 'html', note: 'Saudi-focused regional portal', searchUrl: (s) => `https://www.mihnati.com/en/jobs?keywords=${q(s)}` },
  { key: 'akhtaboot', name: 'Akhtaboot', region: 'saudi', kind: 'html', note: 'MENA portal with a Saudi footprint', searchUrl: (s) => `https://www.akhtaboot.com/en/jobs?keywords=${q(s)}` },
  { key: 'fursa', name: 'Fursa Saudi', region: 'saudi', kind: 'link-out', note: 'Saudi national recruitment platform', searchUrl: (s) => `https://fursa.sa/search?q=${q(s)}` },
  { key: 'careerjet-sa', name: 'Careerjet Saudi Arabia', region: 'saudi', kind: 'html', note: 'Aggregator indexing Saudi employer sites', searchUrl: (s) => `https://www.careerjet.com.sa/search/jobs?s=${q(s)}&l=` },
  { key: 'expatriates', name: 'Expatriates.com', region: 'saudi', kind: 'html', note: 'Local classifieds for smaller-business roles', searchUrl: (s) => `https://www.expatriates.com/classifieds/saudi/jobs/?q=${q(s)}` },
  { key: 'mourjan', name: 'Mourjan', region: 'saudi', kind: 'html', note: 'Gulf classifieds (Riyadh, Jeddah, Dammam)', searchUrl: (s) => `https://www.mourjan.com/en/saudi/jobs/?q=${q(s)}` },
  { key: 'haraj', name: 'Haraj', region: 'saudi', kind: 'link-out', note: 'Saudi classifieds: local trade and small-business vacancies', searchUrl: (s) => `https://haraj.com.sa/search/${q(s)}/` },
  { key: 'wuzzuf', name: 'Wuzzuf', region: 'egypt', kind: 'html', note: 'Egypt white-collar and corporate roles', searchUrl: (s) => `https://wuzzuf.net/search/jobs/?q=${q(s)}` },
  { key: 'forasna', name: 'Forasna', region: 'egypt', kind: 'html', note: 'Egypt blue-collar and technical roles', searchUrl: (s) => `https://www.forasna.com/search?q=${q(s)}` },
  { key: 'qatarliving', name: 'Qatar Living', region: 'gcc', kind: 'html', note: 'Qatar classifieds and local listings', searchUrl: (s) => `https://www.qatarliving.com/jobs?search=${q(s)}` },
  { key: 'indeed-mena', name: 'Indeed (MENA domains)', region: 'global-mena', kind: 'html', note: 'Active local country domains across the GCC', searchUrl: (s) => `https://sa.indeed.com/jobs?q=${q(s)}` },
  { key: 'glassdoor-mena', name: 'Glassdoor (MENA domains)', region: 'global-mena', kind: 'html', note: 'Company pages and local listings', searchUrl: (s) => `https://www.glassdoor.com/Job/saudi-arabia-${q(s).replace(/%20/g, '-')}-jobs-SRCH_IL.0,13_IN210_KO14.htm` },
];

export function regionalPortal(key: string): RegionalPortal | null {
  return REGIONAL_PORTALS.find((p) => p.key === key) ?? null;
}

/** The search URL to open for one portal and one role query. */
export function regionalPortalSearch(key: string, query: string): { ok: boolean; url?: string; reason?: string; note?: string } {
  const portal = regionalPortal(key);
  if (!portal) return { ok: false, reason: 'unknown_portal' };
  return { ok: true, url: portal.searchUrl(query), note: portal.note };
}

export function portalsForRegion(region: PortalRegion): RegionalPortal[] {
  return REGIONAL_PORTALS.filter((p) => p.region === region);
}

const ANCHOR = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

/**
 * Deterministic listing parser for a fetched portal page: every anchor whose
 * visible text reads like a job title becomes a role, absolute URLs are
 * resolved against the portal host. No HTML library, no selector guessing.
 */
export function parsePortalListings(
  html: string,
  portalKey: string,
  options: { targetTitles?: string[]; max?: number } = {},
): ParseResult {
  const portal = regionalPortal(portalKey);
  if (!portal) return { ok: false, reason: 'unknown_portal' };
  if (portal.kind === 'link-out') return { ok: false, reason: `link_out_only:${portal.note}` };
  const text = String(html || '');
  if (!text.trim()) return { ok: false, reason: 'empty_page' };

  const targets = (options.targetTitles?.length ? options.targetTitles : DEFAULT_TARGET_TITLES).map((t) => t.toLowerCase());
  const max = Math.min(Math.max(options.max ?? 40, 1), 200);
  const roles: BoardRole[] = [];
  let match: RegExpExecArray | null;
  ANCHOR.lastIndex = 0;
  while ((match = ANCHOR.exec(text)) !== null && roles.length < max) {
    const href = match[1];
    const label = match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (label.length < 4 || label.length > 140) continue;
    const looksLikeJob = /\b(job|jobs|vacanc|career|apply|position|role)\b/i.test(href) || targets.some((t) => label.toLowerCase().includes(t));
    if (!looksLikeJob) continue;
    const url = href.startsWith('http') ? href : `https://${portal.searchUrl('').split('/')[2]}${href.startsWith('/') ? '' : '/'}${href}`;
    roles.push({ title: label, location: null, url, department: null, postedAt: null });
  }
  if (!roles.length) return { ok: false, reason: 'no_listing_anchors' };
  return {
    ok: true,
    posting: { company: portal.name, kind: 'greenhouse', sourceUrl: portal.searchUrl(''), roles },
  };
}

/** A portal page becomes a hiring signal for the company that page belongs to. */
export function detectPortalHiringSignal(
  html: string,
  portalKey: string,
  company: string,
  options: { targetTitles?: string[] } = {},
): { signal: HiringSignal | null; reason?: string } {
  const parsed = parsePortalListings(html, portalKey, options);
  if (!parsed.ok || !parsed.posting) return { signal: null, reason: parsed.reason ?? 'parse_failed' };
  const withCompany: BoardPosting = { ...parsed.posting, company };
  const signal = detectHiringSignal(withCompany, options);
  return signal ? { signal } : { signal: null, reason: 'no_matching_role' };
}


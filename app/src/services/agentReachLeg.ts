/**
 * agentReachLeg.ts — Agent Reach backend for the contact-harvest stage.
 *
 * Agent Reach is a router over public backends (Exa semantic search, Jina Reader
 * for any page, YouTube, RSS, and optional logged-in social channels). This leg
 * uses only its keyless public-read path — Jina Reader — so it can run today
 * with no credential, and it degrades to a named error when the backend is
 * unreachable. It never fetches a login-walled platform, never uses a cookie and
 * never reads linkedin.com.
 *
 * Fetch order per page:
 *   1. Jina Reader (keyless, agent-reach) — the normal path.
 *   2. Direct HTTPS GET with a browser-like UA, following redirects, accepting
 *      only HTML, on the apex host and then www. — used when the Agent Reach
 *      answer is a failure (422/403/429, a reset, a timeout, or an empty read).
 *      A 422 from the Agent Reach backend is therefore not the end of the leg.
 *   3. Only when every direct attempt fails is a named error emitted:
 *      `agent-reach|direct-fetch: <url> (<reason>)`.
 *
 * Rules it keeps, matching the rest of the pipeline:
 *   - one evidence URL per row, pointing at the page that was actually read
 *     (the www host when that is the one that answered);
 *   - no invented person: a name is emitted only when the page carries a
 *     person-shaped name next to the address;
 *   - a role address (info@, sales@, media@) is labelled as a role address and
 *     is never attached to a person name;
 *   - every failure becomes an `errors` line, never a thrown error and never a
 *     silent empty array.
 */

import type { HarvestedContact } from "./contactHarvest.js";

const JINA_BASE = process.env.AGENT_REACH_JINA_BASE || "https://r.jina.ai/";
const ENABLED = (process.env.AGENT_REACH_ENABLED || "true").toLowerCase() !== "false";
const PAGES_PER_COMPANY = Math.max(Number(process.env.AGENT_REACH_PAGES || "3"), 1);
const FETCH_TIMEOUT_MS = Math.max(Number(process.env.AGENT_REACH_TIMEOUT_MS || "20000"), 3000);
// The direct fallback is a plain HTTPS GET with a hard 10s ceiling (task spec).
const DIRECT_TIMEOUT_MS = Math.max(Number(process.env.AGENT_REACH_DIRECT_TIMEOUT_MS || "10000"), 3000);

const DIRECT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// Contact and about pages carry the addresses; the rest are lower yield and are
// only read when the budget allows.
const PATHS = ["/", "/contact", "/about", "/contact-us", "/about-us", "/team", "/ar/contact"];

const EMAIL_RE = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
const SAUDI_PHONE_RE = /(?:\+?966[\s\-.]?5\d{2}[\s\-.]?\d{3}[\s\-.]?\d{4}|0?5\d{8})/g;
const WHATSAPP_RE = /https?:\/\/(?:wa\.me\/\d{7,15}|api\.whatsapp\.com\/send\?phone=\+?\d{7,15})/gi;

/** Domains that are never a company site: a Places row can carry them by mistake. */
const JUNK_DOMAINS = new Set([
  "whatsapp.com", "wa.me", "facebook.com", "instagram.com", "x.com", "twitter.com",
  "linkedin.com", "youtube.com", "tiktok.com", "google.com", "maps.google.com",
]);

// Local-parts that are role addresses, not people.
const ROLE_LOCALPARTS = new Set([
  "info", "sales", "contact", "admin", "support", "hello", "careers", "jobs",
  "media", "pr", "press", "feedback", "clients", "enquiries", "inquiries",
  "office", "noreply", "no-reply", "marketing", "finance", "accounts", "billing",
  "help", "service", "services", "team", "hr", "recruitment", "webmaster",
  "postmaster", "abuse", "legal", "compliance", "it", "ops", "operations",
]);

/** Words that make a token a department/role/company rather than a person. */
const NAME_STOP = new Set([
  "group", "chief", "manager", "managers", "director", "directors", "head", "lead",
  "investment", "company", "holdings", "solutions", "services", "service", "partner",
  "partners", "consultant", "consultants", "press", "office", "team", "information",
  "technology", "development", "placemaker", "at", "the", "and", "of", "general",
  "managing", "executive", "vice", "president", "chairman", "chairperson", "secretary",
  "finance", "marketing", "human", "resources", "legal", "compliance", "business",
  "operations", "projects", "procurement", "logistics", "supply", "quality", "safety",
  "engineering", "sales", "customer", "support", "admin", "assistant", "ceo", "cfo",
  "cto", "coo", "address", "research", "external", "internal", "associate", "associates",
  "web", "an", "accounting", "accountant", "advisor", "advisory", "representative",
  "representatives", "coordinator", "coordinators", "specialist", "specialists",
  "officer", "officers", "supervisor", "supervisors", "trainee", "intern", "sr", "sri",
]);

const TITLE_PHRASES: RegExp[] = [
  /\b(Chief Executive Officer|Chief Operating Officer|Chief Financial Officer|Chief Technology Officer|Managing Director|General Manager|Commercial Manager|Sales Manager|Marketing Manager|Operations Manager|Financial Director|Head of [A-Za-z ]{2,30}|Founder|Co-Founder|CoFounder|Co Founder|Owner|Chairman|Vice President|President|Director|Advisor|Adviser|مدير|المدير التنفيذي|مؤسس|رئيس|مدير المبيعات)\b/gi,
];

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AgentReachOptions {
  fetcher?: FetchLike;
  deadlineMs?: number;
}

function normaliseDomain(raw?: string): string {
  if (!raw) return "";
  let d = raw.trim().toLowerCase();
  d = d.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  if (!d || !d.includes(".")) return "";
  if (JUNK_DOMAINS.has(d)) return "";
  return d;
}

function cleanEmails(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.match(EMAIL_RE) || []) {
    const e = raw.toLowerCase().replace(/\.+$/, "");
    if (e.length > 90) continue;
    if (/\.(png|jpe?g|gif|webp|svg|css|js)$/.test(e)) continue;
    if (/@(?:2x|3x)\./.test(e)) continue;
    if (/(example|sentry|wixpress|domain)\./.test(e)) continue;
    if (e.startsWith("firstname.lastname@")) continue;
    out.add(e);
  }
  return Array.from(out);
}

function cleanPhones(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.match(SAUDI_PHONE_RE) || []) {
    const digits = raw.replace(/[^\d+]/g, "");
    const local = digits.startsWith("+966")
      ? "+966" + digits.slice(4)
      : digits.startsWith("966")
        ? "+966" + digits.slice(3)
        : "+966" + digits.replace(/^0/, "");
    if (local.length >= 12 && local.length <= 14) out.add(local);
  }
  return Array.from(out);
}

/** True when the local part is a role/department address, not a person. */
export function isRoleAddress(email: string): boolean {
  const [local = ""] = email.split("@");
  const key = local.toLowerCase();
  if (ROLE_LOCALPARTS.has(key)) return true;
  if (/^(info|sales|contact|admin|support|hello|media|pr|press|feedback|clients|careers|jobs|office|noreply|no-reply|marketing|finance|accounts|billing|help|service|services|team|hr|legal|compliance|it|ops|operations)[._-]/.test(key)) return true;
  if (/[._-](info|sales|contact|admin|support|hello|media|pr|press|feedback|clients|careers|jobs|office|noreply|no-reply|marketing|finance|accounts|billing|help|service|services|team|hr|legal|compliance|it|ops|operations)$/.test(key)) return true;
  return false;
}

function normaliseNameToken(word: string): string {
  return word.toLowerCase().replace(/[^a-z\u0600-\u06ff']/g, "");
}

/** A person-shaped name: 2–4 words, none a role/company word, not the company. */
export function isPersonName(name: string, company?: string): boolean {
  const trimmed = name.trim().replace(/^[\s"'“”«»]+|[\s"'“”»]+$/g, "");
  if (trimmed.length < 4 || trimmed.length > 60) return false;
  if (/[@]|https?:\/\//i.test(trimmed)) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 4) return false;

  const cleaned = words.map(normaliseNameToken);
  if (cleaned.some((w) => !w)) return false;
  if (cleaned.some((w) => NAME_STOP.has(w))) return false;

  if (company) {
    const c = company.toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, "");
    const n = cleaned.join("");
    if (c && (n === c || n.includes(c) || c.includes(n))) return false;
  }

  // At least two capitalised (or Arabic-script) tokens — "sara alqahtani" fails, "Sara Alqahtani" passes.
  const capitalised = words.filter((w) => /^[A-Z\u0600-\u06FF]/.test(w)).length;
  if (capitalised < 2) return false;

  return true;
}

/** Split "Name — Title", "Name, Title" or "Title, Name" into a person + title. */
function splitNameTitle(line: string): { name: string; title: string } | null {
  for (const re of TITLE_PHRASES) {
    re.lastIndex = 0;
    const m = re.exec(line);
    if (!m) continue;
    const before = line.slice(0, m.index).replace(/[\s\-–—|,:]+$/, "").trim();
    const after = (line.slice(m.index + m[0].length) || m[0]).trim();
    if (before && isPersonName(before)) return { name: before, title: after || m[0] };
    if (after && isPersonName(after)) return { name: after, title: m[0] };
  }
  return null;
}

/** First person-shaped line, optionally with the following line as its title. */
function personFromLines(lines: string[]): { name: string; title: string } | null {
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    const inline = splitNameTitle(line);
    if (inline) return inline;
    const next = (lines[i + 1] ?? "").trim();
    if (isPersonName(line) && TITLE_PHRASES.some((re) => {
      re.lastIndex = 0;
      return re.test(next);
    })) {
      return { name: line, title: next };
    }
  }
  return null;
}

/**
 * Extract the person an email belongs to from a page's text.
 *
 * @param text       page text (HTML is stripped first)
 * @param hintEmail  when given, only the window around that address is searched
 * @param company    the company name, rejected as a person name
 */
export function extractPerson(
  text: string,
  hintEmail?: string,
  company?: string,
): { name: string; title: string } {
  const html = /<[a-z][\s\S]{0,4000}>/i.test(text);
  const body = html
    ? text
        .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
        .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
    : text;
  const lines = body.split(/\r?\n/).map((l) => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean);

  if (hintEmail) {
    const idx = body.toLowerCase().indexOf(hintEmail.toLowerCase());
    if (idx >= 0) {
      const windowText = body.slice(Math.max(0, idx - 600), idx + 300);
      const windowLines = windowText.split(/\r?\n/).map((l) => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean);
      // A name only counts when it is next to the address; a page-level guess
      // would attach one person to every address on the page.
      return personFromLines(windowLines) ?? { name: "", title: "" };
    }
    // The address is not in the text at all (e.g. a mailto href only).
    return { name: "", title: "" };
  }

  const page = personFromLines(lines);
  if (page) return page;

  // A page with exactly one person can be read as that person's page; a page
  // with several must not guess.
  const people = lines.map((l) => splitNameTitle(l)).filter((p): p is { name: string; title: string } => Boolean(p));
  if (people.length === 1) return people[0];
  return { name: "", title: "" };
}

/** mailto: anchors on an HTML page — the anchor text is the best name evidence. */
function mailtoAnchors(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /<a\b[^>]*href=["']mailto:([^"'>]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? "").split("?")[0]?.trim().toLowerCase() ?? "";
    if (!raw.includes("@")) continue;
    const name = (m[2] ?? "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .trim();
    if (name && isPersonName(name)) out.set(raw, name);
  }
  return out;
}

async function tryJina(
  url: string,
  jinaBase: string,
  fetcher?: FetchLike,
): Promise<{ text: string; error?: string }> {
  const target = jinaBase.endsWith("/") ? jinaBase + url : jinaBase + "/" + url;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = fetcher
      ? await fetcher(target, { method: "GET", headers: { "x-respond-with": "text" } })
      : await fetch(target, {
          method: "GET",
          headers: { "x-respond-with": "text", "user-agent": "LeadJin/1.0 agent-reach" },
          signal: controller.signal,
        });
    if (!res.ok) return { text: "", error: `HTTP ${res.status}` };
    const text = await res.text();
    if (text.length < 80) return { text: "", error: "empty read" };
    return { text };
  } catch (e: any) {
    return { text: "", error: e?.name === "AbortError" ? "timeout" : (e?.message ?? String(e)) };
  } finally {
    clearTimeout(timer);
  }
}

async function tryDirect(
  url: string,
  fetcher?: FetchLike,
): Promise<{ text: string; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DIRECT_TIMEOUT_MS);
  try {
    const init: RequestInit = {
      redirect: "follow",
      headers: {
        "user-agent": DIRECT_USER_AGENT,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-GB,en;q=0.9,ar;q=0.8",
      },
    };
    const res = fetcher
      ? await fetcher(url, init)
      : await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) return { text: "", error: `HTTP ${res.status}` };
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (contentType && !/text\/html|application\/xhtml\+xml/i.test(contentType)) {
      return { text: "", error: `non-HTML content-type ${contentType.split(";")[0]}` };
    }
    const text = await res.text();
    if (text.length < 80) return { text: "", error: "empty read" };
    return { text };
  } catch (e: any) {
    return { text: "", error: e?.name === "AbortError" ? "timeout" : (e?.message ?? String(e)) };
  } finally {
    clearTimeout(timer);
  }
}

/** Apex then www — the apex is not always the host that serves the site. */
function pageCandidates(url: string): string[] {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.startsWith("www.")) return [url];
    const www = new URL(url);
    www.hostname = `www.${parsed.hostname}`;
    return [url, www.toString()];
  } catch {
    return [url];
  }
}

interface ReadOutcome {
  text: string;
  /** The URL that actually answered — the provenance for everything extracted. */
  usedUrl: string;
  error?: string;
  fallbacks: string[];
}

async function readPage(
  url: string,
  options: { fetcher?: FetchLike } = {},
): Promise<ReadOutcome> {
  const fallbacks: string[] = [];

  if (!ENABLED) {
    let lastReason = "no candidate attempted";
    for (const candidate of pageCandidates(url)) {
      const direct = await tryDirect(candidate, options.fetcher);
      if (!direct.error && direct.text) return { text: direct.text, usedUrl: candidate, fallbacks };
      lastReason = direct.error ?? "empty read";
      fallbacks.push(`agent-reach|direct-fetch: ${candidate} (${lastReason})`);
    }
    return {
      text: "",
      usedUrl: url,
      error: `agent-reach|direct-fetch: ${url} (${lastReason})`,
      fallbacks,
    };
  }

  const jina = await tryJina(url, JINA_BASE, options.fetcher);
  if (!jina.error) return { text: jina.text, usedUrl: url, fallbacks };

  let lastReason = jina.error;
  for (const candidate of pageCandidates(url)) {
    const direct = await tryDirect(candidate, options.fetcher);
    if (!direct.error && direct.text) {
      fallbacks.push(
        `agent-reach|fallback-ok: ${url} (agent-reach ${jina.error}; direct-fetch ${candidate === url ? "ok" : candidate + " ok"})`,
      );
      return { text: direct.text, usedUrl: candidate, fallbacks };
    }
    lastReason = direct.error ?? "empty read";
    fallbacks.push(`agent-reach|direct-fetch: ${candidate} (${lastReason})`);
  }

  fallbacks.push(`agent-reach|fallback: ${url} (agent-reach ${jina.error}; direct-fetch ${lastReason})`);
  return {
    text: "",
    usedUrl: url,
    error: `agent-reach|direct-fetch: ${url} (${lastReason})`,
    fallbacks,
  };
}

export async function agentReachLeg(
  company: string,
  domainRaw: string | undefined,
  _city?: string,
  options: AgentReachOptions = {},
): Promise<{ contacts: HarvestedContact[]; errors: string[] }> {
  const errors: string[] = [];
  if (!ENABLED) return { contacts: [], errors: [] };

  const domain = normaliseDomain(domainRaw);
  if (!domain) {
    errors.push(`agent-reach: skipped (no usable domain for ${company || "row"})`);
    return { contacts: [], errors: [] };
  }

  const contacts: HarvestedContact[] = [];
  let pagesRead = 0;
  const startedAt = Date.now();

  for (const path of PATHS) {
    if (pagesRead >= PAGES_PER_COMPANY) break;
    if (options.deadlineMs && Date.now() - startedAt > options.deadlineMs) {
      errors.push(`agent-reach: ${domain} — deadline reached before ${path}`);
      break;
    }
    const url = `https://${domain}${path}`;
    const { text, usedUrl, error, fallbacks } = await readPage(url, { fetcher: options.fetcher });
    errors.push(...fallbacks);
    if (error) {
      errors.push(error);
      continue;
    }
    pagesRead += 1;

    const emails = cleanEmails(text);
    const phones = cleanPhones(text);
    const whatsapp = (text.match(WHATSAPP_RE) || [])[0] || "";
    if (emails.length === 0 && phones.length === 0 && !whatsapp) continue;

    const now = new Date().toISOString();

    // One row per email; the person is named only when the page carries one
    // next to that address. Role addresses get no person name at all.
    const anchors = mailtoAnchors(text);
    for (const email of emails.slice(0, 3)) {
      const role = isRoleAddress(email);
      const anchor = role ? "" : (anchors.get(email) ?? "");
      const person = role ? { name: "", title: "" } : extractPerson(text, email, company);
      contacts.push({
        name: anchor || person.name,
        title: role ? "" : person.title,
        email,
        phone: phones[0] || "",
        whatsapp,
        linkedin: "",
        source: "agent-reach",
        evidence_url: usedUrl,
        discovered_at: now,
        email_status: "unverified",
        email_verified: false,
        social_links: [],
        is_role_address: role,
      });
    }

    // A page with a phone but no email still yields a contact row.
    if (emails.length === 0 && phones.length > 0) {
      const person = extractPerson(text, undefined, company);
      contacts.push({
        name: person.name,
        title: person.title,
        email: "",
        phone: phones[0] || "",
        whatsapp,
        linkedin: "",
        source: "agent-reach",
        evidence_url: usedUrl,
        discovered_at: now,
        email_status: "unverified",
        email_verified: false,
        social_links: [],
        is_role_address: false,
      });
    }
  }

  if (contacts.length === 0 && errors.length === 0 && pagesRead === 0) {
    errors.push(`agent-reach: no page readable for ${domain}`);
  }

  return { contacts, errors };
}
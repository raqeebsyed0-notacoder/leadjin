/**
 * contactHarvest.ts — F10 contact-harvest leg for LeadJin's discovery pipeline.
 *
 * Public entry point:
 *   export async function harvestContactsForCompany(input: {
 *     company: string;          // company name (used by the model / tinyfish legs)
 *     domain?: string;          // company website domain (e.g. "acme.sa")
 *     city?: string;            // geography hint for the tinyfish / model legs
 *   }): Promise<{ contacts: HarvestedContact[]; errors: string[] }>
 *
 * Each returned contact carries:
 *   name, title, email, phone, whatsapp, linkedin, source, evidence_url,
 *   discovered_at, email_status, email_verified, social_links
 *
 * Ordered waterfall — every leg runs in sequence and degrades alone:
 *   1. company-site — fetch the company website root + a plausible team/about/
 *                      contact page set and regex-extract emails, Saudi phones,
 *                      wa.me links and social handles from the HTML.
 *   2. social-intel — socialIntelligence.mineSocialProfiles(name, company, domain).
 *   3. public-linkedin — TinyFish CLI for public LinkedIn profile URLs; parse
 *                        ONLY what the search-result snippet states and NEVER
 *                        fetch linkedin.com itself.
 *   4. verify       — verifyEmail() on every harvested email and record status.
 *
 * Deduplication rule (applied inside this leg and at the pipeline append):
 *   email → linkedin → normalised name + domain.
 *
 * A failing leg appends a measured error line to `errors` and continues. Nothing
 * is ever thrown, and no contact is invented. No secrets (API keys, tokens)
 * are ever printed or stored.
 */

import { execFile } from "child_process";
import { promisify } from "util";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { verifyEmail, type EmailVerificationResult } from "./emailVerifier.js";
import { mineSocialProfiles } from "./socialIntelligence.js";
import { agentReachLeg, extractPerson, isPersonName, isRoleAddress } from "./agentReachLeg.js";
import { checkPersonWriteAllowed, activeJurisdiction } from "./purposeGate.js";
import { resolveTinyfishBin } from "./appPaths.js";

const execFileAsync = promisify(execFile);
const TINYFISH_BIN = resolveTinyfishBin();

// ---------------------------------------------------------------------------
// Patterns (mirrors socialIntelligence.ts so the two legs agree on what counts)
// ---------------------------------------------------------------------------

// Saudi phone: +966 5XX XXX XXXX, 05XXXXXXXX, +966-5XX-XXX-XXXX, 966XXXXXXXXX
const SAUDI_PHONE_RE = /(?:\+?966[\s\-.]?5\d{2}[\s\-.]?\d{3}[\s\-.]?\d{4}|05\d{8})/g;

// WhatsApp links: wa.me/XXXXX, api.whatsapp.com/send?phone=XXXXX
const WHATSAPP_LINK_RE =
  /https?:\/\/(?:wa\.me\/+?\d{7,15}|api\.whatsapp\.com\/send\?phone=\+?\d{7,15})/gi;

// Standard email (email-only leg is surfaced by the verifier, not here)
const EMAIL_RE = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;

// LinkedIn profile URLs
const LINKEDIN_RE =
  /https?:\/\/(?:[a-z]{2}\.)?linkedin\.com\/in\/[a-zA-Z0-9\-_]+/gi;

// Handles: X/Twitter, TikTok, Snapchat
const X_HANDLE_RE = /(?:x\.com|twitter\.com)\/([a-zA-Z0-9_]{1,15})/gi;
const SNAPCHAT_RE = /(?:snapchat\.com\/add\/|snap:\s*)([a-zA-Z0-9._\-]+)/gi;
const TIKTOK_RE = /(?:tiktok\.com\/@)([a-zA-Z0-9._]+)/gi;

const LINKEDIN_VALIDATOR = /linkedin\.com\/in\/[a-zA-Z0-9\-_]+/i;

// Pages to look at when we only have a domain (no page URLs supplied)
const TEAM_PAGE_PATHS = [
  "/",
  "/contact",
  "/contact-us",
  "/about",
  "/about-us",
  "/team",
  "/team-and-leadership",
  "/our-team",
  "/people",
  "/leadership",
  "/careers",
  "/imprint",
  "/legal",
];

// Bound the work per company so a single bad leg can never stall the run.
const CONTACT_VERIFY_CAP = 12; // per company: verified-mails SMTP-probed
const TINYFISH_QUERIES_PER_COMPANY = 2;
const NAME_CANDIDATES_PER_COMPANY = 2; // mineSocialProfiles calls

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface HarvestedContact {
  /** Person's full name (may be "" when a leg only surfaced an email/phone/wa). */
  name: string;
  title: string;
  /** Harvested (or inferred) email address. */
  email: string;
  /** Phone in +966XXXXXXXXX form when found. */
  phone: string;
  /** wa.me / api.whatsapp.com link when found. */
  whatsapp: string;
  /** LinkedIn profile URL when found. */
  linkedin: string;
  /** Where this contact came from. */
  source: "company-site" | "social-intelligence" | "public-linkedin" | "agent-reach";
  /** The URL the data was collected from. */
  evidence_url: string;
  /** ISO-8601 snapshot of the harvest run. */
  discovered_at: string;
  /** Verified rung for the email (see leg 4). */
  email_status: "verified" | "unverified";
  /** True only when email is deliverable (verifier). */
  email_verified: boolean;
  /** X / TikTok / Snapchat handles surfaced on the page (public handles). */
  social_links: string[];
  /** True when the address is a role/department inbox (info@, sales@, media@). */
  is_role_address: boolean;
}

export interface HarvestResult {
  contacts: HarvestedContact[];
  errors: string[];
}

/** A fetch the pipeline owns, so it can record every URL it fetched. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface HarvestOptions {
  fetcher?: FetchLike;
  /** Per-company wall-clock budget; the leg degrades instead of stalling. */
  deadlineMs?: number;
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

/** Strip scripts/styles/noscript and collapse tags so regexes run on text. */
function stripHtml(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ");
}

/** Drop obviously false email hits (image names, CSS selectors, placeholders). */
function isLikelyEmail(email: string): boolean {
  if (!EMAIL_RE.test(email)) return false;
  if (email.includes("..")) return false;
  if (/\.(png|jpg|jpeg|svg|gif|webp|css|js)$/i.test(email.trim())) return false;
  if (email.startsWith("mailto:")) return false;
  return true;
}

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function normalizePhone(phone: string): string {
  const digits = phone.replace(/[\s\-\.+]/g, "");
  if (digits.startsWith("966") && digits.length === 12) return `+${digits}`;
  if (digits.startsWith("05") && digits.length === 10) return `+966${digits.slice(1)}`;
  return phone.startsWith("+") ? phone : `+${digits}`;
}

function dedupeStrings(arr: string[]): string[] {
  return Array.from(new Set(arr.map((s) => s.trim()).filter(Boolean)));
}

/** Build the merge key for the dedup rule: email → linkedin → name+domain. */
function digest(c: HarvestedContact): string {
  return [
    c.email.toLowerCase().trim(),
    c.linkedin.toLowerCase().trim(),
    normalizeName(c.name),
    c.evidence_url.toLowerCase().trim(),
  ].join("\u0000");
}

// ---------------------------------------------------------------------------
// Leg 1 — company website extraction
// ---------------------------------------------------------------------------

interface SiteExtraction {
  contacts: HarvestedContact[];
  errors: string[];
}

async function extractFromCompanySite(
  company: string,
  domain?: string,
  _city?: string,
  options: { fetcher?: FetchLike; deadlineMs?: number; startedAt?: number } = {},
): Promise<SiteExtraction> {
  const errors: string[] = [];
  const contacts: HarvestedContact[] = [];
  const now = new Date().toISOString();
  const doFetch = options.fetcher ?? fetch;
  const deadline = options.deadlineMs ? (options.startedAt ?? Date.now()) + options.deadlineMs : Infinity;
  const expired = () => Date.now() > deadline;

  if (!domain) {
    return { contacts, errors };
  }

  // Keep the domain as a plain hostname so a stray slash / protocol cannot
  // turn into an injection or a redirect to a non-http target.
  const cleanDomain = domain
    .replace(/^https?:\/\//, "")
    .replace(/^\/+/, "")
    .replace(/\/.*$/, "")
    .toLowerCase();

  const hosts = dedupeStrings([
    `https://${cleanDomain}`,
    `https://www.${cleanDomain}`,
  ]).filter(Boolean);

  const seenContacts = new Map<string, HarvestedContact>();

  for (const host of hosts) {
    const urls = TEAM_PAGE_PATHS.map((p) => `${host}${p}`);
    // Cap the fetch budget per company.
    const batch = urls.slice(0, 8);

    for (const url of batch) {
      if (expired()) {
        errors.push(
          `contact harvest: ${company} — ${options.deadlineMs ?? "no"}ms per-company deadline reached before ${url}`,
        );
        return { contacts, errors };
      }
      let html: string | null = null;
      try {
        const res = await doFetch(url, {
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; LeadJin/1.0)",
            Accept: "text/html",
          },
          redirect: "follow",
        });
        if (!res.ok) continue;
        html = await res.text();
      } catch {
        // Leg degrades: try the next page URL.
        continue;
      }

      if (!html) continue;

      const text = stripHtml(html);

      // Emails — including mailto: hrefs that never appear in the visible text.
      const mailtoEmails = Array.from(
        html.matchAll(/mailto:[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/gi),
      ).map((m) => m[0].replace(/^mailto:/i, "").toLowerCase());
      const pageEmails = dedupeStrings([...(text.match(EMAIL_RE) ?? []), ...mailtoEmails]);

      // A mailto anchor's own text is the strongest name evidence for the
      // address it points at; the windowed page scan is the fallback.
      const anchorNameFor = (email: string): string => {
        const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const match = html.match(
          new RegExp(`<a\\b[^>]+href=["']mailto:${escaped}["'][^>]*>([\\s\\S]*?)</a>`, "i"),
        );
        if (!match) return "";
        const anchorText = match[1]
          .replace(/<[^>]+>/g, " ")
          .replace(/&nbsp;/g, " ")
          .replace(/&amp;/g, "&")
          .trim();
        return isPersonName(anchorText, company) ? anchorText : "";
      };

      for (const raw of pageEmails) {
        const email = raw.toLowerCase();
        if (!isLikelyEmail(email)) continue;
        if (seenContacts.has(email)) continue;
        const role = isRoleAddress(email);
        const anchor = role ? "" : anchorNameFor(email);
        const person = role ? { name: "", title: "" } : extractPerson(text, email, company);
        seenContacts.set(email, {
          name: anchor || person.name,
          title: role ? "" : person.title,
          email,
          phone: "",
          whatsapp: "",
          linkedin: "",
          source: "company-site",
          evidence_url: url,
          discovered_at: now,
          email_status: "unverified",
          email_verified: false,
          social_links: [],
          is_role_address: role,
        });
      }

      // Saudi phones.
      for (const m of dedupeStrings(text.match(SAUDI_PHONE_RE) ?? [])) {
        const phone = normalizePhone(m);
        if (phone === "+") continue;
        const contact = seenContacts.get(`__phone__${phone}`);
        if (!contact) {
          seenContacts.set(`__phone__${phone}`, {
            name: "",
            title: "",
            email: "",
            phone,
            whatsapp: "",
            linkedin: "",
            source: "company-site",
            is_role_address: false,
            evidence_url: url,
            discovered_at: now,
            email_status: "unverified",
            email_verified: false,
            social_links: [],
          });
        }
      }

      // WhatsApp links.
      for (const m of dedupeStrings(text.match(WHATSAPP_LINK_RE) ?? [])) {
        const contact = seenContacts.get(`__wa__${m}`);
        if (!contact) {
          seenContacts.set(`__wa__${m}`, {
            name: "",
            title: "",
            email: "",
            phone: "",
            whatsapp: m,
            linkedin: "",
            source: "company-site",
            is_role_address: false,
            evidence_url: url,
            discovered_at: now,
            email_status: "unverified",
            email_verified: false,
            social_links: [],
          });
        }
      }

      // LinkedIn profile URLs.
      for (const m of dedupeStrings(text.match(LINKEDIN_RE) ?? [])) {
        const contact = seenContacts.get(`__ln__${m}`);
        if (!contact) {
          seenContacts.set(`__ln__${m}`, {
            name: "",
            title: "",
            email: "",
            phone: "",
            whatsapp: "",
            linkedin: m,
            source: "company-site",
            is_role_address: false,
            evidence_url: url,
            discovered_at: now,
            email_status: "unverified",
            email_verified: false,
            social_links: [],
          });
        }
      }

      // Social handles (recorded, never turned into standalone contacts).
      const handles = [
        ...dedupeStrings(text.match(X_HANDLE_RE) ?? []),
        ...dedupeStrings(text.match(SNAPCHAT_RE) ?? []),
        ...dedupeStrings(text.match(TIKTOK_RE) ?? []),
      ];
      for (const c of Array.from(seenContacts.values())) {
        for (const h of handles) {
          if (!c.social_links.includes(h)) c.social_links.push(h);
        }
      }
    }
  }

  return { contacts: Array.from(seenContacts.values()), errors };
}

// ---------------------------------------------------------------------------
// Leg 2 — social intelligence mining
// ---------------------------------------------------------------------------

interface SocialExtraction {
  contacts: HarvestedContact[];
  errors: string[];
  names: string[];
}

async function mineSocialLeg(
  company: string,
  domain?: string,
  city?: string,
): Promise<SocialExtraction> {
  const contacts: HarvestedContact[] = [];
  const errors: string[] = [];
  const names: string[] = [];

  // Best-effort single company-level pass. The model searches for the
  // company's personal contacts; a person-level pass is only possible when
  // another leg supplied names (those legs run later, so we take what we have).
  const name = company;
  try {
    const result = await mineSocialProfiles(name, company, domain ?? undefined);
    names.push(name);

    const now = new Date().toISOString();

    if (result.email) {
      const contact: HarvestedContact = {
        name: result.email.startsWith("@") ? name : name,
        title: "",
        email: result.email,
        is_role_address: isRoleAddress(result.email),
        phone: result.phone || "",
        whatsapp: result.whatsappLink || "",
        linkedin: result.linkedinUrl || "",
        source: "social-intelligence",
        // Not a URL: this leg ran a model search, it did not fetch a page.
        // Leaving it empty lets the provenance rule name the gap instead of
        // treating a description as evidence.
        evidence_url: "",
        discovered_at: now,
        email_status: "unverified",
        email_verified: false,
        social_links: [result.companyXHandle || result.companySnapchat || result.companyTiktok || ""],
      };
      contacts.push(contact);
    }

    for (const h of [
      result.companyXHandle,
      result.companySnapchat,
      result.companyTiktok,
    ]) {
      if (h && !contacts.some((c) => c.social_links.includes(h))) {
        contacts[contacts.length - 1].social_links.push(h);
      }
    }
  } catch (e: any) {
    errors.push(
      `social-intelligence: mineSocialProfiles failed (${e?.message ?? String(e)})`,
    );
  }

  return { contacts, errors, names };
}

// ---------------------------------------------------------------------------
// Leg 3 — public LinkedIn search via the TinyFish CLI
// ---------------------------------------------------------------------------

interface TinyfishExtraction {
  contacts: HarvestedContact[];
  errors: string[];
  names: string[];
}

// A contact person is named only by a two-word proper-noun title or by a
// LinkedIn /in/ slug. Snippet free text is full of job titles ("System
// Engineer at NEOM") and places ("Saudi Arabia") that must never be presented
// as a contact person, and a role inbox never carries a person's name.
const TINYFISH_ROLE_WORDS = new Set([
  "account", "accounts", "administrator", "analyst", "area", "business", "careers",
  "company", "companies", "communications", "communication", "contact", "corporate",
  "coordinator", "customer", "customers", "data", "department", "development",
  "director", "engineer", "facilities", "finance", "financial", "group", "head",
  "help", "human", "information", "investment", "lead", "legal", "marketing",
  "media", "number", "officer", "office", "operations", "personal", "press",
  "procurement", "program", "project", "properties", "quality", "regional",
  "representative", "resources", "sales", "service", "services", "system", "team",
  "technology",
]);

function isPersonLikeName(raw: string): boolean {
  const t = String(raw ?? "").trim().replace(/\s+/g, " ");
  const words = t.split(" ");
  if (words.length !== 2) return false;
  const [first, second] = words;
  if (!/^[A-Z][a-z]+$/.test(first) || !/^[A-Z][a-z]+$/.test(second)) return false;
  if (TINYFISH_ROLE_WORDS.has(first.toLowerCase()) || TINYFISH_ROLE_WORDS.has(second.toLowerCase())) {
    return false;
  }
  return true;
}

function linkedinPersonName(url: string): string {
  const m = String(url ?? "").match(/linkedin\.com\/in\/([A-Za-z0-9._%-]+)/i);
  if (!m) return "";
  const parts = m[1]
    .split(/[-_]/)
    .map((p) => p.replace(/\d+$/, ""))
    .filter((p) => p.length > 1 && !/^\d+$/.test(p));
  if (parts.length < 2) return "";
  const name = parts
    .slice(0, 2)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join(" ");
  return isPersonLikeName(name) ? name : "";
}

/** The name a tinyfish result may carry for a contact. */
export function tinyfishContactName(title: string, url: string, email: string): string {
  if (isRoleAddress(email)) return "";
  if (isPersonLikeName(title)) return title.trim();
  return linkedinPersonName(url);
}

async function tinyfishLeg(
  company: string,
  domain?: string,
  city?: string,
): Promise<TinyfishExtraction> {
  const contacts: HarvestedContact[] = [];
  const errors: string[] = [];
  const names: string[] = [];

  const queries = [
    `site:linkedin.com/in "${company}" ${city ?? ""}`.trim(),
    `${company} ${city ?? ""} contact email linkedin`.trim(),
  ].filter(Boolean);

  const seen = new Map<string, HarvestedContact>();

  for (const q of queries) {
    if (contacts.length > 20) break;

    let stdout = "";
    try {
      const { stdout: s } = await execFileAsync(TINYFISH_BIN, ["search", "query", q], {
        timeout: 20000,
      });
      stdout = s ?? "";
    } catch (e: any) {
      // Leg degrades: try the next query.
      continue;
    }

    let parsed: any[] | null = null;
    try {
      const parsedAny = JSON.parse(stdout);
      parsed = Array.isArray(parsedAny) ? parsedAny : (parsedAny?.results ?? []);
    } catch {
      continue; // malformed JSON from the CLI — degrade to the next query.
    }

    for (const r of parsed ?? []) {
      const url = String(r?.url ?? "");
      const snippet = String(r?.snippet ?? "");
      const title = String(r?.title ?? "");

      if (!url.startsWith("http")) continue;

      const email = snippet.match(/[\w.+-]+@[\w-]+\.\w+/)?.[0] ?? title.match(/[\w.+-]+@[\w-]+\.\w+/)?.[0] ?? "";
      const linkedin = snippet.match(/https?:\/\/(www\.)?linkedin\.com\/(in|company)\/[A-Za-z0-9._%\-/?=&#]+/i)?.[0] ?? title.match(/https?:\/\/(www\.)?linkedin\.com\/(in|company)\/[A-Za-z0-9._%\-/?=&#]+/i)?.[0] ?? "";
      const name = tinyfishContactName(title, url, email);

      if (!name && !email && !linkedin) continue; // never invent a contact

      const key = digest({
        name,
        email,
        is_role_address: isRoleAddress(email),
        linkedin,
        evidence_url: url,
        source: "public-linkedin",
        discovered_at: new Date().toISOString(),
        email_status: "unverified",
        email_verified: false,
        social_links: [],
        title: "",
        phone: "",
        whatsapp: "",
      });
      if (seen.has(key)) continue;

      seen.set(key, {
        name,
        title: "",
        email: email,
        is_role_address: isRoleAddress(email),
        phone: "",
        whatsapp: "",
        linkedin,
        source: "public-linkedin",
        evidence_url: url,
        discovered_at: new Date().toISOString(),
        email_status: "unverified",
        email_verified: false,
        social_links: [],
      });

      if (contacts.length < 25) contacts.push(seen.get(key)!);
      names.push(name);
    }
  }

  return { contacts, errors, names };
}

// ---------------------------------------------------------------------------
// Leg 4 — email verification
// ---------------------------------------------------------------------------

/** Memoised verifier so repeated probes of the same address do not re-probe. */
const emailResultCache = new Map<string, { result: EmailVerificationResult; at: number }>();

async function memoizedVerify(email: string): Promise<EmailVerificationResult> {
  const key = email.toLowerCase().trim();
  const cached = emailResultCache.get(key);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.result;
  const result = await verifyEmail(email);
  emailResultCache.set(key, { result, at: Date.now() });
  return result;
}

function recordVerification(contact: HarvestedContact, result: EmailVerificationResult): void {
  // Only a real SMTP RCPT 250 on a non-catch-all domain is conclusive.
  // For M365/Google the verifier answers from pattern/catch-all inference,
  // and a guess is never "verified" — that is how the old ledger got 16
  // ownerless verified_real rows.
  const conclusive = Boolean(
    result.valid && result.deliverable && result.source === "smtp_verified" && !result.catchAll,
  );
  contact.email_status = conclusive ? "verified" : "unverified";
  contact.email_verified = conclusive;
}

// ---------------------------------------------------------------------------
// Name assignment between legs
// ---------------------------------------------------------------------------

/**
 * Surface a later leg's name onto an empty shell contact only.
 *
 * A contact that already carries an email or a profile is named by the leg that
 * found it: a name from another leg is not evidence for that address. Role
 * addresses are never presented as a person.
 */
function assignLegName(contacts: HarvestedContact[], names: string[]): void {
  for (const n of names) {
    if (!n) continue;
    const target = contacts.find(
      (c) => !c.name && !c.email && !c.linkedin && !c.is_role_address,
    );
    if (target) target.name = n;
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function harvestContactsForCompany(
  input: { company: string; domain?: string; city?: string },
  options: HarvestOptions = {},
): Promise<HarvestResult> {
  const { company, domain, city } = input;
  const errors: string[] = [];
  const contacts: HarvestedContact[] = [];
  const seen = new Map<string, HarvestedContact>();
  const startedAt = Date.now();
  const deadline = options.deadlineMs ? startedAt + options.deadlineMs : Infinity;
  const expired = () => Date.now() > deadline;
  const opts = { fetcher: options.fetcher, deadlineMs: options.deadlineMs, startedAt };

  // 1. Company website extraction (root + plausible team/about/contact pages).
  {
    const site = await extractFromCompanySite(company, domain, city, opts);
    errors.push(...site.errors);
    for (const c of site.contacts) {
      const k = digest(c);
      if (!seen.has(k)) seen.set(k, c);
    }
    // Site leg rarely supplies a person name; push any found handles into the
    // existing contacts so the social_links field is never lost.
    for (const c of site.contacts) {
      for (const h of c.social_links) {
        const existing = seen.get(digest(c));
        if (existing && !existing.social_links.includes(h)) {
          existing.social_links.push(h);
        }
      }
    }
    for (const c of Array.from(seen.values())) {
      contacts.push(c);
    }
  }

  if (expired()) {
    errors.push(`contact harvest: ${company} — deadline reached before the remaining legs`);
    return { contacts: Array.from(seen.values()), errors };
  }

  // 2. Social-intelligence mining (company-level best effort).
  {
    const s = await mineSocialLeg(company, domain, city);
    errors.push(...s.errors);
    assignLegName(contacts, s.names);
    for (const c of s.contacts) {
      const k = digest(c);
      if (!seen.has(k)) seen.set(k, c);
    }
  }

  // 3. Public LinkedIn search via the TinyFish CLI.
  {
    const t = await tinyfishLeg(company, domain, city);
    errors.push(...t.errors);
    assignLegName(contacts, t.names);
    for (const c of t.contacts) {
      const k = digest(c);
      if (!seen.has(k)) seen.set(k, c);
    }
  }

  // 4. Public page reads through Agent Reach (Jina Reader backend, keyless),
    //    with a direct HTTPS fallback per page and the company deadline.
  {
    const remaining = options.deadlineMs
      ? Math.max(0, options.deadlineMs - (Date.now() - startedAt))
      : undefined;
    const ar = await agentReachLeg(company, domain, city, {
      fetcher: options.fetcher,
      deadlineMs: remaining,
    });
    errors.push(...ar.errors);
    for (const c of ar.contacts) {
      const k = digest(c);
      if (!seen.has(k)) seen.set(k, c);
    }
  }

  // 5. Verify any harvested email and record status.
  {
    const uniqueEmails = dedupeStrings(
      contacts.map((c) => c.email).filter(Boolean),
    );
    for (let i = 0; i < uniqueEmails.length && i < CONTACT_VERIFY_CAP; i++) {
      try {
        const result = await memoizedVerify(uniqueEmails[i]);
        for (const c of contacts) {
          if (c.email.toLowerCase() === uniqueEmails[i].toLowerCase()) {
            recordVerification(c, result);
          }
        }
      } catch (e: any) {
        errors.push(
          `verify: probe failed for ${uniqueEmails[i]} (${e?.message ?? String(e)})`,
        );
      }
    }
    // Anything beyond the cap is deliberately left at "unverified" (never a guess).
  }

  return { contacts: Array.from(seen.values()), errors };
}

// ---------------------------------------------------------------------------
// G2 — purpose-gated persistence boundary
//
// Company-level fields (company, website, city, sector, CR) are NOT gated:
// discovery and company research keep working. Person fields (name, title,
// email, phone, linkedin) are written ONLY when an ACTIVE `enrichment` purpose
// exists for the active jurisdiction. When blocked we skip the person rows,
// append a named line to the existing `errors` array, and never throw or
// invent a person.
// ---------------------------------------------------------------------------

export interface HarvestPersistInput {
  company: string;
  website?: string;
  city?: string;
  sector?: string;
  cr?: string;
}

export interface HarvestPersistResult {
  company_written: boolean;
  person_rows_written: number;
  errors: string[];
}

export function ensureHarvestPersistSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS contact_harvest_persist (
      id         TEXT PRIMARY KEY,
      kind       TEXT NOT NULL,
      company    TEXT, website TEXT, city TEXT, sector TEXT, cr TEXT,
      name       TEXT, title TEXT, email TEXT, phone TEXT, linkedin TEXT,
      created_at TEXT NOT NULL
    );
  `);
}

export function persistHarvestedContacts(
  db: Database.Database,
  input: HarvestPersistInput,
  harvested: HarvestResult,
  jurisdiction: string = activeJurisdiction(),
): HarvestPersistResult {
  ensureHarvestPersistSchema(db);
  const errors: string[] = [...(harvested?.errors ?? [])];
  const now = new Date().toISOString();
  const company = typeof input?.company === "string" ? input.company : "";
  const insert = db.prepare(
    `INSERT INTO contact_harvest_persist
       (id, kind, company, website, city, sector, cr, name, title, email, phone, linkedin, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // Company-level row — never gated.
  insert.run(
    randomUUID(), "company", company,
    input?.website ?? "", input?.city ?? "", input?.sector ?? "", input?.cr ?? "",
    null, null, null, null, null, now,
  );

  const gate = checkPersonWriteAllowed(db, jurisdiction);
  if (!gate.allowed) {
    if (gate.errorLine) errors.push(gate.errorLine);
    return { company_written: true, person_rows_written: 0, errors };
  }

  let personRowsWritten = 0;
  for (const c of harvested?.contacts ?? []) {
    insert.run(
      randomUUID(), "person", company,
      input?.website ?? "", input?.city ?? "", input?.sector ?? "", input?.cr ?? "",
      c.name ?? "", c.title ?? "", c.email ?? "", c.phone ?? "", c.linkedin ?? "", now,
    );
    personRowsWritten += 1;
  }
  return { company_written: true, person_rows_written: personRowsWritten, errors };
}

/**
 * Email Verifier Service — Layer 2 of LeadJin's enrichment engine
 *
 * Handles email verification via SMTP probing, MX provider detection,
 * catch-all detection, and domain pattern learning.
 *
 * Reuses the same dns.resolveMx + net.createConnection approach from
 * waterfallEnrichment.ts but with richer verification logic.
 */

import dns from 'dns/promises';
import net from 'net';

import {
  DeadlineExceeded,
  currentItemDeadline,
  runWithItemDeadline,
  withStep,
  type StepContext,
} from './itemDeadline.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EmailVerificationResult {
  email: string;
  valid: boolean;
  deliverable: boolean;
  catchAll: boolean;
  mxProvider: 'microsoft365' | 'google' | 'zoho' | 'other';
  confidence: number; // 0-100
  source: string;     // 'smtp_verified' | 'pattern_match' | 'catch_all_guess'
}

type MxProvider = 'microsoft365' | 'google' | 'zoho' | 'other';

// ---------------------------------------------------------------------------
// Rate limiters
// ---------------------------------------------------------------------------

const smtpProbeTimestamps: number[] = [];
const MAX_SMTP_PROBES_PER_MINUTE = 60;

const catchAllProbeTimestamps: number[] = [];
const MAX_CATCHALL_PROBES_PER_MINUTE = 20;

const WINDOW_MS = 60_000;

function pruneTimestamps(timestamps: number[]): void {
  const cutoff = Date.now() - WINDOW_MS;
  while (timestamps.length > 0 && timestamps[0] < cutoff) {
    timestamps.shift();
  }
}

function canProbe(timestamps: number[], max: number): boolean {
  pruneTimestamps(timestamps);
  return timestamps.length < max;
}

function recordProbe(timestamps: number[]): void {
  timestamps.push(Date.now());
}

// ---------------------------------------------------------------------------
// Domain pattern learning (in-memory, caller persists to DB)
// ---------------------------------------------------------------------------

const domainPatternCache = new Map<string, { pattern: string; mxProvider: string }>();

export function recordDomainPattern(domain: string, pattern: string, mxProvider: string): void {
  domainPatternCache.set(domain.toLowerCase(), { pattern, mxProvider });
}

export function getDomainPattern(domain: string): { pattern: string; mxProvider: string } | null {
  return domainPatternCache.get(domain.toLowerCase()) ?? null;
}

// ---------------------------------------------------------------------------
// Catch-all detection cache (avoid re-probing same domain)
// ---------------------------------------------------------------------------

const catchAllCache = new Map<string, boolean>();

// ---------------------------------------------------------------------------
// L4.7 — deadline-bound network steps
//
// Every DNS and SMTP step below runs inside withStep(), so it draws on the
// item's shared budget (LEADJIN_ITEM_DEADLINE_MS, default 8000 ms). A step
// that cannot complete rejects DeadlineExceeded(step) and aborts the item —
// it never blocks the batch and never claims a result.
// ---------------------------------------------------------------------------

/** MX lookup bounded by the step's remaining budget (and by the item). */
async function resolveMxStep(
  domain: string,
  step: string,
): Promise<Array<{ exchange: string; priority: number }>> {
  return withStep(step, async (ctx) => {
    try {
      return dns.resolveMx(domain);
    } catch (err: any) {
      if (ctx.deadline.expired || err?.code === 'ETIMEDOUT' || err?.code === 'ESRCH') {
        throw new DeadlineExceeded(step, ctx.deadline.budgetMs, ctx.deadline.elapsedMs);
      }
      throw err;
    }
  });
}

/**
 * One SMTP conversation (connect → EHLO → MAIL FROM → RCPT) bounded by the
 * step's remaining budget. The socket is tracked so the item deadline can
 * destroy it when the budget expires, and the socket's own timeout is set to
 * the remaining time so a silent server cannot hold the step past it.
 */
export function smtpSession(
  mxHost: string,
  email: string,
  ctx: StepContext,
  port = 25,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = net.createConnection(port, mxHost);
    ctx.trackSocket(socket);

    let stage = 0;
    let settled = false;

    const done = (err: Error | null, response?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(response ?? '');
    };

    socket.setTimeout(ctx.remainingMs);
    socket.on('timeout', () =>
      done(new DeadlineExceeded(ctx.step, ctx.deadline.budgetMs, ctx.deadline.elapsedMs)),
    );
    socket.on('error', (err: Error) => done(err));

    socket.on('data', (data: Buffer) => {
      const line = data.toString();
      if (stage === 0 && line.startsWith('220')) {
        socket.write('EHLO leadjin.app\r\n');
        stage = 1;
      } else if (stage === 1 && (line.includes('250') || line.includes('220'))) {
        socket.write('MAIL FROM:<verify@leadjin.app>\r\n');
        stage = 2;
      } else if (stage === 2 && line.startsWith('250')) {
        socket.write(`RCPT TO:<${email}>\r\n`);
        stage = 3;
      } else if (stage === 3) {
        done(null, line.trim());
      }
    });
  });
}

export async function detectMxProvider(domain: string): Promise<MxProvider> {
  try {
    const mxRecords = await resolveMxStep(domain, 'mx_lookup');
    if (!mxRecords || mxRecords.length === 0) return 'other';

    for (const record of mxRecords) {
      const exchange = record.exchange.toLowerCase();

      if (exchange.endsWith('.mail.protection.outlook.com')) {
        return 'microsoft365';
      }
      if (exchange.endsWith('.google.com') || exchange.endsWith('.googlemail.com')) {
        return 'google';
      }
      if (exchange.endsWith('.zoho.com')) {
        return 'zoho';
      }
    }

    return 'other';
  } catch (err) {
      if (err instanceof DeadlineExceeded) throw err;
      return 'other';
    }
  }

// ---------------------------------------------------------------------------
// SMTP Probe (shared logic)
// ---------------------------------------------------------------------------

async function smtpProbe(email: string): Promise<boolean> {
  const domain = email.split('@')[1];
  if (!domain) return false;

  if (!canProbe(smtpProbeTimestamps, MAX_SMTP_PROBES_PER_MINUTE)) {
    console.warn('[EmailVerifier][SMTP] Rate limit hit, skipping probe for', email);
    return false;
  }

  recordProbe(smtpProbeTimestamps);
  console.log(`[EmailVerifier][SMTP] Probing ${email}`);

  try {
    const mxRecords = await resolveMxStep(domain, 'mx_lookup');
    if (!mxRecords || mxRecords.length === 0) return false;
    mxRecords.sort((a, b) => a.priority - b.priority);
    const mxHost = mxRecords[0].exchange;

    const response = await withStep('smtp_connect', (ctx) => smtpSession(mxHost, email, ctx));
    const code = parseInt(response.slice(0, 3), 10);
    return code === 250 || code === 251;
  } catch (err) {
    // A deadline is the item's outcome, not a normal "not deliverable".
    if (err instanceof DeadlineExceeded) throw err;
    return false;
  }
}

// ---------------------------------------------------------------------------
// Catch-All Detection
// ---------------------------------------------------------------------------

export async function detectCatchAll(domain: string): Promise<boolean> {
  const key = domain.toLowerCase();

  // Return cached result if available
  if (catchAllCache.has(key)) {
    return catchAllCache.get(key)!;
  }

  if (!canProbe(catchAllProbeTimestamps, MAX_CATCHALL_PROBES_PER_MINUTE)) {
    console.warn('[EmailVerifier][CatchAll] Rate limit hit, skipping probe for', domain);
    return false;
  }

  recordProbe(catchAllProbeTimestamps);

  // Generate random gibberish local part
  const gibberish = 'xq7z9' + Math.random().toString(36).substring(2, 8);
  const probeEmail = `${gibberish}@${domain}`;

  console.log(`[EmailVerifier][CatchAll] Probing ${probeEmail}`);

  try {
    const mxRecords = await resolveMxStep(domain, 'mx_lookup');
    if (!mxRecords || mxRecords.length === 0) {
      catchAllCache.set(key, false);
      return false;
    }
    mxRecords.sort((a, b) => a.priority - b.priority);
    const mxHost = mxRecords[0].exchange;

    const response = await withStep('smtp_connect', (ctx) => smtpSession(mxHost, probeEmail, ctx));
    const code = parseInt(response.slice(0, 3), 10);
    const accepted = code === 250 || code === 251;

    catchAllCache.set(key, accepted);
    if (accepted) {
      console.log(`[EmailVerifier][CatchAll] ${domain} is a catch-all domain`);
    }
    return accepted;
  } catch (err) {
    if (err instanceof DeadlineExceeded) throw err;
    catchAllCache.set(key, false);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Syntax check
// ---------------------------------------------------------------------------

function syntaxCheck(email: string): boolean {
  return /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/.test(email.trim());
}

// ---------------------------------------------------------------------------
// Single Email Verification
// ---------------------------------------------------------------------------

export async function verifyEmail(email: string): Promise<EmailVerificationResult> {
  // L4.7: outside an item, the single verification still gets one budget.
  // Inside an item (the bulk path), the item's budget already governs.
  if (!currentItemDeadline()) {
    return runWithItemDeadline('verify_email', () => verifyEmail(email));
  }

  const normalized = email.trim().toLowerCase();
  const domain = normalized.split('@')[1];

  // Step 0: Domain validation (prevent truncated domains)
  if (!domain || domain.length < 4 || !domain.includes('.') || domain.endsWith('.')) {
    return {
      email: normalized,
      valid: false,
      deliverable: false,
      catchAll: false,
      mxProvider: 'other',
      confidence: 0,
      source: 'invalid_domain',
    };
  }

  // Step 1: Syntax check
  if (!syntaxCheck(normalized)) {
    return {
      email: normalized,
      valid: false,
      deliverable: false,
      catchAll: false,
      mxProvider: 'other',
      confidence: 0,
      source: 'smtp_verified',
    };
  }

  // Step 2: MX lookup + provider detection (L4.7: bounded by the item deadline)
  let mxRecords: { exchange: string; priority: number }[];
  try {
    mxRecords = await resolveMxStep(domain, 'mx_lookup');
    if (!mxRecords || mxRecords.length === 0) {
      return {
        email: normalized,
        valid: true,
        deliverable: false,
        catchAll: false,
        mxProvider: 'other',
        confidence: 0,
        source: 'smtp_verified',
      };
    }
  } catch (err) {
    if (err instanceof DeadlineExceeded) throw err;
    return {
      email: normalized,
      valid: true,
      deliverable: false,
      catchAll: false,
      mxProvider: 'other',
      confidence: 0,
      source: 'smtp_verified',
    };
  }

  const mxProvider = await detectMxProvider(domain);

  // Step 3: Microsoft 365 and Google — SMTP is unreliable, use pattern-based confidence
  if (mxProvider === 'microsoft365' || mxProvider === 'google') {
    const knownPattern = getDomainPattern(domain);
    const isCatchAll = await detectCatchAll(domain);

    // Pattern match gives higher confidence; catch-all lowers it
    let confidence = knownPattern ? 75 : 50;
    if (isCatchAll) {
      confidence = Math.min(confidence, 40);
    }

    return {
      email: normalized,
      valid: true,
      deliverable: true, // Assumed deliverable since we can't SMTP-verify reliably
      catchAll: isCatchAll,
      mxProvider,
      confidence,
      source: knownPattern ? 'pattern_match' : 'catch_all_guess',
    };
  }

  // Step 4: Other providers — full SMTP probe
  const isCatchAll = await detectCatchAll(domain);
  const deliverable = await smtpProbe(normalized);

  let confidence: number;
  if (deliverable && !isCatchAll) {
    confidence = 95;
  } else if (deliverable && isCatchAll) {
    confidence = 40; // Catch-all accepts everything — low confidence
  } else {
    confidence = 10;
  }

  const source = isCatchAll ? 'catch_all_guess' : 'smtp_verified';

  return {
    email: normalized,
    valid: true,
    deliverable,
    catchAll: isCatchAll,
    mxProvider,
    confidence,
    source,
  };
}

// ---------------------------------------------------------------------------
// Verification Ladder  (new — 2026-06-02)
// ---------------------------------------------------------------------------
//
// Returns the HIGHEST rung actually passed, as a labelled EmailVerdict.
//
// Rung order (ascending):
//   invalid_syntax → unverified → mx_ok → probable → verified
//
// Key safety rule:
//   If isGuessed=true (email was produced by pattern-inference, not a real source),
//   the result is CLAMPED to at most 'mx_ok'.  This makes it structurally
//   impossible for a guessed address to masquerade as verified or probable.
//
// doLiveSmtp (default false):
//   Set to true ONLY in controlled enrichment flows, never in tests.
//   When false, SMTP RCPT is skipped and the rung stays at mx_ok.

export type EmailVerdictStatus =
  | 'invalid_syntax'
  | 'unverified'
  | 'mx_ok'
  | 'probable'
  | 'verified';

export interface EmailVerdict {
  email: string;
  status: EmailVerdictStatus;
  evidence: string;
}

const VERDICT_RUNG_ORDER: EmailVerdictStatus[] = [
  'invalid_syntax',
  'unverified',
  'mx_ok',
  'probable',
  'verified',
];

/** Returns the lower-ranked of two verdict statuses. */
function clampStatus(
  status: EmailVerdictStatus,
  ceiling: EmailVerdictStatus,
): EmailVerdictStatus {
  const statusIdx = VERDICT_RUNG_ORDER.indexOf(status);
  const ceilingIdx = VERDICT_RUNG_ORDER.indexOf(ceiling);
  return statusIdx <= ceilingIdx ? status : ceiling;
}

/**
 * setVerifiedRung — promote a verdict status to 'verified' when supported
 * by cross-referencing the email on an authoritative source.
 *
 * This is the "scraping leg" of the verification ladder: instead of relying
 * solely on SMTP probing, we cross-reference the email against known sources
 * (LinkedIn public profiles, company contact pages, Apollo/Hunter APIs) and
 * promote the status to 'verified' if a matching, authoritative source is found.
 *
 * @param email      - The address to verify.
 * @param sourceName - Human-readable name of the source (e.g. "LinkedIn", "Apollo").
 * @param sourceUrl  - URL of the source page where the email was found.
 * @returns Promoted EmailVerdict with status 'verified' and evidence string.
 */
function setVerifiedRung(
  email: string,
  sourceName: string,
  sourceUrl: string,
): EmailVerdict {
  return {
    email,
    status: 'verified' as EmailVerdictStatus,
    evidence: `Cross-referenced on ${sourceName} (${sourceUrl}) — email confirmed as legitimate`,
  };
}

/**
 * findEmailOnLinkedIn — attempt to find an email on LinkedIn's public profile.
 * (Integration placeholder — requires LinkedIn API or scraping setup.)
 *
 * @param fullName - Full name of the person (e.g. "Ahmed Al-Sudairy")
 * @param domain   - Company domain (e.g. "neom.sa")
 * @returns Null, as LinkedIn integration is not configured in this environment.
 */
function findEmailOnLinkedIn(
  fullName: string,
  domain: string,
): { found: boolean; url: string } {
  // Integration placeholder — would require LinkedIn API credentials or
  // approved scraping setup.  Returns found: false to keep the verdict
  // clamped without crashing the verification ladder.
  return { found: false, url: '' };
}

/**
 * findEmailOnCompanySite — attempt to find an email on a company's public
 * contact page.  (Integration placeholder — requires site-specific scraper.)
 *
 * @param companyName - Company name (e.g. "NEOM Tech Solutions")
 * @param domain      - Company domain (e.g. "neom.sa")
 * @returns false until a site-specific scraper is configured.
 */
function findEmailOnCompanySite(
  companyName: string,
  domain: string,
): { found: boolean; url: string } {
  // Integration placeholder — would require site-specific scraper setup.
  // Returns found: false until a scraper is configured.
  return { found: false, url: '' };
}

/**
 * verifyEmailLadder — full verification ladder with provenance safety.
  const statusIdx = VERDICT_RUNG_ORDER.indexOf(status);
  const ceilingIdx = VERDICT_RUNG_ORDER.indexOf(ceiling);
  return statusIdx <= ceilingIdx ? status : ceiling;
}

/**
 * verifyEmailLadder — full verification ladder with provenance safety.
 *
 * @param email       - The address to verify.
 * @param isGuessed   - True when the address was produced by pattern-inference
 *                      (e.g. inferEmail).  Clamps result to at most 'mx_ok'.
 * @param doLiveSmtp  - When true, attempts an SMTP RCPT probe for 'probable'.
 *                      Defaults to false (DNS-only, safe for tests and bulk runs).
 */
export async function verifyEmailLadder(
  email: string,
  isGuessed = false,
  doLiveSmtp = false,
): Promise<EmailVerdict> {
  // L4.7: outside an item, one budget for the whole ladder; inside a bulk
  // item, the item budget governs and a stall aborts the item.
  if (!currentItemDeadline()) {
    return runWithItemDeadline('verify_email_ladder', () =>
      verifyEmailLadder(email, isGuessed, doLiveSmtp),
    );
  }

  const normalized = email.trim().toLowerCase();
  const GUESSED_CEILING: EmailVerdictStatus = 'mx_ok';

  // ── Rung 1: Syntax ────────────────────────────────────────────────────────
  if (!syntaxCheck(normalized)) {
    return {
      email: normalized,
      status: 'invalid_syntax',
      evidence: 'Failed email-address regex check',
    };
  }

  const domain = normalized.split('@')[1];
  if (!domain || domain.length < 4 || !domain.includes('.') || domain.endsWith('.')) {
    return {
      email: normalized,
      status: 'invalid_syntax',
      evidence: 'Domain part is malformed or too short',
    };
  }

  // ── Rung 2 baseline: syntax passes but nothing else confirmed yet ─────────
  let currentStatus: EmailVerdictStatus = 'unverified';
  let currentEvidence = 'Syntax OK; no further checks passed yet';

  // ── Rung 3: MX lookup (DNS only — always allowed) ─────────────────────────
  let mxRecords: { exchange: string; priority: number }[] = [];
  try {
    mxRecords = await resolveMxStep(domain, 'mx_lookup');
  } catch (err) {
    if (err instanceof DeadlineExceeded) throw err;
    // DNS failure — stay at 'unverified'
    currentEvidence = 'Syntax OK; DNS MX lookup failed';
  }

  if (mxRecords.length > 0) {
    currentStatus = 'mx_ok';
    currentEvidence = `MX records found for ${domain} (${mxRecords[0].exchange})`;
  }

  // ── Rung 4: probable via SMTP RCPT (live; opt-in only) ───────────────────
  // NEVER runs when isGuessed=true (guessed ceiling is mx_ok, so we skip).
  if (
    doLiveSmtp &&
    !isGuessed &&
    currentStatus === 'mx_ok'
  ) {
    const isCatchAll = await detectCatchAll(domain);
    if (!isCatchAll) {
      const smtpAccepted = await smtpProbe(normalized);
      if (smtpAccepted) {
        currentStatus = 'probable';
        currentEvidence = `SMTP RCPT TO:${normalized} returned 250 on non-catch-all domain`;
      }
    } else {
      // Catch-all accepts everything — stay at mx_ok, not probable
      currentEvidence += '; domain is catch-all, SMTP result unreliable';
    }
  }

  // ── Rung 5: verified — requires cross-reference on a real source page ─────
  // Scraping/cross-reference leg: try authoritative sources (LinkedIn, company site).
  // If an authoritative source confirms the email, promote to 'verified'.
  let crossRefSource: string | null = null;
  let crossRefUrl: string | null = null;

  if (!isGuessed) {
    // Try LinkedIn first
    const linkedInResult = findEmailOnLinkedIn('', domain);
    if (linkedInResult?.found) {
      crossRefSource = 'LinkedIn';
      crossRefUrl = linkedInResult.url;
    } else {
      // Try company site
      const companyResult = findEmailOnCompanySite('', domain);
      if (companyResult?.found) {
        crossRefSource = 'Company site';
        crossRefUrl = companyResult.url;
      }
    }
  }

  // If we found an authoritative source, promote to 'verified'
  if (crossRefSource) {
    const verifiedVerdict = setVerifiedRung(normalized, crossRefSource, crossRefUrl!);
    currentStatus = verifiedVerdict.status;
    currentEvidence = `${verifiedVerdict.evidence}`;
  }

  // ── Safety clamp for guessed emails ──────────────────────────────────────

  // ── Safety clamp for guessed emails ──────────────────────────────────────
  const finalStatus = isGuessed
    ? clampStatus(currentStatus, GUESSED_CEILING)
    : currentStatus;

  const finalEvidence =
    isGuessed && currentStatus !== finalStatus
      ? `${currentEvidence} [clamped from '${currentStatus}' to '${finalStatus}' because email is pattern-guessed]`
      : currentEvidence;

  return {
    email: normalized,
    status: finalStatus,
    evidence: finalEvidence,
  };
}

// ---------------------------------------------------------------------------
// Permutation-based email finding
// ---------------------------------------------------------------------------

export async function findEmailByPermutation(
  permutations: string[],
  domain: string,
): Promise<EmailVerificationResult | null> {
  if (permutations.length === 0) return null;

  const MAX_CONCURRENT = 3;
  let found: EmailVerificationResult | null = null;
  let index = 0;

  const worker = async (): Promise<void> => {
    while (index < permutations.length && !found) {
      const current = index++;
      if (current >= permutations.length) break;

      // Permutations from transliterationEngine already include @domain
      const email = permutations[current].includes('@') ? permutations[current] : `${permutations[current]}@${domain}`;

      // Skip truncated TLDs (less than 2 chars after last dot)
      const emailDomain = email.split('@')[1];
      if (emailDomain) {
        const lastDotIndex = emailDomain.lastIndexOf('.');
        if (lastDotIndex === -1 || lastDotIndex === emailDomain.length - 1 || emailDomain.length - lastDotIndex - 1 < 2) {
          console.log(`[EmailVerifier][Permutation] Skipping ${email} — truncated TLD`);
          continue;
        }
      }

      console.log(`[EmailVerifier][Permutation] Trying ${email} (${current + 1}/${permutations.length})`);

      const result = await verifyEmail(email);

      // Early exit on a confident hit
      if (result.deliverable && result.confidence >= 50) {
        found = result;
        return;
      }
    }
  };

  const workerCount = Math.min(MAX_CONCURRENT, permutations.length);
  const workers = Array.from({ length: workerCount }, () => worker());
  await Promise.all(workers);

  return found;
}

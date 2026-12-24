/**
 * LeadJin Enrichment Engine v2
 *
 * Zero-API Saudi-first social intelligence enrichment.
 * Replaces Hunter.io, Apollo.io, Snov.io with 5-layer waterfall:
 *   Layer 1: Social intelligence (X, TikTok, Snapchat, LinkedIn mining)
 *   Layer 2: Email verification (SMTP + pattern learning + transliteration)
 *   Layer 3: Phone + WhatsApp discovery
 *   Layer 4: AI research fallback (disabled until live provenance fetch)
 */

import { mineSocialProfiles, extractContactsFromBioText, type SocialIntelligenceResult } from './socialIntelligence.js';
import { generateEmailPermutations, normalizeArabicName } from './transliterationEngine.js';
import { verifyEmailLadder, findEmailByPermutation, type EmailVerdictStatus } from './emailVerifier.js';

/** Map ladder status to a numeric confidence score. */
function verdictToConfidence(status: EmailVerdictStatus): number {
  switch (status) {
    case 'verified':      return 95;
    case 'probable':      return 80;
    case 'mx_ok':         return 55;
    case 'unverified':    return 25;
    case 'invalid_syntax': return 0;
    default:              return 0;
  }
}
import { discoverPhone, verifyWhatsApp, normalizePhoneNumber, type PhoneDiscoveryResult } from './phoneDiscovery.js';
import { isCallerModelConfigured } from './userBrainClient.js';
import { getCachedResult } from './enrichmentCache.js';

import {
  currentItemDeadline,
  DeadlineExceeded,
  runWithItemDeadline,
  withStep,
  type StepContext,
} from './itemDeadline.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EnrichmentInput {
  name: string;
  company: string;
  domain?: string;
  leadId?: string;
}

export interface EnrichmentOutput {
  leadId?: string;
  email: string | null;
  emailConfidence: number;
  emailSource: string;
  phone: string | null;
  phoneType: 'direct' | 'company' | null;
  phoneSource: string | null;
  whatsappVerified: boolean;
  linkedinUrl: string | null;
  companyXHandle: string | null;
  companySnapchat: string | null;
  companyTiktok: string | null;
  confidenceLabel: string; // '✓✓✓ Verified' | '✓✓ Confident' | '✓ Likely' | '? Unverified'
  layersUsed: string[];
  durationMs: number;
  enrichedAt: string;
  /**
   * L4.7: 'timed_out' when the item budget expired before the item completed.
   * A timed-out item claims no email and no phone; the route must not persist
   * or charge one.
   */
  status?: 'ok' | 'timed_out';
  timedOutStep?: string;
}

type EnrichmentStatus = 'pending' | 'processing' | 'done' | 'failed';

export interface QueueItem {
  leadId: string;
  input: EnrichmentInput;
  status: EnrichmentStatus;
  result?: EnrichmentOutput;
  error?: string;
  createdAt: string;
  completedAt?: string;
}

// ---------------------------------------------------------------------------
// Database reference (injected by server.ts)
// ---------------------------------------------------------------------------

let _db: any = null;
export function setDatabase(db: any) { _db = db; }

// ---------------------------------------------------------------------------
// Queue (kept in-memory for background processing state)
// ---------------------------------------------------------------------------

const enrichmentQueue = new Map<string, QueueItem>();

export function getCachedEnrichment(leadId: string): EnrichmentOutput | null {
  if (_db) return getCachedResult(_db, leadId);
  return null;
}

export function getQueueItem(leadId: string): QueueItem | null {
  return enrichmentQueue.get(leadId) ?? null;
}

// ---------------------------------------------------------------------------
// Confidence label
// ---------------------------------------------------------------------------

function confidenceLabel(score: number): string {
  if (score >= 90) return '✓✓✓ Verified';
  if (score >= 75) return '✓✓ Confident';
  if (score >= 60) return '✓ Likely';
  return '? Unverified';
}

// ---------------------------------------------------------------------------
// Layer 4: AI Research Fallback
// ---------------------------------------------------------------------------

interface AIResearchResult {
  email?: string;
  phone?: string;
  linkedinUrl?: string;
  sources?: string[];
}

async function aiResearchFallback(_name: string, _company: string, _domain?: string, _missingFields?: string[]): Promise<AIResearchResult> {
  // Locked provenance gate: a model answer is not a source. Until Jin's
  // live hunt fetches and cites the page showing the exact contact, this
  // layer returns nothing rather than inventing email/phone/LinkedIn.
  // No direct Google AI grounding tool exists in LeadJin.
  return {};
}

// ---------------------------------------------------------------------------
// Main Enrichment Pipeline
// ---------------------------------------------------------------------------

export async function enrichLead(input: EnrichmentInput): Promise<EnrichmentOutput> {
  // L4.7: one budget per item. Outside a batch this opens one; inside a batch
  // the ambient item budget governs. A stall returns an honest timed_out
  // result (no email, no verification) instead of hanging the request.
  if (!currentItemDeadline()) {
    try {
      return await runWithItemDeadline('enrich_lead', () => enrichLeadInner(input));
    } catch (err) {
      if (err instanceof DeadlineExceeded) return timedOutOutput(input, err);
      throw err;
    }
  }
  try {
    return await enrichLeadInner(input);
  } catch (err) {
    if (err instanceof DeadlineExceeded) return timedOutOutput(input, err);
    throw err;
  }
}

async function enrichLeadInner(input: EnrichmentInput): Promise<EnrichmentOutput> {
  const startTime = Date.now();
  // User brain only: with no caller model connected, Jin does not run and
  // nothing is delivered or charged. Fail fast instead of walking network
  // layers on a founder/host assumption.
  if (!isCallerModelConfigured()) {
    return {
      leadId: input.leadId, email: null, emailConfidence: 0,
      emailSource: 'model_not_configured', phone: null, phoneType: null,
      phoneSource: null, whatsappVerified: false, linkedinUrl: null,
      companyXHandle: null, companySnapchat: null, companyTiktok: null,
      confidenceLabel: '? Unverified', layersUsed: ['model_not_configured'],
      durationMs: Date.now() - startTime, enrichedAt: new Date().toISOString(),
      status: 'ok',
    };
  }
  const layersUsed: string[] = [];
  const domain = input.domain || guessDomain(input.company);

  // L4.7: each layer is a named step on the item clock, so a stall reports the
  // step that stalled (not just "the item timed out"). Any error raised after
  // the budget expired is a deadline, not a provider failure.
  const step = <T,>(name: string, fn: () => Promise<T>): Promise<T> =>
    withStep(name, async (ctx) => {
      try {
        return await fn();
      } catch (err) {
        if (ctx.deadline.expired) {
          throw new DeadlineExceeded(name, ctx.deadline.budgetMs, ctx.deadline.elapsedMs);
        }
        throw err;
      }
    });

  let email: string | null = null;
  let emailConfidence = 0;
  let emailSource = '';
  let phone: string | null = null;
  let phoneType: 'direct' | 'company' | null = null;
  let phoneSource: string | null = null;
  let whatsappVerified = false;
  let linkedinUrl: string | null = null;
  let companyXHandle: string | null = null;
  let companySnapchat: string | null = null;
  let companyTiktok: string | null = null;

  // Zero retention: no pooled person/company/enrichment cache is read.
  // Discovered data belongs to the subscribing user's space only; a legacy
  // cache row must never deliver a contact to another caller.

  // ── Layer 1: Social Intelligence ──
  try {
    console.log(`[Enrichment] Layer 1: Social intelligence for ${input.name} at ${input.company}`);
    const social = await step('social_profiles', () => mineSocialProfiles(input.name, input.company, domain));
    layersUsed.push('social_intelligence');

    if (social.email && !email) {
      email = social.email;
      emailConfidence = 80;
      emailSource = 'social_bio';
    }
    if (social.linkedinUrl) linkedinUrl = social.linkedinUrl;
    if (social.companyXHandle) companyXHandle = social.companyXHandle;
    if (social.companySnapchat) companySnapchat = social.companySnapchat;
    if (social.companyTiktok) companyTiktok = social.companyTiktok;

    // Extract phone from social findings
    if (social.phone || social.whatsappLink) {
      const socialPhone = social.phone || social.whatsappLink?.replace(/.*wa\.me\//, '+');
      if (socialPhone) {
        phone = normalizePhoneNumber(socialPhone);
        phoneType = 'direct';
        phoneSource = 'social_bio';
      }
    }
  } catch (e: any) {
    if (e instanceof DeadlineExceeded) throw e;
    console.warn(`[Enrichment] Layer 1 failed: ${e.message}`);
  }

  // ── Layer 2: Email Verification / Discovery ──
  if (email) {
    // Verify email found in Layer 1 — not guessed, allow live SMTP
    try {
      const verifiedAddress = email;
      const verdict = await step('email_verification', () => verifyEmailLadder(verifiedAddress, false, true));
      emailConfidence = verdictToConfidence(verdict.status);
      emailSource = verdict.status === 'verified' || verdict.status === 'probable'
        ? 'smtp_verified'
        : (verdict.status === 'mx_ok' ? 'mx_ok' : 'unverified');
      layersUsed.push('email_verification');
    } catch (e: any) {
      if (e instanceof DeadlineExceeded) throw e;
      console.warn(`[Enrichment] Layer 2 verification failed: ${e.message}`);
    }
  } else {
    // No email yet — try permutation + SMTP
    try {
      console.log(`[Enrichment] Layer 2: Email permutation for ${input.name} at ${domain}`);
      const permutations = generateEmailPermutations(input.name, domain);
      const found = await findEmailByPermutation(permutations, domain);
      layersUsed.push('email_permutation');

      if (found && found.deliverable) {
        email = found.email;
        emailConfidence = found.confidence;
        emailSource = 'smtp_verified';
      }
    } catch (e: any) {
      if (e instanceof DeadlineExceeded) throw e;
      console.warn(`[Enrichment] Layer 2 permutation failed: ${e.message}`);
    }
  }

  // ── Layer 3: Phone + WhatsApp ──
  if (!phone) {
    try {
      console.log(`[Enrichment] Layer 3: Phone discovery for ${input.company}`);
      const phoneResult = await step('phone_discovery', () => discoverPhone(input.company, domain));
      layersUsed.push('phone_discovery');

      if (phoneResult) {
        phone = phoneResult.phone || null;
        phoneType = phoneResult.phoneType;
        phoneSource = phoneResult.phoneSource;
      }
    } catch (e: any) {
      if (e instanceof DeadlineExceeded) throw e;
      console.warn(`[Enrichment] Layer 3 failed: ${e.message}`);
    }
  }

  // WhatsApp verification for any phone found
  if (phone && !whatsappVerified) {
    try {
      whatsappVerified = await verifyWhatsApp(phone);
    } catch {
      // silent — heuristic check
    }
  }

  // ── Layer 4: AI Research Fallback ──
  const missingFields: string[] = [];
  if (!email) missingFields.push('email');
  if (!phone) missingFields.push('phone');
  if (!linkedinUrl) missingFields.push('LinkedIn URL');

  if (missingFields.length > 0) {
    try {
      console.log(`[Enrichment] Layer 4: AI research for missing: ${missingFields.join(', ')}`);
      const aiResult = await step('ai_research', () => aiResearchFallback(input.name, input.company, domain, missingFields));
      layersUsed.push('ai_research');

      if (!email && aiResult.email) {
        // Verify AI-found email — not guessed (AI found it on a source page), allow SMTP
        const verdict = await verifyEmailLadder(aiResult.email, false, true);
        if (verdict.status !== 'invalid_syntax') {
          email = aiResult.email;
          emailConfidence = verdictToConfidence(verdict.status);
          emailSource = 'ai_research';
        }
      }
      if (!phone && aiResult.phone) {
        phone = normalizePhoneNumber(aiResult.phone);
        phoneType = 'company';
        phoneSource = 'ai_research';
      }
      if (!linkedinUrl && aiResult.linkedinUrl) {
        linkedinUrl = aiResult.linkedinUrl;
      }
    } catch (e: any) {
      if (e instanceof DeadlineExceeded) throw e;
      console.warn(`[Enrichment] Layer 4 failed: ${e.message}`);
    }
  }

  // ── Build Result ──
  const result: EnrichmentOutput = {
    leadId: input.leadId,
    email,
    emailConfidence,
    emailSource,
    phone,
    phoneType,
    phoneSource,
    whatsappVerified,
    linkedinUrl,
    companyXHandle,
    companySnapchat,
    companyTiktok,
    confidenceLabel: confidenceLabel(emailConfidence),
    layersUsed,
    durationMs: Date.now() - startTime,
    enrichedAt: new Date().toISOString(),
  };

  // Zero retention: result is returned to the caller only, never pooled.

  console.log(`[Enrichment] Complete for ${input.name}: email=${email ? 'found' : 'miss'}, phone=${phone ? 'found' : 'miss'}, linkedin=${linkedinUrl ? 'found' : 'miss'} (${result.durationMs}ms)`);
  return result;
}

/**
 * L4.7: honest timeout outcome. Nulls every contact field, records no
 * verification, and names the step that stalled. The route must not persist
 * this as an enrichment and must not debit an email it never obtained.
 */
function timedOutOutput(input: EnrichmentInput, err: DeadlineExceeded): EnrichmentOutput {
  return {
    leadId: input.leadId,
    email: null,
    emailConfidence: 0,
    emailSource: 'deadline_exceeded',
    phone: null,
    phoneType: null,
    phoneSource: null,
    whatsappVerified: false,
    linkedinUrl: null,
    companyXHandle: null,
    companySnapchat: null,
    companyTiktok: null,
    confidenceLabel: '? Timed out',
    layersUsed: ['deadline_exceeded'],
    durationMs: err.elapsedMs,
    enrichedAt: new Date().toISOString(),
    status: 'timed_out',
    timedOutStep: err.step,
  };
}

// ---------------------------------------------------------------------------
// Queue-based enrichment (for background processing)
// ---------------------------------------------------------------------------

export async function enqueueEnrichment(input: EnrichmentInput): Promise<string> {
  const leadId = input.leadId || `enrich_${Date.now()}`;

  const item: QueueItem = {
    leadId,
    input: { ...input, leadId },
    status: 'pending',
    createdAt: new Date().toISOString(),
  };

  enrichmentQueue.set(leadId, item);

  // Process in background
  setImmediate(async () => {
    item.status = 'processing';
    try {
      item.result = await enrichLead(item.input);
      item.status = 'done';
      item.completedAt = new Date().toISOString();
    } catch (e: any) {
      item.status = 'failed';
      item.error = e.message;
      item.completedAt = new Date().toISOString();
    }
  });

  return leadId;
}

export async function enrichBatch(
  contacts: EnrichmentInput[],
  concurrency: number = 3,
  onProgress?: (completed: number, total: number) => void,
): Promise<EnrichmentOutput[]> {
  const results: EnrichmentOutput[] = new Array(contacts.length);
  let index = 0;
  let completed = 0;

  const worker = async () => {
    while (index < contacts.length) {
      const current = index++;
      console.log(`[Enrichment] Batch ${current + 1}/${contacts.length}: ${contacts[current].name}`);
      try {
        results[current] = await enrichLead(contacts[current]);
      } catch (e: any) {
        results[current] = {
          leadId: contacts[current].leadId,
          email: null,
          emailConfidence: 0,
          emailSource: 'error',
          phone: null,
          phoneType: null,
          phoneSource: null,
          whatsappVerified: false,
          linkedinUrl: null,
          companyXHandle: null,
          companySnapchat: null,
          companyTiktok: null,
          confidenceLabel: '? Unverified',
          layersUsed: ['error'],
          durationMs: 0,
          enrichedAt: new Date().toISOString(),
        };
      }
      completed++;
      onProgress?.(completed, contacts.length);
    }
  };

  const workers = Array.from(
    { length: Math.min(concurrency, contacts.length) },
    () => worker(),
  );
  await Promise.all(workers);

  return results;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function guessDomain(company: string): string {
  return company
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    + '.com';
}

function applyPattern(pattern: string, firstName: string, lastName: string, domain: string): string | null {
  if (!firstName || !lastName) return null;
  const f = firstName.toLowerCase();
  const l = lastName.toLowerCase();

  switch (pattern) {
    case 'first.last': return `${f}.${l}@${domain}`;
    case 'flast': return `${f[0]}${l}@${domain}`;
    case 'first': return `${f}@${domain}`;
    case 'firstl': return `${f}${l[0]}@${domain}`;
    case 'first_last': return `${f}_${l}@${domain}`;
    case 'f.last': return `${f[0]}.${l}@${domain}`;
    case 'last.first': return `${l}.${f}@${domain}`;
    default: return null;
  }
}

function detectPattern(email: string, domain: string): string | null {
  const local = email.split('@')[0]?.toLowerCase();
  if (!local) return null;

  // Try to match against common patterns
  // This is a heuristic — works for most cases
  if (local.includes('.')) {
    const parts = local.split('.');
    if (parts.length === 2) {
      if (parts[0].length > 1 && parts[1].length > 1) return 'first.last';
      if (parts[0].length === 1) return 'f.last';
    }
  }
  if (local.includes('_')) return 'first_last';
  if (local.length <= 2) return 'first';

  return null;
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

export function getEnrichmentStats() {
  const queueItems = Array.from(enrichmentQueue.values());
  let cacheSize = 0;
  if (_db) {
    try {
      const row = _db.prepare('SELECT COUNT(*) as count FROM enrichment_cache').get();
      cacheSize = row?.count || 0;
    } catch {}
  }
  return {
    cacheSize,
    queueTotal: queueItems.length,
    queuePending: queueItems.filter(i => i.status === 'pending').length,
    queueProcessing: queueItems.filter(i => i.status === 'processing').length,
    queueDone: queueItems.filter(i => i.status === 'done').length,
    queueFailed: queueItems.filter(i => i.status === 'failed').length,
    domainPatternsLearned: 0, // TODO: wire to emailVerifier's getDomainPattern count
  };
}

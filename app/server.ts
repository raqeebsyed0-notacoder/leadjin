/// <reference path="./src/types/better-sqlite3.d.ts" />
// Prevent server crash from unhandled Gemini SDK rejections
process.on('unhandledRejection', (reason: any) => {
  console.error('[UnhandledRejection]', reason?.message || reason);
});

import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "fs";
import { fileURLToPath, pathToFileURL } from "url";
import { createRequire } from "module";
import dotenv from "dotenv";
import nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";
import { google } from "googleapis";
import Database from "better-sqlite3";
import { sendViaAgentMail, AgentMailError, agentMailConfigured, resolveMailTransport } from "./src/services/agentmailTransport.js";
import { assertEmailSendable, blockQueueRow, isEmailSendDenial, resolveTenantId } from "./src/services/emailSendGate.js";
import { sendQueueRow, type QueueRow, type SendMode } from "./src/services/emailSend.js";
import { assertSendable } from "./src/services/suppressionGate.js";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { addUnsubscribeFooter } from "./src/services/unsubscribeFooter.js";
import {
  unsubscribeUrl,
  verifyUnsubscribeToken,
  calendarFeedToken,
  verifyCalendarFeedToken,
} from "./src/services/tokenLinks.js";
import bcrypt from "bcryptjs";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import cors from "cors";
import dns from 'dns/promises';
import net from 'net';
import { generateLeadjinLeads } from "./src/services/leadService.js";
import {
  createHarvestJob,
  failHarvestJob,
  getHarvestJobView,
  normalizeHarvestParams,
  reapStaleHarvestJobs,
  runHarvestJob,
} from "./src/services/harvestJobs.js";
import type { LeadjinLead } from "./src/services/geminiService.ts";
import { getGenAI, resolveModel, LEADJIN_PROVIDER, type UserAiPreferences, runWithUserAiPreferences, clearUserAiPreferences, runWithCallerContext, clearCallerContext } from "./src/services/genaiClient.js";
import {
  installModelUsage,
  UsageError,
  UnattributedCallError,
  getModelUsageTracker,
} from "./src/services/modelUsage.js";
import { runBulkItems, IdempotencyConflictError } from './src/services/bulkEnrichment.js';
import { waterfallEnrichment } from './src/services/waterfallEnrichment.js';
import { assertDatabaseIntact } from './src/services/dbGuard.js';
import {
  createDbReadinessChecks,
  createLivenessHandler,
  createReadinessHandler,
  evaluateReadiness,
  EXPECTED_SCHEMA_VERSION,
  type ReadinessCheck,
} from './src/services/readiness.js';
import {
  createProviderHealthHandler,
  sanitizeErrorClass,
  type ProviderHealthInput,
  type ProviderProbeResult,
} from './src/services/providerHealth.js';
import { metrics } from './src/services/metrics.js';
import {
  REQUEST_STARTED_AT,
  correlationIdFromHeaders,
  durationSince,
  logEvent,
  logHttpError,
} from './src/services/structuredLog.js';
import { enrichLead, enqueueEnrichment, enrichBatch, getQueueItem, getEnrichmentStats, type EnrichmentInput, setDatabase } from './src/services/enrichmentEngine.js';
import {
  checkEnrichmentCredits,
  debitEnrichmentBatch,
  debitEnrichmentCredits,
  grantEnrichmentCredits,
  initEnrichmentCredits,
  InsufficientEnrichmentCreditsError,
  refundEnrichmentCredits,
} from './src/enrichmentCredits.js';
import { initPreCrawlTables, runPreCrawlBatch, getPreCrawlStats, lookupCompany, lookupPerson, searchPeople, startPerpetualCrawl, runDailyVerification, ownedCrawlJob, tenantDailyUnits, tenantRunningOps, beginPreCrawlOp, finishPreCrawlOp, precrawlDayKey, KSA_CITIES, INDUSTRIES, CRAWL_PHASES } from './src/services/preCrawler.js';
import { initEnrichmentTables } from './src/services/enrichmentCache.js';
import { formatPhone } from "./src/services/whatsappService.js";
import { intentSignalService } from './src/services/intentSignals.js';
import { createCompleteJinRouter } from './src/services/jinCompleteRoutes.js';
import { createJinHuntStreamRouter } from './src/services/jinHuntStream.js';
import { hashToken, newRawToken, findByRawToken, ensureHashedTokenSchema, issueStreamTicket, resolveStreamTicket, isExpired } from './src/services/tokenHash.js';
// L10.1: additive boot guard for the columns current code reads but an existing
// database may not have. Runs before the routes serve; no-op when present.
import { ensureBootColumns } from './src/db/bootColumns.js';
import { ensureRotatingAuthSchema, mountRotatingAuth, issueSessionBundle, signOutEverywhere } from './src/services/rotatingAuth.js';
import { createArtisanRouter } from './src/services/artisanRoutes.js';
import { ensureSuppressionSchema, suppress } from './src/services/suppressionGate.js';
import { buildOutreachMail, buildTransactionalMail } from "./src/services/outreachMail.js";
import { handleEmailEventIdempotent, verifyWebhookSecret, EmailWebhookError } from "./src/services/emailWebhook.js";
import { pruneWebhookEvents } from "./src/services/webhookDedupe.js";
// Autopilot v1 producers (wiring lane). All routes below use the existing requireAuth helper.
import { assertSendAllowed, checkSendAllowed, releaseReach, ensureConsentSchema, recordBasis, withdrawConsent, sendSiteInventory } from './src/services/pdplGate.js';
import { buildComplianceLead } from './src/services/pdplCompliance.js';
// 20-feature wiring (2026-12-03): send guard, approval ladder, reply poller, inbound, signals, discovery.
import { evaluateSendGate, officeHoursState } from './src/services/sendGuard.js';
import { approvalGate, ensureApprovalTable, createDraft, listPendingApprovals, approveDraft, rejectDraft } from './src/services/draftApproval.js';
import { createInboxPoller, ensurePollerTables, stopSequenceForCompany } from './src/services/inboxPoller.js';
import { imapReplySourceFactory } from './src/services/imapReplySource.js';
import { ensurePublicInboundTables, createForm, getPublicForm, submitForm, offerBookingSlots, createBookingToken, consumeBookingToken, getBooking } from './src/services/publicInbound.js';
import { buildCohort, saveCohort, listCohorts } from './src/services/signalCohorts.js';
import { detectHiringSignal, parseGreenhouse, parseLever, parseAshby, parseWorkable, persistHiringSignals, scanBoard, REGIONAL_PORTALS, portalsForRegion } from './src/services/jobBoardSignals.js';
import { PRESETS as DISCOVERY_PRESETS, quoteRun as quoteDiscoveryRun, sourceStatus as discoverySourceStatus } from './src/services/discoverySources.js';
// Wave 3 (2026-12-03): verification, mentions, CRM sync, social posting, voice, workspaces.
import { allProviderStatus, verifyEmail as verifyEmailWithProvider, recordVerification } from './src/services/verificationProviders.js';
import { scanMentions, listMentions } from './src/services/mentionsWatch.js';
import { crmStatus, pushDeal, crmHistory } from './src/services/crmSync.js';
import { publisherStatus, createPost, listPosts, publishPost } from './src/services/socialPosting.js';
import { answerTurn as voiceTurn, listCalls } from './src/services/voiceAnswering.js';
import { createWorkspace, resolveWorkspace, ensureTenantSchema, listWorkspaceLeads, workspaceSummary, tenantIdForUser } from './src/services/tenantContext.js';
import { ownedLead, ownedPost, ownedPrivacyRequest } from './src/services/tenantScope.js';
// MCP credential helpers: safeEqualHex is the module's timing-safe hex compare.
import { safeEqualHex } from './src/mcp/credentials.js';
// Jin's Telegram channel (settings > integrations).
import { saveConfig as saveTelegramConfig, status as telegramStatus, testConnection as testTelegram, sendMessage as sendTelegramMessage, SETUP_STEPS as TELEGRAM_SETUP_STEPS } from './src/services/jinTelegram.js';
import { ensureAutopilotRunsSchema, ensureDecisionInboxSchema, startRun, finishRun, listRuns, getRun, pendingDecisions, resolveDecision } from './src/services/runHistory.js';
import { recordDelegatedRun, tickScheduler, validateGoal } from './src/services/autopilotLoop.js';

import {
  ensureProcessingPurposesSchema,
  activeJurisdiction,
  registerPurpose,
  type RegisterPurposeResult,
  type RegisterPurposeReason,
  } from './src/services/purposeGate.js';
import {
  recordOutcome,
  listOutcomes,
  outcomeStats,
  latestOutcome,
  type RecordOutcomeResult,
  } from './src/services/leadOutcomes.js';
import {
  getWeights,
  setWeights,
  scoreLead,
  scoreLeadForLead,
  explainPriority,
  type SetWeightsResult,
  } from './src/services/leadPrioritization.js';
import type { LeadSignals, WeightSettings } from './src/services/leadPrioritization.js';
import {
  createRequest,
  correctData,
  deleteData,
  listRequests,
  accessReport,
  fulfilRequest,
  refuseRequest,
  ensurePrivacyRequestsSchema,
  PRIVACY_REQUEST_TYPES,
  PRIVACY_REQUEST_STATUSES,
  type CreateRequestResult,
  type RequestResult,
  type AccessReport,
  type RequestListFilters,
} from './src/services/privacyRequests.js';
import { describeBrainSlot } from './src/services/brainSlot.js';
import { ensureSchema as ensureMemorySchema } from './src/services/memoryTiers.js';
import { beginRunReport, recordStage, finishRunReport, summarise } from './src/services/observability.js';
import { createInterview, nextQuestion, answer, buildCard, validateCard } from './src/services/companyInterview.js';
import { huntExecutives } from './src/services/linkedinHunter.js';
import { fetchWathqLead } from './src/services/wathqService.js';
import { huntOrchestrate, type OrchestrateInput } from './src/services/huntOrchestrator.js';
import { computeMeetingReady, MEETING_READY_THRESHOLD } from './src/services/meetingReady.js';
import { seedCaseStudyLeads } from './src/services/firstBootSeed.js';
import { tripleVerify } from './src/services/sovereignVerifier.js';
import { createModelSettingsRouter, decryptApiKey as decryptStoredApiKey } from './src/services/modelSettingsRoutes.js';
import { createModelCatalogRouter } from './src/services/modelCatalogRoutes.js';
import { createDatasetRouter } from './src/services/datasetRoutes.js';
import { createMcpRouter } from './src/mcp/router.js'; // L3.2: MCP tool surface (LJ-044)
import { ensureMcpSchema } from './src/mcp/credentials.js'; // L3.3: MCP credential + audit tables (idempotent)
import { ensureMcpAuditSchema, runAudited, recordRefusal } from './src/mcp/audit.js'; // L9.15: single audit mechanism
import { craftOutreach, type LeadProfile, type OutreachContext } from './src/services/visionStrategist.js';
import { ProtocolManager, type ClassifyOptions } from './src/services/protocolManager.js';
import { verifyEmailSMTP, verifyPhoneHLR, verifyRegionalHQ } from './src/services/jinHandsVerifier.js';
import { getHuntBus } from './src/services/jinHuntStream.js';
import {
  initIntelligenceSchema,
  setIntelligenceDatabase,
  updateLeadIntelligence,
  getLeadPipeline,
  getPipelineView,
  getLeadScore,
  getNextAction,
  trackRelationship,
  getRelationshipHistory,
  calculateEngagementMetrics,
  processHuntResult,
  processOutreachSent,
  processReplyReceived,
  updateVisionAlignment,
  getPipelineMetrics,
  type UpdateIntelligenceInput
} from './src/services/intelligenceHub.js';

// ── L2.1: Express 4 async rejection propagation (vendored express-async-errors v3.1.1, MIT) ──
// Express 4 does not catch async handler rejections. This replicates the
// upstream patch (same algorithm, same MIT licence) so every Layer/Router
// handler is wrapped: the wrapper preserves fn.length and forwards a
// rejected promise to next(err), where the global error middleware
// answers with the stable { error, code } JSON shape.
const nodeRequire = createRequire(import.meta.url);
const LayerModule: any = nodeRequire("express/lib/router/layer");
const RouterModule: any = nodeRequire("express/lib/router");

const last = (arr: any[] = []) => arr[arr.length - 1];
const noop = Function.prototype;

function copyFnProps(oldFn: any, newFn: any): any {
  Object.keys(oldFn).forEach((key: string) => {
    newFn[key] = oldFn[key];
  });
  return newFn;
}

function wrapAsyncLayerHandle(fn: any): any {
  const newFn = function newFn(this: any, ...args: any[]): any {
    const ret = fn.apply(this, args);
    const next = (args.length === 5 ? args[2] : last(args)) || noop;
    if (ret && typeof ret.catch === "function") {
      ret.catch((err: any) => next(err));
    }
    return ret;
  };
  Object.defineProperty(newFn, "length", {
    value: fn.length,
    writable: false,
  });
  return copyFnProps(fn, newFn);
}

function patchRouterParam(): void {
  const originalParam = RouterModule.prototype.constructor.param;
  RouterModule.prototype.constructor.param = function param(this: any, name: any, fn: any) {
    fn = wrapAsyncLayerHandle(fn);
    return originalParam.call(this, name, fn);
  };
}

Object.defineProperty(LayerModule.prototype, "handle", {
  enumerable: true,
  get(this: any) {
    return this.__handle;
  },
  set(fn: any) {
    this.__handle = wrapAsyncLayerHandle(fn);
  },
});

patchRouterParam();

// Honour DOTENV_CONFIG_PATH when set: throwaway test servers point it at a
// nonexistent file so no real .env (and therefore no real mail credential)
// is read. Plain dotenv.config() ignores that variable — it is only honoured
// by the dotenv/config preload entry — so without this the child servers
// silently reloaded app/.env and inherited its SMTP/AgentMail configuration.
// Unset (production) keeps the default .env behaviour unchanged.
dotenv.config(process.env.DOTENV_CONFIG_PATH ? { path: process.env.DOTENV_CONFIG_PATH } : undefined);

// AI-backed routes must fail closed with 503 when the configured provider is
// missing/unreachable (CI has no model key). Do not report that as a 500 server
// fault. Reuse this helper at every provider-dependent route boundary.
function isProviderUnavailable(error: unknown): boolean {
  const message = String(
    error && typeof error === 'object' && 'message' in error ? (error as { message: unknown }).message : error
    ?? ''
  ).toLowerCase();
  // Schema/config faults are server bugs (500), not provider unavailability.
  if (/no such (column|table)|syntax error/.test(message)) return false;
  return /(api[_ -]?key|not configured|missing.{0,20}key|unauthori[sz]ed|provider.{0,20}(unavailable|not available)|ollama.{0,20}(not|fail)|econnrefused|fetch failed|model.{0,20}not found)/.test(message);
}

function providerErrorResponse(res: any, error: unknown, message: string) {
  // This function SENDS the reply (it is not a body builder), and it is passed as
  // an argument at :4668/:5440 and used bare at :6520. Guard it here so a reply
  // already sent by the handler or by any wrapper cannot raise ERR_HTTP_HEADERS_SENT.
  if (res.headersSent || res.writableEnded) return;
  // L4.3: a budget/attribution refusal is a 402 with the typed code, not a 500.
  if (error instanceof UsageError) {
    return res.status(402).json({ error: error.message, code: error.code });
  }
  if (isProviderUnavailable(error)) {
    return res.status(503).json({ error: 'AI provider unavailable', code: 'provider_unavailable' });
  }
  return res.status(500).json({ error: 'Internal Server Error', code: 'internal_error' });
}

// --- FOUNDER MODE Configuration ---
const FOUNDER_EMAIL = process.env.FOUNDER_EMAIL || '';
// Honest founder check in every mode. This previously returned true for
// everyone under NODE_ENV=test (e32781f) to make the auth limiter skip the
// suite — but that also registered every test user as founder/admin with no
// trial-credit grant and bypassed every credit/admin gate, breaking the
// credit-integrity and admin-gate suites. The limiter no longer needs it:
// it is not applied at all in test mode, and its skip predicate already
// returns true there directly.
const isFounder = (email?: string | null) =>
  !!FOUNDER_EMAIL && typeof email === 'string' && email.toLowerCase() === FOUNDER_EMAIL.toLowerCase();

/** Thrown by the auth limiter's skip predicate on malformed input (HTTP 400). */
class RateLimitSkipError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitSkipError';
  }
}

// ── Observability: redacted structured JSON logs with size-based rotation ────
// Every console call is mirrored as one JSON line. Founder email addresses,
// token-shaped values and credential-shaped keys are redacted before anything
// reaches stdout or the file. Error objects are reduced to name, message and
// code (see redactLogValue) so failures stay diagnosable.
const LOG_FILE = process.env.LEADJIN_LOG_FILE
  ? path.resolve(process.env.LEADJIN_LOG_FILE)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../logs/leadjin/server.jsonl');
const LOG_MAX_BYTES = Math.max(1024 * 1024, parseInt(process.env.LEADJIN_LOG_MAX_BYTES || '', 10) || 10 * 1024 * 1024);
const LOG_MAX_FILES = Math.max(1, parseInt(process.env.LEADJIN_LOG_MAX_FILES || '', 10) || 5);
const FOUNDER_EMAIL_RE = FOUNDER_EMAIL
  ? new RegExp(FOUNDER_EMAIL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  : null;
const SENSITIVE_KEY_RE = /^(password|passwd|secret|token|authorization|api[_-]?key|cookie|set-cookie)$/i;
// L1.5: a string log arg may still embed a URL carrying ?token=/reset= values.
// Redact those query values so no raw bearer secret (session, reset, stream
// ticket) ever reaches the access log surface, whatever call site logs it.
function redactTokenQueryValues(value: string): string {
  return value
    .replace(/([?&](?:token|reset|ticket)=)[^&\s"'<]+/gi, '$1[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[redacted]');
}

function redactLogValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value instanceof Error) {
    // A raw Error object carries no enumerable fields (message/name/code are
    // non-enumerable), so logging it verbatim hid every failure behind
    // "[Error redacted]" — including the test-mode database-init failure that
    // silently degraded the gate run to an empty in-memory schema. Reduce it
    // to a safe, diagnosable form instead: name, code and the message passed
    // through the same string redaction, truncated. No stack (paths only, no
    // diagnostic value beyond the message).
    const code = (value as { code?: unknown }).code;
    const noFounder = FOUNDER_EMAIL_RE ? value.message.replace(FOUNDER_EMAIL_RE, '[redacted-founder-email]') : value.message;
    const message = redactTokenQueryValues(noFounder).slice(0, 500);
    return `${value.name}: ${message}${typeof code === 'string' && code ? ` (code=${code})` : ''}`;
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') {
    const noFounder = FOUNDER_EMAIL_RE ? value.replace(FOUNDER_EMAIL_RE, '[redacted-founder-email]') : value;
    return redactTokenQueryValues(noFounder);
  }
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return '[Buffer redacted]';
  if (value instanceof Date) return value.toISOString();
  if (depth > 4) return '[truncated]';
  if (seen.has(value as object)) return '[circular]';
  seen.add(value as object);
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((v) => redactLogValue(v, depth + 1, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as object)) {
    out[key] = SENSITIVE_KEY_RE.test(key) ? '[redacted]' : redactLogValue(v, depth + 1, seen);
  }
  return out;
}

let logFileSize = 0;
try {
  mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  logFileSize = statSync(LOG_FILE).size;
} catch {
  logFileSize = 0;
}

function rotateLogFile(): void {
  for (let i = LOG_MAX_FILES - 1; i >= 1; i--) {
    try {
      if (existsSync(`${LOG_FILE}.${i}`)) renameSync(`${LOG_FILE}.${i}`, `${LOG_FILE}.${i + 1}`);
    } catch { /* rotation is best-effort */ }
  }
  try { renameSync(LOG_FILE, `${LOG_FILE}.1`); } catch { /* no active file yet */ }
  logFileSize = 0;
}

function structuredLog(level: string, args: unknown[]): unknown[] {
  const safe = args.map((arg) => redactLogValue(arg));
  try {
    const message = safe.map((part) => {
      if (typeof part === 'string') return part;
      try { return JSON.stringify(part) ?? ''; } catch { return '[unserializable]'; }
    }).join(' ');
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      service: 'leadjin',
      pid: process.pid,
      message,
    }) + '\n';
    const bytes = Buffer.byteLength(line, 'utf8');
    if (logFileSize + bytes > LOG_MAX_BYTES) rotateLogFile();
    mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, line, 'utf8');
    logFileSize += bytes;
  } catch {
    // Logging must never take the service down.
  }
  return safe;
}

const nativeConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};
console.log = (...args: unknown[]) => { nativeConsole.log(...structuredLog('info', args)); };
console.info = (...args: unknown[]) => { nativeConsole.info(...structuredLog('info', args)); };
console.warn = (...args: unknown[]) => { nativeConsole.warn(...structuredLog('warn', args)); };
console.error = (...args: unknown[]) => { nativeConsole.error(...structuredLog('error', args)); };

const APP_VERSION = (() => {
  if (process.env.LEADJIN_VERSION) return process.env.LEADJIN_VERSION;
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    return String(pkg.version || 'unknown');
  } catch {
    return 'unknown';
  }
})();

// Constant-time comparison for the shared admin secret. Hashing first means a
// same-length digest is compared regardless of the caller-supplied length.
function safeSecretEqual(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || !expected) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

// Constant-time compare of two secrets: SHA-256 both to fixed-length
// buffers and hand them to the MCP module's safeEqualHex (timingSafeEqual),
// so no string equality and no length short-circuit on the token.
function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// --- Subscription Status Helper ---
function getSubscriptionStatus(user: any): { status: 'trial' | 'trial_expired' | 'pro' | 'founder'; daysLeft: number; isActive: boolean } {
  if (isFounder(user.email) || user.is_founder) {
    return { status: 'founder', daysLeft: -1, isActive: true };
  }
  if (user.subscription_plan === 'pro') {
    if (user.subscription_expires_at) {
      const expires = new Date(user.subscription_expires_at);
      if (expires > new Date()) {
        return { status: 'pro', daysLeft: Math.ceil((expires.getTime() - Date.now()) / 86400000), isActive: true };
      }
    } else {
      return { status: 'pro', daysLeft: -1, isActive: true };
    }
  }
  if (user.trial_ends_at) {
    const trialEnd = new Date(user.trial_ends_at);
    const daysLeft = Math.ceil((trialEnd.getTime() - Date.now()) / 86400000);
    if (daysLeft > 0) {
      return { status: 'trial', daysLeft, isActive: true };
    }
  }
  return { status: 'trial_expired', daysLeft: 0, isActive: false };
}

// --- N1: Islamic Calendar Configuration ---
// Update these dates yearly for accurate Ramadan/Eid detection
// OR use the dynamic Hijri approximation below (approximate, ±1-2 days)
const RAMADAN_CONFIG = {
  // 2026 dates (Ramadan 1447 ended Mar 2026)
  year: 2026,
  ramadanStart: '2026-02-18',
  ramadanEnd: '2026-03-19',
  eidStart: '2026-03-20',
  eidEnd: '2026-03-23',
  // Use dynamic Hijri approximation (±1-2 days accuracy)
  useDynamicCalc: true,
};

// Simple Hijri approximation (±1-2 days accuracy)
// Based on the fact that Islamic year is ~354 days, ~11 days shorter than Gregorian
function getApproximateHijriDate(gregorianDate: Date): { year: number; month: number; day: number } {
  // Reference: 2026-02-18 is expected to be ~1 Ramadan 1448
  const referenceDate = new Date('2026-02-18');
  const referenceHijri = { year: 1448, month: 1, day: 1 }; // 1 Ramadan 1448

  const diffMs = gregorianDate.getTime() - referenceDate.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  // Approximate Hijri days (354 days/year)
  const hijriDays = diffDays * (365 / 354);

  let newYear = referenceHijri.year;
  let newMonth = referenceHijri.month;
  let newDay = referenceHijri.day + Math.floor(hijriDays);

  // Normalize days/months
  const daysInMonth = 30; // Approximate (Hijri months alternate 29/30)
  while (newDay > daysInMonth) {
    newDay -= daysInMonth;
    newMonth++;
    if (newMonth > 12) {
      newMonth = 1;
      newYear++;
    }
  }
  while (newDay < 1) {
    newMonth--;
    if (newMonth < 1) {
      newMonth = 12;
      newYear--;
    }
    newDay += daysInMonth;
  }

  return { year: newYear, month: newMonth, day: newDay };
}

// Get Ramadan dates for current year (dynamic or fixed)
function getRamadanDatesForYear(year: number): { ramadanStart: Date; ramadanEnd: Date; eidStart: Date; eidEnd: Date } {
  if (!RAMADAN_CONFIG.useDynamicCalc) {
    // Use fixed config dates
    return {
      ramadanStart: new Date(RAMADAN_CONFIG.ramadanStart),
      ramadanEnd: new Date(RAMADAN_CONFIG.ramadanEnd),
      eidStart: new Date(RAMADAN_CONFIG.eidStart),
      eidEnd: new Date(RAMADAN_CONFIG.eidEnd),
    };
  }

  // Dynamic calculation: Ramadan is month 9 in Hijri calendar
  // Find approximate Gregorian date for 1 Ramadan of given year
  // 1 Ramadan 1448 ≈ 2026-02-18 (difference of ~33 Hijri years from 2026)
  const hijriYear = 1448 + (year - 2026);
  const approxStart = new Date(year, 1, 18); // Feb 18 baseline

  // Adjust for year offset (354-day Hijri year drifts ~11 days earlier each Gregorian year)
  const yearDiff = year - 2026;
  const driftDays = yearDiff * 11; // ~11 days earlier per year
  approxStart.setDate(approxStart.getDate() - driftDays);

  // Ramadan lasts 29-30 days, Eid is 1-3 days after
  const ramadanStart = new Date(approxStart);
  const ramadanEnd = new Date(ramadanStart);
  ramadanEnd.setDate(ramadanEnd.getDate() + 29); // 30 days of Ramadan

  const eidStart = new Date(ramadanEnd);
  eidStart.setDate(eidStart.getDate() + 1);
  const eidEnd = new Date(eidStart);
  eidEnd.setDate(eidEnd.getDate() + 3); // 4 days of Eid

  return { ramadanStart, ramadanEnd, eidStart, eidEnd };
}

// --- Startup validation ---
const REQUIRED_ENV: Record<string, string> = {
  MAIL_CRED_KEY: 'Email credential encryption will be disabled without MAIL_CRED_KEY',
};
let startupWarnings = 0;
for (const [key, impact] of Object.entries(REQUIRED_ENV)) {
  if (!process.env[key]) {
    console.warn(`[CONFIG] Missing ${key} — ${impact}`);
    startupWarnings++;
  }
}
if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
  console.warn('[CONFIG] Missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET — Gmail integration disabled');
}

// LEADJIN_ADMIN_SECRET is required for unsubscribe token security and for
// encrypting stored API keys. It is not optional: without it the server must
// refuse to boot rather than fall back to a known secret or plaintext storage.
class MissingAdminSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingAdminSecretError';
  }
}

function requireAdminSecret(): string {
  const secret = process.env.LEADJIN_ADMIN_SECRET;
  if (!secret) {
    throw new MissingAdminSecretError(
      'LEADJIN_ADMIN_SECRET is required: it signs unsubscribe tokens and encrypts stored API keys. ' +
        'Generate a strong random value (e.g. openssl rand -hex 32) and set it as LEADJIN_ADMIN_SECRET; ' +
        'the server refuses to start without it (no fallback secret, no plaintext storage).',
    );
  }
  return secret;
}

const ADMIN_SECRET = requireAdminSecret();

// B3: the product must never borrow the fleet .env for a provider key. A
// gateway deployment carries its own API_SERVER_KEY / LEADJIN_GATEWAY_API_KEY;
// without one, refuse to start with a named error instead of falling back to
// the fleet file (which the product no longer reads).
if (
  process.env.NODE_ENV !== 'test' &&
  LEADJIN_PROVIDER.trim() === 'gateway' &&
  !(process.env.API_SERVER_KEY || process.env.LEADJIN_GATEWAY_API_KEY || '').trim()
) {
  throw new Error(
    'gateway_key_missing: LEADJIN_PROVIDER=gateway requires API_SERVER_KEY ' +
      '(or LEADJIN_GATEWAY_API_KEY) in the app environment; the fleet .env is not read',
  );
}

/**
 * Mask an address in operator logs. The domain is kept (it is what makes a
 * deliverability or SMTP failure debuggable) but the local part is shortened,
 * so a log line or a captured request no longer hands over a personal address.
 */
function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

if (startupWarnings > 0) console.warn(`[CONFIG] ${startupWarnings} env var(s) missing. Check your .env file.`);

// Waterfall Enrichment Providers (optional — add API keys to enable)
// APOLLO_API_KEY - Apollo.io people enrichment (email + phone)
// SNOV_API_KEY + SNOV_API_SECRET - Snov.io email finder

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// --- PM2/TSX Path Resolution Fix ---
// When running via tsx under PM2, __dirname may resolve incorrectly.
// Use LEADJIN_PROJECT_ROOT env var if set, otherwise fallback to __dirname.
const PROJECT_ROOT = process.env.LEADJIN_PROJECT_ROOT || __dirname;

const app = express();

// LJ-14.2: start-time stamp so the error-boundary structured log can report a
// real duration_ms, plus request counting on response finish (the one place
// every outcome — success or error — is seen exactly once, so error_rate is
// truthful). Errors by code are recorded at the error handler below.
app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
  (req as any)[REQUEST_STARTED_AT] = Date.now();
  res.on('finish', () => {
    const routePattern = (req as any).route?.path as string | undefined;
    const metricRoute = `${req.method} ${((req.baseUrl ?? '') + (routePattern ?? '')) || 'unmatched'}`;
    metrics.recordRequest(metricRoute, res.statusCode);
  });
  next();
});
const PORT = parseInt(process.env.PORT || '3001', 10);

// Reverse-proxy trust: only the hops the operator names are trusted, and only
// then is the leftmost X-Forwarded-For entry used as the client address. With
// the default (empty) list no X-Forwarded-For is honoured, so a client that
// reaches the app directly cannot forge its IP to bypass the rate limiter or
// skew audit logs. Behind a proxy set LEADJIN_TRUSTED_PROXIES to the proxy's
// address (e.g. 127.0.0.1, or the docker gateway), never a wildcard.
const TRUSTED_PROXIES = new Set(
  (process.env.LEADJIN_TRUSTED_PROXIES || '')
    .split(',')
    .map((ip) => ip.trim())
    .filter(Boolean),
);
// Node reports the peer as ::ffff:a.b.c.d on dual-stack sockets; normalize so
// the operator's plain IPv4 entry still matches.
const isTrustedProxy = (ip: string | undefined) => {
  const raw = String(ip || '');
  const normalized = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  return TRUSTED_PROXIES.has(normalized);
};
app.set('trust proxy', isTrustedProxy);

// Security middleware - relaxed for Vite dev mode
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "blob:"], // unsafe-eval for Vite HMR, blob for workers
      styleSrc: ["'self'", "'unsafe-inline'", "https:"], // allow Google Fonts and other external styles
      styleSrcElem: ["'self'", "'unsafe-inline'", "https:"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
      connectSrc: process.env.NODE_ENV === 'production'
        ? ["'self'", process.env.APP_URL || ''].filter(Boolean)
        : ["'self'", "ws://localhost:*", "wss://localhost:*", "http://localhost:*", "https://localhost:*"],
      fontSrc: ["'self'", "data:", "https:"], // Google Fonts
      objectSrc: ["'none'"],
      upgradeInsecureRequests: null, // Must be null to disable — Helmet enables this by default
    },
  },
  hsts: false, // No HSTS — app served over HTTP on LAN
}));
// HSTS is only emitted on HTTPS. Behind the trusted proxy above, Express
// derives req.secure from X-Forwarded-Proto; a direct client cannot set it
// because its peer is not a trusted proxy. Helmet's own HSTS stays disabled.
app.use((req, res, next) => {
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
});

// CORS: explicit allowlist only — never reflect an arbitrary origin with credentials.
// LEADJIN_WEB_ORIGINS is a comma-separated list of permitted web origins;
// defaults to the production web app. The cors package (2.8.x) skips ALL CORS
// headers when the origin callback returns false, so unknown origins get no
// access-control-* headers at all, including no allow-credentials header.
// Preflight (OPTIONS) for allowed origins is still handled by this middleware.
app.use(cors({
  origin: (origin, callback) => {
    const allowlist = (process.env.LEADJIN_WEB_ORIGINS || 'https://leadjin.euphoriaexperiences.com')
      .split(',').map((o) => o.trim()).filter(Boolean);
    // Requests with no Origin header are not cross-origin; emit no CORS headers.
    if (!origin || !allowlist.includes(origin)) return callback(null, false);
    // Echo exactly the allowlisted value — never an arbitrary reflected origin.
    return callback(null, origin);
  },
  credentials: true
}));

app.use(express.json());

// Long-by-design routes: SSE streams and the discovery harvest (stage-by-stage
// Places + contact harvest + SMTP probes routinely exceed the 120 s cap). They
// keep their own stage timeouts; the global cap would answer 504 mid-run and the
// handler's later res.json would raise ERR_HTTP_HEADERS_SENT.
const LONG_ROUTE_PATTERNS = [
  /^\/api\/jin\/hunt\/stream$/,
  /^\/api\/leads\/harvest$/,
  /^\/api\/leads\/enrich(\/bulk|-v2(\/bulk)?)?$/,
  /^\/api\/leads\/upload-csv\/confirm$/,
  /^\/api\/verify-lead$/,
  /^\/api\/hunt$/,
  /^\/api\/hunt-orchestrate$/,
  /^\/api\/craft-outreach$/,
  /^\/api\/quotations\/suggest-price$/,
  /^\/api\/lead-score\/.+$/,
  /^\/api\/classify-reply$/,
  /^\/api\/service\/jin\//,
  // Medium-risk routes from the double-reply audit (risk class B): network/AI
  // work that can outlast the 120 s cap, so the global 504 must not pre-empt them.
  /^\/api\/leads\/enrich-waterfall$/,
  /^\/api\/leads\/upload-csv$/,
  /^\/api\/leads\/verify-website$/,
  /^\/api\/leads\/enrich-linkedin$/,
  /^\/api\/wathq\/[^\/]+$/,
  /^\/api\/hunt-wathq$/,
  /^\/api\/auth\/google\/callback$/,
  /^\/api\/auth\/google\/test$/,
  /^\/api\/proposals\/generate$/,
  /^\/api\/whatsapp\/send$/,
  /^\/api\/signals\/detect$/,
];

// ── Global request timeout ────────────────────────────────────────────────────
// Bounds every request. SSE streams are explicitly exempt because they are
// designed to stay open; all other routes get a 504 if they exceed the cap.
const REQUEST_TIMEOUT_MS = Math.max(1000, parseInt(process.env.LEADJIN_REQUEST_TIMEOUT_MS || '', 10) || 120000);
app.use((req, res, next) => {
  // Long-by-design routes: SSE streams and the discovery harvest (stage-by-stage
  // Places + contact harvest + SMTP probes routinely exceed the 120 s cap). They
  // keep their own stage timeouts; the global cap would answer 504 mid-run and
  // the handler's later res.json would raise ERR_HTTP_HEADERS_SENT.
  if (LONG_ROUTE_PATTERNS.some((re) => re.test(req.path))) return next();
  const timer = setTimeout(() => {
    if (res.headersSent || res.writableEnded) {
      (res as any).destroy?.();
      return;
    }
    res.status(504).json({ error: 'request timeout', timeoutMs: REQUEST_TIMEOUT_MS });
  }, REQUEST_TIMEOUT_MS);
  const clearTimer = () => clearTimeout(timer);
  res.once('finish', clearTimer);
  res.once('close', clearTimer);
  next();
});

/** Reply helper: a route may have been answered by the timeout middleware (or by a
 *  second code path) before the handler finishes. Never throw ERR_HTTP_HEADERS_SENT. */
const replyOnce = (res: express.Response) => (status: number, body: unknown) => {
  if (res.headersSent || res.writableEnded) return;
  res.status(status).json(body);
};

/** Same guard, but for handlers that must keep `res.send` semantics (the OAuth
 *  popup HTML page and the raw PNG tracking pixel). `res.json` would change the
 *  content type and body encoding of those replies. */
const replyOnceSend = (res: express.Response) => (status: number, body: unknown) => {
  if (res.headersSent || res.writableEnded) return;
  res.status(status).send(body as any);
};

// Fixed concurrency ceiling for the bulk-enrichment worker pool. Client input
// is clamped; it can never create more workers than this cap.
const BULK_ENRICH_MAX_CONCURRENCY = 5;

// --- Rate limiting configuration -------------------------------------------
// Production ceiling, unchanged: 100 requests per 15-minute window per client
// IP for both the auth limiter and the write limiter below. This is the value
// used whenever LEADJIN_RATE_LIMIT_MAX is unset.
const PRODUCTION_RATE_LIMIT_MAX = 100;

/**
 * Explicit, harness-owned override for the rate-limit ceiling.
 *
 * The intent is not inferred from NODE_ENV: the CI harness boots its throwaway
 * test server with LEADJIN_RATE_LIMIT_MAX set to a high ceiling, so a full suite
 * that registers and logs in many accounts from one IP is not stopped by the
 * production limit. It is read once, at module load, from process.env — never
 * from a request, header or body — and it may only RAISE the ceiling: a value
 * that is not a positive integer above PRODUCTION_RATE_LIMIT_MAX is ignored, so
 * the flag cannot lower or otherwise weaken production.
 *
 * Leave it unset in production: the ceiling stays exactly 100.
 */
const configuredRateLimitMax = Number(process.env.LEADJIN_RATE_LIMIT_MAX);
const RATE_LIMIT_MAX =
  Number.isFinite(configuredRateLimitMax) &&
  configuredRateLimitMax > PRODUCTION_RATE_LIMIT_MAX
    ? Math.floor(configuredRateLimitMax)
    : PRODUCTION_RATE_LIMIT_MAX;

// --- Rate Limiting for Auth Endpoints ---
// Strict limiter for login/register/password reset only (not for /me or /google/*)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: RATE_LIMIT_MAX,
  message: { error: 'Too many requests, please try again in 15 minutes.' },
  skip: (req) => {
    const email = req.body?.email;
    // A non-string email is a malformed request, not a founder. Throw a named
    // error instead of silently deciding the skip (the old predicate let a raw
    // TypeError escape as an unclassified 500).
    if (email !== undefined && email !== null && typeof email !== 'string') {
      throw new RateLimitSkipError(
        'rate_limit_skip_invalid_email: /api/auth/* body.email must be a string or omitted; ' +
          'refusing to decide the limiter skip silently',
      );
    }
    return isFounder(email);
  }
});
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/auth/forgot', authLimiter);
app.use('/api/auth/reset', authLimiter);

// --- Rate limiting for write endpoints (P01) ---
// These are the authenticated write routes that accept or spend client data:
// lead sync, CSV upload/enrichment, CRM push, verification and PDPL actions.
// They share one counter per client IP so a flood of any one of them cannot
// run unthrottled. It is a separate instance from authLimiter so that a
// login/reset flood cannot exhaust the write budget, and a single write flood
// cannot exhaust the auth budget.
// Test builds allow a high ceiling: the suite sends many writes through one
// process and must not depend on the production window. The ceiling comes from
// LEADJIN_RATE_LIMIT_MAX (see above); with no flag it stays at the production
// value of 100.
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: RATE_LIMIT_MAX,
  // Write verbs only. Several of these prefixes also own GET siblings
  // (/api/crm/status, /api/crm/history, /api/pdpl/check, /api/pdpl/send-sites)
  // that must stay readable; skipping GET/HEAD keeps the limit on writes.
  skip: (req) => req.method === 'GET' || req.method === 'HEAD',
  message: { error: 'Too many requests. Please wait a few minutes and try again.' }
});
// The six paths from the task, plus the handlers this build actually registers
// for them — the same per-route app.use shape as the auth block above. A listed
// string is a prefix, so /api/crm covers /api/crm/push and /api/pdpl covers
// /api/pdpl/basis and /withdraw. /api/leads/csv, /api/enrich and /api/verify
// are the task's canonical names: this build has no handler at those exact
// paths (it serves upload-csv, leads/enrich*, verify-lead), so they are mounted
// in case an alias or proxy uses them. No listed path is a prefix of another,
// so no request is counted twice.
app.use('/api/leads/sync', writeLimiter);
app.use('/api/leads/csv', writeLimiter);          // canonical name; no handler yet
app.use('/api/leads/upload-csv', writeLimiter);   // covers /confirm
app.use('/api/enrich', writeLimiter);             // canonical name; no handler yet
app.use('/api/leads/enrich', writeLimiter);
app.use('/api/leads/enrich-bulk', writeLimiter);
app.use('/api/leads/enrich-v2', writeLimiter);    // covers /bulk
app.use('/api/enrich-waterfall', writeLimiter);
app.use('/api/crm', writeLimiter);                // covers /api/crm/push
app.use('/api/verify', writeLimiter);             // canonical name; no handler yet
app.use('/api/verify-lead', writeLimiter);
app.use('/api/pdpl', writeLimiter);               // covers /basis and /withdraw

// L4.5: the public booking route is rate-bound per client IP. Same library and
// same app.use(prefix, limiter) shape as authLimiter/writeLimiter; a dedicated
// instance so a booking flood cannot spend the CRM write budget or exhaust the
// auth budget. Test builds keep a small, explicit ceiling so a burst is provable.
const bookingLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: process.env.NODE_ENV === 'test' ? 10 : 20,
  message: { error: 'Too many booking requests. Please wait a few minutes and try again.' },
});
// --- Rate limiting for the bounce/complaint webhook (L2.10) -------------------
// Providers retry a webhook when a delivery is slow or failed, and anyone
// holding the shared secret can replay it deliberately. Without a bound, a
// retry storm or a replay loop drives the soft-bounce counter and the queue
// cancellations again. Same pattern as the auth and write limiters above:
// express-rate-limit, one instance per route so the webhook budget is
// independent of authenticated writes. The ceiling is per IP per minute — wide
// enough for a single provider's retry burst, and a 429 makes the provider
// resend later rather than lose the event.
const WEBHOOK_RATE_LIMIT_MAX = 120;
const webhookLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: WEBHOOK_RATE_LIMIT_MAX,
  message: {
    error: 'webhook_rate_limited',
    message: 'Too many webhook events. Retry shortly; the provider will resend.',
  },
});
// Mounted before the route: a rejection never reaches the handler, so a 429
// neither consumes nor writes a dedupe/event record.
app.use("/api/webhooks/email-events", webhookLimiter);

// Liveness: proves the process is up and nothing about dependencies. It must
// stay 200 even when the database is unreachable, or an orchestrator would
// restart a healthy process on every database blip.
app.get("/api/health", createLivenessHandler({ version: APP_VERSION }));

// Readiness: 200 only when the database is reachable AND the schema is the
// version this build expects; otherwise 503 with a named reason. A fresh boot
// before the schema is applied, or with the database unreachable, reports
// ready=false here instead of a bare failure.
// Readiness: 200 only when the database answers SELECT 1 AND carries every
// table/column this build requires at the expected schema version; otherwise
// 503 with the failing dependency named. Checks are built from the live `db`
// handle via a getter (the handle is assigned during init below, after this
// route is registered). user_version alone is not enough — a wrong or
// half-migrated file can carry version 1 with a column dropped (L10.6).
const readinessChecks: ReadinessCheck[] = createDbReadinessChecks(() => db);

// LJ-14.2: keep the readiness gauge in step with the probe that just ran, so
// the not_ready alert evaluates live state, not a stale setter.
const readinessHandler = createReadinessHandler(readinessChecks);
app.get("/api/health/ready", (req, res, next) => {
  metrics.setReadiness(evaluateReadiness(readinessChecks).ready);
  readinessHandler(req, res, next);
});

// ===========================================================================
// wave2/w2-server — live provider health + scoped driver service token
//
// These are INFORMATIONAL / AUTHORIZATION utilities. Neither re-introduces a
// "dead key-gate": no route is refused because a provider key is missing. The
// key-gates were removed on purpose; AI calls always go through
// genaiClient.getGenAI(), which falls back to local Ollama when a keyed
// provider has no key. This probe reports what is ACTUALLY live so the UI can
// never show "not configured" falsely.
// ===========================================================================

// --- Live provider health --------------------------------------------------
// Mirrors genaiClient's provider/key/model resolution (including the key-free
// Ollama fallback and the lazy gateway-key read) without importing its private
// constants. Read-only: it never blocks or downgrades a request.
const HEALTH_PROVIDER_KEY_ENV: Record<string, string> = {
  gateway: '__gateway__',        // API_SERVER_KEY / LEADJIN_GATEWAY_API_KEY (env only)
  openrouter: 'OPENROUTER_API_KEY',
  together: 'TOGETHER_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  nous: 'NOUS_API_KEY',
  // 'ollama' needs no credential.
};
const HEALTH_PROVIDER_MODEL: Record<string, string> = {
  ollama: (process.env.LEADJIN_MODEL || 'gemma4:e4b').trim(),
  gateway: 'google/flash-2.5-flash-lite',
  openrouter: (process.env.LEADJIN_OPENROUTER_MODEL || 'openrouter/auto').trim(),
  together: (process.env.LEADJIN_TOGETHER_MODEL || 'Qwen/Qwen3-8B').trim(),
  nvidia: (process.env.LEADJIN_NVIDIA_MODEL || 'meta/llama-3.1-8b-instruct').trim(),
  nous: (process.env.LEADJIN_NOUS_MODEL || 'stepfun/step-3.7-flash:free').trim(),
};

let _healthGatewayKey: string | undefined;
function healthGatewayKey(): string {
  if (_healthGatewayKey !== undefined) return _healthGatewayKey;
  // The app's own key only. The fleet .env is never read.
  const k = (process.env.API_SERVER_KEY || process.env.LEADJIN_GATEWAY_API_KEY || '').trim();
  _healthGatewayKey = k;
  return _healthGatewayKey;
}

function resolveProviderHealthInput(): ProviderHealthInput {
  const configuredProvider = (process.env.LEADJIN_PROVIDER || 'ollama').toLowerCase();
  const localModelSetting = process.env.LEADJIN_LOCAL_MODEL || '';
  const localAllowed =
    localModelSetting.trim().toLowerCase() === 'on' || process.env.NODE_ENV === 'test';
  const keyEnvName =
    configuredProvider === 'gateway'
      ? 'API_SERVER_KEY'
      : (HEALTH_PROVIDER_KEY_ENV[configuredProvider] ?? null);
  const keyFound =
    configuredProvider === 'ollama'
      ? true
      : configuredProvider === 'gateway'
        ? !!healthGatewayKey()
        : !!(keyEnvName && (process.env[keyEnvName] || '').trim());
  // Mirror genaiClient.createGenAIClient: a keyed free provider with no key
  // falls back to local Ollama only when local models are allowed; the
  // gateway never silently downgrades. Otherwise the configured provider
  // stands and the health report names the missing key env var.
  let provider = configuredProvider;
  if (
    configuredProvider !== 'ollama' &&
    configuredProvider !== 'gateway' &&
    !keyFound &&
    localAllowed &&
    keyEnvName
  ) {
    provider = 'ollama';
  }
  return {
    configuredProvider,
    provider,
    model: HEALTH_PROVIDER_MODEL[provider] || HEALTH_PROVIDER_MODEL.ollama,
    keyPresent: provider === 'ollama' ? true : keyFound,
    keyRequired: provider !== 'ollama',
    keyEnvName: provider === 'ollama' ? null : keyEnvName,
    localModelSetting,
    nodeEnv: process.env.NODE_ENV,
  };
}

// Bounded provider probe: one cheap GET (model list / ollama tags), 750 ms
// timeout, result cached 5 s so polling the endpoint stays cheap. Only the
// error class can reach the response body — never a message or a key.
const PROVIDER_PROBE_URL: Record<string, string> = {
  ollama: 'http://localhost:11434/api/tags',
  gateway: 'http://127.0.0.1:8645/v1/models',
  openrouter: 'https://openrouter.ai/api/v1/models',
  together: 'https://api.together.xyz/v1/models',
  nvidia: 'https://integrate.api.nvidia.com/v1/models',
  nous: 'https://inference-api.nousresearch.com/v1/models',
};
const providerProbeCache = new Map<string, { at: number; result: ProviderProbeResult }>();

async function probeLiveProvider(input: ProviderHealthInput): Promise<ProviderProbeResult> {
  const cacheKey = `${input.configuredProvider}->${input.provider}`;
  const cached = providerProbeCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 5000) return cached.result;
  const url = PROVIDER_PROBE_URL[input.provider];
  let result: ProviderProbeResult;
  if (!url) {
    result = { ok: false, errorClass: 'unknown_provider' };
  } else {
    const headers: Record<string, string> = {};
    const key =
      input.provider === 'gateway'
        ? healthGatewayKey()
        : input.keyEnvName
          ? (process.env[input.keyEnvName] || '').trim()
          : '';
    if (key) headers.Authorization = `Bearer ${key}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(750), headers });
      await res.body?.cancel().catch(() => undefined);
      result = res.ok ? { ok: true } : { ok: false, errorClass: `HTTP_${res.status}` };
    } catch (error) {
      result = { ok: false, errorClass: sanitizeErrorClass(error) };
    }
  }
  providerProbeCache.set(cacheKey, { at: Date.now(), result });
  return result;
}

app.get("/api/health/provider", createProviderHealthHandler({
  resolveInput: resolveProviderHealthInput,
  probe: probeLiveProvider,
}));

// --- Scoped driver service token ------------------------------------------
// The app ISSUES a short-lived, HMAC-signed token to a trusted agent (Jin) and
// VERIFIES it when that agent drives the app's own API. Tokens are scoped
// (e.g. 'jin:drive') and expiring. This is an authorization channel, NOT a
// provider key-gate: it does not gate normal user or AI traffic.
const serviceTokenSecret = (): string => ADMIN_SECRET; // ADMIN_SECRET is validated at startup (requireAdminSecret); no fallback to empty secret

interface ServiceTokenPayload {
  sub: string;
  scopes: string[];
  iat: number;
  exp: number;
  jti: string;
}

function b64urlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(input: string): string {
  const pad = input.length % 4 ? '='.repeat(4 - (input.length % 4)) : '';
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8');
}
function signServiceTokenPart(data: string): string {
  return b64urlEncode(createHmac('sha256', serviceTokenSecret()).update(data).digest());
}

function issueServiceToken(identity: string, scopes: string[], ttlSeconds = 3600): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: ServiceTokenPayload = {
    sub: identity,
    scopes: [...new Set(scopes)],
    iat: now,
    exp: now + ttlSeconds,
    jti: randomUUID(),
  };
  const body = b64urlEncode(JSON.stringify(payload));
  return `${body}.${signServiceTokenPart(body)}`;
}

function verifyServiceToken(token: string | undefined | null, requiredScope?: string): ServiceTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = signServiceTokenPart(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let payload: ServiceTokenPayload;
  try {
    payload = JSON.parse(b64urlDecode(body));
  } catch { return null; }
  if (!payload || typeof payload.exp !== 'number' || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  if (!Array.isArray(payload.scopes) || typeof payload.sub !== 'string') return null;
  if (requiredScope && !payload.scopes.includes(requiredScope)) return null;
  return payload;
}

function serviceTokenFromRequest(req: express.Request): string | undefined {
  const h = req.headers['x-service-token'];
  if (typeof h === 'string' && h.trim()) return h.trim();
  const auth = req.headers.authorization;
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim() || undefined;
  return undefined;
}

// Express guard for service-owned routes only — never attached to user routes.
function requireServiceScope(scope: string) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const payload = verifyServiceToken(serviceTokenFromRequest(req), scope);
    if (!payload) return res.status(401).json({ error: `service token with scope '${scope}' required` });
    (req as any).service = payload;
    next();
  };
}

// Scopes the app will mint. The only scope the codebase issues is 'jin:drive';
// the issue route refuses anything else so a caller cannot widen a token past
// what the rest of the app actually implements.
const SERVICE_TOKEN_SCOPES = ['jin:drive'] as const;

function isAllowedServiceScope(scope: string): boolean {
  return (SERVICE_TOKEN_SCOPES as readonly string[]).includes(scope);
}

// ISSUE: caller proves it holds the app admin secret (Jin's service credential).
app.post('/api/service-token/issue', (req, res) => {
  const secret = process.env.LEADJIN_ADMIN_SECRET;
  if (!secret || !safeSecretEqual(req.headers['x-admin-secret'], secret)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const identity = (req.body?.identity || 'jin').toString().slice(0, 64) || 'jin';
  const requested = Array.isArray(req.body?.scopes)
    ? req.body.scopes.map((s: any) => String(s).slice(0, 48))
    : [];
  const requestedScopes: string[] = requested.length ? requested : [...SERVICE_TOKEN_SCOPES];
  const deniedScopes = requestedScopes.filter((scope) => !isAllowedServiceScope(scope));
  if (deniedScopes.length > 0) {
    return res.status(400).json({
      error: 'scope not allowed',
      denied: deniedScopes,
      allowed: [...SERVICE_TOKEN_SCOPES] as string[],
    });
  }
  const scopes = [...new Set(requestedScopes)];
  const ttl = Math.min(Math.max(parseInt(req.body?.ttlSeconds, 10) || 3600, 60), 86400);
  const token = issueServiceToken(identity, scopes, ttl);
  const payload = verifyServiceToken(token);
  res.json({
    token,
    tokenType: 'Bearer',
    identity,
    scopes,
    expiresIn: ttl,
    expiresAt: payload ? new Date(payload.exp * 1000).toISOString() : undefined,
  });
});

// VERIFY: introspect a presented token without gating any other route.
app.post('/api/service-token/verify', (req, res) => {
  const payload = verifyServiceToken(serviceTokenFromRequest(req));
  if (!payload) return res.status(401).json({ valid: false, error: 'invalid or expired service token' });
  res.json({
    valid: true,
    identity: payload.sub,
    scopes: payload.scopes,
    expiresAt: new Date(payload.exp * 1000).toISOString(),
  });
});

// Example service-owned route showing verification in force (no gate elsewhere).
app.get('/api/service/jin/ping', requireServiceScope('jin:drive'), (req, res) => {
  res.json({
    status: 'ok',
    service: (req as any).service?.sub,
    scopes: (req as any).service?.scopes,
    timestamp: new Date().toISOString(),
  });
});

// --- Jin fixed action routes (handles pushed through the app API) ---
// Each is gated by requireServiceScope('jin:drive') and delegates to the
// existing jin services where they exist.
// Fixed action set: hunt.start, hunt.status, lead.verify

// Start a new hunt (sector/geo discovery + assembly) via the existing
// huntOrchestrator service.
app.post('/api/service/jin/hunt.start', requireServiceScope('jin:drive'), async (req, res) => {
  const { sector, geo, count } = req.body || {};
  if (!sector || !geo) return res.status(400).json({ error: 'sector and geo are required' });
  try {
    const result = await huntOrchestrate(
      { sector: String(sector).trim(), geo: String(geo).trim(), count: typeof count === 'number' ? count : 3 },
      { fetchWathqLead, enrichContact: (await import('./src/services/contactEnrichment.js')).enrichContact, db },
    );
    replyOnce(res)(200, { success: true, result });
  } catch (error: any) {
    replyOnce(res)(500, { error: error.message || 'Hunt start failed' });
  }
});

// Live hunt status via the shared in-process hunt bus
// (exported from jinHuntStream.ts).
app.get('/api/service/jin/hunt.status', requireServiceScope('jin:drive'), async (req, res) => {
  const bus = getHuntBus();
  let started = 0;
  let done = 0;
  let errored = 0;
  let currentRunId: string | null = null;
  let eventCount = 0;
  // The shared hunt bus has no terminal event, so a quiet hunt would hold this
  // request open past the global request cap and reply after it. Bound the drain.
  const drainDeadline = Date.now() + 5_000;
  for await (const event of bus) {
    if (eventCount >= 128) break;
    if (Date.now() > drainDeadline) break;
    eventCount++;
    if (event.kind === 'start') { started++; currentRunId = event.runId; }
    if (event.kind === 'done') { done++; }
    if (event.kind === 'error') { errored++; }
  }
  replyOnce(res)(200, {
    status: 'ok',
    runId: currentRunId,
    started,
    done,
    errored,
    eventCount,
  });
});

// Verify a lead's contact channels via the existing jinHandsVerifier services.
app.post('/api/service/jin/lead.verify', requireServiceScope('jin:drive'), async (req, res) => {
  const { email, phone, domain, companyName, claimedLocation } = req.body || {};
  if (!email && !phone && !domain) {
    return res.status(400).json({ error: 'email, phone, or domain is required' });
  }
  try {
    const results: Record<string, any> = {};
    if (email) {
      results.email = await verifyEmailSMTP(String(email), db);
    }
    if (phone) {
      results.phone = await verifyPhoneHLR(String(phone), db);
    }
    if (domain && companyName) {
      results.location = await verifyRegionalHQ(String(domain), String(companyName), String(claimedLocation || ''));
    }
    replyOnce(res)(200, { success: true, results });
  } catch (error: any) {
    replyOnce(res)(500, { error: error.message || 'Lead verification failed' });
  }
});

// --- Database Setup (CRM & Email Queue) ---
let db: Database.Database;
try {
  const dbFile = process.env.DATABASE_PATH || process.env.DB_PATH || "leadjin.db";
  let existedBefore = false;
  let sizeBefore = 0;
  try {
    const fs = require('node:fs');
    if (fs.existsSync(dbFile)) {
      existedBefore = true;
      sizeBefore = fs.statSync(dbFile).size;
    }
  } catch { /* stat failure is treated as a fresh path */ }
  db = new Database(dbFile);
  // Enable WAL mode for better concurrent write performance
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  // Refuse to serve a database whose schema has collapsed (see dbGuard.ts).
  assertDatabaseIntact(db, dbFile, existedBefore, sizeBefore);
  console.log("Database initialized successfully (WAL mode enabled).");
} catch (error) {
  console.error("Failed to initialize database:", error);
  // In production, crash on DB failure. Only use in-memory for test environment
  const explicitDbPath = process.env.DATABASE_PATH || process.env.DB_PATH;
  if (process.env.NODE_ENV === 'production') {
    console.error('[FATAL] Database connection failed in production. Exiting.');
    process.exit(1);
  } else if (process.env.NODE_ENV === 'test' && explicitDbPath && explicitDbPath !== ':memory:') {
    // An explicitly configured database file that cannot be opened must fail
    // here, named, at the point of failure. Falling back to an empty
    // in-memory schema turned one real cause into dozens of unrelated
    // "no such table" test failures across the whole gate suite (L7.2 run
    // 48925803743). In-memory stays only for imports with no path configured.
    console.error(
      `[FATAL] Database failed to open at explicitly configured path ${explicitDbPath} in test mode. ` +
      'Refusing the in-memory fallback: it would serve an empty schema. Fix the path/file, then rerun.',
    );
    process.exit(1);
  } else if (process.env.NODE_ENV === 'test') {
    db = new Database(":memory:");
    console.warn("[TEST MODE] Falling back to in-memory database.");
  } else {
    console.error('[FATAL] Database connection failed. Set NODE_ENV=test to use in-memory fallback.');
    process.exit(1);
  }
}

// L4.2 — install the per-user usage tracker on the app database. Every
// genaiClient model call in this process now reserves budget and writes exactly
// one model_usage row attributed to the request's caller (see withUsageAccounting).
installModelUsage(db);

// Initialize tables first (all columns consolidated — fresh DB has complete schema).
// L7.2: rotating refresh tokens + PKCE/device-code schema and routes, mounted once.
ensureRotatingAuthSchema(db);
mountRotatingAuth(app, db);

// The Intelligence Hub schema/migrations run after CREATE TABLE leads; see below.

db.exec(`
  CREATE TABLE IF NOT EXISTS leads (
    lead_id TEXT PRIMARY KEY,
    user_id INTEGER,
    tenant_id INTEGER NOT NULL,
    name TEXT,
    title TEXT,
    company TEXT,
    email TEXT,
    phone TEXT,
    linkedin TEXT,
    twitter TEXT,
    website TEXT,
    industry TEXT,
    status TEXT DEFAULT 'NEW',
    lead_score INTEGER,
    vision_2030_score INTEGER,
    vision_2030_program TEXT,
    vision_2030_alignment TEXT,
    email_verified INTEGER DEFAULT 0,
    email_source TEXT DEFAULT 'ai',
    do_not_contact INTEGER DEFAULT 0,
    stage_entered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    verified_real INTEGER DEFAULT 0, meeting_ready INTEGER DEFAULT 0,
    provenance_url TEXT
  );

  CREATE TABLE IF NOT EXISTS email_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id TEXT,
    user_id INTEGER,
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT DEFAULT 'PENDING', -- PENDING, SENT, FAILED, CANCELLED
    attempt_count INTEGER DEFAULT 0,
    last_error TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    sent_at DATETIME,
    scheduled_at DATETIME,
    last_attempt_at DATETIME
  );

  CREATE TABLE IF NOT EXISTS email_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email_queue_id INTEGER NOT NULL,
    event_type TEXT NOT NULL, -- 'open', 'click'
    metadata TEXT, -- JSON: { url: '...' } for clicks
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS activity_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id TEXT,
    user_id INTEGER,
    type TEXT, -- EMAIL_SENT, STATUS_CHANGE, NOTE
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS email_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    name TEXT,
    subject TEXT,
    body TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, name)
  );

  CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id TEXT,
    user_id INTEGER,
    amount INTEGER, -- in cents
    currency TEXT DEFAULT 'SAR',
    status TEXT DEFAULT 'PENDING', -- PENDING, PAID, CANCELLED
    vat_rate REAL DEFAULT 0.15,
    vat_amount INTEGER DEFAULT 0,
    subtotal INTEGER DEFAULT 0,
    company_vat_number TEXT,
    payment_link TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id TEXT,
    user_id INTEGER,
    start_time DATETIME,
    end_time DATETIME,
    summary TEXT,
    status TEXT DEFAULT 'CONFIRMED',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS proposals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    lead_id TEXT,
    title TEXT,
    content TEXT, -- JSON blob: { intro, services[], pricing, terms, footer }
    status TEXT DEFAULT 'DRAFT',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS google_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER UNIQUE,
    user_email TEXT UNIQUE,
    user_name TEXT,
    access_token TEXT,
    refresh_token TEXT,
    expiry_date INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    api_key_hash TEXT,
    password_hash TEXT,
    subscription_plan TEXT DEFAULT 'free',
    subscription_expires_at DATETIME,
    monthly_searches_used INTEGER DEFAULT 0,
    monthly_searches_limit INTEGER DEFAULT 10,
    monthly_reset_date TEXT DEFAULT (strftime('%Y-%m', 'now')),
    tier TEXT DEFAULT 'basic',
    daily_quota INTEGER DEFAULT 50,
    daily_used INTEGER DEFAULT 0,
    quota_reset_date TEXT DEFAULT (date('now')),
    upgraded_at DATETIME,
    company_name TEXT,
    company_tagline TEXT,
    company_email TEXT,
    company_phone TEXT,
    company_website TEXT,
    company_address TEXT,
    company_logo TEXT,
    preferences TEXT DEFAULT '{}',
    plan TEXT DEFAULT 'free',
    is_founder INTEGER DEFAULT 0,
    is_admin INTEGER DEFAULT 0,
    ramadan_override INTEGER DEFAULT 0,
    api_key TEXT,
    trial_ends_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Mail account storage (L9.15): the mail routes write/read this table, but
  -- no schema path created it, so create/delete returned 500. Idempotent, same
  -- boot DDL as every other table.
  CREATE TABLE IF NOT EXISTS mail_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    address TEXT NOT NULL,
    smtp_host TEXT NOT NULL,
    smtp_pass_enc TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, address)
  );
  CREATE INDEX IF NOT EXISTS idx_mail_accounts_user ON mail_accounts (user_id);

  -- Harvest job ledger for the asynchronous hunt. One row per POST; the row
  -- moves running -> done | failed and is reaped if a process dies mid-flight.
  CREATE TABLE IF NOT EXISTS harvest_jobs (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    params TEXT,
    leads_json TEXT,
    leads_count INTEGER NOT NULL DEFAULT 0,
    engines_used TEXT,
    errors TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_harvest_jobs_user ON harvest_jobs(user_id, started_at);
  CREATE INDEX IF NOT EXISTS idx_harvest_jobs_reap ON harvest_jobs(status, started_at);

  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- L1.5: the credential itself is never kept here. token holds only a
    -- cleared placeholder (NULL on new rows) and token_hash holds the SHA-256
    -- of the presented bearer value; token is deliberately not UNIQUE because
    -- every row now shares the empty/NULL sentinel.
    token TEXT,
    token_hash TEXT UNIQUE,
    user_id INTEGER NOT NULL,
    expires_at DATETIME NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  -- Insert default template (global fallback)
  INSERT OR IGNORE INTO email_templates (user_id, name, subject, body) VALUES (
    NULL,
    'Default Outreach',
    'Partnership Opportunity: {{company}}',
    'Hi {{name}},\n\nI noticed {{company}} is doing some great work in {{industry}}.\n\nBest,\nLEADJIN'
  );

  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    -- L1.5: same as sessions — the raw token is never stored, only its SHA-256
    -- in token_hash. token is nullable and not UNIQUE for the same reason.
    token TEXT,
    token_hash TEXT UNIQUE,
    expires_at DATETIME NOT NULL,
    used INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS service_catalog (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    base_price REAL DEFAULT 0,
    currency TEXT DEFAULT 'SAR',
    category TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS email_sequences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT DEFAULT 'draft',
    steps_json TEXT NOT NULL,
    settings_json TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS sequence_enrollments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sequence_id INTEGER NOT NULL,
    lead_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    current_step INTEGER DEFAULT 0,
    status TEXT DEFAULT 'active',
    enrolled_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    next_send_at DATETIME,
    completed_at DATETIME,
    UNIQUE(sequence_id, lead_id)
  );

  CREATE TABLE IF NOT EXISTS outreach_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    message_type TEXT NOT NULL,
    subject TEXT,
    body TEXT NOT NULL,
    language TEXT DEFAULT 'en',
    status TEXT DEFAULT 'draft',
    sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS lead_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    original_outreach_id INTEGER,
    reply_body TEXT NOT NULL,
    category TEXT NOT NULL,
    confidence REAL DEFAULT 0,
    suggested_response TEXT,
    status TEXT DEFAULT 'pending',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// Email safety: hard email-keyed suppression table (blocks addresses with no lead row).
ensureSuppressionSchema(db);
// L1.5: add token_hash columns to sessions / password_reset_tokens and back-fill
// them from any plaintext rows (rehash migration). A live session presented
// after this boot keeps working: its hash column is filled here, and any row
// without one is rehashed on first use (see findByRawToken). Plaintext is
// cleared by the writers below; legacy reads clear it on rehash.
ensureHashedTokenSchema(db);
// L10.1: additive, idempotent boot guard. Adds any required column an existing
// database lacks (PRAGMA table_info then ALTER TABLE ADD COLUMN, one
// transaction). Never drops, renames or rewrites data; a complete no-op when
// every column is present. Logs the exact outcome for the evidence report.
{
  const bootColumns = ensureBootColumns(db);
  const added = bootColumns.filter((row) => row.action === 'added');
  const skipped = bootColumns.filter((row) => row.action === 'skipped-table-absent');
  const present = bootColumns.filter((row) => row.action === 'present');
  if (added.length > 0) {
    console.log(`[BootColumns] added: ${added.map((row) => `${row.table}.${row.column}`).join(', ')}`);
  }
  if (added.length === 0) {
    console.log(
      `[BootColumns] no-op: nothing to add (${present.length} present, ${skipped.length} table(s) absent)`,
    );
  } else if (skipped.length > 0) {
    console.log(
      `[BootColumns] skipped (table absent, created by migration/boot DDL): ${skipped
        .map((row) => row.table)
        .join(', ')}`,
    );
  }
}
// Autopilot v1 schema boot — idempotent CREATE TABLE IF NOT EXISTS, same DB handle.
ensureConsentSchema(db);
ensureAutopilotRunsSchema(db);
ensureDecisionInboxSchema(db);
ensureMemorySchema(db);

// Initialize the Intelligence Hub only after the core tables exist. When this
// ran before CREATE TABLE leads, every column migration logged "no such table:
// leads" on a fresh DB and the artisan outreach/reply/CRM routes returned 500
// with "no such column: <field>" errors.
initIntelligenceSchema(db);
setIntelligenceDatabase(db);

// Performance indexes for analytics queries
try { db.exec("CREATE INDEX IF NOT EXISTS idx_leads_user ON leads(user_id)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_leads_user_status ON leads(user_id, status)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(user_id, created_at)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_invoices_user ON invoices(user_id, status)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_email_queue_user ON email_queue(user_id, sent_at)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_activity_log_user ON activity_log(user_id, created_at)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_email_events_queue ON email_events(email_queue_id)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_sequences_user ON email_sequences(user_id, status)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_enrollments_sequence ON sequence_enrollments(sequence_id, status)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_enrollments_next_send ON sequence_enrollments(status, next_send_at)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings(user_id)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_bookings_lead ON bookings(lead_id)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_bookings_start ON bookings(start_time)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_outreach_lead ON outreach_messages(lead_id, user_id)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_outreach_sent ON outreach_messages(user_id, sent_at)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_replies_lead ON lead_replies(lead_id, user_id)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_replies_created ON lead_replies(user_id, created_at)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }

// Legacy migrations removed — all columns consolidated into CREATE TABLE above
// Foreign key enforcement (for data integrity)
db.pragma('foreign_keys = ON');

// Safe migrations for existing databases — add columns that may not exist yet
const safeMigrations = [
  // leads table columns that might be missing in old DBs
  "ALTER TABLE leads ADD COLUMN phone TEXT",
  "ALTER TABLE leads ADD COLUMN twitter TEXT",
  "ALTER TABLE leads ADD COLUMN website TEXT",
  "ALTER TABLE leads ADD COLUMN pain_signals TEXT",
  "ALTER TABLE leads ADD COLUMN outreach_sequence TEXT",
  "ALTER TABLE leads ADD COLUMN majlis_tips TEXT",
  "ALTER TABLE leads ADD COLUMN email_verified INTEGER DEFAULT 0",
  "ALTER TABLE leads ADD COLUMN email_source TEXT DEFAULT 'ai'",
  "ALTER TABLE leads ADD COLUMN do_not_contact INTEGER DEFAULT 0",
  "ALTER TABLE leads ADD COLUMN stage_entered_at DATETIME DEFAULT CURRENT_TIMESTAMP",
  // Task 1C: Website verification columns
  "ALTER TABLE leads ADD COLUMN website_verified INTEGER DEFAULT 0",
  "ALTER TABLE leads ADD COLUMN website_status INTEGER",
  // users table columns that might be missing in old DBs
  "ALTER TABLE users ADD COLUMN company_name TEXT",
  "ALTER TABLE users ADD COLUMN company_tagline TEXT",
  "ALTER TABLE users ADD COLUMN company_email TEXT",
  "ALTER TABLE users ADD COLUMN company_phone TEXT",
  "ALTER TABLE users ADD COLUMN company_website TEXT",
  "ALTER TABLE users ADD COLUMN company_address TEXT",
  "ALTER TABLE users ADD COLUMN company_logo TEXT",
  "ALTER TABLE users ADD COLUMN tier TEXT DEFAULT 'basic'",
  "ALTER TABLE users ADD COLUMN daily_quota INTEGER DEFAULT 50",
  "ALTER TABLE users ADD COLUMN daily_used INTEGER DEFAULT 0",
  "ALTER TABLE users ADD COLUMN quota_reset_date TEXT DEFAULT (date('now'))",
  "ALTER TABLE users ADD COLUMN upgraded_at DATETIME",
  "ALTER TABLE users ADD COLUMN preferences TEXT DEFAULT '{}'",
  "ALTER TABLE users ADD COLUMN plan TEXT DEFAULT 'free'",
  "ALTER TABLE users ADD COLUMN is_founder INTEGER DEFAULT 0",
  "ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0",
  "ALTER TABLE users ADD COLUMN ramadan_override INTEGER DEFAULT 0",
  "ALTER TABLE users ADD COLUMN api_key TEXT",
  // Artisan routes read this per user; without it a fresh DB throws
  // "no such column: gemini_api_key" and follow-up requests never respond.
  "ALTER TABLE users ADD COLUMN gemini_api_key TEXT",
  "ALTER TABLE users ADD COLUMN trial_ends_at DATETIME",
  // email_queue columns that might be missing
  "ALTER TABLE email_queue ADD COLUMN attempt_count INTEGER DEFAULT 0",
  "ALTER TABLE email_queue ADD COLUMN scheduled_at DATETIME",
  "ALTER TABLE email_queue ADD COLUMN sent_at DATETIME",
  "ALTER TABLE email_queue ADD COLUMN error TEXT",
  // Enrichment credit columns
  "ALTER TABLE users ADD COLUMN enrichment_credits INTEGER DEFAULT 0",
  "ALTER TABLE users ADD COLUMN enrichment_credits_used INTEGER DEFAULT 0",
  "ALTER TABLE leads ADD COLUMN company_x_handle TEXT",
  "ALTER TABLE leads ADD COLUMN company_snapchat TEXT",
  "ALTER TABLE leads ADD COLUMN company_tiktok TEXT",
  "ALTER TABLE leads ADD COLUMN whatsapp_verified INTEGER DEFAULT 0",
  "ALTER TABLE leads ADD COLUMN phone TEXT",
  "ALTER TABLE leads ADD COLUMN email_confidence REAL DEFAULT 0",
  // D5b: WATHQ provenance — verified_real (1 = production registry, 0 = sandbox/unknown)
  // and provenance_url (the WATHQ API call URL the lead was sourced from).
  "ALTER TABLE leads ADD COLUMN verified_real INTEGER DEFAULT 0",
  "ALTER TABLE leads ADD COLUMN provenance_url TEXT",
];

for (const migration of safeMigrations) {
  try {
    db.exec(migration);
  } catch (e: any) {
    // Column already exists — ignore
    if (!(e as Error).message?.includes('duplicate column')) {
      console.warn(`[Migration] ${migration}: ${(e as Error).message}`);
    }
  }
}
console.log('[Migration] Safe column migrations complete.');

// Pre-crawl database tables
initPreCrawlTables(db);

// Enrichment cache tables
initEnrichmentTables(db);



// Credit transaction log table
db.exec(`
  CREATE TABLE IF NOT EXISTS credit_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    type TEXT NOT NULL,
    description TEXT,
    reference_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);
try { db.exec("CREATE INDEX IF NOT EXISTS idx_credit_txn_user ON credit_transactions(user_id, created_at)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }

// Wire DB into enrichment engine
setDatabase(db);
initEnrichmentCredits(db);

// Intent signals table
db.exec(`
  CREATE TABLE IF NOT EXISTS intent_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id TEXT,
    company TEXT NOT NULL,
    signal_type TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    source TEXT,
    url TEXT,
    confidence INTEGER DEFAULT 50,
    detected_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    dismissed INTEGER DEFAULT 0,
    user_id INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_signals_lead ON intent_signals(lead_id);
  CREATE INDEX IF NOT EXISTS idx_signals_company ON intent_signals(company);
`);

// Backfill trial_ends_at for existing free users who don't have it set
try {
  db.prepare(`
    UPDATE users
    SET trial_ends_at = datetime(created_at, '+14 days'),
        subscription_plan = 'trial',
        monthly_searches_limit = -1
    WHERE subscription_plan = 'free'
      AND is_founder = 0
      AND trial_ends_at IS NULL
  `).run();
} catch (e: unknown) { /* already backfilled */ }

// WhatsApp Messages table
db.exec(`
  CREATE TABLE IF NOT EXISTS whatsapp_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    lead_id TEXT,
    wa_message_id TEXT UNIQUE,
    direction TEXT NOT NULL,
    phone TEXT NOT NULL,
    message_type TEXT,
    content TEXT,
    status TEXT DEFAULT 'sent',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);
try { db.exec("CREATE INDEX IF NOT EXISTS idx_wa_messages_lead ON whatsapp_messages(lead_id, user_id)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_wa_messages_wa_id ON whatsapp_messages(wa_message_id)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
console.log('[Migration] WhatsApp messages table ready.');

// WhatsApp Sequence tables
db.exec(`
  CREATE TABLE IF NOT EXISTS wa_sequences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT DEFAULT 'draft',
    steps_json TEXT NOT NULL,
    settings_json TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS wa_enrollments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sequence_id INTEGER NOT NULL,
    lead_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    current_step INTEGER DEFAULT 0,
    status TEXT DEFAULT 'active',
    enrolled_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    next_send_at DATETIME,
    completed_at DATETIME,
    UNIQUE(sequence_id, lead_id)
  );
`);
try { db.exec("CREATE INDEX IF NOT EXISTS idx_wa_sequences_user ON wa_sequences(user_id, status)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_wa_enrollments_seq ON wa_enrollments(sequence_id, status)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_wa_enrollments_next ON wa_enrollments(status, next_send_at)"); } catch (e: unknown) { console.error("[Migration] Index creation failed:", (e as Error).message); }
console.log('[Migration] WhatsApp sequence tables ready.');

// AI Price Suggestion cache (in-memory only, cleared on restart)
const priceSuggestionCache = new Map<string, { result: any; timestamp: number }>();
const PRICE_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

// Hijri Date Conversion Helper
function gregorianToHijri(date: Date): { year: number; month: number; day: number; formatted: string } {
  // Approximate conversion formula (good enough for most use cases)
  const gregYear = date.getFullYear();
  const gregMonth = date.getMonth() + 1;
  const gregDay = date.getDate();

  // Julian day number
  let jd = Math.floor((1461 * (gregYear + 4800 + Math.floor((gregMonth - 14) / 12))) / 4) +
           Math.floor((367 * (gregMonth - 2 - 12 * Math.floor((gregMonth - 14) / 12))) / 12) -
           Math.floor((3 * Math.floor((gregYear + 4900 + Math.floor((gregMonth - 14) / 12)) / 100)) / 4) +
           gregDay - 32075;

  // Approximate Hijri date
  let l = jd - 1948440 + 10632;
  let n = Math.floor((l - 1) / 10631);
  l = l - 10631 * n + 354;
  let j = (Math.floor((10985 - l) / 5316)) * (Math.floor((50 * l) / 17719)) + (Math.floor(l / 5670)) * (Math.floor((43 * l) / 15238));
  l = l - (Math.floor((30 - j) / 15)) * (Math.floor((17719 * j) / 50)) - (Math.floor(j / 16)) * (Math.floor((15238 * j) / 43)) + 29;

  const hijriMonth = Math.floor((24 * l) / 709);
  const hijriDay = l - Math.floor((709 * hijriMonth) / 24);
  const hijriYear = 30 * n + j - 30;

  // Arabic numerals
  const arabicDigits = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
  const toArabic = (n: number) => n.toString().split('').map(d => arabicDigits[parseInt(d)]).join('');

  return {
    year: hijriYear,
    month: hijriMonth,
    day: hijriDay,
    formatted: `${toArabic(hijriYear)}/${toArabic(hijriMonth).padStart(2, '٠')}/${toArabic(hijriDay).padStart(2, '٠')}`
  };
}

// --- Helpers ---
const hashPassword = async (pw: string) => bcrypt.hash(pw, 10);
const verifyPassword = async (pw: string, hash: string) => bcrypt.compare(pw, hash);

const getUserFromToken = (req: express.Request): any | null => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return null;
  const session = findByRawToken(db, 'sessions', token) as any;
  if (!session || isExpired(session.expires_at)) return null;
  return db.prepare("SELECT * FROM users WHERE id = ?").get(session.user_id);
};

const requireAuth = (req: express.Request, res: express.Response): any | null => {
  const user = getUserFromTokenCached(req);
  if (!user) {
    res.status(401).json({ error: "authentication required" });
    return null;
  }
  return user;
};

/**
 * R-04c — the only writer for an activity_log row that is attributed to a lead.
 *
 * Writes the row only when `leadId` exists and belongs to `userId`; returns
 * false (and writes nothing) for a foreign or unknown lead. The user id always
 * comes from the session and the lead id must be the caller's, so a route can
 * never turn a caller-supplied id into an audit entry on someone else's lead.
 * Callers that need a 404 before any other side effect must test the return
 * value (or the ownedLead check they already have) before writing.
 */
function logActivity(
  db: any,
  leadId: string | number | null | undefined,
  userId: number | string | null | undefined,
  type: string,
  description: string,
): boolean {
  if (leadId === null || leadId === undefined || userId === null || userId === undefined) return false;
  if (!ownedLead(db, String(leadId), Number(userId))) return false;
  db.prepare("INSERT INTO activity_log (lead_id, user_id, type, description) VALUES (?, ?, ?, ?)").run(
    String(leadId),
    Number(userId),
    type,
    description,
  );
  return true;
}

const resetMonthlyIfNeeded = (userId: number) => {
  const thisMonth = new Date().toISOString().slice(0, 7);
  db.prepare("UPDATE users SET monthly_searches_used = 0, monthly_reset_date = ? WHERE id = ? AND monthly_reset_date != ?")
    .run(thisMonth, userId, thisMonth);
};



// --- Session Cleanup Job ---
// LJ-011: the timer starts in startServer(); only the job body lives here.
function runSessionCleanup() {
  try {
    const result = db.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')").run();
    if (result.changes > 0) {
      console.log(`[SessionCleanup] Removed ${result.changes} expired sessions`);
    }
  } catch (e: any) {
    console.error('[SessionCleanup] Error:', (e as Error).message);
  }
}

// --- API Key Encryption ---
import { createCipheriv, createDecipheriv, scryptSync } from 'crypto';

const ADMIN_ENCRYPTION_KEY = scryptSync(ADMIN_SECRET, 'salt', 32);

const MAIL_CREDENTIALS_KEY = process.env.MAIL_CRED_KEY
  ? scryptSync(process.env.MAIL_CRED_KEY, 'mail-salt', 32)
  : null;

function encryptApiKey(key: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', ADMIN_ENCRYPTION_KEY, iv);
  let encrypted = cipher.update(key, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

function decryptApiKey(encryptedKey: string): string {
  // Rows written before this fix may be plaintext; migration must explicit.
  if (!encryptedKey.includes(':')) {
    throw new Error(
      'ApiKey is not encrypted (missing "version:key" prefix); run migration to encrypt stored keys.'
    );
  }
  const [ivHex, authTagHex, encrypted] = encryptedKey.split(':');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', ADMIN_ENCRYPTION_KEY, iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

function encryptMailCredentials(key: string): string {
  if (!MAIL_CREDENTIALS_KEY) return key; // Fallback if no MAIL_CRED_KEY set
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', MAIL_CREDENTIALS_KEY, iv);
  let encrypted = cipher.update(key, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

function decryptMailCredentials(encryptedKey: string): string {
  if (!MAIL_CREDENTIALS_KEY || !encryptedKey.includes(':')) return encryptedKey; // Fallback
  const [ivHex, authTagHex, encrypted] = encryptedKey.split(':');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', MAIL_CREDENTIALS_KEY, iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

// --- Email HTML Sanitization ---
const ALLOWED_TAGS = ['p', 'br', 'b', 'i', 'strong', 'em', 'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'span', 'div'];
const ALLOWED_ATTRS = ['href', 'target', 'style', 'class'];

function sanitizeHtml(html: string): string {
  // Simple HTML sanitization - remove all tags not in allowlist
  return html.replace(/<\/?([a-zA-Z0-9]+)([^>]*)>/g, (match, tagName, attrs) => {
    const lowerTag = tagName.toLowerCase();
    if (!ALLOWED_TAGS.includes(lowerTag)) {
      return ''; // Remove disallowed tags
    }

    // Parse and filter attributes
    const allowedAttrs: string[] = [];
    const attrRegex = /([a-zA-Z-]+)=["']([^"']*)["']/g;
    let attrMatch;
    while ((attrMatch = attrRegex.exec(attrs)) !== null) {
      const attrName = attrMatch[1].toLowerCase();
      const attrValue = attrMatch[2];
      if (ALLOWED_ATTRS.includes(attrName)) {
        if (attrName === 'href') {
          // Only allow http/https links
          if (attrValue.startsWith('http://') || attrValue.startsWith('https://') || attrValue.startsWith('mailto:')) {
            allowedAttrs.push(`${attrName}="${attrValue}"`);
          }
        } else {
          allowedAttrs.push(`${attrName}="${attrValue}"`);
        }
      }
    }

    const attrStr = allowedAttrs.length > 0 ? ' ' + allowedAttrs.join(' ') : '';
    return `<${match.startsWith('</') ? '/' : ''}${lowerTag}${attrStr}>`;
  });
}

// --- User Auth Routes ---

// Register new user with email + password
app.post("/api/auth/register", async (req, res) => {
  const { email: rawEmail, password } = req.body;
  const email = rawEmail?.toLowerCase().trim();
  if (!email || !password) return res.status(400).json({ error: "email and password required" });
  if (password.length < 8) return res.status(400).json({ error: "password must be at least 8 characters" });
  const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
  if (existing) return res.status(409).json({ error: "email already registered" });

  const password_hash = await hashPassword(password);
  const founder = isFounder(email);

  // Founder gets instant elevation
  if (founder) {
    db.prepare("INSERT INTO users (email, password_hash, subscription_plan, monthly_searches_limit, plan, is_founder, is_admin, ramadan_override) VALUES (?, ?, 'founder', -1, 'founder', 1, 1, 1)").run(email, password_hash);
    console.log(`[FOUNDER MODE] Account auto-created for ${maskEmail(email)} with full privileges`);
  } else {
    const trialEnds = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').split('.')[0];
    db.prepare("INSERT INTO users (email, password_hash, subscription_plan, monthly_searches_limit, plan, trial_ends_at) VALUES (?, ?, 'trial', -1, 'trial', ?)").run(email, password_hash, trialEnds);
  }

  const user = db.prepare("SELECT id, email, subscription_plan, monthly_searches_used, monthly_searches_limit, subscription_expires_at, trial_ends_at, plan, is_founder, is_admin, ramadan_override FROM users WHERE email = ?").get(email) as any;

  // Grant 50 trial enrichment credits to new non-founder users
  if (!founder) {
    grantEnrichmentCredits(user.id, 50, 'trial_grant', '50 free enrichment credits on trial signup');
  }

  const token = newRawToken();
  const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').split('.')[0];
  db.prepare("INSERT INTO sessions (token, token_hash, user_id, expires_at) VALUES (NULL, ?, ?, ?)").run(hashToken(token), user.id, expires);
  const subStatus = getSubscriptionStatus(user);
  res.json({ status: "registered", token, user: { ...user, founder: !!user.is_founder, subscription_status: subStatus.status, subscription_days_left: subStatus.daysLeft, subscription_active: subStatus.isActive } });
});

// Login with email + password
app.post("/api/auth/login", async (req, res) => {
  const { email: rawEmail, password } = req.body;
  const email = rawEmail?.toLowerCase().trim();
  if (!email || !password) return res.status(400).json({ error: "email and password required" });
  const user = db.prepare("SELECT * FROM users WHERE email = ?").get(email) as any;
  if (!user || !user.password_hash) return res.status(401).json({ error: "invalid credentials" });
  const valid = await verifyPassword(password, user.password_hash);
  if (!valid) return res.status(401).json({ error: "invalid credentials" });
  resetMonthlyIfNeeded(user.id);
  const fresh = db.prepare("SELECT id, email, subscription_plan, monthly_searches_used, monthly_searches_limit, subscription_expires_at, trial_ends_at, plan, is_founder, is_admin, ramadan_override FROM users WHERE id = ?").get(user.id) as any;
  const token = newRawToken();
  const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').split('.')[0];
  db.prepare("INSERT INTO sessions (token, token_hash, user_id, expires_at) VALUES (NULL, ?, ?, ?)").run(hashToken(token), user.id, expires);
  const subStatus = getSubscriptionStatus(fresh);
  // L7.2: also mint a 15-minute access token and a rotating 30-day refresh
  // token. The legacy 30-day `token` stays in the response for the SPA and
  // extension clients built by L7.1 (they read `token`); new native clients
  // should use access_token + refresh_token and /api/auth/refresh.
  const bundle = issueSessionBundle(db, user.id);
  res.json({ status: "ok", token, access_token: bundle.accessToken, refresh_token: bundle.refreshToken, expires_in: bundle.expiresIn, refresh_expires_in: bundle.refreshExpiresIn, user: { ...fresh, founder: !!fresh.is_founder, subscription_status: subStatus.status, subscription_days_left: subStatus.daysLeft, subscription_active: subStatus.isActive } });
});

// --- SSE stream tickets (L1.5) ---------------------------------------------
// EventSource cannot send Authorization headers, and the full session token
// must never travel in a URL (access logs, history, referrers). The client
// mints a short-lived (120 s), single-purpose ticket with its session header
// first; only the ticket's hash is stored (stream_tickets.ticket_hash). The
// ticket grants nothing but GET /api/jin/hunt/stream — it is not a session.
// Prune expired tickets opportunistically on each mint.
app.post("/api/auth/stream-ticket", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  db.prepare("DELETE FROM stream_tickets WHERE expires_at <= ?").run(Date.now());
  const ticket = issueStreamTicket(db, user.id);
  res.json({ ticket, expires_in: 120 });
});

// Logout — delete session and clear cache
app.post("/api/auth/logout", (req, res) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ? OR token = ?").run(hashToken(token), token);
    clearSessionCache(token);
  }
  res.json({ status: "ok" });
});

// Password reset: request token
app.post("/api/auth/forgot", async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: "email required" });
  const user = db.prepare("SELECT id FROM users WHERE email = ?").get(email) as any;
  // Always return 200 to avoid email enumeration
  if (!user) return res.json({ status: "ok" });

  const token = newRawToken();
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString().replace('T', ' ').split('.')[0]; // 1 hour
  db.prepare("INSERT INTO password_reset_tokens (user_id, token, token_hash, expires_at) VALUES (?, NULL, ?, ?)").run(user.id, hashToken(token), expires);

  // The link must hit the reset handler. A link to the app root is a shell
  // that can never accept the token, so the path is the API route.
  const appUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
  const resetUrl = `${appUrl}/api/auth/reset?reset=${token}`;
  const body = `<p>Click the link below to reset your password. It expires in 1 hour.</p><p><a href="${resetUrl}">${resetUrl}</a></p><p>If you didn't request this, ignore this email.</p>`;

  if (!resolveMailTransport(db, user.id, Boolean(transporter))) {
    // Do not answer 200 for a mail that cannot be sent. The token is still
    // issued, but the queue row is FAILED with the reason, so nothing sits
    // PENDING pretending a delivery is coming.
    const reason = `${noMailTransportReason()} — the password reset link cannot be delivered`;
    db.prepare(
      "INSERT INTO email_queue (lead_id, to_email, subject, body, user_id, status, last_error) VALUES (?, ?, ?, ?, ?, 'FAILED', ?)",
    ).run('system', email, 'Reset your LEADJIN password', body, user.id, reason);
    return res.status(503).json({
      error: 'email_transport_unavailable',
      message: 'No email transport is configured, so the password reset link cannot be delivered.',
    });
  }

  // Queue reset email
  db.prepare("INSERT INTO email_queue (lead_id, to_email, subject, body, user_id) VALUES (?, ?, ?, ?, ?)").run(
    'system', email,
    'Reset your LEADJIN password',
    body,
    user.id
  );

  res.json({ status: "ok" });
});

// Password reset is POST-only. A GET must fail loudly instead of falling
// through to the SPA shell, which would look like the link worked.
app.get("/api/auth/reset", (req, res) => {
  res.status(405).json({ error: "Use POST /api/auth/reset with token and password" });
});

// Password reset: confirm with token
app.post("/api/auth/reset", async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: "token and password required" });
  if (password.length < 8) return res.status(400).json({ error: "password must be at least 8 characters" });

  const row = findByRawToken(db, 'password_reset_tokens', token) as any;
  if (!row || Number(row.used) !== 0 || isExpired(row.expires_at)) {
    // L9.15: a refused reset is audited without the token or the new password.
    try {
      recordRefusal(db, {
        actorType: 'user',
        actorId: 'unknown',
        action: 'auth.password.reset',
        targetType: 'user',
        targetId: 'unknown',
        refusalReason: 'invalid_or_expired_reset_token',
      });
    } catch {
      return res.status(500).json({ error: "internal server error" });
    }
    return res.status(400).json({ error: "invalid or expired token" });
  }

  const password_hash = await hashPassword(password);

  // L9.15: the password change, the token destruction and the session
  // invalidation commit with the audit row in one transaction. The new
  // password is never read into the row.
  const result = runAudited(
    db,
    {
      actorType: 'user',
      actorId: String(row.user_id),
      action: 'auth.password.reset',
      targetType: 'user',
      targetId: String(row.user_id),
    },
    () => {
      db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(password_hash, row.user_id);
      // Delete used token instead of just marking as used
      db.prepare("DELETE FROM password_reset_tokens WHERE id = ?").run(row.id);
      // Invalidate all existing sessions for security
      db.prepare("DELETE FROM sessions WHERE user_id = ?").run(row.user_id);
      // The 60 s session cache would otherwise keep those tokens usable: drop the
      // cached entries for this user as well as the rows.
      revokeCachedSessions(row.user_id);
      return { ok: true as const, value: { userId: row.user_id } };
    },
  );

  if (result.ok === false) {
    return res.status(400).json({ error: "reset refused" });
  }

  res.json({ status: "ok" });
});

// Get current user from token
app.get("/api/auth/me", (req, res) => {
  const user = getUserFromToken(req) as any;
  if (!user) return res.status(401).json({ error: "not authenticated" });
  resetMonthlyIfNeeded(user.id);
  const fresh = db.prepare("SELECT id, email, subscription_plan, monthly_searches_used, monthly_searches_limit, subscription_expires_at, trial_ends_at, plan, is_founder, is_admin, ramadan_override FROM users WHERE id = ?").get(user.id) as any;
  const subStatus = getSubscriptionStatus(fresh);
  res.json({ user: { ...fresh, founder: !!fresh.is_founder, subscription_status: subStatus.status, subscription_days_left: subStatus.daysLeft, subscription_active: subStatus.isActive } });
});

// Subscription status endpoint
app.get("/api/subscription/status", (req, res) => {
  const user = getUserFromToken(req) as any;
  if (!user) return res.status(401).json({ error: "not authenticated" });
  const fresh = db.prepare("SELECT id, email, subscription_plan, subscription_expires_at, trial_ends_at, is_founder FROM users WHERE id = ?").get(user.id) as any;
  const status = getSubscriptionStatus(fresh);
  res.json(status);
});

// N1: Ramadan override toggle
app.post("/api/user/ramadan-override", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { override } = req.body;
  db.prepare("UPDATE users SET ramadan_override = ? WHERE id = ?").run(override ? 1 : 0, user.id);
  res.json({ status: "ok", ramadan_override: override });
});

// --- API Key Management ---
// POST: Save user's API key (encrypted)
app.post("/api/user/api-key", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { apiKey } = req.body;
  if (!apiKey || typeof apiKey !== 'string') {
    return res.status(400).json({ error: "Invalid API key format" });
  }
  const encryptedKey = encryptApiKey(apiKey);
  db.prepare("UPDATE users SET api_key = ? WHERE id = ?").run(encryptedKey, user.id);
  res.json({ status: "ok", message: "API key saved" });
});

// GET: Check if user has API key (returns hasKey only; S13: no key material
// is echoed, masked or otherwise)
app.get("/api/user/api-key", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const row = db.prepare("SELECT api_key FROM users WHERE id = ?").get(user.id) as any;
  const hasKey = !!(row?.api_key);
  // Never decrypt or return the key itself — not even a masked preview. The
  // caller only needs to know whether a key is saved.
  res.json({ hasKey });
});

// DELETE: Remove user's API key
app.delete("/api/user/api-key", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // L9.15: revoking the stored API key (a credential) and its audit row
  // commit in one transaction.
  const result = runAudited(
    db,
    {
      actorType: 'user',
      actorId: String(user.id),
      action: 'api_key.revoke',
      targetType: 'api_key',
      targetId: String(user.id),
    },
    () => {
      const row = db.prepare("SELECT api_key FROM users WHERE id = ?").get(user.id) as { api_key: string | null } | undefined;
      if (!row) return { ok: false as const, reason: 'user_not_found' };
      db.prepare("UPDATE users SET api_key = NULL WHERE id = ?").run(user.id);
      return { ok: true as const, value: { userId: user.id, already_absent: row.api_key === null } };
    },
  );

  if (result.ok === false) return res.status(404).json({ error: "user not found" });
  res.json({ status: "ok", message: "API key removed", already_absent: result.value.already_absent });
});

// --- Gemini API Key Management ---
// API key routes removed for gemini integration cleanup

// --- Company Profile Management ---
app.get("/api/user/profile", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const u = db.prepare("SELECT company_name, company_tagline, company_email, company_phone, company_website, company_address, company_logo FROM users WHERE id = ?").get(user.id);
  res.json(u || {});
});

app.put("/api/user/profile", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const fields = ["company_name", "company_tagline", "company_email", "company_phone", "company_website", "company_address", "company_logo"] as const;
  const present = fields.filter((k) => Object.prototype.hasOwnProperty.call(req.body, k) && req.body[k as keyof typeof fields] !== undefined);
  if (present.length === 0) return res.json({ saved: true });
  const setClause = present.map((k) => `${k} = ?`).join(", ");
  const params = present.map((k) => (req.body as any)[k]);
  db.prepare(`UPDATE users SET ${setClause} WHERE id = ?`).run(...params, user.id);
  res.json({ saved: true });
});

// --- Click-token signing (open-redirect protection) ---
// Click-through targets in outgoing emails are signed so
// GET /api/email/track/:id/click cannot be abused as an open redirect.
// Only a signed token is honored; unsigned or tampered targets are rejected 400.
const CLICK_SECRET = process.env.LEADJIN_CLICK_SECRET || process.env.LEADJIN_ADMIN_SECRET || 'leadjin-click-fallback';

export function signTarget(target: string): string {
  const payload = { v: 1, t: target, iat: Date.now() };
  const sig = createHmac('sha256', CLICK_SECRET).update(JSON.stringify(payload)).digest('hex');
  return Buffer.from(JSON.stringify({ ...payload, s: sig })).toString('base64url');
}

function verifyTarget(token: string): { ok: boolean; target?: string; code?: string } {
  let data: { v?: unknown; t?: unknown; iat?: unknown; s?: unknown };
  try {
    data = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'CLICK_TOKEN_INVALID' };
  }
  if (!data || typeof data.t !== 'string' || typeof data.s !== 'string') {
    return { ok: false, code: 'CLICK_TOKEN_INVALID' };
  }
  const expected = createHmac('sha256', CLICK_SECRET)
    .update(JSON.stringify({ v: data.v, t: data.t, iat: data.iat }))
    .digest('hex');
  if (data.s.length !== expected.length || !timingSafeEqual(Buffer.from(data.s), Buffer.from(expected))) {
    return { ok: false, code: 'CLICK_TOKEN_TAMPERED' };
  }
  try {
    const parsed = new URL(data.t);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { ok: false, code: 'CLICK_TARGET_UNSAFE' };
    }
  } catch {
    return { ok: false, code: 'CLICK_TARGET_INVALID' };
  }
  return { ok: true, target: data.t };
}

// Explicit allowlist of preference keys callers may store.
// Any key not on this list is rejected with a named 400.
const PREFERENCE_ALLOWLIST = new Set([
  // company_name is a user-owned profile field that clients may also persist
  // through this route; the same bearer token can already write it on
  // PUT /api/user/profile, so allowing it grants no new authority.
  'company_name',
  'language',
  'theme',
  'notifications_email',
  'notifications_push',
  'digest_frequency',
  'marketing_emails',
  'whatsapp_opt_in',
]);

// --- User Preferences Management ---
app.get("/api/user/preferences", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const row = db.prepare("SELECT preferences FROM users WHERE id = ?").get(user.id) as any;
  try {
    res.json(JSON.parse(row?.preferences || '{}'));
  } catch {
    res.json({});
  }
});

app.put("/api/user/preferences", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: "preferences body must be an object", code: "PREFERENCE_INVALID_BODY" });
  }
  const unknown = Object.keys(body).filter((key) => !PREFERENCE_ALLOWLIST.has(key));
  if (unknown.length > 0) {
    return res.status(400).json({ error: "unknown preference keys", code: "PREFERENCE_UNKNOWN_KEY", keys: unknown });
  }
  const existing = db.prepare("SELECT preferences FROM users WHERE id = ?").get(user.id) as any;
  let prefs = {};
  try { prefs = JSON.parse(existing?.preferences || '{}'); } catch (e: unknown) { console.error('[Preferences] Failed to parse stored preferences:', (e as Error).message); }
  const merged = { ...prefs, ...body };
  db.prepare("UPDATE users SET preferences = ? WHERE id = ?").run(JSON.stringify(merged), user.id);
  replyOnce(res)(200, { saved: true });
});

// --- In-Memory Session Cache ---
const sessionCache = new Map<string, { user: any; expires: number; userId: number }>();
const sessionCacheByUser = new Map<number, Set<string>>();
const SESSION_CACHE_TTL = 60_000; // 1 minute

// Prune expired cache entries every 5 minutes (timer starts in startServer; LJ-011)
function pruneSessionCache() {
  const now = Date.now();
  for (const [token, entry] of sessionCache.entries()) {
    if (entry.expires < now) {
      sessionCache.delete(token);
    }
  }
}

// Enhanced getUserFromToken with caching
const getUserFromTokenCached = (req: express.Request): any | null => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return null;

  // Check cache first
  const cached = sessionCache.get(token);
  if (cached && cached.expires > Date.now()) {
    return cached.user;
  }

  // Cache miss - query DB (by hash; legacy plaintext rows rehash on first use)
  const session = findByRawToken(db, 'sessions', token) as any;
  if (!session || isExpired(session.expires_at)) return null;

  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user_id);
  if (user) {
    // Store in cache, indexed by user so a bulk revocation can drop it.
    sessionCache.set(token, { user, expires: Date.now() + SESSION_CACHE_TTL, userId: session.user_id });
    let tokens = sessionCacheByUser.get(session.user_id);
    if (!tokens) sessionCacheByUser.set(session.user_id, (tokens = new Set()));
    tokens.add(token);
  }
  return user;
};

// Drop every cached token for a user. Call this whenever the database rows for
// a user's sessions are deleted, or the cache keeps them alive for up to TTL.
const revokeCachedSessions = (userId: number) => {
  const tokens = sessionCacheByUser.get(userId);
  if (!tokens) return;
  for (const token of tokens) sessionCache.delete(token);
  sessionCacheByUser.delete(userId);
};

// Clear cache on logout
const clearSessionCache = (token: string) => {
  const entry = sessionCache.get(token);
  sessionCache.delete(token);
  if (entry) {
    const tokens = sessionCacheByUser.get(entry.userId);
    if (tokens) {
      tokens.delete(token);
      if (tokens.size === 0) sessionCacheByUser.delete(entry.userId);
    }
  }
};

// --- Per-request caller AI credentials (BYOK) --------------------------------
// Publish the signed-in caller's stored model preferences into an
// AsyncLocalStorage context for the duration of the request, so every getGenAI()
// call in this request chain (Jin chat, lead scoring, ...) uses the caller's
// provider and decrypted key instead of the process-wide LEADJIN_PROVIDER /
// process-env key. The store is per async context, so two concurrent requests
// can never observe each other's key; the finish listener clears it when the
// response ends. Preferences are read from the database rather than the session
// cache, so a key saved moments earlier takes effect immediately.
app.use((req, res, next) => {
  const user = getUserFromTokenCached(req);
  if (!user?.id) return next();

  let prefs: UserAiPreferences = { mode: 'local' };
  try {
    const row = db.prepare('SELECT preferences FROM users WHERE id = ?').get(user.id) as any;
    const raw = row?.preferences;
    const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
    if (parsed && parsed.mode === 'byok' && typeof parsed.apiKey === 'string' && parsed.apiKey) {
      const apiKey = decryptStoredApiKey(parsed.apiKey);
      if (apiKey) {
        prefs = {
          mode: 'byok',
          provider: parsed.provider,
          apiKey,
          updatedAt: parsed.updatedAt,
        };
      }
    }
  } catch {
    // Unreadable/undecryptable preferences: fall back to the process default
    // exactly as before, and never leak the stored value.
  }

  runWithUserAiPreferences(prefs, () => {
    res.on('finish', () => clearUserAiPreferences());
    next();
  });
});

// --- Per-request caller identity for usage accounting (L4.2) -----------------
// Establish the billing identity once per request and run the whole request in
// that AsyncLocalStorage context, so every genaiClient model call resolves the
// SAME caller (user id + workspace tenant) and the tracker cannot attribute a
// row to another request. The tenant is the user's workspace (client_workspaces.id),
// read with a plain SELECT — this middleware never creates a workspace as a
// side effect. Anonymous requests publish an explicit "no caller" context so a
// model call inside them is rejected by requireCallerIdentity() rather than
// being attributed to a default user.
app.use((req, res, next) => {
  const user = getUserFromTokenCached(req);
  // Plain SELECT of the caller's workspace — never created as a side effect.
  // Two distinct "no tenant" cases must not be conflated (they were, and the
  // conflation broke every authenticated model call on a pre-tenancy DB):
  //   - the client_workspaces table does not exist yet (a database that
  //     predates migration 0002): tenancy is not modelled there, so the call
  //     attributes by user id with a null tenant — the original L4.2 safety
  //     net. Per-user isolation (the BYOK key, the budget) is unaffected.
  //   - the table exists but the caller has no workspace row: the tenant is
  //     genuinely unresolvable on a tenancy-modelled deployment, so the
  //     caller context is published as anonymous and the call is refused
  //     (L4.3 proof (c)).
  let tenantSchemaPresent = false;
  try {
    tenantSchemaPresent = Boolean(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'client_workspaces'")
        .get(),
    );
  } catch {
    tenantSchemaPresent = false;
  }
  let tenantId: string | null = null;
  let tenantResolvable = false;
  if (user?.id && tenantSchemaPresent) {
    try {
      const tenantRow = db
        .prepare('SELECT id FROM client_workspaces WHERE user_id = ? ORDER BY id LIMIT 1')
        .get(user.id) as { id: number } | undefined;
      if (tenantRow) {
        tenantId = String(tenantRow.id);
        tenantResolvable = true;
      }
    } catch {
      // A failed lookup on a tenancy-modelled DB leaves the tenant
      // unresolvable: refuse rather than attribute with a null tenant.
      tenantResolvable = false;
    }
  }
  // A ledger row must carry the caller's tenant. With no resolvable tenant
  // on a tenancy-modelled deployment the caller context is published as
  // anonymous, so requireCallerIdentity() throws UnattributedCallError and
  // the call is refused — never attributed to a default user or plan.
  // (L4.3 proof (c).) On a pre-tenancy DB (no client_workspaces table) the
  // authenticated user id still attributes the call, with a null tenant.
  const context =
    user?.id && tenantResolvable
      ? { userId: user.id, tenantId }
      : user?.id && !tenantSchemaPresent
        ? { userId: user.id, tenantId: null }
        : { userId: null, tenantId: null };
  runWithCallerContext(
    context,
    () => {
      res.on('finish', () => clearCallerContext());
      next();
    },
  );
});

// --- LeadJin campaign board data (real lead rows only) ---
// Auth matches the sibling /api/jin routers: resolve the session via
// getUserFromTokenCached and 401 anonymous callers. Registered before the
// router mounts below so this exact path is served here.
app.get('/api/jin/board', (req, res) => {
  const user = getUserFromTokenCached(req);
  if (!user) return res.status(401).json({ error: 'Authentication required' });

  // Real accounting only: costPerLead = users.enrichment_credits_used /
  // COUNT(leads for the same user). One scalar, identical on every row.
  // Null when the accounting row is missing or there are no leads (no /0).
  const accounting = db.prepare('SELECT enrichment_credits_used FROM users WHERE id = ?').get(user.id) as any;
  const countRow = db.prepare('SELECT COUNT(*) AS c FROM leads WHERE user_id = ?').get(user.id) as any;
  const creditsUsed = typeof accounting?.enrichment_credits_used === 'number' ? accounting.enrichment_credits_used : null;
  const leadCount = typeof countRow?.c === 'number' ? countRow.c : 0;
  const costPerLead = creditsUsed !== null && leadCount > 0 ? creditsUsed / leadCount : null;

  const leads = db.prepare(
    'SELECT lead_id, company, industry, status, lead_score, vision_2030_score FROM leads WHERE user_id = ? ORDER BY created_at DESC'
  ).all(user.id) as any[];

  const rows = leads.map((lead) => {
    // icpFit percentage formula:
    //   icpFit = 0.6 * leads.vision_2030_score + 0.4 * leads.lead_score
    // Both inputs are real 0-100 columns; the weights match the existing
    // watan_score derivation in this server. If only one score is stored,
    // that single real score is used; if neither is stored, icpFit is null.
    const vision = typeof lead.vision_2030_score === 'number' ? lead.vision_2030_score : null;
    const score = typeof lead.lead_score === 'number' ? lead.lead_score : null;
    let icpFit: number | null = null;
    if (vision !== null && score !== null) icpFit = Math.round((vision * 0.6 + score * 0.4) * 100) / 100;
    else if (vision !== null) icpFit = vision;
    else if (score !== null) icpFit = score;

    return {
      leadId: lead.lead_id,
      company: lead.company ?? null,
      industry: lead.industry ?? null,
      status: lead.status ?? null,
      icpFit,
      costPerLead,
    };
  });

  res.json({ leads: rows, leadCount: rows.length, costPerLead });
});

// --- Jin AI Employee Routes (All Modules) ---
app.use('/api/jin', createCompleteJinRouter(db, getUserFromTokenCached));
// LeadJin live hunt stream (SSE) — mounted on the /api/jin router
app.use('/api/jin', createJinHuntStreamRouter(db, getUserFromTokenCached, (rawTicket) => resolveStreamTicket(db, rawTicket)));

// --- LeadJin Artisan Routes (Modules 3-5) ---
app.use('/api/artisan', createArtisanRouter(db, getUserFromTokenCached));

// --- LeadJin Model Settings Router (settings + model selection) ---
app.use('/api/settings', createModelSettingsRouter(db, getUserFromTokenCached));

// --- LeadJin live provider catalogue (live models catalogue, settings surface) ---
app.use('/api/settings', createModelCatalogRouter());

// --- LeadJin company-dataset retrieval router (CC0-only, auth-gated) ---
app.use('/api/dataset', createDatasetRouter({ getUserFromToken: getUserFromTokenCached }));

// --- LeadJin MCP tool surface (L3.2 / LJ-044) ---
// Declarative tools (list_leads, get_lead, search_leads) served over
// authenticated Streamable HTTP. Credentials are bound to one user + one
// client workspace, stored hashed, and revoked with no cache in the path.
// ensureMcpSchema is idempotent and creates mcp_credentials plus the L3.3
// mcp_admin_audit table before the router can write an audit row.
// The audit table is also created here (L9.15), before the MCP admin route and
// every destructive product route can run, so an action can never commit
// without its row (src/mcp/audit.ts — the single audit mechanism).
ensureMcpSchema(db);
ensureMcpAuditSchema(db);
app.use('/api/mcp', createMcpRouter({ db, adminSecret: process.env.LEADJIN_ADMIN_SECRET }));

// Shared admin guard helper - requires BOTH admin secret AND valid user session with is_admin flag
const ADMIN_ERROR_CODE = "ADMIN_REQUIRED";
const adminDenied = (res: express.Response, error: string): void => {
  res.status(403).json({
    error,
    code: ADMIN_ERROR_CODE,
    message: "This route requires the admin secret and an authenticated admin user.",
  });
};
const requireAdmin = (req: express.Request, res: express.Response): boolean => {
  const adminSecret = process.env.LEADJIN_ADMIN_SECRET;
  if (!adminSecret) { res.status(503).json({ error: "admin access not configured — set LEADJIN_ADMIN_SECRET" }); return false; }

  // Authenticate first: an anonymous caller is 401, an authenticated
  // non-admin is 403. The admin secret is an additional admin credential,
  // not a substitute for a session.
  const user = getUserFromTokenCached(req);
  if (!user) { res.status(401).json({ error: "unauthorized" }); return false; }
  if (!user.is_admin) { adminDenied(res, "forbidden"); return false; }
  if (!safeSecretEqual(req.headers['x-admin-secret'], adminSecret)) { adminDenied(res, "forbidden"); return false; }
  // Attach the acting administrator so audit rows carry the real user id.
  res.locals.adminUser = user;
  return true;
};

// Admin: end every session a named user holds, across all devices, in one
// transaction. Gated by the same requireAdmin as the rest of /api/admin
// (admin secret + authenticated admin session). The audit row is written
// inside the revocation transaction, so the count and the revocation agree.
app.post("/api/admin/users/:userId/signout-everywhere", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    return res.status(400).json({ error: "invalid_request", message: "userId must be a positive integer" });
  }
  const admin = getUserFromTokenCached(req);
  const target = db.prepare("SELECT id, email FROM users WHERE id = ?").get(userId) as
    | { id: number; email: string }
    | undefined;
  if (!target) return res.status(404).json({ error: "user_not_found" });
  const result = signOutEverywhere(db, userId, {
    actorType: "admin",
    actorId: admin?.id ?? null,
    actorEmail: admin?.email ?? null,
    eventReason: "admin_sign_out_everywhere",
  });
  res.json({
    status: "ok",
    ended: result.ended,
    sessions_terminated: result.sessionsTerminated,
    audit_event_id: result.auditEventId,
    target_user_id: target.id,
    target_email: target.email,
  });
});

// Admin: set subscription plan (protected by LEADJIN_ADMIN_SECRET)
app.post("/api/admin/set-plan", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { email, plan, expires_at } = req.body;
  if (!email || !plan) return res.status(400).json({ error: "email and plan required" });
  if (!['free', 'basic', 'pro', 'trial'].includes(plan)) return res.status(400).json({ error: "plan must be free, basic, pro, or trial" });
  const limit = (plan === 'pro' || plan === 'trial') ? -1 : plan === 'basic' ? 100 : 10;
  const admin = res.locals.adminUser as { id: number };

  // L9.15: the plan change and its audit row commit in one transaction. A
  // refused target writes a refusal row and no change.
  const result = runAudited(
    db,
    {
      actorType: 'admin',
      actorId: String(admin.id),
      action: 'admin.plan.set',
      targetType: 'user',
      targetId: String(email),
    },
    () => {
      const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
      if (!existing) return { ok: false as const, reason: 'user_not_found' };
      db.prepare("UPDATE users SET subscription_plan = ?, monthly_searches_limit = ?, subscription_expires_at = ?, upgraded_at = CURRENT_TIMESTAMP WHERE email = ?")
        .run(plan, limit, expires_at || null, email);
      const user = db.prepare("SELECT id, email, subscription_plan, monthly_searches_limit FROM users WHERE email = ?").get(email);
      return { ok: true as const, value: user };
    },
  );

  if (result.ok === false) {
    return res.status(404).json({ error: "user not found" });
  }
  res.json({ status: "updated", user: result.value });
});

// Admin: legacy set-tier (kept for backwards compat)
app.post("/api/admin/set-tier", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { email, tier } = req.body;
  if (!email || !tier) return res.status(400).json({ error: "email and tier required" });
  const plan = tier === 'pro' ? 'pro' : 'basic';
  const limit = plan === 'pro' ? -1 : 100;
  const admin = res.locals.adminUser as { id: number };

  // L9.15: same atomic guarantee as set-plan; the legacy path is audited
  // under its own stable action name so the two are distinguishable.
  const result = runAudited(
    db,
    {
      actorType: 'admin',
      actorId: String(admin.id),
      action: 'admin.tier.set',
      targetType: 'user',
      targetId: String(email),
    },
    () => {
      const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
      if (!existing) return { ok: false as const, reason: 'user_not_found' };
      db.prepare("UPDATE users SET subscription_plan = ?, monthly_searches_limit = ?, upgraded_at = CURRENT_TIMESTAMP WHERE email = ?")
        .run(plan, limit, email);
      const user = db.prepare("SELECT id, email, subscription_plan FROM users WHERE email = ?").get(email);
      return { ok: true as const, value: user };
    },
  );

  if (result.ok === false) {
    return res.status(404).json({ error: "user not found" });
  }
  res.json({ status: "updated", user: result.value });
});

// Admin: list all users
app.get("/api/admin/users", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const users = db.prepare("SELECT id, email, subscription_plan, monthly_searches_used, monthly_searches_limit, created_at, upgraded_at FROM users ORDER BY created_at DESC").all();
  res.json(users);
});

// Admin: full dashboard snapshot
app.get("/api/admin/dashboard", (req, res) => {
  if (!requireAdmin(req, res)) return;

  const users = db.prepare("SELECT id, email, subscription_plan, monthly_searches_used, monthly_searches_limit, created_at, upgraded_at FROM users ORDER BY created_at DESC").all() as any[];

  const planCounts = { free: 0, basic: 0, pro: 0 };
  users.forEach((u: any) => { if (planCounts[u.subscription_plan as keyof typeof planCounts] !== undefined) planCounts[u.subscription_plan as keyof typeof planCounts]++; });

  const totalLeads = (db.prepare("SELECT COUNT(*) as c FROM leads").get() as any).c;
  const leadsByStatus = db.prepare("SELECT status, COUNT(*) as c FROM leads GROUP BY status").all();

  const emailTotal = (db.prepare("SELECT COUNT(*) as c FROM email_queue").get() as any).c;
  const emailPending = (db.prepare("SELECT COUNT(*) as c FROM email_queue WHERE status='PENDING' AND (scheduled_at IS NULL OR scheduled_at <= datetime('now'))").get() as any).c;
  const emailScheduled = (db.prepare("SELECT COUNT(*) as c FROM email_queue WHERE status='PENDING' AND scheduled_at > datetime('now')").get() as any).c;
  const emailSent = (db.prepare("SELECT COUNT(*) as c FROM email_queue WHERE status='SENT'").get() as any).c;
  const emailFailed = (db.prepare("SELECT COUNT(*) as c FROM email_queue WHERE status='FAILED'").get() as any).c;

  const activeSessions = (db.prepare("SELECT COUNT(*) as c FROM sessions WHERE expires_at > datetime('now')").get() as any).c;

  const totalRevenuePaid = (db.prepare("SELECT COALESCE(SUM(amount),0) as t FROM invoices WHERE status='PAID'").get() as any).t;
  const totalRevenuePending = (db.prepare("SELECT COALESCE(SUM(amount),0) as t FROM invoices WHERE status='DRAFT' OR status='ACCEPTED'").get() as any).t;

  const recentActivity = db.prepare("SELECT type, description, created_at FROM activity_log ORDER BY created_at DESC LIMIT 20").all();

  const leadsPerUser = db.prepare(`
    SELECT u.email, COUNT(l.lead_id) as lead_count, u.subscription_plan
    FROM users u LEFT JOIN leads l ON l.user_id = u.id
    GROUP BY u.id ORDER BY lead_count DESC LIMIT 10
  `).all();

  const env = {
    googleOAuth: !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    smtp: !!process.env.SMTP_HOST,
    // Global health endpoint: no tenant is in scope, so this reports the
    // process default (env), not any tenant's credential.
    agentmail: agentMailConfigured(),
    mailTransport: process.env.SMTP_HOST ? 'smtp' : (agentMailConfigured() ? 'agentmail' : 'none'),
    adminSecret: !!process.env.LEADJIN_ADMIN_SECRET,
    appUrl: process.env.APP_URL || 'http://localhost:3000',
  };

  res.json({
    users: { total: users.length, byPlan: planCounts, recent: users.slice(0, 5), activeSessions },
    leads: { total: totalLeads, byStatus: leadsByStatus, perUser: leadsPerUser },
    email: { total: emailTotal, pending: emailPending, scheduled: emailScheduled, sent: emailSent, failed: emailFailed },
    revenue: { paid: totalRevenuePaid / 100, pipeline: totalRevenuePending / 100 },
    recentActivity,
    env,
    timestamp: new Date().toISOString(),
  });
});

// --- Google OAuth Setup ---
const getRedirectUri = () => {
  const baseUrl = (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
  return `${baseUrl}/api/auth/google/callback`;
};

// Store OAuth clients per user
const oauth2Clients = new Map<number, any>();

function getOAuth2Client(userId: number): any {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    return null;
  }

  if (!oauth2Clients.has(userId)) {
    const client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      getRedirectUri()
    );

    // Save refreshed tokens automatically - scoped to user
    client.on('tokens', (tokens: any) => {
      db.prepare(`
        UPDATE google_tokens SET
          access_token = COALESCE(?, access_token),
          refresh_token = COALESCE(?, refresh_token),
          expiry_date = COALESCE(?, expiry_date)
        WHERE user_id = ?
      `).run(tokens.access_token, tokens.refresh_token, tokens.expiry_date, userId);
    });

    oauth2Clients.set(userId, client);
  }

  return oauth2Clients.get(userId);
}

// SMTP verification rate limiter (max 10 per minute)
const smtpProbeTimestamps: number[] = [];
const MAX_SMTP_PROBES_PER_MINUTE = 10;
const SMTP_PROBE_WINDOW_MS = 60 * 1000;

function canPerformSmtpProbe(): boolean {
  const now = Date.now();
  // Remove timestamps older than the window
  while (smtpProbeTimestamps.length > 0 && smtpProbeTimestamps[0] < now - SMTP_PROBE_WINDOW_MS) {
    smtpProbeTimestamps.shift();
  }
  return smtpProbeTimestamps.length < MAX_SMTP_PROBES_PER_MINUTE;
}

function recordSmtpProbe(): void {
  smtpProbeTimestamps.push(Date.now());
}

// Concurrency limiter for enrichment
async function enrichWithConcurrencyLimit<T>(
  items: T[],
  fn: (item: T, index: number) => Promise<any>,
  limit: number
): Promise<any[]> {
  const results: any[] = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      try {
        results[i] = await fn(items[i], i);
      } catch (err) {
        results[i] = { error: (err as Error).message };
      }
    }
  }

  // Launch `limit` parallel workers
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

// --- Self-Reliant Email Enrichment Pipeline ---
async function enrichLeadEmail(
  lead: any,
  apiKey: string,
): Promise<{ email: string | null; verified: boolean; source: string; providerError?: string }> {
  // L9.13: the model legs used to swallow provider failures entirely, so the
  // caller could not tell "provider answered, found nothing" from "provider
  // failed (502)" — and billed the resulting pattern guess either way. The
  // first provider failure is now carried back on the result so the caller can
  // answer honestly (502, nothing billed) instead of guessing-and-billing.
  let providerError: string | null = null;
  const noteProviderError = (e: any): void => {
    if (!providerError) providerError = String((e as Error)?.message ?? e).slice(0, 300);
  };

  // ── STEP 1: Google Search for public email ──────────────────────────────────
  try {
    const ai = getGenAI(apiKey);
    const searchPrompt = `Search Google for the email address of "${lead.name}", ${lead.title} at "${lead.company}".

Search specifically:
- "${lead.name} ${lead.company} email"
- "${lead.company} contact email"
- site:linkedin.com "${lead.name}" "${lead.company}"
- "${lead.name}" email @${lead.website ? new URL(lead.website.startsWith('http') ? lead.website : 'https://' + lead.website).hostname.replace('www.', '') : lead.company.toLowerCase().replace(/\s+/g, '') + '.com'}

Return ONLY the email address found. If multiple found, return the one most likely to be this specific person. If absolutely nothing found, return NULL.
You have NO live web access in this environment — do not claim to have searched. Return NULL unless you already know the answer with confidence.`;
    // F-20: resolve the model here through genaiClient instead of the dead
    // "flash-lite" literal. F-28: googleSearch grounding is NOT available on
    // the local Ollama path (callOllama never serialises config.tools), so no
    // tools config is passed; the prompt and source marker make that explicit.
    const searchRes = await ai.models.generateContent({
      model: resolveModel(LEADJIN_PROVIDER),
      contents: searchPrompt,
    });
    const raw = (searchRes.text || '').trim();
    const emailMatch = raw.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
    if (emailMatch && !raw.toUpperCase().includes('NULL')) {
      // Task 1B: ungrounded model output is NOT verified — no live Google Search
      // exists on this host (F-28). Only web_scrape / smtp_verified are verified.
      return { email: emailMatch[0], verified: false, source: 'google_search_ungrounded' };
    }
  } catch (e: any) {
    noteProviderError(e);
    console.warn('[Enrichment] Gemini search failed:', (e as Error).message);
  }

  // ── STEP 2: Scrape company website for contact emails ─────────────────────
  let domain: string | null = null;
  if (lead.website) {
    try {
      const u = new URL(lead.website.startsWith('http') ? lead.website : `https://${lead.website}`);
      domain = u.hostname.replace('www.', '');
    } catch {}
  }
  // ── STEP 1b: Use Google to find actual company domain ────────────────────
  if (!domain && lead.company) {
    try {
      const ai = getGenAI(apiKey);
      const domainPrompt = `What is the official website domain for "${lead.company}"? Return ONLY the domain name (e.g., "aramco.com" for Saudi Aramco), nothing else. If unknown, return NULL. You have NO live web access here — treat this as a best-effort guess, not a grounded lookup.`;
      // F-20: resolved through genaiClient (no dead literal). F-28: no
      // googleSearch tools config passed — grounding is unavailable on Ollama.
      const domainRes = await ai.models.generateContent({
        model: resolveModel(LEADJIN_PROVIDER),
        contents: domainPrompt,
      });
      const domainText = (domainRes.text || '').trim().toLowerCase();
      // Extract domain from various formats (example.com, https://example.com, www.example.com)
      const domainMatch = domainText.match(/(?:https?:\/\/)?(?:www\.)?([a-z0-9][a-z0-9\-]*\.[a-z]{2,}(?:\.[a-z]{2,})?)/);
      if (domainMatch && !domainText.includes('null')) {
        domain = domainMatch[1];
      }
    } catch (e: any) {
      noteProviderError(e);
      console.warn('[Enrichment] Domain lookup failed:', (e as Error).message);
    }
  }

  // Fallback: simple domain guess (improved)
  if (!domain && lead.company) {
    domain = lead.company.toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .replace(/^(the|saudi|al|abu|dubai|uae|qatar|oman|bahrain|kuwait|egypt|jordan|lebanon)\s+/i, '')
      .replace(/\s+(bank|group|company|co|corp|inc|ltd|llc|sa|holding|holdings|international|global|investment|trading|services|solutions|technologies|systems)$/i, '')
      .replace(/\s+/g, '')
      .slice(0, 30) + '.com';
  }

  if (domain) {
    const pagesToTry = [
      `https://${domain}/contact`,
      `https://${domain}/contact-us`,
      `https://${domain}/about`,
      `https://${domain}`,
    ];
    for (const pageUrl of pagesToTry) {
      try {
        const pRes = await fetch(pageUrl, {
          signal: AbortSignal.timeout(5000),
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LeadJin/1.0; +https://leadjin.app)' }
        });
        if (!pRes.ok) continue;
        const html = await pRes.text();
        const emailRegex = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
        // Pin the regex-match array to string[] so the filter element type is
        // string (otherwise `html.match(...) || []` can infer a never element
        // and .includes/.length fail to resolve).
        const matches: string[] = html.match(emailRegex) || [];
        const found = matches.filter(e =>
          !e.includes('noreply') && !e.includes('no-reply') &&
          !e.includes('example') && !e.includes('sentry') &&
          !e.includes('wixpress') && !e.includes('@2x') &&
          e.length < 60 && e.includes(domain!)
        );
        if (found.length > 0) {
          return { email: found[0], verified: true, source: 'web_scrape' };
        }
      } catch {}
    }
  }

  // ── STEP 3: SMTP pattern verification ─────────────────────────────────────
  if (domain && lead.name) {
    // Strip titles (Dr., Sh., Eng., etc.) and non-alpha chars from name parts
    const cleanName = lead.name.replace(/^(dr\.?|sh\.?|eng\.?|mr\.?|mrs\.?|ms\.?|prof\.?)\s+/i, '').trim();
    const nameParts = cleanName.toLowerCase().split(/\s+/).filter((p: string) => p.length > 1);
    const first = nameParts[0] || '';
    const last = nameParts[nameParts.length - 1] || '';
    const firstInitial = first[0] || '';

    const patterns = [
      `${first}@${domain}`,
      `${first}.${last}@${domain}`,
      `${firstInitial}${last}@${domain}`,
      `${firstInitial}.${last}@${domain}`,
      `${last}@${domain}`,
      `info@${domain}`,
      `contact@${domain}`,
    ];

    for (const candidate of patterns) {
      const valid = await smtpVerify(candidate, domain);
      if (valid) {
        return { email: candidate, verified: true, source: 'smtp_verified' };
      }
    }
  }

  // ── STEP 4: No verified email — return best-guess pattern (unverified) ────
  if (domain && lead.name) {
    const cleanName = lead.name.replace(/^(dr\.?|sh\.?|eng\.?|mr\.?|mrs\.?|ms\.?|prof\.?)\s+/i, '').trim();
    const nameParts = cleanName.toLowerCase().split(/\s+/).filter((p: string) => p.length > 1);
    const first = nameParts[0] || '';
    const last = nameParts[nameParts.length - 1] || '';
    if (first && last) {
      const bestGuess = `${first}.${last}@${domain}`;
      return { email: bestGuess, verified: false, source: 'pattern_guess', ...(providerError ? { providerError } : {}) };
    }
  }
  return { email: null, verified: false, source: 'not_found', ...(providerError ? { providerError } : {}) };
}

async function smtpVerify(email: string, domain: string): Promise<boolean> {
  // Rate limit check
  if (!canPerformSmtpProbe()) {
    console.warn(`[SMTP] Rate limit exceeded for email verification: ${maskEmail(email)}`);
    return false;
  }

  recordSmtpProbe();
  console.log(`[SMTP] Probing ${maskEmail(email)} via MX of ${domain}`);

  try {
    const mxRecords = await dns.resolveMx(domain);
    if (!mxRecords || mxRecords.length === 0) {
      console.log(`[SMTP] No MX records found for ${domain}`);
      return false;
    }
    mxRecords.sort((a, b) => a.priority - b.priority);
    const mxHost = mxRecords[0].exchange;

    return await new Promise<boolean>((resolve) => {
      const socket = net.createConnection(25, mxHost);
      let stage = 0;
      let resolved = false;

      const done = (result: boolean) => {
        if (!resolved) {
          resolved = true;
          socket.destroy();
          resolve(result);
        }
      };

      socket.setTimeout(5000);
      socket.on('timeout', () => done(false));
      socket.on('error', () => done(false));

      socket.on('data', (data) => {
        const line = data.toString();
        if (stage === 0 && line.startsWith('220')) {
          socket.write(`EHLO leadjin.app\r\n`);
          stage = 1;
        } else if (stage === 1 && (line.includes('250') || line.includes('220'))) {
          socket.write(`MAIL FROM:<verify@leadjin.app>\r\n`);
          stage = 2;
        } else if (stage === 2 && line.startsWith('250')) {
          socket.write(`RCPT TO:<${email}>\r\n`);
          stage = 3;
        } else if (stage === 3) {
          const code = parseInt(line.slice(0, 3));
          done(code === 250 || code === 251);
        }
      });
    });
  } catch {
    return false;
  }
}

// Task 1C: Website Reachability Verification
async function verifyWebsite(url: string): Promise<{reachable: boolean, status: number, finalUrl: string}> {
  if (!url || !url.startsWith('http')) {
    return { reachable: false, status: 0, finalUrl: url };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const response = await fetch(url, {
      method: 'HEAD',
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; LeadJin/1.0; +https://leadjin.app)'
      }
    });

    clearTimeout(timeout);

    return {
      reachable: response.ok,
      status: response.status,
      finalUrl: response.url || url
    };
  } catch (error: any) {
    // Try GET if HEAD fails (some servers don't support HEAD)
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);

      const response = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; LeadJin/1.0; +https://leadjin.app)'
        }
      });

      clearTimeout(timeout);

      return {
        reachable: response.ok,
        status: response.status,
        finalUrl: response.url || url
      };
    } catch {
      return { reachable: false, status: 0, finalUrl: url };
    }
  }
}

// Task 1D: LinkedIn URL Discovery
async function discoverLinkedIn(name: string, company: string, apiKey: string): Promise<string | null> {
  try {
    const ai = getGenAI(apiKey);

    const searchPrompt = `Search Google for LinkedIn profile of "${name}" at "${company}".
Search query: site:linkedin.com/in "${name}" "${company}"

Return ONLY the LinkedIn profile URL if found. The URL must start with https://linkedin.com/in/ or https://www.linkedin.com/in/
If no LinkedIn profile found, return NULL. You have NO live web access here — return NULL rather than inventing a URL.`;

    // F-20: resolve the model here through genaiClient (no dead "flash-lite"
    // literal). F-28: Google Search grounding is NOT available on the local
    // Ollama path — callOllama never serialises config.tools, so no tools
    // config is passed at all. The URL below is an UNGROUNDED best-effort
    // guess, never a live-search result; callers must treat it as unverified.
    const searchRes = await ai.models.generateContent({
      model: resolveModel(LEADJIN_PROVIDER),
      contents: searchPrompt,
    });

    const raw = (searchRes.text || '').trim();

    // Extract LinkedIn URL from response
    const linkedinMatch = raw.match(/https:\/\/(?:www\.)?linkedin\.com\/in\/[^\s"<>]+/i);
    if (linkedinMatch) {
      const url = linkedinMatch[0];
      // Validate URL format
      if (url.startsWith('https://linkedin.com/in/') || url.startsWith('https://www.linkedin.com/in/')) {
        return url;
      }
    }

    return null;
  } catch (e: any) {
    // A budget/attribution refusal is a product outcome, never a "no LinkedIn
    // found": rethrow it so the route can answer 402 with the typed code
    // (L4.3 proof (b)). Provider failures still fall through to null.
    if (e instanceof UsageError) throw e;
    console.warn('[LinkedIn Discovery] Failed:', (e as Error).message);
    return null;
  }
}

// Task 1E: Data-Driven Lead Score Recalculation
function recalculateLeadScore(lead: any): { score: number, breakdown: object } {
  const breakdown: any = {
    title_match: lead.score_breakdown?.title_match || 0,
    company_size: lead.score_breakdown?.company_size || 0,
    industry_fit: lead.score_breakdown?.industry_fit || 0,
    geography: lead.score_breakdown?.geography || 0,
    pain_signals: 0,
    engagement: 0,
    vision_2030: 0,
    intent_signals: 0,
  };

  // pain_signals: 4 pts per signal (max 16)
  if (lead.pain_signals && Array.isArray(lead.pain_signals)) {
    breakdown.pain_signals = Math.min(lead.pain_signals.length * 4, 16);
  }

  // engagement: based on verifiable signals (max 15)
  if (lead.website_verified) breakdown.engagement += 5;
  if (lead.email_verified === true || lead.email_verified === 1) breakdown.engagement += 5;
  if (lead.linkedin && lead.linkedin.startsWith('http')) breakdown.engagement += 5;

  // Vision 2030 alignment: strong signal for KSA leads (max 20)
  if (lead.vision_2030_score && typeof lead.vision_2030_score === 'number') {
    breakdown.vision_2030 = Math.round((lead.vision_2030_score / 100) * 20);
  }

  // Intent signals from DB: high-confidence signals boost score (max 15)
  if (lead.lead_id) {
    try {
      const signalRows = (db as any).prepare(
        "SELECT confidence FROM intent_signals WHERE lead_id = ? AND confidence >= 70"
      ).all(lead.lead_id) as { confidence: number }[];
      if (signalRows.length > 0) {
        breakdown.intent_signals = Math.min(signalRows.length * 3, 15);
      }
    } catch {
      // intent_signals table may not exist yet — silently skip
    }
  }

  const score = Math.min(
    breakdown.title_match +
    breakdown.company_size +
    breakdown.industry_fit +
    breakdown.geography +
    breakdown.pain_signals +
    breakdown.engagement +
    breakdown.vision_2030 +
    breakdown.intent_signals,
    100
  );

  return { score, breakdown };
}

// --- Meeting-Ready Trigger ---
// Marks a lead as "meeting ready" when its lead_score crosses the threshold.
// This triggers the calendar booking flow in the UI.
function updateMeetingReadyStatus(lead: any): number {
  return computeMeetingReady(lead);
}

// Persist the meeting-ready flag and record the trigger once, when a lead
// crosses the threshold. Returns true when this call fired the trigger.
function applyMeetingReadyTrigger(
  leadId: string,
  userId: number,
  previousScore: number | null | undefined,
  nextScore: number | null | undefined,
): boolean {
  const wasReady = (previousScore ?? 0) >= MEETING_READY_THRESHOLD;
  const isReady = computeMeetingReady({ lead_score: nextScore }) === 1;
  if (!isReady || wasReady) return false;

  const updated = db.prepare("UPDATE leads SET meeting_ready = 1 WHERE lead_id = ? AND user_id = ?")
    .run(leadId, userId);
  if (updated.changes === 0) return false;
  try {
    return logActivity(
      db,
      leadId,
      userId,
      'MEETING_READY',
      `Meeting-Ready trigger fired: lead score reached ${nextScore} (threshold ${MEETING_READY_THRESHOLD}). Calendar booking flow unlocked.`,
    );
  } catch {
    // The trigger must not fail just because the activity log is unavailable.
    return false;
  }
}

// --- Pre-Crawl Cache Helpers ---
function generateEmailFromPattern(name: string, domain: string, pattern: string): string {
  if (!domain || !name) return '';
  const parts = name.trim().split(/\s+/);
  if (parts.length < 2) return '';
  const first = parts[0].toLowerCase();
  const last = parts[parts.length - 1].toLowerCase();

  if (pattern === 'first.last') return `${first}.${last}@${domain}`;
  if (pattern === 'flast') return `${first[0]}${last}@${domain}`;
  if (pattern === 'first') return `${first}@${domain}`;
  return `${first}.${last}@${domain}`;
}

export function getCachedLeadsForHarvest(db: any, params: any): any[] {
  const industry = params.targetIndustry;
  const limit = params.limit || 10;
  const fetchLimit = Math.max(limit * 3, 50); // over-fetch so we can deduplicate across tiers

  const industryPattern = `%${industry}%`;

  // --- Normalise geography params ---
  // params.geography can be an array ['Saudi Arabia'] or a string 'Saudi Arabia'
  // params.targetCity is an optional single city string
  const geographyTerms: string[] = [];
  if (params.targetCity && typeof params.targetCity === 'string' && params.targetCity.trim()) {
    geographyTerms.push(params.targetCity.trim());
  }
  if (Array.isArray(params.geography)) {
    for (const g of params.geography) {
      if (g && typeof g === 'string' && g.trim()) geographyTerms.push(g.trim());
    }
  } else if (params.geography && typeof params.geography === 'string' && params.geography.trim()) {
    geographyTerms.push(params.geography.trim());
  }

  // Build SQL fragment for geography — company_cache has city + headquarters (no country column)
  // person_cache has city column
  const geoFilter = geographyTerms.length > 0
    ? 'AND (' + geographyTerms.map(() => '(c.city LIKE ? OR p.city LIKE ? OR c.headquarters LIKE ?)').join(' OR ') + ')'
    : '';
  const geoParams: string[] = [];
  for (const term of geographyTerms) {
    geoParams.push(`%${term}%`); // c.city
    geoParams.push(`%${term}%`); // p.city
    geoParams.push(`%${term}%`); // c.headquarters
  }

  // Company-only geo filter (no person_cache join)
  const geoFilterC = geographyTerms.length > 0
    ? 'AND (' + geographyTerms.map(() => '(c.city LIKE ? OR c.headquarters LIKE ?)').join(' OR ') + ')'
    : '';
  const geoParamsC: string[] = [];
  for (const term of geographyTerms) {
    geoParamsC.push(`%${term}%`); // c.city
    geoParamsC.push(`%${term}%`); // c.headquarters
  }

  const seen = new Set<string>(); // deduplicate by domain+name
  const results: any[] = [];

  const makeRow = (r: any, emailVerified: boolean, emailSource: string) => {
    const lead_id = `cache-${Date.now()}-${results.length}`;
    const domain = r.domain || r.c_domain || '';
    const email = r.email || (r.email_pattern && r.name ? generateEmailFromPattern(r.name, domain, r.email_pattern) : '');
    const resolvedSource = email
      ? (emailVerified ? 'smtp_verified' : (r.email ? emailSource : 'pattern_guess'))
      : '';
    return {
      lead_id,
      name: r.name || '',
      title: r.title || '',
      company: r.company_name || r.c_company || '',
      industry: r.c_industry || r.industry || industry,
      email,
      email_verified: emailVerified,
      verified: emailVerified,
      email_source: resolvedSource,
      phone: r.c_phone || r.phone || '',
      linkedin: r.linkedin_url || '',
      twitter: r.x_handle || '',
      website: domain ? `https://${domain}` : '',
      company_x: r.x_handle || '',
      company_snapchat: r.snapchat || '',
      company_tiktok: r.tiktok || '',
      lead_score: emailVerified ? 82 : (email ? 65 : 45),
      score_breakdown: {
        title_match: r.name ? 15 : 0,
        company_size: 10,
        industry_fit: 18,
        geography: 15,
        pain_signals: emailVerified ? 12 : 0,
        engagement: emailVerified ? 12 : (email ? 7 : 5),
      },
      pain_signals: [],
      trigger_events: [],
      outreach_recommendation: emailVerified
        ? `Pre-verified lead from database. Email confirmed via SMTP.`
        : (email ? `Pre-crawled lead from database. Email pending verification.` : `Pre-crawled company from database. No contact found yet.`),
      confidence: emailVerified ? 'high' : (email ? 'medium' : 'low'),
      gsse_metadata: {
        harvest_timestamp: new Date().toISOString(),
        logic_hash: lead_id,
        signature: `GSSE-CACHE-${lead_id.slice(-8).toUpperCase()}`,
        spatial_layer_proof: `Company ${r.company_name || r.c_company} in ${r.c_city || r.city || 'database'}`,
        semantic_layer_proof: `Pre-crawled and cached from public sources`,
        cultural_layer_proof: `Regional B2B context verified`,
      },
      company_data: {
        description: r.description || '',
        size: r.company_size || '',
        headquarters: r.headquarters || r.c_city || '',
        specialties: [],
      },
    };
  };

  // ── Tier 1: SMTP-verified emails ─────────────────────────────────────────
  if (results.length < limit) {
    const q1 = `
      SELECT p.*, c.domain as c_domain, c.company_name as c_company, c.phone as c_phone,
             c.x_handle, c.snapchat, c.tiktok, c.headquarters, c.company_size, c.description,
             c.industry as c_industry, c.city as c_city, c.email_pattern
      FROM person_cache p
      LEFT JOIN company_cache c ON p.domain = c.domain
      WHERE (c.industry LIKE ? OR p.industry LIKE ?)
      AND p.name IS NOT NULL AND p.name != ''
      AND p.email IS NOT NULL AND p.email != ''
      AND p.email_verified = 1
      ${geoFilter}
      ORDER BY p.verified_at DESC
      LIMIT ?
    `;
    const rows1 = db.prepare(q1).all(industryPattern, industryPattern, ...geoParams, fetchLimit) as any[];
    for (const r of rows1) {
      const key = `${r.domain || r.c_domain}|${r.name}`;
      if (!seen.has(key)) { seen.add(key); results.push(makeRow(r, true, 'smtp_verified')); }
      if (results.length >= limit) break;
    }
  }

  // ── Tier 2: Unverified emails (crawled but not yet SMTP-checked) ─────────
  if (results.length < limit) {
    const q2 = `
      SELECT p.*, c.domain as c_domain, c.company_name as c_company, c.phone as c_phone,
             c.x_handle, c.snapchat, c.tiktok, c.headquarters, c.company_size, c.description,
             c.industry as c_industry, c.city as c_city, c.email_pattern
      FROM person_cache p
      LEFT JOIN company_cache c ON p.domain = c.domain
      WHERE (c.industry LIKE ? OR p.industry LIKE ?)
      AND p.name IS NOT NULL AND p.name != ''
      AND p.email IS NOT NULL AND p.email != ''
      AND p.email_verified = 0
      ${geoFilter}
      ORDER BY p.crawled_at DESC
      LIMIT ?
    `;
    const rows2 = db.prepare(q2).all(industryPattern, industryPattern, ...geoParams, fetchLimit) as any[];
    for (const r of rows2) {
      const key = `${r.domain || r.c_domain}|${r.name}`;
      if (!seen.has(key)) { seen.add(key); results.push(makeRow(r, false, 'crawled')); }
      if (results.length >= limit) break;
    }
  }

  // ── Tier 3: People with no email — generate from company email_pattern ───
  if (results.length < limit) {
    const q3 = `
      SELECT p.*, c.domain as c_domain, c.company_name as c_company, c.phone as c_phone,
             c.x_handle, c.snapchat, c.tiktok, c.headquarters, c.company_size, c.description,
             c.industry as c_industry, c.city as c_city, c.email_pattern
      FROM person_cache p
      LEFT JOIN company_cache c ON p.domain = c.domain
      WHERE (c.industry LIKE ? OR p.industry LIKE ?)
      AND p.name IS NOT NULL AND p.name != ''
      AND (p.email IS NULL OR p.email = '')
      AND c.email_pattern IS NOT NULL AND c.email_pattern != ''
      AND (p.domain IS NOT NULL AND p.domain != '')
      ${geoFilter}
      ORDER BY p.crawled_at DESC
      LIMIT ?
    `;
    const rows3 = db.prepare(q3).all(industryPattern, industryPattern, ...geoParams, fetchLimit) as any[];
    for (const r of rows3) {
      const domain = r.domain || r.c_domain || '';
      if (!domain || !r.name) continue;
      const guessed = generateEmailFromPattern(r.name, domain, r.email_pattern);
      if (!guessed) continue;
      r.email = guessed; // inject so makeRow uses it
      const key = `${domain}|${r.name}`;
      if (!seen.has(key)) { seen.add(key); results.push(makeRow(r, false, 'pattern_guess')); }
      if (results.length >= limit) break;
    }
  }

  // ── Tier 4: Company-only fallback (no person data in person_cache) ────────
  if (results.length < limit) {
    const q4 = `
      SELECT c.domain, c.company_name, c.city as c_city, c.industry as c_industry,
             c.phone as c_phone, c.email_pattern,
             c.x_handle, c.snapchat, c.tiktok, c.headquarters, c.company_size, c.description,
             c.domain as c_domain, c.company_name as c_company,
             NULL as name, NULL as title, NULL as email, 0 as email_verified,
             NULL as linkedin_url, NULL as verified_at, c.crawled_at, NULL as phone
      FROM company_cache c
      WHERE c.industry LIKE ?
      ${geoFilterC}
      ORDER BY c.crawled_at DESC
      LIMIT ?
    `;
    const rows4 = db.prepare(q4).all(industryPattern, ...geoParamsC, fetchLimit) as any[];
    for (const r of rows4) {
      const key = `${r.domain}|company-only`;
      if (!seen.has(key)) { seen.add(key); results.push(makeRow(r, false, '')); }
      if (results.length >= limit) break;
    }
  }

  console.log(`[Cache] getCachedLeadsForHarvest: industry="${industry}", geo=[${geographyTerms.join(', ')}] → ${results.length} results (limit ${limit})`);
  return results.slice(0, limit);
}

// --- Server-Side Lead Harvest ---
app.post("/api/leads/harvest", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  resetMonthlyIfNeeded(user.id);
  const fresh = db.prepare("SELECT email, subscription_plan, subscription_expires_at, trial_ends_at, monthly_searches_used, monthly_searches_limit, api_key, is_founder FROM users WHERE id = ?").get(user.id) as any;
  // Trial/subscription gate
  const subStatus = getSubscriptionStatus(fresh);
  if (!subStatus.isActive) {
    return res.status(403).json({ error: "trial_expired", message: "Your 14-day Pro trial has ended. Upgrade to continue harvesting leads.", upgrade: true });
  }
  // Founder bypass: unlimited searches
  if (!isFounder(fresh.email) && fresh.monthly_searches_limit !== -1 && fresh.monthly_searches_used >= fresh.monthly_searches_limit) {
    return res.status(429).json({ error: "monthly search quota exceeded", used: fresh.monthly_searches_used, limit: fresh.monthly_searches_limit });
  }

  // Use user's Gemini API key if available (except for founder who uses server key)
  const apiKey = !fresh.is_founder && fresh.api_key ? decryptApiKey(fresh.api_key) : process.env.API_KEY;

  // Validate required fields. Every value is normalised to the shape the
  // pipeline expects first: the documented client sends arrays
  // ({"userServices":["software"]}), and calling .trim() on those used to throw
  // inside the handler — no response, no job id, client timeout.
  if (!req.body?.searchParams) return res.status(400).json({ error: "searchParams required" });
  const normalized = normalizeHarvestParams(req.body.searchParams);
  if (normalized.ok === false) {
    if (normalized.code === "missing") {
      return res.status(400).json({ error: `${normalized.field} is required` });
    }
    return res.status(400).json({ error: "invalid_search_params" });
  }
  const params = normalized.value;

  // Create the job and reserve the monthly search slot in one transaction: the
  // counter moves here, when the job is accepted, not when the pipeline finishes.
  // A failed insert rolls the charge back with it.
  const jobId = randomUUID();
  const startedAt = new Date().toISOString();
  const startJob = db.transaction((userId: number, id: string, jobParams: any, at: string): boolean => {
    const reserved = db.prepare(`
      UPDATE users
      SET monthly_searches_used = monthly_searches_used + 1
      WHERE id = ?
        AND (monthly_searches_limit = -1 OR monthly_searches_used < monthly_searches_limit)
    `).run(userId);
    if (reserved.changes === 0) return false;
    createHarvestJob(db, id, userId, jobParams, at);
    return true;
  });

  if (!startJob(user.id, jobId, params, startedAt)) {
    const after = db.prepare("SELECT monthly_searches_used, monthly_searches_limit FROM users WHERE id = ?").get(user.id) as any;
    return res.status(429).json({ error: "monthly search quota exceeded", used: after?.monthly_searches_used, limit: after?.monthly_searches_limit });
  }

  // Answer immediately. The pipeline runs after the response is handed off; a
  // slow hunt can no longer hold the request open.
  res.status(201).json({ job_id: jobId, status: "running" });

  setImmediate(() => {
    void runHarvestJob(db, jobId, { userApiKey: apiKey }).catch((err: any) => {
      console.error('[Harvest] Job runner crashed:', err?.stack || err?.message);
      failHarvestJob(db, jobId, err?.message ?? String(err));
    });
  });
});

// --- Harvest job status (persisted, owner-scoped) ---
app.get("/api/leads/harvest/:jobId", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const view = getHarvestJobView(db, req.params.jobId, user.id);
  if (!view) return res.status(404).json({ error: "job not found" });
  res.json(view);
});

// --- Per-Lead Email Enrichment (called after harvest returns) ---
app.post("/api/leads/enrich", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const fresh = db.prepare("SELECT email, api_key, is_founder FROM users WHERE id = ?").get(user.id) as any;
  let apiKey = process.env.API_KEY;
  if (!fresh.is_founder && fresh.api_key) {
    apiKey = decryptApiKey(fresh.api_key);
  }

  const { lead } = req.body;
  if (!lead || !lead.name || !lead.company) return res.status(400).json({ error: "lead object required" });

  // Credit check — founders bypass
  const founderUser = fresh.is_founder || isFounder(fresh.email);
  if (!founderUser) {
    const creditCheck = checkEnrichmentCredits(user.id, 1);
    if (!creditCheck.hasCredits) {
      return res.status(402).json({ error: "Insufficient enrichment credits", code: "budget_exceeded", balance: creditCheck.balance, needed: 1 });
    }
  }

  // L9.13 settle-exactly-once: this handler used to debit inside the nested
  // waterfall try (whose catch only logged and fell through to a SECOND debit
  // path), so a throw there left the first debit posted with no refund. Now
  // the waterfall and the fallback only PRODUCE a candidate — neither debits,
  // responds, nor settles. Exactly one debit site sits below, guarded by
  // `settled`, and the outer catch refunds it iff this request actually posted
  // it (`debited`, set only from debitEnrichmentCredits' posted result).
  // debitEnrichmentCredits is idempotent per reference inside its transaction,
  // so a concurrent duplicate for the same lead cannot post a second debit.
  let debited = false;
  let settled = false;
  // Stable idempotency reference: the caller's lead_id when supplied, else a
  // deterministic per-user/per-lead key so duplicates settle once either way.
  const debitReference: string =
    lead.lead_id != null && String(lead.lead_id) !== ''
      ? String(lead.lead_id)
      : `enrich:${user.id}:${String(lead.name).toLowerCase()}|${String(lead.company).toLowerCase()}|${String(lead.domain ?? lead.website ?? '').toLowerCase()}`;

  try {
    type Candidate = { email: string; verified: boolean; source: string };
    let candidate: Candidate | null = null;
    let guess: Candidate | null = null;
    let waterfallError: string | null = null;
    let fallbackProviderError: string | null = null;

    // Try waterfall enrichment first (if any providers are configured). No
    // debit and no response inside this try: a throw here records the failure
    // and falls through to the fallback with nothing posted to settle.
    const activeProviders = waterfallEnrichment.getActiveProviders();
    if (activeProviders.length > 0) {
      try {
        const waterfallResult = await waterfallEnrichment.enrichContact({
          name: lead.name,
          company: lead.company,
          domain: lead.domain,
        });
        if (waterfallResult?.email?.value) {
          const wf: Candidate = {
            email: waterfallResult.email.value,
            verified: waterfallResult.email.verified,
            source: waterfallResult.email.source,
          };
          if (wf.source === 'pattern_guess') guess = wf;
          else candidate = wf;
        }
      } catch (waterfallErr: any) {
        waterfallError = String(waterfallErr?.message ?? waterfallErr).slice(0, 300);
        console.warn('[Enrichment] Waterfall failed, falling back to Gemini:', waterfallError);
      }
    }

    // Fall back to existing Gemini pipeline only when nothing billable arrived.
    if (!candidate) {
      const result = await enrichLeadEmail(lead, apiKey ?? '');
      if (result.providerError) fallbackProviderError = result.providerError;
      if (result.email && result.source !== 'pattern_guess') {
        candidate = { email: result.email, verified: result.verified, source: result.source };
      } else if (result.email) {
        guess ??= { email: result.email, verified: result.verified, source: result.source };
      }
    }

    const notBilled = { billed: false, charged: false } as const;

    // Billable delivery: settle exactly once, then answer 200.
    if (candidate) {
      let charged = false;
      if (!founderUser && !settled) {
        settled = true;
        charged = debitEnrichmentCredits(user.id, 1, 'email_enrichment', `Email enrichment for ${lead.name} at ${lead.company}`, debitReference);
        debited = charged;
      } else {
        settled = true;
      }
      return replyOnce(res)(200, {
        lead_id: lead.lead_id,
        email: candidate.email,
        email_verified: candidate.verified,
        email_source: candidate.source,
        billed: charged,
        charged,
        ...(founderUser ? { founder_bypass: true } : {}),
        ...(!founderUser && !charged ? { duplicate: true, billing_reason: 'already_billed_for_this_lead' } : {}),
      });
    }

    // Pattern guess: NEVER billed (L9.13). A guess is not a delivered
    // enrichment, so it must not debit a credit on either provider path.
    if (guess) {
      if (fallbackProviderError) {
        // Provider failed and nothing verified was delivered: honest non-2xx
        // naming the failure and that nothing was billed. The guess itself is
        // returned under `guess` (not `email`) so no client can mistake it
        // for a delivered address.
        return replyOnce(res)(502, {
          lead_id: lead.lead_id,
          email: null,
          email_verified: false,
          email_source: 'pattern_guess',
          guess: guess.email,
          guess_not_billed: true,
          ...notBilled,
          error: `Enrichment provider failed (${fallbackProviderError}); no verified email was delivered and nothing was billed.`,
        });
      }
      // Providers answered but produced only a guess: 200 is honest only with
      // the explicit not-billed marker.
      return replyOnce(res)(200, {
        lead_id: lead.lead_id,
        email: guess.email,
        email_verified: false,
        email_source: 'pattern_guess',
        guess_not_billed: true,
        ...notBilled,
        billing_reason: 'pattern_guess_not_delivered',
        ...(waterfallError ? { waterfall_error: waterfallError } : {}),
      });
    }

    // Nothing delivered. Provider failure -> 502 (nothing billed); a clean
    // miss stays the existing 200-with-null contract, also unbilled.
    if (fallbackProviderError) {
      return replyOnce(res)(502, {
        lead_id: lead.lead_id,
        email: null,
        email_verified: false,
        email_source: 'error',
        ...notBilled,
        error: `Enrichment provider failed (${fallbackProviderError}); nothing was delivered and nothing was billed.`,
      });
    }
    return replyOnce(res)(200, { lead_id: lead.lead_id, email: null, email_verified: false, email_source: 'not_found', ...notBilled });
  } catch (err: any) {
    // Refund any credit THIS request actually posted; a run that charged
    // nothing (founder, miss, duplicate no-op, or a debit that threw before
    // posting) must never be reversed.
    if (debited) {
      refundEnrichmentCredits(user.id, 1, 'email_enrichment', `Email enrichment for ${lead.name} at ${lead.company}`, debitReference);
      debited = false;
    }
    if (err instanceof InsufficientEnrichmentCreditsError) {
      return replyOnce(res)(402, { error: "Insufficient enrichment credits", balance: err.balance, needed: err.needed, billed: false, charged: false });
    }
    return replyOnce(res)(500, { lead_id: lead.lead_id, email: null, email_verified: false, email_source: 'error', billed: false, charged: false, error: 'enrichment failed; nothing was billed (any charge posted by this request was refunded)' });
  }
});

// --- Waterfall: Direct enrichment for a single lead ---
app.post("/api/leads/enrich-waterfall", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { lead_id, name, company, domain } = req.body;
  if (!name || !company) return replyOnce(res)(400, { error: "name and company required" });

  const freshUser = db.prepare("SELECT email, is_founder FROM users WHERE id = ?").get(user.id) as any;
  const founderUser = freshUser?.is_founder || isFounder(freshUser?.email || '');

  // Credit check — need at least 1 credit (email) to start
  if (!founderUser) {
    const creditCheck = checkEnrichmentCredits(user.id, 1);
    if (!creditCheck.hasCredits) {
      return replyOnce(res)(402, { error: "Insufficient enrichment credits", balance: creditCheck.balance, needed: 1 });
    }
  }

  try {
    const result = await waterfallEnrichment.enrichContact({ name, company, domain });
    if (!result) {
      return replyOnce(res)(200, { success: false });
    }

    // Charge everything that was found in one transaction: the whole delivered
    // set is paid or none of it is. The old path charged the email, then reversed
    // it with a refund row written as a NEGATIVE amount when the phone could not
    // be paid, which read as a second debit in the ledger.
    if (!founderUser) {
      const delivered: Array<{ index: number; email: boolean; phone: boolean; description: string }> = [];
      if (result.email?.value) {
        delivered.push({ index: 0, email: true, phone: false, description: `Email enrichment for ${name} at ${company}` });
      }
      if (result.phone?.value) {
        delivered.push({ index: 0, email: false, phone: true, description: `Phone enrichment for ${name} at ${company}` });
      }
      if (delivered.length > 0) {
        try {
          debitEnrichmentBatch(user.id, delivered, `waterfall_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`);
        } catch (err: any) {
          if (err instanceof InsufficientEnrichmentCreditsError) {
            return replyOnce(res)(402, { error: 'Insufficient enrichment credits', balance: err.balance, needed: err.needed });
          }
          throw err;
        }
      }
    }

    replyOnce(res)(200, {
      success: true,
      email: result.email?.value ?? null,
      phone: result.phone?.value ?? null,
      email_verified: result.email?.verified ?? false,
      source: result.email?.source ?? result.phone?.source ?? null,
    });
  } catch (err: any) {
    console.error('[enrich-waterfall]', err.message);
    replyOnce(res)(500, { success: false, error: "internal server error" });
  }
});

// --- Waterfall: Bulk enrichment ---------------------------------------------
// L4.4: the batch is admitted per item through the same ledger the single path
// uses (src/services/bulkEnrichment.ts). Items are admitted in order and each
// one reserves before its work; a cap denial denies that item and every item
// after it, rolls the denied item's rows back, and the response is 402 with
// the budget error plus the per-item outcomes.
app.post("/api/leads/enrich-bulk", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { leads, concurrency } = req.body;
  if (!Array.isArray(leads) || leads.length === 0) {
    return res.status(400).json({ error: "leads array required" });
  }
  // Accepted for response compatibility. Admission is ordered per item so the
  // cap admits exactly the items it can pay for; the pool size no longer
  // changes which items run.
  const requestedConcurrency = Number(concurrency);
  const poolSize = Number.isFinite(requestedConcurrency) && requestedConcurrency > 0
    ? Math.min(Math.floor(requestedConcurrency), BULK_ENRICH_MAX_CONCURRENCY)
    : 3;

  const freshUser = db.prepare("SELECT email, is_founder FROM users WHERE id = ?").get(user.id) as any;
  const founderUser = freshUser?.is_founder || isFounder(freshUser?.email || '');

  // Pre-flight credit check — require at least 1 credit to start bulk enrichment
  if (!founderUser) {
    const creditCheck = checkEnrichmentCredits(user.id, 1);
    if (!creditCheck.hasCredits) {
      return res.status(402).json({ error: "Insufficient enrichment credits", code: "budget_exceeded", balance: creditCheck.balance, needed: 1 });
    }
  }

  try {
    const run = await runBulkItems({
      items: leads,
      db,
      idempotencyKey: req.get('Idempotency-Key') || (req.body as any)?.idempotency_key,
      runItem: (lead: any) => waterfallEnrichment.enrichContact(lead),
    });

    const toResult = (lead: any, result: any) => ({
      name: lead.name,
      company: lead.company,
      email: result?.email?.value ?? null,
      phone: result?.phone?.value ?? null,
      source: result?.email?.source ?? result?.phone?.source ?? null,
      verified: result?.email?.verified ?? false,
    });

    // Charge what actually ran and delivered, under the batch's stable key so a
    // retried batch cannot charge the same item twice. Denied items are not
    // charged and were rolled back to no ledger rows.
    const delivered: Array<{ index: number; email: boolean; phone: boolean; description: string }> = [];
    for (const outcome of run.outcomes) {
      if (outcome.status !== 'allowed') continue;
      const lead = leads[outcome.index] as any;
      const result: any = outcome.result;
      if (!founderUser) {
        if (result?.email) delivered.push({ index: outcome.index, email: true, phone: false, description: `Bulk email enrichment for ${lead.name} at ${lead.company}` });
        if (result?.phone?.value) delivered.push({ index: outcome.index, email: false, phone: true, description: `Bulk phone enrichment for ${lead.name} at ${lead.company}` });
      }
    }
    // A batch refused with a denial debits nothing, as on enrich-v2/bulk.
    if (!founderUser && delivered.length > 0 && !(run.summary.denied > 0 && run.budgetError)) {
      try {
        debitEnrichmentBatch(user.id, delivered, run.idempotencyKey);
      } catch (err: any) {
        if (err instanceof InsufficientEnrichmentCreditsError) {
          return replyOnce(res)(402, { error: 'Insufficient enrichment credits', balance: err.balance, needed: err.needed });
        }
        throw err;
      }
    }

    const body = {
      results: run.outcomes.map((outcome) => (outcome.status === 'allowed' ? toResult(leads[outcome.index], outcome.result) : null)),
      outcomes: run.outcomes,
      summary: run.summary,
      stats: {
        total: leads.length,
        enriched: run.summary.allowed,
        failed: run.summary.failed,
        denied: run.summary.denied,
        concurrency: poolSize,
        maxConcurrency: BULK_ENRICH_MAX_CONCURRENCY,
      },
      replayed: run.replayed,
    };

    if (run.summary.denied > 0 && run.budgetError) {
      return replyOnce(res)(402, {
        error: run.budgetError.message,
        code: 'budget_exceeded',
        scope: run.budgetError.scope,
        period: run.budgetError.period,
        capMicroUsd: run.budgetError.capMicroUsd,
        spentMicroUsd: run.budgetError.spentMicroUsd,
        reservedMicroUsd: run.budgetError.reservedMicroUsd,
        requestedMicroUsd: run.budgetError.requestedMicroUsd,
        ...(run.budgetError.creditsAvailable === undefined
          ? {}
          : {
              creditsAvailable: run.budgetError.creditsAvailable,
              creditsSpent: run.budgetError.creditsSpent,
              creditsNeeded: run.budgetError.creditsNeeded,
            }),
        ...body,
      });
    }
    replyOnce(res)(200, body);
  } catch (err: any) {
    if (err instanceof UnattributedCallError) {
      return replyOnce(res)(402, { error: err.message, code: 'unattributed_call' });
    }
    if (err instanceof IdempotencyConflictError) {
      return replyOnce(res)(409, { error: err.message, code: 'idempotency_conflict' });
    }
    console.error('[enrich-bulk]', err.message);
    replyOnce(res)(500, { error: "internal server error" });
  }
});

// ---------------------------------------------------------------------------
// Enrichment Engine v2 — Saudi-first social intelligence (zero paid APIs)
// ---------------------------------------------------------------------------

app.post("/api/leads/enrich-v2", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { lead_id, name, company, domain } = req.body;
  if (!name || !company) return res.status(400).json({ error: "name and company required" });

  const freshUser = db.prepare("SELECT email, is_founder FROM users WHERE id = ?").get(user.id) as any;
  const founderUser = freshUser?.is_founder || isFounder(freshUser?.email || '');

  // A zero (or exhausted) balance must never reach enrichment: same 402 as the
  // bulk route. The delivered item is re-checked atomically below, because only
  // the enrichment result is known to cost credits.
  if (!founderUser) {
    const creditCheck = checkEnrichmentCredits(user.id, 1);
    if (!creditCheck.hasCredits) {
      return res.status(402).json({ error: "Insufficient enrichment credits", code: "budget_exceeded", balance: creditCheck.balance, needed: 1 });
    }
  }

  try {
    const input: EnrichmentInput = { name, company, domain, leadId: lead_id };
    const result = await enrichLead(input);

    // L4.7: a timed-out item is not an enrichment. Do not persist it (a
    // timeout must not clear a previously verified email) and do not charge
    // it; the caller gets the honest timed_out shape with the stalled step.
    if (result.status === 'timed_out') {
      return replyOnce(res)(200, {
        ...result,
        timed_out: true,
        note: 'item deadline exceeded; no enrichment stored and no credits charged',
      });
    }

    // Charge the single delivered item in one atomic transaction before the
    // enriched values are persisted: a refused charge must not write data for
    // free. One email is 1 credit and one phone is 5, with the same unique
    // reference scheme as the bulk route.
    if (!founderUser) {
      try {
        debitEnrichmentBatch(
          user.id,
          [
            {
              index: 0,
              email: Boolean(result?.email),
              phone: Boolean(result?.phone),
              description: `Lead enrichment for ${name} at ${company}`,
            },
          ],
          `enrich_v2_single_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
        );
      } catch (err: any) {
        if (err instanceof InsufficientEnrichmentCreditsError) {
          return replyOnce(res)(402, {
            error: "Insufficient enrichment credits",
            balance: err.balance,
            needed: err.needed,
          });
        }
        throw err;
      }
    }

    // Update lead in DB if lead_id provided
    if (lead_id) {
      try {
        db.prepare(`UPDATE leads SET
          email = COALESCE(?, email),
          email_verified = ?,
          email_source = ?,
          linkedin = COALESCE(?, linkedin),
          phone = COALESCE(?, phone),
          company_x_handle = ?,
          company_snapchat = ?,
          company_tiktok = ?
          WHERE lead_id = ? AND user_id = ?`
        ).run(
          result.email, result.emailConfidence >= 90 ? 1 : 0, result.emailSource,
          result.linkedinUrl, result.phone,
          result.companyXHandle, result.companySnapchat, result.companyTiktok,
          lead_id, user.id
        );
      } catch (dbErr: any) {
        console.warn(`[enrich-v2] DB update skipped: ${dbErr.message}`);
      }
    }

    replyOnce(res)(200, result);
  } catch (err: any) {
    console.error('[enrich-v2]', err.message);
    replyOnce(res)(500, { error: "internal server error" });
  }
});

app.post("/api/leads/enrich-v2/bulk", async (req, res) => {
  console.error("ROUTE-ENTER-BULK");
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { leads } = req.body;
  if (!Array.isArray(leads) || leads.length === 0) {
    return res.status(400).json({ error: "leads array required" });
  }
  if (leads.length > 100) {
    return res.status(400).json({ error: "max 100 leads per batch" });
  }

  const freshUser = db.prepare("SELECT email, is_founder FROM users WHERE id = ?").get(user.id) as any;
  const founderUser = freshUser?.is_founder || isFounder(freshUser?.email || '');

  // R-11 credits contract for this route (restored after the L4.4 merge): a
  // batch the caller's balance cannot cover at 1 credit per item is refused
  // up front with 402 and writes no ledger row. L4.4's per-item admission
  // below still governs the model budget when credits cover the batch, and
  // the service-side per-item credits gate remains the backstop for spend
  // racing between this check and dispatch.
  if (!founderUser) {
    const creditCheck = checkEnrichmentCredits(user.id, leads.length);
    if (!creditCheck.hasCredits) {
      return replyOnce(res)(402, { error: "Insufficient enrichment credits", balance: creditCheck.balance, needed: leads.length });
    }
  }

  try {
    // L4.4: admit each item through the ledger before its work, so a cap
    // denial denies the item and every item after it with the same 402 the
    // single path produces, and writes no ledger row for a denied item.
    const run = await runBulkItems({
      items: leads,
      db,
      idempotencyKey: req.get('Idempotency-Key') || (req.body as any)?.idempotency_key,
      runItem: (l: any) =>
        enrichLead({
          name: l.name,
          company: l.company,
          domain: l.domain,
          leadId: l.lead_id,
        }),
      // L4.7: an item that hit its budget is reported as timed_out with the
      // step, never as a normal enrichment.
      isTimedOut: (r: any) =>
        r?.status === 'timed_out'
          ? { step: r.timedOutStep ?? 'unknown', budgetMs: r.budgetMs ?? 0, elapsedMs: r.durationMs ?? 0 }
          : undefined,
    });

    if (!founderUser) {
      const delivered = run.outcomes
        .filter((outcome) => outcome.status === 'allowed' && (outcome.result?.email || outcome.result?.phone))
        .map((outcome) => ({
          index: outcome.index,
          email: Boolean(outcome.result?.email),
          phone: Boolean(outcome.result?.phone),
          description: `Bulk enrichment for ${leads[outcome.index]?.name} at ${leads[outcome.index]?.company}`,
        }));
      // A batch refused with a denial debits nothing: charging the items that
      // ran before the denial would debit a batch answered 402 below.
      const batchRefused = run.summary.denied > 0 && run.budgetError;
      if (!batchRefused && delivered.length > 0) {
        // The batch's stable key, not a fresh random id: a retried batch is a
        // replay and charges nothing twice.
        try {
          debitEnrichmentBatch(
            user.id,
            delivered.map(({ index, email, phone, description }) => ({ index, email, phone, description })),
            run.idempotencyKey,
          );
        } catch (err: any) {
          if (err instanceof InsufficientEnrichmentCreditsError) {
            return replyOnce(res)(402, {
              error: "Insufficient enrichment credits",
              balance: err.balance,
              needed: err.needed,
              outcomes: run.outcomes,
              summary: run.summary,
            });
          }
          throw err;
        }
      }
    }

    const body = {
      results: run.outcomes.map((outcome) => (outcome.status === 'allowed' ? outcome.result : null)),
      total: leads.length,
      outcomes: run.outcomes,
      summary: run.summary,
      replayed: run.replayed,
      idempotencyKey: run.idempotencyKey,
    };

    if (run.summary.denied > 0 && run.budgetError) {
      return replyOnce(res)(402, {
        error: run.budgetError.message,
        code: 'budget_exceeded',
        scope: run.budgetError.scope,
        period: run.budgetError.period,
        capMicroUsd: run.budgetError.capMicroUsd,
        spentMicroUsd: run.budgetError.spentMicroUsd,
        reservedMicroUsd: run.budgetError.reservedMicroUsd,
        requestedMicroUsd: run.budgetError.requestedMicroUsd,
        ...(run.budgetError.creditsAvailable === undefined
          ? {}
          : {
              creditsAvailable: run.budgetError.creditsAvailable,
              creditsSpent: run.budgetError.creditsSpent,
              creditsNeeded: run.budgetError.creditsNeeded,
            }),
        ...body,
      });
    }
    replyOnce(res)(200, body);
  } catch (err: any) {
    if (err instanceof UnattributedCallError) {
      return replyOnce(res)(402, { error: err.message, code: 'unattributed_call' });
    }
    if (err instanceof IdempotencyConflictError) {
      return replyOnce(res)(409, { error: err.message, code: 'idempotency_conflict' });
    }
    console.error('[enrich-v2/bulk]', err.message);
    replyOnce(res)(500, { error: "internal server error" });
  }
});

app.get("/api/enrichment/status/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // LJ-042: :id is a lead id. Resolve it against the caller's own rows before
  // touching the queue, so another tenant's status is a 404, not a leak.
  const owner = db.prepare("SELECT user_id FROM leads WHERE lead_id = ?").get(req.params.id) as any;
  if (!owner || owner.user_id !== user.id) {
    return res.status(404).json({ error: "not found" });
  }

  const item = getQueueItem(req.params.id);
  if (!item) return res.status(404).json({ error: "not found" });
  res.json(item);
});

app.get("/api/enrichment/stats", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json(getEnrichmentStats());
});

// ---------------------------------------------------------------------------
// Pre-Crawl Engine — Builds lead database before users search
// ---------------------------------------------------------------------------

// LJ-042: the pre-crawl batch is the cross product of cities × industries.
// It is capped by PRECRAWL_MAX_JOBS (default 50, the service default 5×10);
// a larger request is refused with 400 PRECRAWL_BATCH_TOO_LARGE instead of
// starting an uncapped crawl against the operator Gemini key.
const PRECRAWL_MAX_JOBS = (() => {
  const parsed = Number(process.env.PRECRAWL_MAX_JOBS);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 50;
})();

// L4.6: per-tenant caps for caller-facing pre-crawl operations, read from
// config with documented defaults. The daily ceiling counts admitted units
// per tenant per UTC day in precrawl_ops (crawl jobs for a start, 1 per
// verify); the concurrency cap counts admitted-but-unfinished ops. Every
// refusal below happens before any ops/crawl row is written and before any
// provider call, and answers with the product quota shape (429
// { error, used, limit }, as at the monthly-search quota) — never a 500
// and never a silent skip.
const PRECRAWL_DAILY_TENANT_JOB_CEILING = (() => {
  const parsed = Number(process.env.PRECRAWL_DAILY_TENANT_JOB_CEILING);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 10;
})();
const PRECRAWL_MAX_CONCURRENT_PER_TENANT = (() => {
  const parsed = Number(process.env.PRECRAWL_MAX_CONCURRENT_PER_TENANT);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 1;
})();
const PRECRAWL_MAX_VERIFY_BATCH_SIZE = (() => {
  const parsed = Number(process.env.PRECRAWL_MAX_VERIFY_BATCH_SIZE);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 100;
})();

/** The caller's tenant (their workspace). The tenant always comes from the
 *  session user, never from the request body/query. resolveWorkspace is not
 *  used here: its shared 'default' slug would put every user who has no
 *  workspace yet into the first creator's workspace (slug is UNIQUE), which
 *  would merge distinct callers into one tenant. A caller with no workspace
 *  gets a per-user default workspace instead. */
function precrawlCallerTenantId(userId: number): number {
  ensureTenantSchema(db);
  const existing = db
    .prepare('SELECT id FROM client_workspaces WHERE user_id = ? ORDER BY id LIMIT 1')
    .get(userId) as { id: number } | undefined;
  if (existing) return existing.id;
  return createWorkspace(db, { slug: `u${userId}-default`, name: 'Default workspace', userId }).id;
}

function precrawlConcurrencyRefusal(res: any, used: number) {
  return res.status(429).json({
    error: "precrawl concurrency limit exceeded",
    code: "PRECRAWL_CONCURRENCY_EXCEEDED",
    used,
    limit: PRECRAWL_MAX_CONCURRENT_PER_TENANT,
  });
}

function precrawlQuotaRefusal(res: any, used: number, requestedUnits: number) {
  return res.status(429).json({
    error: "precrawl quota exceeded",
    code: "PRECRAWL_QUOTA_EXCEEDED",
    used,
    limit: PRECRAWL_DAILY_TENANT_JOB_CEILING,
    requested_units: requestedUnits,
  });
}

/**
 * L4.6 server-key entitlement: pre-crawl model calls spend the server's
 * provider key, so they are routed through the L4.2 budget path (the
 * tracker reserves and settles every genaiClient call against the caller's
 * plan) AND gated to admin callers by requireAdmin at the route. Here we
 * pre-flight that same ledger: an exhausted daily/monthly plan budget is
 * refused with the budget_exceeded quota shape before anything is written
 * or dispatched; an unknown user/plan is refused explicitly. Returns true
 * when the request was refused (response already sent). Read-only: this
 * writes no usage row.
 */
function precrawlBudgetRefusal(res: any, userId: number): boolean {
  const tracker = getModelUsageTracker();
  if (!tracker) {
    res.status(503).json({ error: "budget_unavailable", code: "budget_unavailable" });
    return true;
  }
  let status: ReturnType<typeof tracker.getBudgetStatus>;
  try {
    status = tracker.getBudgetStatus(userId);
  } catch (err: any) {
    const code = err?.code === 'unknown_user' || err?.code === 'unknown_plan' ? err.code : 'budget_unavailable';
    res.status(code === 'budget_unavailable' ? 503 : 403).json({ error: code, code });
    return true;
  }
  for (const [scope, period] of [['daily', status.daily], ['monthly', status.monthly]] as const) {
    if (period.capMicroUsd > 0 && period.remainingMicroUsd <= 0) {
      res.status(429).json({
        error: "budget_exceeded",
        code: "budget_exceeded",
        detail: `plan ${scope} budget exhausted for ${period.period}`,
        used: period.spentMicroUsd + period.reservedMicroUsd,
        limit: period.capMicroUsd,
      });
      return true;
    }
  }
  return false;
}

function normalizeBatchList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = Array.isArray(value) ? value : [value];
  return [...new Set(list.map((v) => String(v).trim()).filter(Boolean))];
}

app.get("/api/precrawl/stats", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json(getPreCrawlStats(db));
});

app.post("/api/precrawl/start", async (req, res) => {
  // LJ-042: starts an operator-wide crawl; only an admin (secret header +
  // is_admin session) may start one. A non-admin gets 403 ADMIN_REQUIRED;
  // anonymous gets 401. L4.6: the admin gate is also the server-key
  // entitlement — a caller who is not entitled to spend the server's
  // provider key is refused here, before any tenant/counter work.
  if (!requireAdmin(req, res)) return;

  const caller = getUserFromTokenCached(req) as any;
  if (!caller) return;
  const tenantId = precrawlCallerTenantId(caller.id);

  const apiKey = process.env.GEMINI_API_KEY;

  const requestedCities = normalizeBatchList(req.body?.cities);
  const requestedIndustries = normalizeBatchList(req.body?.industries);
  const cities = requestedCities;
  const industries = requestedIndustries;
  const effectiveCities = cities === undefined ? KSA_CITIES.slice(0, 5) : cities;
  const effectiveIndustries = industries === undefined ? INDUSTRIES.slice(0, 10) : industries;
  const jobCount = effectiveCities.length * effectiveIndustries.length;
  if (jobCount > PRECRAWL_MAX_JOBS) {
    return res.status(400).json({
      error: "batch_too_large",
      code: "PRECRAWL_BATCH_TOO_LARGE",
      message: `Pre-crawl batch exceeds the maximum of ${PRECRAWL_MAX_JOBS} city×industry jobs`,
      requested_jobs: jobCount,
      max_jobs: PRECRAWL_MAX_JOBS,
    });
  }

  const { delay_ms } = req.body;

  // L4.6 admission, in order, all before any row is written or any provider
  // call is dispatched: per-tenant concurrency, per-tenant daily ceiling
  // (precrawl_ops units today + this batch), then the L4.2 ledger budget
  // pre-flight. The ops row is inserted synchronously at admission, so a
  // concurrent burst cannot both observe headroom and both spend it.
  const runningOps = tenantRunningOps(db, tenantId);
  if (runningOps >= PRECRAWL_MAX_CONCURRENT_PER_TENANT) {
    return precrawlConcurrencyRefusal(res, runningOps);
  }
  const usedToday = tenantDailyUnits(db, tenantId, precrawlDayKey());
  if (usedToday + jobCount > PRECRAWL_DAILY_TENANT_JOB_CEILING) {
    return precrawlQuotaRefusal(res, usedToday, jobCount);
  }
  if (precrawlBudgetRefusal(res, caller.id)) return;

  const opId = beginPreCrawlOp(db, {
    tenantId,
    userId: caller.id,
    kind: 'start',
    units: jobCount,
  });

  // Non-blocking — crawl runs in background. The background batch re-enters
  // the caller's L4.2 identity explicitly, so every model call reserves and
  // settles against this caller's plan budget and tenant — the server key
  // is spent through the same budget path as any other call, never around it.
  res.json({
    status: 'started',
    cities: cities || KSA_CITIES.slice(0, 5),
    industries: industries || INDUSTRIES.slice(0, 10),
    jobs_requested: jobCount,
    tenant_id: tenantId,
  });

  const callerIdentity = { userId: caller.id, tenantId: String(tenantId) };
  setImmediate(() => {
    runWithCallerContext(callerIdentity, async () => {
      try {
        await runPreCrawlBatch(db, apiKey ?? '', cities, industries, delay_ms || 3000, undefined, {
          tenantId,
          userId: caller.id,
        });
        finishPreCrawlOp(db, opId, 'done');
      } catch (err: any) {
        console.error('[PreCrawl] Batch failed:', err.message);
        finishPreCrawlOp(db, opId, 'failed');
      }
    });
  });
});

app.get("/api/precrawl/search", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const q = (req.query.q as string) || '';
  if (!q || q.length < 2) return res.status(400).json({ error: "query too short" });

  const people = searchPeople(db, q, 50);
  res.json({ results: people, count: people.length });
});

app.get("/api/precrawl/company/:domain", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const company = lookupCompany(db, req.params.domain);
  if (!company) return res.status(404).json({ error: "not found" });
  res.json(company);
});

app.post("/api/precrawl/verify", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // L4.6: verify is job-scoped. The tenant comes from the session; a job id
  // the caller does not own is indistinguishable from a missing one (404),
  // and nothing is started, written, or spent for it.
  const tenantId = precrawlCallerTenantId(user.id);
  const jobId = req.body?.job_id ?? req.body?.jobId;
  if (jobId === undefined || jobId === null || jobId === '') {
    return res.status(400).json({ error: "job_id required", code: "PRECRAWL_JOB_ID_REQUIRED" });
  }
  const job = ownedCrawlJob(db, jobId, tenantId);
  if (!job) return res.status(404).json({ error: "not found" });

  const batchSize = Number(req.body?.batch_size ?? 100);
  if (!Number.isFinite(batchSize) || batchSize <= 0) {
    return res.status(400).json({ error: "batch_size must be a positive number", code: "PRECRAWL_BATCH_INVALID" });
  }
  if (batchSize > PRECRAWL_MAX_VERIFY_BATCH_SIZE) {
    return res.status(400).json({
      error: "batch_too_large",
      code: "PRECRAWL_BATCH_TOO_LARGE",
      message: `Verify batch exceeds the maximum of ${PRECRAWL_MAX_VERIFY_BATCH_SIZE}`,
      requested_batch_size: batchSize,
      max_batch_size: PRECRAWL_MAX_VERIFY_BATCH_SIZE,
    });
  }

  // Same per-tenant admission as start: concurrency, then the daily
  // ceiling (a verify counts as one unit). All refusals precede any write.
  const runningOps = tenantRunningOps(db, tenantId);
  if (runningOps >= PRECRAWL_MAX_CONCURRENT_PER_TENANT) {
    return precrawlConcurrencyRefusal(res, runningOps);
  }
  const usedToday = tenantDailyUnits(db, tenantId, precrawlDayKey());
  if (usedToday + 1 > PRECRAWL_DAILY_TENANT_JOB_CEILING) {
    return precrawlQuotaRefusal(res, usedToday, 1);
  }

  const opId = beginPreCrawlOp(db, {
    tenantId,
    userId: user.id,
    kind: 'verify',
    jobId: job.id,
    units: 1,
  });

  res.json({ status: 'started', batch_size: batchSize, job_id: job.id });
  setImmediate(() => {
    runWithCallerContext({ userId: user.id, tenantId: String(tenantId) }, async () => {
      try {
        await runDailyVerification(db, batchSize, undefined, {
          job: { city: job.city, industry: job.industry },
        });
        finishPreCrawlOp(db, opId, 'done');
      } catch (err: any) {
        console.error('[Verify] Manual verification failed:', err.message);
        finishPreCrawlOp(db, opId, 'failed');
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Pre-Crawl Harvest — Direct query of pre-crawl DB with full filters
// GET /api/precrawl/harvest?industry=...&city=...&country=...&limit=...
// ---------------------------------------------------------------------------
app.get("/api/precrawl/harvest", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // L4.6: harvest is job-scoped — it only ever returns rows for a crawl job
  // the caller's tenant owns. A foreign job id reads exactly like a missing
  // one (404), and a jobless harvest is refused rather than global.
  const tenantId = precrawlCallerTenantId(user.id);
  const jobId = req.query.job_id;
  if (jobId === undefined || jobId === null || jobId === '') {
    return res.status(400).json({ error: "job_id required", code: "PRECRAWL_JOB_ID_REQUIRED" });
  }
  const job = ownedCrawlJob(db, jobId, tenantId);
  if (!job) return res.status(404).json({ error: "not found" });

  const industry = (req.query.industry as string) || '';
  const city = (req.query.city as string) || '';
  const country = (req.query.country as string) || '';
  const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);

  // Build industry filter
  const industryFilter = industry.trim() ? `AND (c.industry LIKE ? OR p.industry LIKE ?)` : '';
  const industryPattern = `%${industry.trim()}%`;

  // Collect all geography terms (city + country both match against city/headquarters)
  const geoTerms: string[] = [];
  if (city.trim()) geoTerms.push(city.trim());
  if (country.trim()) geoTerms.push(country.trim());

  const geoFilter = geoTerms.length > 0
    ? 'AND (' + geoTerms.map(() => '(c.city LIKE ? OR p.city LIKE ? OR c.headquarters LIKE ?)').join(' OR ') + ')'
    : '';
  const geoParams: string[] = [];
  for (const term of geoTerms) {
    geoParams.push(`%${term}%`);
    geoParams.push(`%${term}%`);
    geoParams.push(`%${term}%`);
  }

  try {
    // Query people joined with companies
    const baseArgs: any[] = [];
    if (industry.trim()) { baseArgs.push(industryPattern, industryPattern); }
    baseArgs.push(...geoParams, job.city, job.industry, limit * 2);

    const sql = `
      SELECT p.name, p.title, p.company_name, p.domain, p.email, p.email_verified,
             p.linkedin_url, p.phone as person_phone, p.city as person_city, p.industry as person_industry,
             c.phone as company_phone, c.x_handle, c.snapchat, c.tiktok,
             c.headquarters, c.company_size, c.description,
             c.city as company_city, c.industry as company_industry,
             c.email_pattern, c.crawled_at as company_crawled_at
      FROM person_cache p
      LEFT JOIN company_cache c ON p.domain = c.domain
      WHERE p.name IS NOT NULL AND p.name != ''
      ${industryFilter}
      ${geoFilter}
      AND p.city = ? AND p.industry = ?
      ORDER BY p.email_verified DESC, p.crawled_at DESC
      LIMIT ?
    `;

    const rows = db.prepare(sql).all(...baseArgs) as any[];

    // Also fetch company-only rows (no person match)
    const companyArgs: any[] = [industryPattern];
    const geoFilterC = geoTerms.length > 0
      ? 'AND (' + geoTerms.map(() => '(c.city LIKE ? OR c.headquarters LIKE ?)').join(' OR ') + ')'
      : '';
    const geoParamsC: string[] = [];
    for (const term of geoTerms) {
      geoParamsC.push(`%${term}%`);
      geoParamsC.push(`%${term}%`);
    }
    companyArgs.push(...geoParamsC, job.city, job.industry, limit);

    const companySql = `
      SELECT c.domain, c.company_name, c.city as company_city, c.industry as company_industry,
             c.phone as company_phone, c.email_pattern, c.x_handle, c.snapchat, c.tiktok,
             c.headquarters, c.company_size, c.description,
             NULL as name, NULL as title, NULL as email, 0 as email_verified,
             NULL as linkedin_url, NULL as person_phone, NULL as person_city,
             NULL as person_industry
      FROM company_cache c
      WHERE c.industry LIKE ?
      ${geoFilterC}
      AND c.city = ? AND c.industry = ?
      ORDER BY c.crawled_at DESC
      LIMIT ?
    `;
    const companyRows = db.prepare(companySql).all(...companyArgs) as any[];

    const stats = {
      total_people: rows.length,
      total_companies: companyRows.length,
      verified_emails: rows.filter((r: any) => r.email_verified === 1).length,
      unverified_emails: rows.filter((r: any) => r.email && !r.email_verified).length,
      no_email: rows.filter((r: any) => !r.email).length,
    };

    replyOnce(res)(200, { people: rows.slice(0, limit), companies: companyRows, stats, filters: { industry, city, country, limit, job_id: job.id } });
  } catch (err: any) {
    console.error('[PreCrawl Harvest] Query error:', err.message);
    replyOnce(res)(500, { error: 'Query failed' });
  }
});

// ---------------------------------------------------------------------------
// CSV Bulk Upload + Enrichment
// ---------------------------------------------------------------------------

// Temp storage: uploadId → { rows, expiresAt }
const csvUploadStore = new Map<string, { rows: Record<string, string>[]; headers: string[]; expiresAt: number }>();

// Auto-expire old entries every 5 minutes (timer starts in startServer; LJ-011)
function pruneCsvUploadStore() {
  const now = Date.now();
  for (const [id, entry] of csvUploadStore.entries()) {
    if (entry.expiresAt < now) csvUploadStore.delete(id);
  }
}

/** Minimal multipart/form-data parser — extracts the first file field as a Buffer */
function parseMultipartFile(body: Buffer, contentType: string): { filename: string; buffer: Buffer } | null {
  const boundaryMatch = contentType.match(/boundary=([^\s;]+)/);
  if (!boundaryMatch) return null;
  const boundary = Buffer.from('--' + boundaryMatch[1]);

  let start = 0;
  while (start < body.length) {
    const boundaryIdx = body.indexOf(boundary, start);
    if (boundaryIdx === -1) break;

    const headerStart = boundaryIdx + boundary.length + 2; // skip \r\n
    const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), headerStart);
    if (headerEnd === -1) break;

    const headerStr = body.slice(headerStart, headerEnd).toString();
    const isFile = /filename=/i.test(headerStr);

    const dataStart = headerEnd + 4; // skip \r\n\r\n
    const nextBoundary = body.indexOf(boundary, dataStart);
    const dataEnd = nextBoundary === -1 ? body.length : nextBoundary - 2; // trim \r\n before boundary

    if (isFile && dataEnd > dataStart) {
      const filenameMatch = headerStr.match(/filename="?([^";\r\n]+)"?/i);
      const filename = filenameMatch ? filenameMatch[1].trim() : 'upload.csv';
      return { filename, buffer: body.slice(dataStart, dataEnd) };
    }
    start = boundaryIdx + boundary.length;
  }
  return null;
}

/** Parse CSV text into an array of row objects using detected headers */
function parseCsvText(text: string): { headers: string[]; rows: Record<string, string>[] } {
  // Normalise line endings
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

  // Find first non-empty line as header
  let headerLineIdx = lines.findIndex(l => l.trim().length > 0);
  if (headerLineIdx === -1) return { headers: [], rows: [] };

  const parseRow = (line: string): string[] => {
    const fields: string[] = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { field += '"'; i++; }
        else { inQuotes = !inQuotes; }
      } else if (ch === ',' && !inQuotes) {
        fields.push(field.trim());
        field = '';
      } else {
        field += ch;
      }
    }
    fields.push(field.trim());
    return fields;
  };

  const headers = parseRow(lines[headerLineIdx]);
  const rows: Record<string, string>[] = [];

  for (let i = headerLineIdx + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const values = parseRow(line);
    const row: Record<string, string> = {};
    headers.forEach((h, idx) => { row[h] = values[idx] ?? ''; });
    rows.push(row);
  }

  return { headers, rows };
}

/** Map CSV header names to canonical lead fields */
function detectColumnMapping(headers: string[]): Record<string, string> {
  const mapping: Record<string, string> = {};
  const FIELD_ALIASES: Record<string, string[]> = {
    name:     ['name', 'full name', 'fullname', 'contact name', 'person'],
    company:  ['company', 'organization', 'org', 'company name'],
    email:    ['email', 'email address', 'work email'],
    phone:    ['phone', 'mobile', 'phone number', 'telephone'],
    title:    ['title', 'job title', 'position', 'role'],
    linkedin: ['linkedin', 'linkedin url', 'linkedin profile'],
    domain:   ['domain', 'website', 'company website', 'url'],
  };

  for (const header of headers) {
    const lower = header.toLowerCase().trim();
    for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
      if (aliases.includes(lower) && !mapping[field]) {
        mapping[field] = header; // canonical field → original CSV header
      }
    }
  }
  return mapping;
}

/** Map a raw CSV row to a lead object using the provided column mapping */
function mapRowToLead(row: Record<string, string>, colMap: Record<string, string>): Record<string, string> {
  const lead: Record<string, string> = {};
  for (const [field, csvHeader] of Object.entries(colMap)) {
    lead[field] = row[csvHeader] ?? '';
  }
  return lead;
}

// --- CSV Upload: Parse and stage ---
app.post("/api/leads/upload-csv", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const contentType = req.headers['content-type'] || '';
  if (!contentType.includes('multipart/form-data')) {
    return replyOnce(res)(400, { error: 'Request must be multipart/form-data' });
  }

  // Read raw body
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    const totalSize = chunks.reduce((s, c) => s + c.length, 0);
    if (totalSize > 10 * 1024 * 1024) {
      req.destroy(new Error('File too large'));
    }
  });

  req.on('error', (err) => {
    console.error('[upload-csv] stream error:', err.message);
    if (!res.headersSent) replyOnce(res)(400, { error: 'File too large (max 10 MB)' });
  });

  req.on('end', () => {
    try {
      const rawBody = Buffer.concat(chunks);
      const file = parseMultipartFile(rawBody, contentType);
      if (!file) {
        return replyOnce(res)(400, { error: 'No file found in upload' });
      }

      const csvText = file.buffer.toString('utf-8');
      const { headers, rows } = parseCsvText(csvText);

      if (rows.length === 0) {
        return replyOnce(res)(400, { error: 'CSV is empty or has no data rows' });
      }
      if (rows.length > 10_000) {
        return replyOnce(res)(400, { error: 'CSV exceeds 10,000 row limit' });
      }

      const detectedMapping = detectColumnMapping(headers);
      const uploadId = randomUUID();
      const expiresAt = Date.now() + 30 * 60 * 1000; // 30 min

      csvUploadStore.set(uploadId, { rows, headers, expiresAt });

      const sample = rows.slice(0, 5).map(row => mapRowToLead(row, detectedMapping));

      replyOnce(res)(200, {
        parsed: { total: rows.length, sample },
        columns: { detected: detectedMapping, available: headers },
        uploadId,
      });
    } catch (err: any) {
      console.error('[upload-csv]', err.message);
      if (!res.headersSent) replyOnce(res)(500, { error: "internal server error" });
    }
  });
});

/**
 * CSV enrichment source.
 *
 * The CSV confirm used the legacy provider waterfall for every contact. That
 * path cannot serve a contact the pre-built cache already knows and makes a
 * provider call for data the app already holds. Resolve cache hits first (the
 * same layer the v2 route uses) and fall back to the waterfall only for
 * contacts the cache does not cover, so uncached behaviour is unchanged.
 */
async function enrichCsvContacts(contacts: { name: string; company: string; domain?: string }[]) {
  return Promise.all(
    contacts.map(async (contact) => {
      const cached = lookupPerson(db, contact.name, contact.domain || '');
      if (cached?.email) {
        return {
          email: {
            value: cached.email,
            confidence: cached.email_verified ? 95 : 75,
            source: 'person_cache',
            verified: cached.email_verified,
          },
          phone: cached.phone
            ? { value: cached.phone, confidence: 80, source: 'person_cache', verified: false }
            : null,
          verification: null,
          providersAttempted: ['person_cache'],
        };
      }
      return waterfallEnrichment.enrichContact(contact);
    }),
  );
}

// --- CSV Upload: Confirm and import ---
app.post("/api/leads/upload-csv/confirm", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { uploadId, columnMapping, enrichEnabled } = req.body;
  if (!uploadId) return res.status(400).json({ error: 'uploadId required' });

  const staged = csvUploadStore.get(uploadId);
  if (!staged) return res.status(404).json({ error: 'Upload not found or expired' });
  if (staged.expiresAt < Date.now()) {
    csvUploadStore.delete(uploadId);
    return res.status(410).json({ error: 'Upload session expired — please re-upload' });
  }

  // Use provided mapping or fall back to auto-detected
  const colMap: Record<string, string> = columnMapping ?? detectColumnMapping(staged.headers);
  const leads = staged.rows.map(row => mapRowToLead(row, colMap));

  let enrichedCount = 0;

  // Optional waterfall enrichment for contacts missing email
  if (enrichEnabled) {
    const csvUser = db.prepare("SELECT email, is_founder FROM users WHERE id = ?").get(user.id) as any;
    const csvFounder = csvUser?.is_founder || isFounder(csvUser?.email || '');

    // Pre-flight credit check before starting enrichment
    if (!csvFounder) {
      const creditCheck = checkEnrichmentCredits(user.id, 1);
      if (!creditCheck.hasCredits) {
        return res.status(402).json({ error: "Insufficient enrichment credits", code: "budget_exceeded", balance: creditCheck.balance, needed: 1 });
      }
    }

    const toEnrich = leads
      .map((lead, i) => ({ lead, i }))
      .filter(({ lead }) => !lead.email && lead.name && lead.company);

    if (toEnrich.length > 0) {
      let items: { index: number; email: boolean; phone: boolean; description: string }[] = [];
      try {
        const contacts = toEnrich.map(({ lead }) => ({
          name: lead.name,
          company: lead.company,
          domain: lead.domain || undefined,
        }));

        const results = await enrichCsvContacts(contacts);

        results.forEach((result, idx) => {
          const leadIdx = toEnrich[idx].i;
          const lead = leads[leadIdx];
          const emailValue: string | null = result?.email?.value ?? null;
          const phoneValue: string | null = result?.phone?.value ?? null;
          const email = Boolean(emailValue);
          const phone = Boolean(phoneValue && !lead.phone);
          if (emailValue) {
            lead.email = emailValue;
          }
          if (phoneValue && !lead.phone) {
            lead.phone = phoneValue;
          }
          if (email || phone) {
            items.push({
              index: idx,
              email,
              phone,
              description: `CSV upload enrichment for ${lead.name} at ${lead.company}`,
            });
          }
          if (email) enrichedCount++;
        });
      } catch (err: any) {
        console.error('[upload-csv/confirm] enrichment error:', err.message);
        // Non-fatal — continue with what we have
      }

      // Charge the whole delivered batch in one transaction. A total that does
      // not fit the balance is refused before anything is imported, so a batch
      // is never partly paid.
      if (!csvFounder && items.length > 0) {
        const batchId = `csv_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        try {
          debitEnrichmentBatch(user.id, items, batchId);
        } catch (err: any) {
          if (err instanceof InsufficientEnrichmentCreditsError) {
            return replyOnce(res)(402, {
              error: 'Insufficient enrichment credits',
              balance: err.balance,
              needed: err.needed,
            });
          }
          console.error('[upload-csv/confirm] credit charge failed:', err.message);
          return replyOnce(res)(500, { error: 'internal server error' });
        }
      }
    }
  }

  // Insert leads using same pattern as /api/leads/sync
  const insert = db.prepare(`
    INSERT INTO leads (lead_id, name, title, company, email, linkedin, industry, lead_score, vision_2030_score, vision_2030_program, vision_2030_alignment, user_id, tenant_id, stage_entered_at, email_verified, email_source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT stage_entered_at FROM leads WHERE lead_id = ?), CURRENT_TIMESTAMP), ?, ?)
  `);

  const checkDuplicate = db.prepare(`
    SELECT lead_id FROM leads
    WHERE user_id = ? AND (
      LOWER(company) = LOWER(?) OR
      (LOWER(name) = LOWER(?) AND LOWER(email) = LOWER(?))
    )
  `);

  let imported = 0;
  let failed = 0;

  const transaction = db.transaction((leads: Record<string, string>[]) => {
    for (const lead of leads) {
      try {
        const existing = checkDuplicate.get(user.id, lead.company || '', lead.name || '', lead.email || '');
        if (existing) { failed++; continue; } // skip duplicates

        const leadId = `lead_${randomUUID()}`;
        insert.run(
          leadId,
          lead.name || null,
          lead.title || null,
          lead.company || null,
          lead.email || null,
          lead.linkedin || null,
          null,   // industry — not in CSV mapping
          null,   // lead_score
          0,      // vision_2030_score
          '',     // vision_2030_program
          JSON.stringify({}), // vision_2030_alignment
          user.id,
          tenantIdForUser(db, user.id),
          leadId,
          lead.email ? 1 : 0,
          'csv_upload',
        );
        imported++;
      } catch (rowErr: any) {
        console.warn('[upload-csv/confirm] row insert error:', rowErr.message);
        failed++;
      }
    }
  });

  transaction(leads);

  // Clean up temp storage
  csvUploadStore.delete(uploadId);

  replyOnce(res)(200, { imported, enriched: enrichedCount, failed });
});

// --- Enrichment: Active providers ---
app.get("/api/enrichment/providers", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const providers = waterfallEnrichment.getActiveProviders();
  res.json({ providers, totalActive: providers.length });
});

// --- Enrichment: Provider usage stats ---
app.get("/api/enrichment/stats", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  res.json(waterfallEnrichment.getProviderStats());
});

// Task 1C: Website Verification Endpoint
app.post("/api/leads/verify-website", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { lead_id, website } = req.body;
  if (!lead_id || !website) {
    return replyOnce(res)(400, { error: "lead_id and website required" });
  }

  try {
    const result = await verifyWebsite(website);

    // Update DB
    db.prepare("UPDATE leads SET website_verified = ?, website_status = ? WHERE lead_id = ? AND user_id = ?")
      .run(result.reachable ? 1 : 0, result.status, lead_id, user.id);

    replyOnce(res)(200, {
      lead_id,
      website_verified: result.reachable,
      website_status: result.status,
      final_url: result.finalUrl
    });
  } catch (err: any) {
    replyOnce(res)(500, { error: "internal server error" });
  }
});

// ─── Sovereign Triple Verification Endpoint ──────────────────────────────
app.post("/api/verify-lead", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { email, phone, linkedinUrl, name, company } = req.body;

  if (!email && !phone && !linkedinUrl) {
    return res.status(400).json({ error: "At least one of email, phone, or linkedinUrl is required" });
  }

  try {
    const result = await tripleVerify({ email, phone, linkedinUrl, name, company });
    replyOnce(res)(200, result);
  } catch (err: any) {
    console.error("[SovereignVerifier] Error:", err.message);
    replyOnce(res)(500, { error: "internal server error" });
  }
});

// Task 1D: LinkedIn Enrichment Endpoint
app.post("/api/leads/enrich-linkedin", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const fresh = db.prepare("SELECT email, api_key, is_founder FROM users WHERE id = ?").get(user.id) as any;
  let apiKey = process.env.API_KEY;
  if (!fresh.is_founder && fresh.api_key) {
    apiKey = decryptApiKey(fresh.api_key);
  }

  const { lead_id, name, company } = req.body;
  if (!lead_id || !name || !company) {
    return replyOnce(res)(400, { error: "lead_id, name, and company required" });
  }

  try {
    const linkedinUrl = await discoverLinkedIn(name, company, apiKey ?? '');

    if (linkedinUrl) {
      // Update DB
      db.prepare("UPDATE leads SET linkedin = ? WHERE lead_id = ? AND user_id = ?")
        .run(linkedinUrl, lead_id, user.id);
    }

    replyOnce(res)(200, {
      lead_id,
      linkedin: linkedinUrl
    });
  } catch (err: any) {
    if (err instanceof UsageError) {
      // Denied before dispatch: 402 with the typed code, no ledger row written.
      return replyOnce(res)(402, { error: err.message, code: err.code });
    }
    replyOnce(res)(500, { error: "internal server error" });
  }
});

// Task 1E: Score Recalculation Endpoint
app.post("/api/leads/recalculate-scores", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { leads } = req.body;
  if (!Array.isArray(leads)) {
    return res.status(400).json({ error: "leads array required" });
  }

  const results = leads.map(lead => {
    const recalculated = recalculateLeadScore(lead);
    const meetingReady = recalculated.score >= 80 ? 1 : 0;
    db.prepare(
      "UPDATE leads SET lead_score = ?, meeting_ready = ? WHERE lead_id = ? AND user_id = ?"
    ).run(recalculated.score, meetingReady, lead.lead_id, user.id);
    return {
      lead_id: lead.lead_id,
      score: recalculated.score,
      breakdown: recalculated.breakdown,
      meeting_ready: meetingReady
    };
  });

  res.json({ results });
});

// --- LeadJin Hunter Module — Strategic Entity Discovery ---
// POST /api/hunt - Discover executives via indexed public search (no session cookies)
app.post("/api/hunt", async (req, res) => {
  const user = getUserFromTokenCached(req);
  if (!user) return res.status(401).json({ error: 'Authentication required' });
  const { domain, maxExecutives } = req.body;

  // D6: a logged-in LinkedIn session cookie is never accepted. Any cookie-like
  // credential in the body is refused with a named error; discovery runs on
  // indexed public search only.
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const credentialKeys = Object.keys(body).filter((key) => /cookie|session/i.test(key));
  if (credentialKeys.length > 0) {
    return res.status(400).json({
      error: 'SESSION_COOKIE_REJECTED',
      message: 'Logged-in LinkedIn session cookies are not accepted. Discovery uses indexed public search only.',
    });
  }

  if (!domain || typeof domain !== "string") {
    return res.status(400).json({ error: "domain is required (e.g., retal.com.sa)" });
  }

  // Validate domain format
  const domainRegex = /^[a-zA-Z0-9][a-zA-Z0-9-]*(.[a-zA-Z0-9][a-zA-Z0-9-]*)+$/;
  if (!domainRegex.test(domain)) {
    return res.status(400).json({ error: "Invalid domain format" });
  }

  console.log(`[API/Hunt] Strategic entity hunt requested for: ${domain}`);

  try {
    const result = await huntExecutives(domain, maxExecutives || 3);
    replyOnce(res)(200, result);
  } catch (error: any) {
    console.error(`[API/Hunt] Hunt failed for ${domain}:`, error.message);
    replyOnce(res)(500, {
      error: "Strategic entity discovery failed",
      // F-27: error detail intentionally omitted from response
      domain,
    });
  }
});

// --- WATHQ Saudi Commercial Registry ---
// GET /api/wathq/:cr   — look up a Saudi CR number against the official registry.
// POST /api/hunt-wathq — same lookup via POST body {cr, lang?}.
// Both routes are open (no auth) — mirrors /api/hunt pattern.
// D11: national IDs are never returned.
app.get("/api/wathq/:cr", async (req, res) => {
  const user = getUserFromTokenCached(req);
  if (!user) return replyOnce(res)(401, { error: 'Authentication required' });
  const { cr } = req.params;
  const lang = (req.query.lang === 'ar' || req.query.lang === 'en') ? req.query.lang : 'en';

  if (!cr || !/^\d{10}$/.test(cr)) {
    return replyOnce(res)(400, { error: "cr must be a 10-digit Saudi CR number" });
  }

  console.log(`[API/WATHQ] Registry lookup requested for CR: ${cr}`);

  try {
    const lead = await fetchWathqLead(cr, lang);
    replyOnce(res)(200, lead);
  } catch (error: any) {
    console.error(`[API/WATHQ] Lookup failed for CR ${cr}:`, error.message);
    replyOnce(res)(error.status || 500, {
      error: "WATHQ registry lookup failed",
      // F-27: error detail intentionally omitted from response
      cr,
    });
  }
});

app.post("/api/hunt-wathq", async (req, res) => {
  const user = getUserFromTokenCached(req);
  if (!user) return replyOnce(res)(401, { error: 'Authentication required' });
  const { cr, lang } = req.body;
  const resolvedLang = (lang === 'ar' || lang === 'en') ? lang : 'en';

  if (!cr || typeof cr !== 'string') {
    return replyOnce(res)(400, { error: "cr is required (10-digit Saudi CR number)" });
  }
  if (!/^\d{10}$/.test(cr)) {
    return replyOnce(res)(400, { error: "cr must be a 10-digit Saudi CR number" });
  }

  console.log(`[API/hunt-wathq] Registry lookup requested for CR: ${cr}`);

  try {
    const lead = await fetchWathqLead(cr, resolvedLang);
    replyOnce(res)(200, lead);
  } catch (error: any) {
    console.error(`[API/hunt-wathq] Lookup failed for CR ${cr}:`, error.message);
    replyOnce(res)(error.status || 500, {
      error: "WATHQ registry lookup failed",
      // F-27: error detail intentionally omitted from response
      cr,
    });
  }
});

// --- Gate-1: Hunt Orchestration (WATHQ → people → enrich → signal → store) ---
// POST /api/hunt-orchestrate
// Input:  { sector, geo, count?, crs? }
//   sector — e.g. "fintech", "healthcare"
//   geo    — e.g. "Riyadh", "Jeddah"
//   count  — how many companies to discover (default 3, max 10)
//   crs    — optional: skip auto-discovery, supply known CR numbers directly
// Open route (no JWT) — mirrors /api/hunt and /api/hunt-wathq pattern.
app.post("/api/hunt-orchestrate", async (req, res) => {
  const user = getUserFromTokenCached(req);
  if (!user) return res.status(401).json({ error: 'Authentication required' });
  const { sector, geo, count, crs } = req.body as OrchestrateInput & { crs?: string[] };

  if (!sector || typeof sector !== 'string' || !sector.trim()) {
    return res.status(400).json({ error: "sector is required (e.g. fintech, healthcare)" });
  }
  if (!geo || typeof geo !== 'string' || !geo.trim()) {
    return res.status(400).json({ error: "geo is required (e.g. Riyadh, Jeddah)" });
  }

  const parsedCount = typeof count === 'number'
    ? count
    : typeof count === 'string'
    ? parseInt(count, 10)
    : 3;
  if (isNaN(parsedCount) || parsedCount < 1) {
    return res.status(400).json({ error: "count must be a positive integer" });
  }

  // Validate crs if provided
  if (crs !== undefined) {
    if (!Array.isArray(crs)) {
      return res.status(400).json({ error: "crs must be an array of 10-digit CR strings" });
    }
    for (const cr of crs) {
      if (!/^\d{10}$/.test(String(cr))) {
        return res.status(400).json({ error: `Invalid CR number: ${cr} — must be 10 digits` });
      }
    }
  }

  // Gate-2: Wathq is an optional add-on. A missing WATHQ_CONSUMER_KEY must not
  // hard-block the route: the orchestrator degrades by attempting Places first,
  // then model-driven discovery, and never returns zero leads while another
  // engine is available. When no key is configured the route reports
  // wathq_path: 'skipped' plus the engines that were actually attempted.
  if (!process.env.WATHQ_CONSUMER_KEY && (!crs || crs.length === 0)) {
    // Degrade: let the orchestrator attempt Places -> model discovery rather
    // than early-returning assembled: 0, wathq_path: 'blocked'.
  }

  console.log(`[API/hunt-orchestrate] sector=${sector} geo=${geo} count=${parsedCount} crs=${crs ? JSON.stringify(crs) : 'auto-discover'}`);

  try {
    const result = await huntOrchestrate(
      { sector: sector.trim(), geo: geo.trim(), count: parsedCount, crs },
      { fetchWathqLead, enrichContact: (await import('./src/services/contactEnrichment.js')).enrichContact, db },
    );
    if (!process.env.WATHQ_CONSUMER_KEY) {
      (result as any).wathq_path = "skipped";
    }
    // engines_attempted is derived here (the orchestrator's duck-typed result
    // is the wire shape). The orchestrator always falls back to model discovery
    // when no Places key is configured or when Places yields no companies.
    (result as any).engines_attempted = [];
    if (process.env.GOOGLE_PLACES_API_KEY) (result as any).engines_attempted.push("places");
    (result as any).engines_attempted.push("model");
    replyOnce(res)(200, result);
  } catch (error: any) {
    console.error(`[API/hunt-orchestrate] Unexpected error:`, error.message);
    replyOnce(res)(500, {
      error: "Hunt orchestration failed",
      // F-27: error detail intentionally omitted from response
    });
  }
});

// --- Email Templates API ---
// Get templates - user-specific with global fallback
app.get("/api/templates", (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  try {
    // Get user's templates + global defaults
    const templates = db.prepare(`
      SELECT * FROM email_templates
      WHERE user_id = ? OR user_id IS NULL
      ORDER BY user_id DESC, created_at DESC
    `).all(user.id);
    replyOnce(res)(200, templates);
  } catch (error) {
    replyOnce(res)(500, { error: "Failed to fetch templates" });
  }
});

app.post("/api/templates", (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const { name, subject, body } = req.body;
  if (!name || !subject || !body) {
    return replyOnce(res)(400, { error: "name, subject, and body are required" });
  }
  try {
    const info = db.prepare("INSERT INTO email_templates (user_id, name, subject, body) VALUES (?, ?, ?, ?)").run(user.id, name, subject, body);
    replyOnce(res)(200, { id: info.lastInsertRowid, name, subject, body });
  } catch (error: any) {
    if (error.message?.includes('UNIQUE constraint failed')) {
      return replyOnce(res)(409, { error: "Template name already exists" });
    }
    replyOnce(res)(500, { error: "Failed to create template" });
  }
});

app.put("/api/templates/:id", (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const { name, subject, body } = req.body;
  try {
    const result = db.prepare("UPDATE email_templates SET name = ?, subject = ?, body = ? WHERE id = ? AND user_id = ?").run(name, subject, body, req.params.id, user.id);
    if (result.changes === 0) return replyOnce(res)(404, { error: "Template not found" });
    replyOnce(res)(200, { success: true });
  } catch (error) {
    replyOnce(res)(500, { error: "Failed to update template" });
  }
});

app.delete("/api/templates/:id", (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  try {
    // L9.15: delete + audit row in one transaction; a missing/foreign
    // template writes a refusal row and changes nothing.
    const result = runAudited(
      db,
      {
        actorType: 'user',
        actorId: String(user.id),
        action: 'template.delete',
        targetType: 'template',
        targetId: String(req.params.id),
      },
      () => {
        const deleted = db.prepare("DELETE FROM email_templates WHERE id = ? AND user_id = ?").run(req.params.id, user.id);
        if (deleted.changes === 0) return { ok: false as const, reason: 'template_not_found' };
        return { ok: true as const, value: { id: req.params.id } };
      },
    );
    if (result.ok === false) return replyOnce(res)(404, { error: "Template not found" });
    replyOnce(res)(200, { success: true });
  } catch (error) {
    replyOnce(res)(500, { error: "Failed to delete template" });
  }
});

// --- Email Infrastructure ---
// Validate SMTP config at startup
const smtpHost = process.env.SMTP_HOST;
const smtpPort = process.env.SMTP_PORT;
const smtpUser = process.env.SMTP_USER;
const smtpPass = process.env.SMTP_PASS;

let transporter: Transporter | null = null;

if (smtpHost && smtpPort && smtpUser && smtpPass) {
  transporter = nodemailer.createTransport({
    host: smtpHost,
    port: parseInt(smtpPort),
    secure: process.env.SMTP_SECURE === "true",
    auth: {
      user: smtpUser,
      pass: smtpPass,
    },
    tls: {
      rejectUnauthorized: false, // Allow self-signed certs (Proton Bridge)
    },
  });
  console.log('[SMTP] Transporter configured for:', smtpHost);
} else {
  console.warn('[SMTP] Missing SMTP configuration. System emails (password reset) will not work.');
  console.warn('[SMTP] Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS environment variables.');
}

// System-mail transport selection is tenant-aware and lives with the mail
// transport service: resolveMailTransport(db, tenantId, smtpConfigured) puts
// the tenant's own AgentMail credential ahead of the process SMTP default.
// `transporter` is the SMTP side of that choice.

function noMailTransportReason(): string {
  return 'No mail transport: SMTP not configured and AgentMail not configured';
}

// Additive column: record the AgentMail message id on the queue row instead of
// a bare SENT. Safe to run on every startup; no-op when the column exists.
try {
  const queueColumns = db.prepare("PRAGMA table_info(email_queue)").all() as Array<{ name: string }>;
  if (!queueColumns.some((column) => column.name === 'agentmail_message_id')) {
    db.prepare('ALTER TABLE email_queue ADD COLUMN agentmail_message_id TEXT').run();
  }
} catch (error: any) {
  console.error('[EmailWorker] Could not add email_queue.agentmail_message_id:', error.message);
}

function recordSendFailure(emailId: number, error: any): void {
  // A 4xx from the transport (other than 429) will not succeed on retry, so it
  // fails the row immediately; 5xx and network errors keep the three-attempt
  // budget.
  const permanent =
    error instanceof AgentMailError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429;

  db.prepare("UPDATE email_queue SET attempt_count = COALESCE(attempt_count, 0) + 1, last_error = ? WHERE id = ?").run(
    error.message,
    emailId,
  );

  const updated = db.prepare("SELECT attempt_count FROM email_queue WHERE id = ?").get(emailId) as any;
  if ((updated && updated.attempt_count >= 3) || permanent) {
    db.prepare("UPDATE email_queue SET status = 'FAILED' WHERE id = ?").run(emailId);
    console.error(
      `[EmailWorker] Email ${emailId} marked as FAILED${permanent ? ' (permanent transport error)' : ' after 3 attempts'}`,
    );
  }
}

// Inject tracking pixel and wrap links for tracking
function injectEmailTracking(body: string, emailQueueId: number): string {
  const appUrl = process.env.APP_URL || 'http://localhost:3000';

  // Add tracking pixel before closing body tag
  const trackingPixel = `<img src="${appUrl}/api/email/track/${emailQueueId}/open" width="1" height="1" alt="" style="display:none;" />`;

  let trackedBody = body;

  // Wrap links with tracking
  trackedBody = trackedBody.replace(/<a\s+([^>]*?)href=["']([^"']+)["']([^>]*)>/gi, (match, preAttrs, url, postAttrs) => {
    // Skip unsubscribe and tracking links
    if (url.includes('/api/unsubscribe') || url.includes('/api/email/track')) {
      return match;
    }
    const trackedUrl = `${appUrl}/api/email/track/${emailQueueId}/click?url=${encodeURIComponent(url)}`;
    return `<a ${preAttrs}href="${trackedUrl}"${postAttrs}>`;
  });

  // Insert tracking pixel
  if (trackedBody.includes('</body>')) {
    trackedBody = trackedBody.replace('</body>', `${trackingPixel}</body>`);
  } else if (trackedBody.includes('</html>')) {
    trackedBody = trackedBody.replace('</html>', `${trackingPixel}</html>`);
  } else {
    trackedBody = trackedBody + trackingPixel;
  }

  return trackedBody;
}

// Mail account routes
app.get("/api/mail/accounts", (req, res) => {
  const user = getUserFromTokenCached(req);
  if (!user) return res.status(401).json({ error: 'Authentication required' });
  // The tenant is the session's. A user_id query string is ignored, never
  // trusted: it is not the caller and never widens the result set.
  const rows = db
    .prepare("SELECT id, address, smtp_host, created_at FROM mail_accounts WHERE user_id = ?")
    .all(user.id) as any[];
  res.json(rows);
});

app.post("/api/mail/accounts", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { address, smtp_host, smtp_pass } = req.body;
  if (!address || !smtp_host || !smtp_pass) {
    return res.status(400).json({ error: "address, smtp_host, and smtp_pass required" });
  }
  const encryptedPass = encryptMailCredentials(smtp_pass);
  const saveMailAccount = db.transaction(() => {
    // Explicit, caller-scoped upsert keyed on (user_id, address). OR REPLACE
    // keyed on the autoincrement id, which this statement never supplies, so
    // it appended a duplicate row on every save instead of updating. The
    // UPDATE can only touch this user's row for this address — it cannot
    // reach another user's account or change its identity.
    const updated = db.prepare(
      "UPDATE mail_accounts SET smtp_host = ?, smtp_pass_enc = ? WHERE user_id = ? AND address = ?"
    ).run(smtp_host, encryptedPass, user.id, address);
    if (updated.changes === 0) {
      db.prepare(
        "INSERT INTO mail_accounts (user_id, address, smtp_host, smtp_pass_enc, created_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)"
      ).run(user.id, address, smtp_host, encryptedPass);
    }
  });
  saveMailAccount();
  res.json({ status: "saved" });
});

app.delete("/api/mail/accounts/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const accountId = parseInt(req.params.id as string);

  // L9.15: delete + audit row in one transaction. Deleting a missing or
  // foreign account is a refusal (404), not a silent 200 no-op, so every
  // success row names a row that actually changed.
  const result = runAudited(
    db,
    {
      actorType: 'user',
      actorId: String(user.id),
      action: 'mail_account.delete',
      targetType: 'mail_account',
      targetId: String(accountId),
    },
    () => {
      const deleted = db.prepare("DELETE FROM mail_accounts WHERE id = ? AND user_id = ?").run(accountId, user.id);
      if (deleted.changes === 0) return { ok: false as const, reason: 'mail_account_not_found' };
      return { ok: true as const, value: { id: accountId } };
    },
  );

  if (result.ok === false) return res.status(404).json({ error: "Mail account not found" });
  res.json({ status: "deleted" });
});

// N1: Check if Ramadan/Eid pause is active
function isIslamicHolidayPause(): boolean {
  const today = new Date();
  const currentYear = today.getFullYear();
  const { ramadanStart, ramadanEnd, eidStart, eidEnd } = getRamadanDatesForYear(currentYear);
  return (today >= ramadanStart && today <= ramadanEnd) || (today >= eidStart && today <= eidEnd);
}

// Email processing loop (Self-reliant queue)
async function processEmailQueue() {
  // N1: Skip during Ramadan/Eid (unless user has override - checked per email below)
  const isHoliday = isIslamicHolidayPause();

  // First: Process system emails (password reset, etc.) via SMTP fallback
  // These have lead_id = 'system' and don't require Google OAuth
  const systemEmails = db.prepare(`
    SELECT eq.*, u.email as user_email, u.id as token_user_id
    FROM email_queue eq
    INNER JOIN users u ON u.id = eq.user_id
    WHERE eq.status = 'PENDING'
    AND eq.lead_id = 'system'
    AND eq.attempt_count < 3
    AND (eq.scheduled_at IS NULL OR eq.scheduled_at <= datetime('now'))
    LIMIT 5
  `).all();

  const optOutKey = process.env.LEADJIN_OPT_OUT_KEY;
  const systemRender = (email: any) => {
    const sanitizedBody = sanitizeHtml(email.body);
    const bodyWithTracking = injectEmailTracking(sanitizedBody, email.id);
    const bodyWithFooter = addUnsubscribeFooter(bodyWithTracking, email.to_email);
    const plainText = email.body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return { text: plainText, html: bodyWithFooter };
  };

  for (const email of systemEmails as any[]) {
    try {
      // HARD GATE: email-keyed suppression applies even without a lead row.
      const gate = assertSendable(db, email.to_email);
      if (!gate.ok) {
        db.prepare("INSERT INTO email_events (email_queue_id, event_type, metadata) VALUES (?, 'suppressed', ?)").run(
          email.id, JSON.stringify({ reason: gate.reason, to_email: email.to_email, path: 'system_smtp' })
        );
        db.prepare("UPDATE email_queue SET status = 'CANCELLED', last_error = ? WHERE id = ?").run(`suppressed: ${gate.reason}`, email.id);
        console.log(`[EmailWorker] Skipping system email ${email.id} - ${gate.reason}`);
        continue;
      }

      // Resolution order: this tenant's AgentMail credential -> SMTP -> the
      // process env default -> no transport (FAILED row naming both). The
      // tenant credential wins so system mail leaves from the mailbox the
      // tenant configured, not the process SMTP default.
      const smtp = transporter;
      const mail = resolveMailTransport(db, Number(email.user_id), Boolean(smtp));
      if (!mail) {
        const reason = `${noMailTransportReason()} — system email ${email.id} was not sent`;
        console.error(`[EmailWorker] Cannot send system email ${email.id}: ${reason}`);
        db.prepare("UPDATE email_queue SET status = 'FAILED', last_error = ? WHERE id = ?").run(reason, email.id);
        continue;
      }

      // Update last_attempt_at
      db.prepare("UPDATE email_queue SET last_attempt_at = CURRENT_TIMESTAMP WHERE id = ?").run(email.id);

      // Sanitize, add tracking, and send (system emails don't use Gmail OAuth)
      const sanitizedBody = sanitizeHtml(email.body);
      const bodyWithTracking = injectEmailTracking(sanitizedBody, email.id);
      const bodyWithFooter = addUnsubscribeFooter(bodyWithTracking, email.to_email);
      // PDPL consent gate (F7): fail closed before the send site. System mail is
      // transactional account servicing to the address that owns the account,
      // not outreach to a lead: there is no contact row for 'system', and
      // requiring one would cancel every password reset. The hard suppression
      // gate above still applies.
      const pdpl = email.lead_id === 'system'
        ? { allowed: true as const }
        : assertSendAllowed(db, String(email.lead_id || email.to_email || ''), 'email');
      if (!pdpl.allowed) {
        const pdplReason = 'reason' in pdpl ? pdpl.reason : 'send_not_permitted';
        db.prepare("INSERT INTO email_events (email_queue_id, event_type, metadata) VALUES (?, 'pdpl_blocked', ?)").run(
          email.id, JSON.stringify({ reason: pdplReason, path: mail === 'smtp' ? 'system_smtp' : 'system_agentmail' })
        );
        db.prepare("UPDATE email_queue SET status = 'CANCELLED', last_error = ? WHERE id = ?").run(`pdpl:${pdplReason}`, email.id);
        continue;
      }

      // Single send choke point (L2.4): dispatch exactly one transport by the
      // tenant-resolved mode, mark SENT (with the AgentMail message id) and
      // log the activity. PDPL is pre-checked above and skipped here so the
      // transactional system path keeps its no-contact-row exemption.
      // L2.7: system mail is built by buildTransactionalMail — SMTP html-only,
      // AgentMail with a text part, and no List-Unsubscribe headers.
      const outcome = await sendQueueRow(db, email, {
        transports: {
          sendSmtp: async (message) => {
            if (!smtp) throw new Error('SMTP transport is not available for system mail');
            const transactional = buildTransactionalMail({ html: message.html ?? '', transport: 'smtp' });
            await smtp.sendMail({
              from: process.env.SMTP_FROM || '"LEADJIN" <outreach@leadjin.ai>',
              replyTo: process.env.MAIL_REPLY_TO?.trim() || process.env.SMTP_FROM?.trim() || undefined,
              to: message.to,
              subject: message.subject,
              html: transactional.html,
            });
          },
          sendAgentMail: (dbHandle, _tenantId, message) =>
            // L7.5b: the worker resolves the AgentMail mail credential by the
            // account user id (the queue row's owner), which is the tenant the
            // credential is keyed to. L2.4's gate above still runs on the
            // workspace tenant; only the transport recipient tenant is the
            // account owner.
            sendViaAgentMail(dbHandle, Number(email.user_id), {
              to: message.to,
              subject: message.subject,
              text: buildTransactionalMail({
                html: message.html ?? '',
                transport: 'agentmail',
                plainText: message.text,
              }).text ?? '',
              html: message.html,
            }),
          sendGmail: async () => {
            throw new Error('system mail must not use Gmail');
          },
        },
        mode: mail === 'smtp' ? 'smtp' : 'agentmail',
        optOutKey,
        pdpl: 'skip',
        resolveTenant: (userId) => resolveTenantId(db, userId),
        render: systemRender,
        logActivity: (leadId, userId, type, description) => logActivity(db, leadId, userId, type, description),
      });

      if (outcome.status === 'blocked') {
        console.log(`[EmailWorker] Blocked system email ${email.id}: ${outcome.denial.code} - ${outcome.denial.reason}`);
        continue;
      }
      if (outcome.status === 'failed') {
        console.error(`[EmailWorker] Failed to send system email ${email.id}:`, outcome.error);
        recordSendFailure(
          email.id,
          outcome.transportStatus !== undefined
            ? new AgentMailError(outcome.transportStatus, outcome.error, outcome.transportCode)
            : new Error(outcome.error),
        );
        continue;
      }

      console.log(`[EmailWorker] System email ${email.id} sent successfully via ${outcome.transport}`);
    } catch (error: any) {
      console.error(`[EmailWorker] Failed to send system email ${email.id}:`, error.message);
      recordSendFailure(email.id, error);
    }
  }

  // Second: Process user emails via Google OAuth (or SMTP fallback)
  // Join with leads to check do_not_contact flag
  const pending = db.prepare(`
    SELECT eq.*, gt.access_token, gt.refresh_token, gt.user_email, gt.user_id as token_user_id, l.do_not_contact
    FROM email_queue eq
    LEFT JOIN google_tokens gt ON gt.user_id = eq.user_id
    LEFT JOIN leads l ON l.lead_id = eq.lead_id AND l.user_id = eq.user_id
    WHERE eq.status = 'PENDING'
    AND eq.lead_id != 'system'
    AND eq.attempt_count < 3
    AND (eq.scheduled_at IS NULL OR eq.scheduled_at <= datetime('now'))
    LIMIT 5
  `).all();

  for (const email of pending as any[]) {
    try {
      // The single gate, before any approval/send-hold logic: an opted-out,
      // suppressed or do-not-contact row is BLOCKED_*, never left queued.
      const gate = assertEmailSendable(db, {
        db,
        email: email.to_email,
        tenantId: resolveTenantId(db, email.user_id),
        leadId: email.lead_id ?? undefined,
        optOutKey,
        pdpl: 'apply',
      });
      if (isEmailSendDenial(gate)) {
        blockQueueRow(db, email.id, gate, 'user_queue');
        console.log(`[EmailWorker] Blocked email ${email.id}: ${gate.code} - ${gate.reason}`);
        continue;
      }

      // N1: Check user ramadan override
      if (isHoliday) {
        const user = db.prepare("SELECT * FROM users WHERE id = ?").get(email.user_id) as any;
        if (!user?.ramadan_override) {
          console.log(`[EmailWorker] Skipping email ${email.id} - Ramadan/Eid pause active`);
          continue; // Skip this email
        }
      }

      // 20-feature wiring: approval ladder (F4) then the send guard (F1 cap,
      // F2 pacing+hours, F3 warmup, F13 SPF/DKIM/DMARC). Both fail closed: a
      // queue row that is not approved, or a gate that refuses, is held as
      // PENDING rather than sent, so nothing is silently dropped.
      const draftGate = approvalGate(db, Number(email.id));
      if (!draftGate.allowed) {
        if (draftGate.reason === 'no_draft_recorded') {
          createDraft(db, {
            emailQueueId: Number(email.id),
            leadId: email.lead_id,
            userId: Number(email.user_id),
            subject: email.subject,
            body: email.body,
          });
        }
        db.prepare("INSERT INTO email_events (email_queue_id, event_type, metadata) VALUES (?, 'awaiting_approval', ?)").run(
          email.id, JSON.stringify({ reason: draftGate.reason, path: 'user_queue' })
        );
        console.log(`[EmailWorker] Email ${email.id} held for a person — ${draftGate.reason}`);
        continue;
      }

      const sendGuard = await evaluateSendGate(db, {
        userId: Number(email.user_id),
        toEmail: String(email.to_email),
      });
      if (!sendGuard.allowed) {
        db.prepare("INSERT INTO email_events (email_queue_id, event_type, metadata) VALUES (?, 'send_guard_blocked', ?)").run(
          email.id, JSON.stringify({ reason: sendGuard.reason, blockers: sendGuard.blockers, path: 'user_queue' })
        );
        console.log(`[EmailWorker] Email ${email.id} held by the send guard — ${sendGuard.reason}`);
        continue;
      }

      // Update last_attempt_at only (attempt_count is incremented on failure)
      db.prepare("UPDATE email_queue SET last_attempt_at = CURRENT_TIMESTAMP WHERE id = ?").run(email.id);

      // Use user's OAuth client if available
            const oauth2Client = email.token_user_id ? getOAuth2Client(email.token_user_id) : null;
            const useGmail = Boolean(email.access_token && oauth2Client);
            if (useGmail) {
              oauth2Client!.setCredentials({
                access_token: email.access_token,
                refresh_token: email.refresh_token,
              });
            }
            const gmailClient = useGmail ? google.gmail({ version: 'v1', auth: oauth2Client! }) : null;

            const renderGmail = (target: QueueRow) => {
              const sanitizedBody = sanitizeHtml(target.body);
              const bodyWithTracking = injectEmailTracking(sanitizedBody, target.id);
              const bodyWithFooter = addUnsubscribeFooter(bodyWithTracking, target.to_email);
              // L2.7: outreach carries List-Unsubscribe + List-Unsubscribe-Post
              // and a text/plain part; the header URL is the same token-bound
              // footer URL, so the header and the footer cannot drift.
              const outreach = buildOutreachMail({
                from: `"LEADJIN" <${target.user_email ?? ''}>`,
                to: target.to_email,
                subject: target.subject,
                html: bodyWithFooter,
                appUrl: process.env.APP_URL,
              });
              return { text: outreach.text, html: outreach.html, raw: outreach.raw };
            };

            const renderSmtp = (target: QueueRow) => {
              const sanitizedBody = sanitizeHtml(target.body);
              const bodyWithTracking = injectEmailTracking(sanitizedBody, target.id);
              const bodyWithFooter = addUnsubscribeFooter(bodyWithTracking, target.to_email);
              return {
                text: target.body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
                html: bodyWithFooter,
              };
            };

            const mode: SendMode | null = useGmail ? 'gmail' : transporter ? 'smtp' : null;
            if (!mode) {
              const reason = 'No email transport available. Configure Gmail OAuth or SMTP.';
              db.prepare("UPDATE email_queue SET attempt_count = COALESCE(attempt_count, 0) + 1, last_error = ? WHERE id = ?").run(reason, email.id);
              const updated = db.prepare("SELECT attempt_count FROM email_queue WHERE id = ?").get(email.id) as any;
              if (updated && updated.attempt_count >= 3) {
                db.prepare("UPDATE email_queue SET status = 'FAILED' WHERE id = ?").run(email.id);
                console.error(`[EmailWorker] Email ${email.id} marked as FAILED after 3 attempts`);
              }
              continue;
            }

            // The same gate, immediately before the transport: a refusal is blocked
            // and never sent, and the row is left BLOCKED_* (not SENT/PENDING).
            const outcome = await sendQueueRow(db, email, {
              transports: {
                sendSmtp: async (message) => {
                  if (!transporter) throw new Error('SMTP transport is not available for user mail');
                  // L2.7: same outreach headers and text part as the Gmail path.
                  const outreach = buildOutreachMail({
                    from: process.env.SMTP_FROM || '"LEADJIN" <outreach@leadjin.ai>',
                    to: message.to,
                    subject: message.subject,
                    html: message.html ?? '',
                    appUrl: process.env.APP_URL,
                  });
                  await transporter.sendMail({
                    from: process.env.SMTP_FROM || '"LEADJIN" <outreach@leadjin.ai>',
                    replyTo: process.env.MAIL_REPLY_TO?.trim() || process.env.SMTP_FROM?.trim() || undefined,
                    to: message.to,
                    subject: message.subject,
                    html: outreach.html,
                    text: outreach.text,
                    headers: outreach.headers,
                  });
                },
                sendAgentMail: async () => {
                  throw new Error('user mail must not use AgentMail');
                },
                sendGmail: async (message) => {
                  // L2.7: the Gmail path sends the same outreach raw (headers
                  // and text part) built by renderGmail.
                  await gmailClient!.users.messages.send({
                    userId: 'me',
                    requestBody: { raw: message.raw! },
                  });
                },
              },
              mode,
              optOutKey,
              pdpl: 'apply',
              resolveTenant: (userId) => resolveTenantId(db, userId),
              render: useGmail ? renderGmail : renderSmtp,
              logActivity: (leadId, userId, type, description) => logActivity(db, leadId, userId, type, description),
            });

            if (outcome.status === 'blocked') {
              console.log(`[EmailWorker] Blocked email ${email.id}: ${outcome.denial.code} - ${outcome.denial.reason}`);
              continue;
            }
            if (outcome.status === 'failed') {
              console.error(`[EmailWorker] Failed to send email ${email.id}:`, outcome.error);
              recordSendFailure(
                email.id,
                outcome.transportStatus !== undefined
                  ? new AgentMailError(outcome.transportStatus, outcome.error, outcome.transportCode)
                  : new Error(outcome.error),
              );
            }
          } catch (error: any) {
            console.error(`[EmailWorker] Failed to send email ${email.id}:`, error.message);
            recordSendFailure(email.id, error);
          }
        }
      }

// LJ-011: the email queue processor and the inbox reply poller used to start
// here at module import; both now start inside startServer() on tracked timers.

// --- API Routes ---

app.get("/api/auth/google", (req, res) => {
  if (!process.env.GOOGLE_CLIENT_ID) return res.status(503).json({ error: "Google OAuth not configured" });
  // Create a temporary client for the auth URL
  const tempClient = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    getRedirectUri()
  );
  const url = tempClient.generateAuthUrl({
    access_type: "offline",
    scope: ["https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/userinfo.email"],
    prompt: "consent"
  });
  res.json({ url });
});

app.get("/api/auth/google/callback", async (req, res) => {
  if (!process.env.GOOGLE_CLIENT_ID) return replyOnceSend(res)(503, "Google OAuth not configured");
  const { code } = req.query;
  // A callback reached without a code is a caller error, not an auth failure:
  // getToken(undefined) throws and the catch would answer 500.
  if (!code || typeof code !== 'string') {
    return replyOnceSend(res)(400, "Missing OAuth code — restart the Google sign-in from the app.");
  }

  const tempClient = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    getRedirectUri()
  );

  try {
    const { tokens } = await tempClient.getToken(code as string);
    tempClient.setCredentials(tokens);

    // Get user email
    const oauth2 = google.oauth2({ version: 'v2', auth: tempClient });
    const userInfo = await oauth2.userinfo.get();
    const userEmail = userInfo.data.email;
    const userName = userInfo.data.name;

    // Find user by email - create account if first time
    let user = db.prepare("SELECT id FROM users WHERE email = ?").get(userEmail) as any;
    let isNewUser = false;
    if (!user && userEmail) {
      const trialEnds = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').split('.')[0];
      const result = db.prepare(
        "INSERT INTO users (email, password_hash, plan, subscription_plan, trial_ends_at) VALUES (?, ?, 'trial', 'trial', ?)"
      ).run(userEmail, '', trialEnds);
      user = { id: result.lastInsertRowid };
      isNewUser = true;
    }
    const userId = user?.id || null;

    // Grant 50 trial enrichment credits to new users registering via Google OAuth
    if (isNewUser && userId && !isFounder(userEmail || '')) {
      grantEnrichmentCredits(userId, 50, 'trial_grant', '50 free enrichment credits on trial signup');
    }

    if (userEmail) {
      db.prepare(`
        INSERT INTO google_tokens (user_id, user_email, user_name, access_token, refresh_token, expiry_date)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_email) DO UPDATE SET
          user_name = excluded.user_name,
          access_token = excluded.access_token,
          refresh_token = excluded.refresh_token,
          expiry_date = excluded.expiry_date,
          user_id = excluded.user_id
      `).run(userId, userEmail, userName, tokens.access_token, tokens.refresh_token, tokens.expiry_date);
    }

    // Create a session token so the user is logged in (stored hashed, L1.5)
    let sessionToken = null;
    if (userId) {
      sessionToken = newRawToken();
      const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      db.prepare("INSERT INTO sessions (token, token_hash, user_id, expires_at) VALUES (NULL, ?, ?, ?)").run(hashToken(sessionToken), userId, expires);
    }

    // XSS-safe JSON stringification
    const authPayload = { type: 'GOOGLE_AUTH_SUCCESS', email: userEmail, name: userName, token: sessionToken };
    const safePayload = JSON.stringify(authPayload)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');

    replyOnceSend(res)(200, `
      <html>
        <body>
          <script>
            var data = ${safePayload};
            if (window.opener) {
              window.opener.postMessage(data, window.location.origin);
              window.close();
            } else {
              if (data.token) {
                localStorage.setItem('leadjin_token', data.token);
              }
              window.location.href = '/';
            }
          </script>
          <p>Authentication successful. You can close this window.</p>
        </body>
      </html>
    `);
  } catch (error) {
    console.error("Google Auth Error:", error);
    replyOnceSend(res)(500, "Authentication failed.");
  }
});

app.get("/api/auth/google/status", (req, res) => {
  const user = getUserFromToken(req) as any;
  // Check if Google OAuth is configured on the server
  const oauthConfigured = !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
  if (!user) {
    return res.json({ connected: false, oauthConfigured });
  }
  const tokens = db.prepare("SELECT user_email, user_name FROM google_tokens WHERE user_id = ?").get(user.id) as any;
  res.json({ connected: !!tokens, email: tokens?.user_email, name: tokens?.user_name, oauthConfigured });
});

app.post("/api/auth/google/test", async (req: express.Request, res: express.Response) => {
  const user = requireAuth(req, res);
  if (!user) return;
  try {
    if (!process.env.GOOGLE_CLIENT_ID) return replyOnce(res)(503, { error: "Google OAuth not configured" });
    const tokens = db.prepare("SELECT * FROM google_tokens WHERE user_id = ?").get(user.id) as any;
    if (!tokens) return replyOnce(res)(401, { error: "Not connected" });

    const oauth2Client = getOAuth2Client(user.id);
    if (!oauth2Client) return replyOnce(res)(503, { error: "Google OAuth not configured" });

    oauth2Client.setCredentials({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expiry_date: tokens.expiry_date
    });

    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

    // The single gate, including the tenant's hashed opt-out list. A
    // transactional self-test has no outreach_basis row, so PDPL is skipped
    // here; opt-out and suppression still apply.
    const gate = assertEmailSendable(db, {
      db,
      email: tokens.user_email,
      tenantId: resolveTenantId(db, user.id),
      optOutKey: process.env.LEADJIN_OPT_OUT_KEY,
      pdpl: 'skip',
    });
    if (isEmailSendDenial(gate)) {
      db.prepare("INSERT INTO activity_log (lead_id, user_id, type, description) VALUES (?, ?, 'EMAIL_SUPPRESSED', ?)").run(
        null, user.id, `Blocked connection-test email (${gate.code}): ${tokens.user_email}`
      );
      return replyOnce(res)(403, { error: 'Address blocked', code: gate.code, reason: gate.reason });
    }

    // Send a test email to the user themselves
    const subject = "LEADJIN Connection Test";
    const body = `Hello ${tokens.user_name},\n\nYour Google Workspace connection is active and ready for autonomous outreach.\n\nBest,\nLEADJIN Engine`;

    const utf8Subject = `=?utf-8?B?${Buffer.from(subject).toString('base64')}?=`;
    const messageParts = [
      `From: ${tokens.user_name} <${tokens.user_email}>`,
      `To: ${tokens.user_email}`,
      `Content-Type: text/plain; charset=utf-8`,
      `MIME-Version: 1.0`,
      `Subject: ${utf8Subject}`,
      '',
      body,
    ];
    const message = messageParts.join('\n');
    const encodedMessage = Buffer.from(message)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    await gmail.users.messages.send({
      userId: 'me',
      requestBody: { raw: encodedMessage },
    });

    replyOnce(res)(200, { status: "ok" });
  } catch (error) {
    console.error("Test Email Error:", error);
    replyOnce(res)(500, { error: "Failed to send test email" });
  }
});

app.post("/api/auth/google/disconnect", (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;

  // L9.15: deleting the stored Google credential and its audit row commit in
  // one transaction; a caller with no connection writes a refusal row.
  const result = runAudited(
    db,
    {
      actorType: 'user',
      actorId: String(user.id),
      action: 'google_account.disconnect',
      targetType: 'oauth_credential',
      targetId: String(user.id),
    },
    () => {
      const present = db.prepare("SELECT 1 AS one FROM google_tokens WHERE user_id = ?").get(user.id);
      if (!present) return { ok: false as const, reason: 'google_token_not_found' };
      db.prepare("DELETE FROM google_tokens WHERE user_id = ?").run(user.id);
      oauth2Clients.delete(user.id);
      return { ok: true as const, value: { userId: user.id } };
    },
  );

  if (result.ok === false) return res.status(404).json({ error: "No Google connection found" });
  res.json({ status: "ok" });
});

// CRM: Get all leads (N2: Include Watan Score and invoice value)
app.get("/api/leads", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const leads = db.prepare(`
    SELECT
      l.*,
      ROUND((COALESCE(l.vision_2030_score, 0) * 0.6) + (COALESCE(l.lead_score, 0) * 0.4)) as watan_score,
      COALESCE(SUM(i.amount), 0) as value
    FROM leads l
    LEFT JOIN invoices i ON i.lead_id = l.lead_id AND i.user_id = l.user_id
    WHERE l.user_id = ?
    GROUP BY l.lead_id
    ORDER BY l.created_at DESC
  `).all(user.id);
  res.json(leads);
});

// CRM: Delete a lead
app.delete("/api/leads/:lead_id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { lead_id } = req.params;

  // L9.15: the cascade delete and its audit row commit in one transaction; a
  // target that is missing or not owned writes a refusal row and changes nothing.
  const result = runAudited(
    db,
    {
      actorType: 'user',
      actorId: String(user.id),
      action: 'lead.delete',
      targetType: 'lead',
      targetId: String(lead_id),
    },
    () => {
      // Check lead exists and belongs to user
      const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(lead_id, user.id) as any;
      if (!lead) return { ok: false as const, reason: 'lead_not_found' };

      // Cascade delete from related tables
      db.prepare("DELETE FROM activity_log WHERE lead_id = ? AND user_id = ?").run(lead_id, user.id);
      db.prepare("DELETE FROM email_queue WHERE lead_id = ? AND user_id = ?").run(lead_id, user.id);
      db.prepare("DELETE FROM bookings WHERE lead_id = ? AND user_id = ?").run(lead_id, user.id);
      db.prepare("DELETE FROM invoices WHERE lead_id = ? AND user_id = ?").run(lead_id, user.id);
      db.prepare("DELETE FROM proposals WHERE lead_id = ? AND user_id = ?").run(lead_id, user.id);

      // Delete the lead
      const deleted = db.prepare("DELETE FROM leads WHERE lead_id = ? AND user_id = ?").run(lead_id, user.id);
      if (deleted.changes === 0) return { ok: false as const, reason: 'lead_not_found' };
      return { ok: true as const, value: { lead_id } };
    },
  );

  if (result.ok === false) {
    return res.status(404).json({ error: "Lead not found" });
  }

  res.json({ status: "ok", message: "Lead deleted successfully" });
});

// CRM: Update a lead
app.put("/api/leads/:lead_id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { lead_id } = req.params;
  const { name, email, company, title, phone, linkedin, twitter, website } = req.body;

  // Check lead exists and belongs to user
  const existingLead = db.prepare("SELECT * FROM leads WHERE lead_id = ? AND user_id = ?").get(lead_id, user.id) as any;
  if (!existingLead) {
    return res.status(404).json({ error: "Lead not found" });
  }

  // Validate email format if provided
  if (email) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: "Invalid email format" });
    }
  }

  // Build update fields
  const updates: string[] = [];
  const params: any[] = [];

  if (name !== undefined) { updates.push("name = ?"); params.push(name); }
  if (email !== undefined) { updates.push("email = ?"); params.push(email); }
  if (company !== undefined) { updates.push("company = ?"); params.push(company); }
  if (title !== undefined) { updates.push("title = ?"); params.push(title); }
  if (phone !== undefined) { updates.push("phone = ?"); params.push(phone); }
  if (linkedin !== undefined) { updates.push("linkedin = ?"); params.push(linkedin); }
  if (twitter !== undefined) { updates.push("twitter = ?"); params.push(twitter); }
  if (website !== undefined) { updates.push("website = ?"); params.push(website); }

  if (updates.length === 0) {
    return res.status(400).json({ error: "No fields to update" });
  }

  params.push(lead_id, user.id);

  // Update the lead
  db.prepare(`UPDATE leads SET ${updates.join(", ")} WHERE lead_id = ? AND user_id = ?`).run(...params);

  // Log the change
  const changes = Object.keys(req.body).filter(k => ['name', 'email', 'company', 'title'].includes(k)).join(', ');
  logActivity(db, lead_id, user.id, "LEAD_UPDATED", `Lead updated: ${changes}`);

  // Return updated lead
  const updatedLead = db.prepare("SELECT * FROM leads WHERE lead_id = ? AND user_id = ?").get(lead_id, user.id);
  res.json({ status: "ok", lead: updatedLead });
});

// CRM: Get interaction history for a lead (email queue + activity log)
app.get("/api/leads/:lead_id/interactions", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { lead_id } = req.params;
  const emails = db.prepare(
    "SELECT 'email' as type, subject as summary, COALESCE(sent_at, created_at) as date, status as outcome, scheduled_at FROM email_queue WHERE lead_id = ? AND user_id = ? ORDER BY date DESC"
  ).all(lead_id, user.id);
  const activity = db.prepare(
    "SELECT type, description as summary, created_at as date, '' as outcome FROM activity_log WHERE lead_id = ? AND user_id = ? ORDER BY date DESC"
  ).all(lead_id, user.id);
  const all = [...emails, ...activity].sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime());
  res.json(all);
});

// CRM: Log a manual interaction for a lead
app.post("/api/leads/:lead_id/interactions", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { lead_id } = req.params;
  const { type, summary, outcome } = req.body;
  if (!type || !summary) return res.status(400).json({ error: "type and summary required" });
  // The helper refuses a foreign or unknown lead and returns false, so the
  // 404 happens before any row is written.
  if (!logActivity(db, lead_id, user.id, type.toUpperCase(), summary)) {
    return res.status(404).json({ error: "lead_not_found" });
  }
  res.json({ status: "ok" });
});

// CRM: Sync leads from frontend
app.post("/api/leads/sync", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { leads } = req.body;

  // Batch size limit
  if (!Array.isArray(req.body.leads) || req.body.leads.length > 500) {
    return res.status(400).json({ error: 'Invalid leads array (max 500)' });
  }

  // Track duplicates and new leads
  let syncedCount = 0;
  let skippedDuplicates = 0;

  // A client-supplied lead_id may only ever address the caller's own row.
  // Reject the whole batch before writing anything if an id belongs to another user.
  const rowOwner = db.prepare(`SELECT user_id FROM leads WHERE lead_id = ?`);
  const foreignLead = leads.find((lead: any) => {
    if (!lead.lead_id) return false;
    const row = rowOwner.get(lead.lead_id) as { user_id?: number } | undefined;
    return row !== undefined && row.user_id !== user.id;
  });
  if (foreignLead) {
    return res.status(403).json({ error: "Forbidden", message: "Lead belongs to another account" });
  }

  // 'system' is a server-side marker for transactional mail (password resets).
  // A client that could create or address it would reach the worker's
  // transactional branch and skip the PDPL consent gate, so it is refused here.
  const reservedId = leads.find(
    (lead: any) => String(lead?.lead_id ?? '').trim().toLowerCase() === 'system',
  );
  if (reservedId) {
    return res.status(400).json({ error: 'reserved_lead_id', message: "'system' is reserved" });
  }

  // Update by primary key with an explicit column list and an ownership guard;
  // server-owned columns (status, stage_entered_at, created_at, flags) are never overwritten.
  const update = db.prepare(`
    UPDATE leads SET
      name = ?, title = ?, company = ?, email = ?, linkedin = ?, industry = ?,
      lead_score = ?, vision_2030_score = ?, vision_2030_program = ?, vision_2030_alignment = ?,
      email_verified = ?, email_source = ?, meeting_ready = ?
    WHERE lead_id = ? AND user_id = ?
  `);

  const insert = db.prepare(`
    INSERT INTO leads (lead_id, name, title, company, email, linkedin, industry, lead_score, vision_2030_score, vision_2030_program, vision_2030_alignment, user_id, tenant_id, stage_entered_at, email_verified, email_source, meeting_ready)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?)
  `);

  const checkDuplicate = db.prepare(`
    SELECT lead_id FROM leads
    WHERE user_id = ? AND (
      LOWER(company) = LOWER(?) OR
      (LOWER(name) = LOWER(?) AND LOWER(email) = LOWER(?))
    )
  `);

  const transaction = db.transaction((leads: any[]) => {
    for (const lead of leads) {
      // Check for duplicates (A7)
      const existing = checkDuplicate.get(user.id, lead.company || '', lead.name || '', lead.email || '');
      if (existing && !lead.lead_id) {
        skippedDuplicates++;
        continue;
      }

      const leadId = lead.lead_id || `lead_${randomUUID()}`;

      const meetingReady = lead.lead_score != null && lead.lead_score >= 80 ? 1 : 0;
      const content = [
        lead.name, lead.title, lead.company, lead.email, lead.linkedin, lead.industry,
        lead.lead_score,
        lead.vision_2030_alignment?.score || 0,
        lead.vision_2030_alignment?.program || '',
        JSON.stringify(lead.vision_2030_alignment || {})
      ];
      const flags = [lead.email_verified ? 1 : 0, lead.email_source || 'ai', meetingReady];

      if (rowOwner.get(leadId)) {
        update.run(...content, ...flags, leadId, user.id);
      } else {
        insert.run(leadId, ...content, user.id, tenantIdForUser(db, user.id), ...flags);
      }

      syncedCount++;
      // Note: past_interactions from AI are NOT stored - only real interactions are logged
    }
  });

  transaction(leads);
  res.json({ status: "ok", synced: syncedCount, skipped_duplicates: skippedDuplicates });
});

// CRM: Update lead status
const VALID_LEAD_STATUSES = ['NEW', 'CONTACTED', 'REPLIED', 'MEETING', 'PROPOSAL', 'CLOSED'];

app.post("/api/leads/status", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { id, status } = req.body;

  // Validate status
  if (!VALID_LEAD_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Invalid status. Must be one of: ${VALID_LEAD_STATUSES.join(', ')}` });
  }

  // A stranger's lead id is a 404 before any write: the UPDATE is already
  // owner-scoped, but the activity row below was not, which let a foreign
  // caller forge STATUS_CHANGE entries on someone else's lead.
  if (!ownedLead(db, String(id), user.id)) {
    return res.status(404).json({ error: 'lead_not_found' });
  }

  // Update stage_entered_at when status changes
  db.prepare("UPDATE leads SET status = ?, stage_entered_at = CURRENT_TIMESTAMP WHERE lead_id = ? AND user_id = ?").run(status, id, user.id);

  logActivity(db, id, user.id, "STATUS_CHANGE", `Status updated to ${status}`);
  res.json({ status: "ok" });
});

// --- Vision Strategist: Craft personalized outreach ---
app.post("/api/craft-outreach", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // Check subscription/trial status
  const outreachUser = db.prepare("SELECT email, subscription_plan, subscription_expires_at, trial_ends_at, is_founder FROM users WHERE id = ?").get(user.id) as any;
  const outreachSubStatus = getSubscriptionStatus(outreachUser);
  if (!outreachSubStatus.isActive) {
    return res.status(403).json({ error: "trial_expired", message: "Your trial has ended. Upgrade to continue using Vision Strategist.", upgrade: true });
  }

  const { lead, context } = req.body as { lead: LeadProfile; context: OutreachContext };

  // Validate required fields
  if (!lead?.name || !lead?.title || !lead?.company) {
    return res.status(400).json({ error: "Lead name, title, and company are required" });
  }
  if (!context?.service) {
    return res.status(400).json({ error: "Context service is required" });
  }

  // Get API key (user-specific or system)
  const apiKeyRow = db.prepare("SELECT api_key FROM users WHERE id = ?").get(user.id) as any;
  const apiKey = apiKeyRow?.api_key || process.env.API_KEY;


  // Get sender info from user profile
  const senderInfo = db.prepare("SELECT company_name, email FROM users WHERE id = ?").get(user.id) as any;
  const enrichedContext: OutreachContext = {
    ...context,
    senderCompany: context.senderCompany || senderInfo?.company_name || 'Our Company',
    senderName: context.senderName || senderInfo?.email?.split('@')[0] || outreachUser?.email?.split('@')[0] || 'The Team'
  };

  try {
    const result = await craftOutreach(lead, enrichedContext, apiKey);
    replyOnce(res)(200, result);
  } catch (error: any) {
    console.error('[VisionStrategist] Route error:', error.message);
    return replyOnce(res)(500, providerErrorResponse(res, error, "Failed to craft outreach"));
  }
});

// Email: Get templates - returns user-specific templates
app.get("/api/email/templates", (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const templates = db.prepare("SELECT * FROM email_templates WHERE user_id = ? OR user_id IS NULL").all(user.id);
  res.json(templates);
});

// Email: Queue an email (with optional Day 3 / Day 7 follow-ups)
app.post("/api/email/queue", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // R-04c: the email worker logs the send against the queue row's lead with
  // the queueing user's id. A lead the caller does not own is a 404 before the
  // subscription gate or any row is written.
  if (String(req.body?.lead_id ?? '').trim().toLowerCase() === 'system') {
    // Reserved: transactional mail only; never addressable from a request body.
    return res.status(400).json({ error: 'reserved_lead_id' });
  }
  if (req.body?.lead_id && !ownedLead(db, String(req.body.lead_id), user.id)) {
    return res.status(404).json({ error: 'lead_not_found' });
  }

  // Trial/subscription gate
  const emailUser = db.prepare("SELECT email, subscription_plan, subscription_expires_at, trial_ends_at, is_founder FROM users WHERE id = ?").get(user.id) as any;
  const emailSubStatus = getSubscriptionStatus(emailUser);
  if (!emailSubStatus.isActive) {
    return res.status(403).json({ error: "trial_expired", message: "Your 14-day Pro trial has ended. Upgrade to continue sending outreach.", upgrade: true });
  }
  const { lead_id, to_email, subject, body, with_followups, scheduled_at } = req.body;
  if (!to_email || !subject || !body) return res.status(400).json({ error: "to_email, subject, body required" });

  // Validate email format
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(to_email)) {
    return res.status(400).json({ error: "Invalid email format" });
  }

  // Validate subject length (max 200 chars)
  if (subject.length > 200) {
    return res.status(400).json({ error: "Subject must be under 200 characters" });
  }

  // Validate body size (max 50KB)
  if (body.length > 50 * 1024) {
    return res.status(400).json({ error: "Body must be under 50KB" });
  }

  // The single gate at queue time: opt-out -> suppression -> PDPL. A
  // refusal writes no row, so the worker never sees mail it would block later.
  const sendable = assertEmailSendable(db, {
    db,
    email: to_email,
    tenantId: resolveTenantId(db, user.id),
    leadId: lead_id ?? undefined,
    optOutKey: process.env.LEADJIN_OPT_OUT_KEY,
    pdpl: 'apply',
  });
  if (isEmailSendDenial(sendable)) {
    // The refusal names the purpose the send needs and the one recorded, so
    // the operator can act instead of guessing: queue for reach, or record a
    // basis with the service purpose.
    let message: string | undefined;
    if (sendable.code === 'pdpl_purpose_not_permitted') {
      const row = db
        .prepare('SELECT purpose FROM outreach_basis WHERE contact_id = ?')
        .get(String(lead_id ?? '')) as { purpose?: string } | undefined;
      const recorded = row?.purpose ?? 'unknown';
      const required = 'service'; // email outreach requires the service purpose
      message = `This contact's basis is recorded for purpose "${recorded}", but email outreach requires purpose "${required}". Record a basis with the "${required}" purpose, or queue this contact for reach outreach.`;
    }
    return res.status(409).json({
      error: 'address_blocked',
      code: sendable.code,
      reason: sendable.reason,
      ...(message ? { message } : {}),
    });
  }

  // Basic rate limiting check (50/hour) - founder bypass
  if (!isFounder(user.email)) {
    const sentInLastHour = db.prepare("SELECT COUNT(*) as count FROM email_queue WHERE user_id = ? AND sent_at > datetime('now', '-1 hour')").get(user.id) as any;
    if (sentInLastHour.count >= 50) {
      return res.status(429).json({ error: "Rate limit exceeded (50 emails/hour)" });
    }
  }

  const queueEmail = db.prepare("INSERT INTO email_queue (lead_id, user_id, to_email, subject, body, scheduled_at) VALUES (?,?,?,?,?,?)");

  // Day 0 — immediate or scheduled
  queueEmail.run(lead_id || null, user.id, to_email, subject, body, scheduled_at || null);

  // Auto-schedule Day 3 and Day 7 follow-ups if requested (array format)
  if (with_followups && Array.isArray(with_followups)) {
    for (const f of with_followups) {
      queueEmail.run(lead_id || null, user.id, to_email, f.subject, f.body, f.scheduled_at || null);
    }
  } else if (with_followups === true) {
    // Legacy boolean support - schedule default Day 3 and Day 7
    const day3At = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').split('.')[0];
    const day7At = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').split('.')[0];
    const day3Subject = `Following up: ${subject}`;
    const day3Body = `Hi,\n\nJust following up on my previous message. Would love to connect!\n\nBest,\nLEADJIN`;
    queueEmail.run(lead_id || null, user.id, to_email, day3Subject, day3Body, day3At);
    const day7Subject = `Last follow-up: ${subject}`;
    const day7Body = `Hi,\n\nThis will be my last follow-up. I'm here whenever you're ready.\n\nBest,\nLEADJIN`;
    queueEmail.run(lead_id || null, user.id, to_email, day7Subject, day7Body, day7At);
  }

  res.json({ queued: true });
});

// Email: Unsubscribe endpoint (GET for email client compatibility)
type UnsubscribeTarget =
  | { ok: true; email: string }
  | { ok: false; status: number; error: string };

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));

/**
 * Verify the HMAC unsubscribe link and return the address it names.
 *
 * One check shared by the token-gated /api/unsubscribe and the public
 * /unsubscribe page, so a link cannot be valid in one place and decorative in
 * the other. The address is taken from the query string, never from a body.
 */
function unsubscribeTarget(email: unknown, token: unknown): UnsubscribeTarget {
  if (!email || !token) return { ok: false, status: 400, error: 'Email and token are required' };
  const address = String(email).trim();
  // One acceptance rule for every unsubscribe link: a full MAC over the
  // normalized address. There is deliberately no second verifier — the old
  // fallback compared a different derivation (a truncated HMAC of the address
  // under the raw admin secret) that nothing in the app ever mints, so it
  // could only accept links that were never valid. Links minted before this
  // fix are invalid and must be re-sent.
  if (!verifyUnsubscribeToken(address, token)) {
    return { ok: false, status: 400, error: 'Invalid unsubscribe link' };
  }
  return { ok: true, email: address };
}

function isUnsubscribed(target: UnsubscribeTarget): target is Extract<UnsubscribeTarget, { ok: true }> {
  return target.ok === true;
}

/** Withdraw consent: cancel pending mail, flag the lead, key the list on the address. */
function applyUnsubscribe(email: string): void {
  db.prepare("UPDATE email_queue SET status = 'CANCELLED' WHERE to_email = ? AND status = 'PENDING'").run(email);
  db.prepare("UPDATE leads SET do_not_contact = 1 WHERE email = ?").run(email);
  // Suppression is address-keyed: this also blocks a future address with no lead row.
  suppress(db, email, 'unsubscribed', 'unsubscribe_get');
}

app.get("/api/unsubscribe", (req, res) => {
  const target = unsubscribeTarget(req.query.email, req.query.token);
  if (!isUnsubscribed(target)) {
    return replyOnce(res)(target.status, { error: target.error });
  }

  try {
    applyUnsubscribe(target.email);
    replyOnce(res)(200, { status: "ok", message: "You have been unsubscribed from future emails." });
  } catch (error: any) {
    replyOnce(res)(500, { error: "Failed to process unsubscribe request" });
  }
});

// Public unsubscribe link from email footers. Same HMAC check and the same
// suppression write as /api/unsubscribe; rendered as HTML so a mail client can
// open it with a browser. A link either withdraws consent or is refused — it
// can never silently do nothing.
app.get("/unsubscribe", (req, res) => {
  const target = unsubscribeTarget(req.query.email, req.query.token);
  if (!isUnsubscribed(target)) {
    return res.status(target.status).type('html').send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Unsubscribe link not valid</title></head>` +
      `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#111">` +
      `<h1>Link not valid</h1><p>${escapeHtml(target.error)}</p><p><a href="/">Return to LEADJIN</a></p></body></html>`,
    );
  }

  try {
    applyUnsubscribe(target.email);
  } catch (error: any) {
    return res.status(500).type('html').send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Unsubscribe failed</title></head>` +
      `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#111">` +
      `<h1>Could not unsubscribe</h1><p>Please try again in a moment.</p></body></html>`,
    );
  }

  res.type('html').send(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Unsubscribed</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#111">` +
    `<h1>You have been unsubscribed</h1><p>You will no longer receive emails from LEADJIN.</p><p><a href="/">Return to LEADJIN</a></p></body></html>`,
  );
});

// --- L2.7 bounce/complaint webhook, with L2.10 replay protection -------------
// Provider events (hard bounce, soft bounce, complaint) are routed into the
// existing suppression_list through bounceHandling.recordBounce — never a
// second list. Hard bounce and complaint suppress immediately; a soft bounce
// increments the durable per-address counter and suppresses at the bound.
// Shared-secret gated (no public route); fails closed when EMAIL_WEBHOOK_SECRET
// is unset. A repeated event identity is answered 200 "already processed" and
// performs no second suppression, counter increment or queue cancellation; the
// route is rate limited (120/IP/minute) and a 429 never reaches the handler.
// No mail is sent by this route.
app.post("/api/webhooks/email-events", (req, res) => {
  const expected = process.env.EMAIL_WEBHOOK_SECRET?.trim();
  if (!expected) {
    res.status(503).json({ error: "webhook_not_configured" });
    return;
  }
  if (!verifyWebhookSecret(req.headers["x-email-webhook-secret"], expected)) {
    // Audit-visible refusal: one structured line through the app's logger,
    // allowlisted fields only. Neither the presented nor the expected secret
    // and not the payload is logged, so a bad credential cannot leak.
    logEvent({
      level: 'warn',
      event: 'webhook_auth_refused',
      route: '/api/webhooks/email-events',
      correlation_id: correlationIdFromHeaders(req.headers),
      status: 401,
      code: 'webhook_auth_refused',
    });
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  try {
    const outcome = handleEmailEventIdempotent(db, req.body);
    if (outcome.deduplicated) {
      if (outcome.in_flight) {
        // The first delivery still owns this key. Answer 200 without changing
        // anything; the provider's retry lands on the recorded outcome.
        res.json({
          ok: true,
          deduplicated: true,
          already_processed: false,
          in_flight: true,
          message: 'Event is already being processed; no changes applied. Retry shortly.',
          dedupe_key: outcome.dedupe_key,
        });
        return;
      }
      res.json({
        ok: true,
        deduplicated: true,
        already_processed: true,
        message: 'Event already processed; no changes applied.',
        dedupe_key: outcome.dedupe_key,
        result: outcome.result,
      });
      return;
    }
    res.json({ ok: true, deduplicated: false, dedupe_key: outcome.dedupe_key, ...outcome.result });
  } catch (error) {
    if (error instanceof EmailWebhookError) {
      res.status(error.status).json({ error: error.code, message: error.message });
      return;
    }
    console.error("[EmailWebhook] Failed to record event:", error);
    res.status(500).json({ error: "internal_error" });
  }
});

// --- Quotation Routes ---

// Quotation: Save a custom quotation for a lead (A6 - VAT + Currency support)
app.post("/api/quotations/create", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { lead_id, items, notes, valid_days, currency, vat_rate, company_vat_number } = req.body;
  if (!lead_id || !items || !Array.isArray(items)) {
    return res.status(400).json({ error: "lead_id and items array are required" });
  }

  // S16: a quotation is written for the caller's own lead. Check ownership
  // before the insert so a foreign lead_id cannot create an invoice row.
  if (!ownedLead(db, lead_id, user.id)) {
    return res.status(404).json({ error: 'lead_not_found' });
  }

  // Validate amounts are positive
  for (const item of items) {
    if (item.amount && (Number(item.amount) < 0)) {
      return res.status(400).json({ error: "Amount cannot be negative" });
    }
  }

  // Calculate totals with VAT
  const subtotal = items.reduce((sum: number, i: any) => sum + (Number(i.amount) || 0), 0);
  const vatRate = vat_rate || 0.15; // Default 15% Saudi VAT
  const vatAmount = Math.round(subtotal * vatRate);
  const total = subtotal + vatAmount;
  const cur = currency || 'SAR';

  const invoiceId = db.prepare(
    `INSERT INTO invoices (lead_id, amount, currency, vat_rate, vat_amount, subtotal, company_vat_number, status, payment_link, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    lead_id,
    total * 100,
    cur,
    vatRate,
    vatAmount * 100,
    subtotal * 100,
    company_vat_number || '',
    'DRAFT',
    JSON.stringify({ items, notes, valid_days: valid_days || 30, currency: cur, vat_rate: vatRate }),
    user.id
  ).lastInsertRowid;

  // Queue email notification to lead
  const lead = db.prepare("SELECT * FROM leads WHERE lead_id = ? AND user_id = ?").get(lead_id, user.id) as any;
  const userCompany = db.prepare("SELECT company_name FROM users WHERE id = ?").get(user.id) as any;
  if (lead?.email) {
    const itemList = items.map((i: any) => `- ${i.label}: ${cur} ${Number(i.amount).toLocaleString()}`).join('\n');
    db.prepare("INSERT INTO email_queue (lead_id, user_id, to_email, subject, body) VALUES (?,?,?,?,?)")
      .run(lead_id, user.id, lead.email,
        `Quotation from ${userCompany?.company_name || 'LEADJIN'} — ${items[0]?.label || 'Services'}`,
        `Dear ${lead.name},\n\nPlease find your quotation below:\n\n${itemList}\n\nSubtotal: ${cur} ${subtotal.toLocaleString()}\nVAT (${(vatRate*100).toFixed(0)}%): ${cur} ${vatAmount.toLocaleString()}\nTotal: ${cur} ${total.toLocaleString()}\n\nValid for ${valid_days || 30} days.\n\nReply to discuss further.`
      );
  }

  res.json({
    status: "created",
    invoice_id: invoiceId,
    subtotal,
    vat_amount: vatAmount,
    total,
    currency: cur
  });
});

// Quotation: Get quotations for a lead
app.get("/api/quotations/:lead_id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const invoices = db.prepare("SELECT * FROM invoices WHERE lead_id = ? AND user_id = ?").all(req.params.lead_id, user.id);
  res.json(invoices);
});

// Quotation: Update status (DRAFT → ACCEPTED → PAID)
app.patch("/api/quotations/:id/status", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { status } = req.body;
  if (!['DRAFT', 'ACCEPTED', 'PAID', 'CANCELLED'].includes(status)) {
    return res.status(400).json({ error: "invalid status" });
  }

  // Get current invoice data before updating
  const invoice = db.prepare("SELECT * FROM invoices WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!invoice) return res.status(404).json({ error: "not found" });

  const result = db.prepare("UPDATE invoices SET status = ? WHERE id = ? AND user_id = ?").run(status, req.params.id, user.id);
  if (result.changes === 0) return res.status(404).json({ error: "not found" });

  // Send email notifications on status change
  const lead = db.prepare("SELECT * FROM leads WHERE lead_id = ? AND user_id = ?").get(invoice.lead_id, user.id) as any;
  const userCompany = db.prepare("SELECT company_name FROM users WHERE id = ?").get(user.id) as any;
  const currency = invoice.currency || 'SAR';
  const amount = (invoice.amount / 100).toLocaleString();

  if (lead?.email) {
    if (status === 'ACCEPTED') {
      db.prepare("INSERT INTO email_queue (lead_id, user_id, to_email, subject, body) VALUES (?,?,?,?,?)")
        .run(invoice.lead_id, user.id, lead.email,
          `Quotation Accepted — ${userCompany?.company_name || 'LEADJIN'}`,
          `Dear ${lead.name},\n\nThank you for accepting our quotation.\n\nTotal: ${currency} ${amount}\n\nWe will proceed with the next steps and contact you shortly.`
        );
    } else if (status === 'PAID') {
      db.prepare("INSERT INTO email_queue (lead_id, user_id, to_email, subject, body) VALUES (?,?,?,?,?)")
        .run(invoice.lead_id, user.id, lead.email,
          `Payment Received — Receipt from ${userCompany?.company_name || 'LEADJIN'}`,
          `Dear ${lead.name},\n\nThank you for your payment of ${currency} ${amount}.\n\nThis email serves as your receipt. We look forward to working with you.`
        );
    }
  }

  res.json({ status: "updated" });
});

// Quotation: Delete (only DRAFT can be deleted)
app.delete("/api/quotations/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // L9.15: the DRAFT check and the delete commit with the audit row in one
  // transaction; a non-DRAFT or foreign invoice writes a refusal row and
  // changes nothing.
  const result = runAudited(
    db,
    {
      actorType: 'user',
      actorId: String(user.id),
      action: 'quotation.delete',
      targetType: 'quotation',
      targetId: String(req.params.id),
    },
    () => {
      // Get the invoice to check status
      const invoice = db.prepare("SELECT * FROM invoices WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
      if (!invoice) return { ok: false as const, reason: 'quotation_not_found' };

      // Only allow deletion of DRAFT quotations
      if (invoice.status !== 'DRAFT') return { ok: false as const, reason: 'not_draft' };

      const deleted = db.prepare("DELETE FROM invoices WHERE id = ? AND user_id = ?").run(req.params.id, user.id);
      if (deleted.changes === 0) return { ok: false as const, reason: 'quotation_not_found' };
      return { ok: true as const, value: { id: req.params.id } };
    },
  );

  if (result.ok === false) {
    return result.reason === 'not_draft'
      ? res.status(400).json({ error: "Only DRAFT quotations can be deleted" })
      : res.status(404).json({ error: "not found" });
  }

  res.json({ status: "deleted" });
});

// Legacy alias (keep for backward compat)
app.get("/api/payments/invoices/:lead_id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const invoices = db.prepare("SELECT * FROM invoices WHERE lead_id = ? AND user_id = ?").all(req.params.lead_id, user.id);
  res.json(invoices);
});

// --- Proposal Management API ---
// GET /api/proposals?lead_id=xxx
app.get("/api/proposals", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { lead_id } = req.query;
  let sql = "SELECT * FROM proposals WHERE user_id = ?";
  const params: any[] = [user.id];
  if (lead_id) {
    sql += " AND lead_id = ?";
    params.push(lead_id as string);
  }
  sql += " ORDER BY updated_at DESC";
  const proposals = db.prepare(sql).all(...params);
  res.json(proposals.map((p: any) => ({ ...p, content: JSON.parse(p.content || '{}') })));
});

// POST /api/proposals
app.post("/api/proposals", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { lead_id, title, content } = req.body;
  if (!title) return res.status(400).json({ error: "title required" });
  const info = db.prepare("INSERT INTO proposals (user_id, lead_id, title, content, status) VALUES (?,?,?,?,?)")
    .run(user.id, lead_id || null, title, JSON.stringify(content || {}), 'DRAFT');
  res.json({ id: info.lastInsertRowid, saved: true });
});

// POST /api/proposals/generate — build a proposal from a lead and render PDF + DOCX.
// The row is saved as DRAFT; nothing is sent from here.
app.post("/api/proposals/generate", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { lead_id, locale } = req.body || {};
  if (!lead_id) return replyOnce(res)(400, { error: "lead_id required" });

  const lead = db.prepare("SELECT * FROM leads WHERE lead_id = ? AND user_id = ?").get(lead_id, user.id) as any;
  if (!lead) return replyOnce(res)(404, { error: "lead not found" });

  // Caller's company profile (brand block) - only the fields the caller set.
  const company = db.prepare("SELECT company_name, company_tagline, company_email, company_phone, company_website, company_address, company_logo FROM users WHERE id = ?").get(user.id) as any;
  const brand: { name?: string; tagline?: string; email?: string; phone?: string; website?: string; address?: string; logo?: string } = {};
  if (company.company_name) brand.name = company.company_name;
  if (company.company_tagline) brand.tagline = company.company_tagline;
  if (company.company_email) brand.email = company.company_email;
  if (company.company_phone) brand.phone = company.company_phone;
  if (company.company_website) brand.website = company.company_website;
  if (company.company_address) brand.address = company.company_address;
  if (company.company_logo) brand.logo = company.company_logo;

  // Vision 2030 program and majlis tips, normalised for the renderer.
  const vision2030 = lead.vision_2030_program || undefined;
  let majlisTips: string[] | undefined;
  if (lead.majlis_tips) {
    try {
      const parsed = JSON.parse(lead.majlis_tips as string);
      if (Array.isArray(parsed)) majlisTips = parsed as string[];
    } catch {
      // leave majlisTips undefined when the value is not a JSON array
    }
  }

  try {
    const mod = await import("./src/services/proposalRenderer.js");
    const content = mod.buildProposalContent({
      lead: {
        lead_id: lead.lead_id,
        name: lead.name,
        title: lead.title,
        company: lead.company,
        industry: lead.industry,
        website: lead.website,
        email: lead.email,
        phone: lead.phone,
      },
      operator: { name: user.name || user.email, email: user.email, service: "LeadJin" },
      locale: locale === "ar" ? "ar" : "en",
      brand,
      vision2030,
      majlisTips,
    });

    const info = db
      .prepare("INSERT INTO proposals (user_id, lead_id, title, content, status) VALUES (?,?,?,?,?)")
      .run(user.id, lead_id, content.title, JSON.stringify(content), "DRAFT");

    const files = await mod.writeProposalFiles(content, lead, { stem: `proposal-${info.lastInsertRowid}` });
    replyOnce(res)(200, {
      id: info.lastInsertRowid,
      title: content.title,
      draft: true,
      agent_brief: { internal: true, vision2030, majlisTips, lead },
      files,
    });
  } catch (e: any) {
    console.error("[Proposals] generate failed:", e?.message ?? String(e));
    replyOnce(res)(500, { error: "proposal generation failed", detail: e?.message ?? String(e) });
  }
});

// PUT /api/proposals/:id
app.put("/api/proposals/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { title, content, status } = req.body;
  const updates: string[] = [];
  const params: any[] = [];
  if (title !== undefined) { updates.push("title = ?"); params.push(title); }
  if (content !== undefined) { updates.push("content = ?"); params.push(JSON.stringify(content)); }
  if (status !== undefined) { updates.push("status = ?"); params.push(status); }
  if (updates.length === 0) return res.status(400).json({ error: "nothing to update" });
  params.push(req.params.id, user.id);
  const result = db.prepare(`UPDATE proposals SET ${updates.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?`).run(...params);
  if (result.changes === 0) return res.status(404).json({ error: "not found" });
  res.json({ updated: true });
});

// DELETE /api/proposals/:id
app.delete("/api/proposals/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // L9.15: delete + audit row in one transaction; a missing/foreign proposal
  // writes a refusal row and changes nothing.
  const result = runAudited(
    db,
    {
      actorType: 'user',
      actorId: String(user.id),
      action: 'proposal.delete',
      targetType: 'proposal',
      targetId: String(req.params.id),
    },
    () => {
      const deleted = db.prepare("DELETE FROM proposals WHERE id = ? AND user_id = ?").run(req.params.id, user.id);
      if (deleted.changes === 0) return { ok: false as const, reason: 'proposal_not_found' };
      return { ok: true as const, value: { id: req.params.id } };
    },
  );

  if (result.ok === false) return res.status(404).json({ error: "not found" });
  res.json({ deleted: true });
});

// N1 - Ramadan Campaign Scheduler
app.get("/api/utils/islamic-calendar", (req, res) => {
  const today = new Date();
  const currentYear = today.getFullYear();
  const { ramadanStart, ramadanEnd, eidStart, eidEnd } = getRamadanDatesForYear(currentYear);

  const isRamadan = today >= ramadanStart && today <= ramadanEnd;
  const isEid = today >= eidStart && today <= eidEnd;

  // Calculate approximate Hijri date
  const hijriDate = getApproximateHijriDate(today);

  let nextHoliday = null;
  if (today < ramadanStart) {
    nextHoliday = { name: 'Ramadan', date: ramadanStart.toISOString().split('T')[0] };
  } else if (today < eidStart && today > ramadanEnd) {
    nextHoliday = { name: 'Eid al-Fitr', date: eidStart.toISOString().split('T')[0] };
  }

  res.json({
    isRamadan,
    isEid,
    nextHoliday,
    pauseCampaigns: isRamadan || isEid,
    hijriDate,
    ramadanDates: {
      start: ramadanStart.toISOString().split('T')[0],
      end: ramadanEnd.toISOString().split('T')[0],
    },
  });
});

// --- Test Seeding Route ---
// Seeds Vision 2030 case study data on first boot if no leads exist.
// Founder-only in every environment: the route deletes the caller's leads,
// email queue, invoices and bookings before inserting demo data.
app.post("/api/test/seed", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // Founder-only in every environment — NODE_ENV must never widen that door
  // (L9.10). L9.15: the refusal is also audited before any early return, so a
  // non-founder is never answered "already_seeded"; in production a refusal
  // that cannot be recorded fails closed (500) rather than answering at all.
  const FOUNDER_EMAIL = process.env.FOUNDER_EMAIL || '';
  const isFounder = Boolean(FOUNDER_EMAIL) && user.email?.toLowerCase() === FOUNDER_EMAIL.toLowerCase();

  if (!isFounder) {
    const inProduction = process.env.NODE_ENV === 'production';
    try {
      recordRefusal(db, {
        actorType: 'user',
        actorId: String(user.id),
        action: 'test.seed',
        targetType: 'workspace',
        targetId: String(user.id),
        refusalReason: inProduction ? 'production_non_foundor' : 'non_founder',
      });
    } catch {
      if (inProduction) {
        // The refusal could not be recorded: fail closed rather than seed.
        return replyOnce(res)(500, { error: "internal server error" });
      }
    }
    return replyOnce(res)(403, { error: "Only founder can seed" });
  }

  // Check if leads already exist — avoid duplicate seeding
  const existingLeads = db.prepare(
    "SELECT COUNT(*) as cnt FROM leads WHERE user_id = ?"
  ).get(user.id) as { cnt: number };

  if (existingLeads.cnt > 0) {
    return replyOnce(res)(200, { status: "already_seeded", message: "Leads already exist, no re-seed." });
  }

  try {
    const result = runAudited(
      db,
      {
        actorType: 'user',
        actorId: String(user.id),
        action: 'test.seed',
        targetType: 'workspace',
        targetId: String(user.id),
      },
      () => {
        // Clear existing test data (optional, but good for a clean case study)
        db.prepare("DELETE FROM leads WHERE user_id = ?").run(user.id);
        db.prepare("DELETE FROM email_queue WHERE user_id = ?").run(user.id);
        db.prepare("DELETE FROM invoices WHERE user_id = ?").run(user.id);
        db.prepare("DELETE FROM bookings WHERE user_id = ?").run(user.id);

        const saudiLeads = [
          { id: 'l1', name: 'Ahmed Al-Sudairy', company: 'NEOM Tech Solutions', title: 'Director of Innovation', email: 'ahmed@neom.sa', industry: 'Technology', score: 94, status: 'CLOSED', v2030: 95, vProg: 'PIF Program' },
          { id: 'l2', name: 'Sara Bin Ladin', company: 'Red Sea Global', title: 'VP Strategy', email: 'sara@redseaglobal.com', industry: 'Tourism', score: 88, status: 'PROPOSAL', v2030: 92, vProg: 'Quality of Life' },
          { id: 'l3', name: 'Khalid Al-Faisal', company: 'Aramco Digital', title: 'Head of AI', email: 'khalid@aramco.sa', industry: 'Energy', score: 91, status: 'MEETING', v2030: 85, vProg: 'NIDLP' },
          { id: 'l4', name: 'Noura Al-Saud', company: 'PIF (Public Investment Fund)', title: 'Investment Manager', email: 'noura@pif.gov.sa', industry: 'Finance', score: 96, status: 'REPLIED', v2030: 98, vProg: 'PIF Program' },
          { id: 'l5', name: 'Fahad Al-Rashid', company: 'King Abdullah Financial District', title: 'CEO', email: 'fahad@kafd.sa', industry: 'Real Estate', score: 85, status: 'CONTACTED', v2030: 80, vProg: 'Housing Program' },
          { id: 'l6', name: 'Mona Al-Zahrani', company: 'STC Solutions', title: 'CTO', email: 'mona@stc.com.sa', industry: 'Telecom', score: 82, status: 'NEW', v2030: 75, vProg: 'Digital Transformation' },
          { id: 'l7', name: 'Omar Al-Ghamdi', company: 'SABIC', title: 'Supply Chain Director', email: 'omar@sabic.com', industry: 'Manufacturing', score: 79, status: 'NEW', v2030: 70, vProg: 'NIDLP' },
          { id: 'l8', name: 'Laila Al-Otaibi', company: 'Ministry of Investment', title: 'Advisor', email: 'laila@misa.gov.sa', industry: 'Government', score: 92, status: 'CONTACTED', v2030: 90, vProg: 'Privatization' },
          { id: 'l9', name: 'Yousef Al-Harbi', company: 'Riyadh Air', title: 'Digital Transformation Lead', email: 'yousef@riyadhair.sa', industry: 'Aviation', score: 87, status: 'NEW', v2030: 88, vProg: 'NIDLP' },
          { id: 'l10', name: 'Reem Al-Dossary', company: 'Lucid Motors Middle East', title: 'Regional Manager', email: 'reem@lucidmotors.com', industry: 'Automotive', score: 84, status: 'NEW', v2030: 82, vProg: 'Sustainability' },
        ];

        const insertLead = db.prepare("INSERT INTO leads (lead_id, name, company, title, email, industry, lead_score, status, vision_2030_score, vision_2030_program, user_id, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const l of saudiLeads) {
          insertLead.run(l.id, l.name, l.company, l.title, l.email, l.industry, l.score, l.status, l.v2030, l.vProg, user.id, tenantIdForUser(db, user.id));
        }

        for (const l of saudiLeads) {
          // Add email queue entries for testing
          if (l.status === 'REPLIED' || l.status === 'MEETING') {
            db.prepare("INSERT INTO email_queue (lead_id, to_email, subject, body, status, sent_at, user_id) VALUES (?, ?, ?, ?, 'SENT', datetime('now', '-1 day'), ?)").run(
              l.id, l.email, `Follow-up with ${l.company}`, 'Automated follow-up message from LeadJin.', user.id
            );
          }

          // Add bookings for testing
          if (l.status === 'MEETING' || l.status === 'REPLIED') {
            db.prepare("INSERT INTO bookings (lead_id, start_time, end_time, summary, user_id) VALUES (?, datetime('now', '+1 day'), datetime('now', '+1 day', '+1 hour'), ?, ?)").run(
              l.id, `Intro call with ${l.name}`, user.id
            );
          }

          // Add invoices for testing
          if (l.status === 'PROPOSAL' || l.status === 'CLOSED') {
            const invStatus = l.status === 'CLOSED' ? 'PAID' : 'PENDING';
            db.prepare("INSERT INTO invoices (lead_id, amount, status, user_id) VALUES (?, ?, ?, ?)").run(
              l.id, 100000, invStatus, user.id
            );
          }
        }

        return { ok: true as const, value: { seeded_leads: saudiLeads.length } };
      },
    );

    if (result.ok === false) {
      return replyOnce(res)(500, { error: "seed refused" });
    }
    replyOnce(res)(200, { status: "success", message: "Case study data seeded successfully." });
  } catch (err: any) {
    // The audit insert failed: the transaction rolled back, so nothing changed.
    replyOnce(res)(500, { error: "internal server error" });
  }
});

// N5: Prayer time checker for Riyadh
function checkPrayerTimeConflict(startTime: Date): { hasConflict: boolean; prayer?: string; suggestedTime?: string } {
  const hours = startTime.getHours();
  const minutes = startTime.getMinutes();
  const timeDecimal = hours + minutes / 60;

  // Riyadh prayer times (approximate, ±30min window)
  const prayers = [
    { name: 'Fajr', start: 5.0, end: 5.5, suggest: '06:00' },
    { name: 'Dhuhr', start: 12.25, end: 12.75, suggest: '13:00' },
    { name: 'Asr', start: 15.5, end: 16.0, suggest: '16:30' },
    { name: 'Maghrib', start: 18.0, end: 18.5, suggest: '19:00' },
    { name: 'Isha', start: 19.5, end: 20.0, suggest: '20:30' }
  ];

  for (const prayer of prayers) {
    if (timeDecimal >= prayer.start && timeDecimal <= prayer.end) {
      return { hasConflict: true, prayer: prayer.name, suggestedTime: prayer.suggest };
    }
  }
  return { hasConflict: false };
}

// --- Calendar Routes ---

// L4.5: rate-bound per client IP, mounted before the route so refused and
// accepted attempts spend the same budget.
app.use("/api/calendar/book", bookingLimiter);

app.post("/api/calendar/book", async (req: express.Request, res: express.Response) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  // L4.5: `email` is deliberately not read from the request body. The only
  // address a confirmation may be sent to is the one stored on the lead the
  // caller owns; a caller-chosen address is ignored and never a recipient.
  const { lead_id, start_time, end_time, summary } = req.body;

  // Validate required fields. lead_id is required: the previous code inserted
  // a booking with a NULL lead when it was absent and mailed the body address.
  if (!lead_id || !start_time || !end_time) {
    return replyOnce(res)(400, { error: "lead_id, start_time and end_time are required" });
  }

  const startDate = new Date(start_time);
  const endDate = new Date(end_time);

  if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
    return replyOnce(res)(400, { error: "Invalid date format" });
  }

  if (endDate <= startDate) {
    return replyOnce(res)(400, { error: "End time must be after start time" });
  }

  // N5: Check prayer time conflict
  const prayerCheck = checkPrayerTimeConflict(startDate);
  if (prayerCheck.hasConflict) {
    return replyOnce(res)(400, {
      error: "prayer_time_conflict",
      prayer: prayerCheck.prayer,
      suggested_time: prayerCheck.suggestedTime,
      message: `Meeting time overlaps with ${prayerCheck.prayer} prayer. Suggested: ${prayerCheck.suggestedTime}`
    });
  }

  // L4.5 / R-04c: resolve the target lead before any write. A lead the caller
  // does not own and a lead id that does not exist are the same 404, and on
  // both paths no booking and no queue row is written.
  const lead = ownedLead(db, String(lead_id), user.id);
  if (!lead) {
    return replyOnce(res)(404, { error: 'lead_not_found' });
  }

  const leadEmail = typeof lead.email === 'string' ? lead.email.trim() : '';
  const canEmailLead = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(leadEmail);
  const bookingSummary = typeof summary === 'string' ? summary : null;
  const formattedDate = startDate.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  try {
    // The booking and its single confirmation commit together: a refused
    // booking, or a failed queue insert, leaves no row behind (rollback).
    db.transaction(() => {
      db.prepare("INSERT INTO bookings (lead_id, start_time, end_time, summary, user_id) VALUES (?, ?, ?, ?, ?)").run(
        String(lead_id), start_time, end_time, bookingSummary, user.id
      );

      if (canEmailLead) {
        db.prepare("INSERT INTO email_queue (lead_id, user_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?)").run(
          String(lead_id), user.id, leadEmail,
          `Meeting Confirmed: ${summary || 'Strategic Partnership'}`,
          `Dear ${lead.name || 'Contact'},\n\nYour meeting is confirmed for ${formattedDate}.\n\n${summary || 'Looking forward to discussing how we can help your business grow.'}\n\nBest regards`
        );
      }
    })();

    // Calendar event stored in bookings table (open-source calendar replacement)
    // Create Google Calendar event if tokens exist (best effort, after commit)
    try {
      const tokens = db.prepare('SELECT * FROM google_tokens WHERE user_id = ?').get(user.id) as any;
      if (tokens) {
        const oauth2 = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI);
        oauth2.setCredentials({ access_token: tokens.access_token, refresh_token: tokens.refresh_token });
        const calendar = google.calendar({ version: 'v3', auth: oauth2 });
        await calendar.events.insert({
          calendarId: 'primary',
          requestBody: {
            summary: `Meeting: ${summary || 'Client Meeting'}`,
            description: req.body.notes || '',
            start: { dateTime: start_time, timeZone: 'Asia/Riyadh' },
            end: { dateTime: end_time, timeZone: 'Asia/Riyadh' },
          }
        });
      }
    } catch (calErr: any) { console.error('Calendar sync failed:', calErr.message); }

    replyOnce(res)(200, {
      status: "ok",
      message: canEmailLead
        ? "Booking confirmed and confirmation email queued."
        : "Booking confirmed (the lead has no stored email address, so no confirmation was sent).",
    });
  } catch (error: any) {
    replyOnce(res)(500, { error: "internal server error" });
  }
});

app.get("/api/calendar/bookings/:lead_id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const bookings = db.prepare("SELECT * FROM bookings WHERE lead_id = ? AND user_id = ?").all(req.params.lead_id, user.id);
  res.json(bookings);
});

app.get("/api/calendar/events", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const events = db.prepare("SELECT id, lead_id, start_time, end_time, summary, status, created_at FROM bookings WHERE user_id = ? ORDER BY start_time DESC").all(user.id);
  res.json(events);
});

// --- Calendar feed token ----------------------------------------------------
// Calendar clients cannot send Authorization headers, so the feed needs a
// URL-borne credential. It must not be a session token: a session token is
// valid on every authenticated route, so a link that lands in a log, a referrer
// header or a third-party calendar client would expose the whole account.
// This token is single-purpose and user-bound — the MAC covers the feed purpose
// and the user id, and only the feed route verifies it. It is stable (a
// subscription lives as long as the link) and is revoked by rotating
// LEADJIN_ADMIN_SECRET, which is what the app secret already protects.
// (calendarFeedToken/verifyCalendarFeedToken live in tokenLinks.ts so the mint
// and the verify path cannot drift — the old key ignored the user id entirely,
// which let any user's link feed any other user's calendar.)

// Mint the caller's own feed link — the URL a calendar client subscribes to.
// Auth-gated and scoped to the caller, so it cannot mint another user's feed.
app.get("/api/calendar/feed-url", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const base = (process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");
  res.json({
    url: `${base}/api/calendar/feed.ics?user_id=${encodeURIComponent(String(user.id))}&token=${encodeURIComponent(calendarFeedToken(user.id))}`,
  });
});

// Open-source calendar feed: RFC 5545 iCalendar (.ics).
// Subscribable from Thunderbird, Nextcloud, Radicale, Apple Calendar and any
// CalDAV/iCalendar-compatible client. The link carries a single-purpose feed
// token for the caller's user id; it is not a session token and grants nothing
// but this feed.
app.get("/api/calendar/feed.ics", (req, res) => {
  const rawUserId = req.query.user_id;
  const userId = Number(Array.isArray(rawUserId) ? rawUserId[0] : rawUserId);
  if (!Number.isInteger(userId) || userId <= 0 || !verifyCalendarFeedToken(userId, req.query.token)) {
    return res.status(401).json({ error: "authentication required" });
  }
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as any;
  if (!user) return res.status(401).json({ error: "authentication required" });

  const events = db.prepare("SELECT id, start_time, end_time, summary, status FROM bookings WHERE user_id = ? ORDER BY start_time ASC").all(user.id) as any[];
  const icsDate = (value: any): string | null => {
    const date = new Date(value);
    if (isNaN(date.getTime())) return null;
    return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  };
  const escapeText = (value: any) => String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//LeadJin//Open Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:LeadJin Meetings',
    'X-WR-TIMEZONE:Asia/Riyadh',
  ];

  for (const event of events) {
    const dtStart = icsDate(event.start_time);
    if (!dtStart) continue;
    const fallbackEnd = new Date(new Date(event.start_time).getTime() + 60 * 60 * 1000).toISOString();
    const dtEnd = icsDate(event.end_time) || icsDate(fallbackEnd) || dtStart;
    lines.push(
      'BEGIN:VEVENT',
      `UID:booking-${event.id}@leadjin`,
      `DTSTAMP:${icsDate(new Date())}`,
      `DTSTART:${dtStart}`,
      `DTEND:${dtEnd}`,
      `SUMMARY:${escapeText(event.summary || 'LeadJin meeting')}`,
      `STATUS:${event.status || 'CONFIRMED'}`,
      'END:VEVENT',
    );
  }

  lines.push('END:VCALENDAR');
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="leadjin-meetings.ics"');
  res.send(lines.join('\r\n') + '\r\n');
});

// --- Meeting-Ready Leads ---
// Returns leads that have a high enough lead_score to trigger
// the meeting-ready flow in the UI.
app.get("/api/leads/meeting-ready", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const leads = db.prepare(
    "SELECT lead_id, name, company, lead_score, status, vision_2030_score, meeting_ready FROM leads WHERE user_id = ? AND lead_score >= 80 ORDER BY lead_score DESC"
  ).all(user.id);
  res.json(leads);
});

// --- Hijri Date Utility (A10) ---
app.get("/api/utils/hijri", (req, res) => {
  const { date } = req.query;
  try {
    const gregDate = date ? new Date(date as string) : new Date();
    if (isNaN(gregDate.getTime())) {
      return replyOnce(res)(400, { error: "Invalid date format" });
    }
    const hijri = gregorianToHijri(gregDate);
    replyOnce(res)(200, {
      hijri: `${hijri.year}/${hijri.month}/${hijri.day}`,
      formatted: hijri.formatted,
      gregorian: gregDate.toISOString()
    });
  } catch (error: any) {
    replyOnce(res)(500, { error: "internal server error" });
  }
});

// --- Service Catalog API (A4) ---
app.get("/api/services", (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  try {
    const services = db.prepare("SELECT * FROM service_catalog WHERE user_id = ? ORDER BY created_at DESC").all(user.id);
    replyOnce(res)(200, services);
  } catch (error) {
    replyOnce(res)(500, { error: "Failed to fetch services" });
  }
});

app.post("/api/services", (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const { name, description, base_price, currency, category } = req.body;
  if (!name) return replyOnce(res)(400, { error: "name is required" });
  try {
    const info = db.prepare("INSERT INTO service_catalog (user_id, name, description, base_price, currency, category) VALUES (?, ?, ?, ?, ?, ?)")
      .run(user.id, name, description || '', base_price || 0, currency || 'SAR', category || '');
    replyOnce(res)(200, { id: info.lastInsertRowid, name, description, base_price, currency, category });
  } catch (error) {
    replyOnce(res)(500, { error: "Failed to create service" });
  }
});

app.put("/api/services/:id", (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  const { name, description, base_price, currency, category } = req.body;
  try {
    const result = db.prepare("UPDATE service_catalog SET name = ?, description = ?, base_price = ?, currency = ?, category = ? WHERE id = ? AND user_id = ?")
      .run(name, description, base_price, currency, category, req.params.id, user.id);
    if (result.changes === 0) return replyOnce(res)(404, { error: "Service not found" });
    replyOnce(res)(200, { success: true });
  } catch (error) {
    replyOnce(res)(500, { error: "Failed to update service" });
  }
});

app.delete("/api/services/:id", (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;
  try {
    // L9.15: delete + audit row in one transaction; a missing/foreign service
    // writes a refusal row and changes nothing.
    const result = runAudited(
      db,
      {
        actorType: 'user',
        actorId: String(user.id),
        action: 'service.delete',
        targetType: 'service',
        targetId: String(req.params.id),
      },
      () => {
        const deleted = db.prepare("DELETE FROM service_catalog WHERE id = ? AND user_id = ?").run(req.params.id, user.id);
        if (deleted.changes === 0) return { ok: false as const, reason: 'service_not_found' };
        return { ok: true as const, value: { id: req.params.id } };
      },
    );
    if (result.ok === false) return replyOnce(res)(404, { error: "Service not found" });
    replyOnce(res)(200, { success: true });
  } catch (error) {
    replyOnce(res)(500, { error: "Failed to delete service" });
  }
});

// --- AI Price Suggestion API (A5) ---
app.post("/api/quotations/suggest-price", async (req, res) => {
  const user = requireAuth(req, res);
  if (!user) return;

  const { service_name, lead_industry, lead_company_size, lead_country, user_services_desc } = req.body;
  if (!service_name) return res.status(400).json({ error: "service_name is required" });

  // Check cache
  const cacheKey = `${service_name}:${lead_industry}:${lead_country}`;
  const cached = priceSuggestionCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp) < PRICE_CACHE_TTL) {
    return replyOnce(res)(200, { ...cached.result, cached: true });
  }


  try {
    const ai = getGenAI();

    const prompt = `You are a GCC B2B pricing expert. Given a ${lead_company_size || 'mid-size'} company in ${lead_industry || 'technology'} industry in ${lead_country || 'Saudi Arabia'}, suggest a realistic price range in SAR for: ${service_name}.

${user_services_desc ? `Context about the service provider: ${user_services_desc}` : ''}

Return ONLY a JSON object in this exact format:
{
  "min_sar": number,
  "max_sar": number,
  "rationale": "string explaining the pricing logic",
  "confidence": "high|medium|low"
}`;

    const response = await ai.models.generateContent({
      model: "flash",
      contents: prompt,
      config: { responseMimeType: "application/json" }
    });

    let result;
    try {
      const text = response.text || '{}';
      // Strip markdown if present
      let jsonStr = text.trim();
      if (jsonStr.startsWith('```json')) {
        jsonStr = jsonStr.replace(/^```json\n?/, '').replace(/\n?```$/, '');
      } else if (jsonStr.startsWith('```')) {
        jsonStr = jsonStr.replace(/^```\n?/, '').replace(/\n?```$/, '');
      }
      result = JSON.parse(jsonStr);
    } catch (e: unknown) {
      result = { min_sar: 5000, max_sar: 15000, rationale: "Standard GCC market rate", confidence: "medium" };
    }

    // Cache result
    priceSuggestionCache.set(cacheKey, { result, timestamp: Date.now() });

    replyOnce(res)(200, { ...result, cached: false });
  } catch (error: any) {
    console.error("[AI Price Suggestion] Error:", error.message);
    return replyOnce(res)(500, providerErrorResponse(res, error, "Failed to generate price suggestion"));
  }
});

// --- WhatsApp Business API — full implementation below in the WhatsApp section ---

// --- Analytics Routes ---

app.get("/api/analytics/stats", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { from, to } = req.query;
  let dateFilter = '';
  let dateParams: any[] = [user.id];

  if (from && to) {
    dateFilter = ' AND created_at >= ? AND created_at <= ?';
    dateParams = [user.id, from, to];
  }

  const uid = user.id;
  const totalLeads = db.prepare(`SELECT COUNT(*) as count FROM leads WHERE user_id = ?${dateFilter}`).get(...dateParams) as any;
  const contactedLeads = db.prepare(`SELECT COUNT(*) as count FROM leads WHERE user_id = ? AND status != 'NEW'${dateFilter}`).get(...dateParams) as any;
  const invoiceDateFilter = from && to ? ' AND created_at >= ? AND created_at <= ?' : '';
  const invoiceParams = from && to ? [uid, from, to] : [uid];
  const revenueByCurrency = db.prepare(`SELECT currency, SUM(amount) as total FROM invoices WHERE user_id = ? AND status = 'PAID'${invoiceDateFilter} GROUP BY currency`).all(...invoiceParams) as any[];
  const pendingByCurrency = db.prepare(`SELECT currency, SUM(amount) as total FROM invoices WHERE user_id = ? AND status IN ('DRAFT','ACCEPTED')${invoiceDateFilter} GROUP BY currency`).all(...invoiceParams) as any[];

  const funnel = [
    { name: 'Harvested', value: totalLeads.count },
    { name: 'Contacted', value: contactedLeads.count },
    { name: 'Invoiced', value: (db.prepare("SELECT COUNT(DISTINCT lead_id) as count FROM invoices WHERE user_id = ?").get(uid) as any).count },
    { name: 'Closed', value: (db.prepare("SELECT COUNT(DISTINCT lead_id) as count FROM invoices WHERE user_id = ? AND status = 'PAID'").get(uid) as any).count },
  ];

  const emailStats = db.prepare(`
    SELECT DATE(created_at) as date, COUNT(*) as count
    FROM email_queue WHERE user_id = ?
    GROUP BY DATE(created_at) ORDER BY date DESC LIMIT 7
  `).all(uid);

  const visionStats = db.prepare(`
    SELECT COALESCE(vision_2030_program, 'Uncategorized') as name, COUNT(*) as value
    FROM leads WHERE user_id = ? AND vision_2030_program IS NOT NULL AND vision_2030_program != ''
    GROUP BY vision_2030_program
  `).all(uid);

  res.json({
    summary: {
      totalLeads: totalLeads.count,
      contactedLeads: contactedLeads.count,
      revenueByCurrency: revenueByCurrency.map(r => ({ currency: r.currency || 'SAR', amount: (r.total || 0) / 100 })),
      pendingByCurrency: pendingByCurrency.map(r => ({ currency: r.currency || 'SAR', amount: (r.total || 0) / 100 })),
    },
    funnel,
    emailStats: (emailStats as any[]).reverse(),
    visionStats
  });
});

// --- Unsubscribe Endpoint ---
app.post("/api/unsubscribe", (req, res) => {
  const { email, token } = req.body;
  if (!email || !token) return replyOnce(res)(400, { error: "email and token required" });

  // One acceptance rule, shared with GET /unsubscribe: a full MAC over the
  // normalized address. No legacy fallback.
  const verified = verifyUnsubscribeToken(email, token);
  if (!verified) {
    return replyOnce(res)(400, { error: "Invalid unsubscribe token" });
  }

  // Mark lead as do_not_contact (add column if not exists)
  try {
    db.exec("ALTER TABLE leads ADD COLUMN do_not_contact INTEGER DEFAULT 0");
  } catch (e: unknown) {}

  const lead = db.prepare("SELECT * FROM leads WHERE email = ?").get(email) as any;
  if (lead) {
    db.prepare("UPDATE leads SET do_not_contact = 1 WHERE email = ?").run(email);
  }

  // Also cancel any pending emails to this address
  db.prepare("UPDATE email_queue SET status = 'CANCELLED' WHERE to_email = ? AND status = 'PENDING'").run(email);

  // Suppression is address-keyed: this also blocks a future address with no lead row.
  suppress(db, email, 'unsubscribed', 'unsubscribe_post');

  replyOnce(res)(200, { status: "ok", message: "You have been unsubscribed." });
});

// --- Email Tracking Endpoints ---

// 1x1 transparent PNG pixel for open tracking
const TRACKING_PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

// Track email open
app.get("/api/email/track/:id/open", (req, res) => {
  const { id } = req.params;
  try {
    // Record the open event
    db.prepare("INSERT INTO email_events (email_queue_id, event_type, metadata) VALUES (?, 'open', ?)").run(
      id, JSON.stringify({ userAgent: req.headers['user-agent'], ip: req.ip })
    );
    console.log(`[EmailTrack] Open recorded for email ${id}`);
  } catch (e: any) {
    // Silently fail - don't expose errors to tracking pixel
    console.error(`[EmailTrack] Error recording open:`, (e as Error).message);
  }

  // Return 1x1 transparent PNG
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  replyOnceSend(res)(200, TRACKING_PIXEL);
});

// Track email click and redirect
app.get("/api/email/track/:id/click", (req, res) => {
  const { id } = req.params;
  const token = req.query.t as string | undefined;

  if (!token) {
    return res.status(400).json({ error: "missing click token", code: "CLICK_TOKEN_MISSING" });
  }

  const verified = verifyTarget(token);
  if (!verified.ok || !verified.target) {
    return res.status(400).json({ error: "invalid click token", code: verified.code ?? 'CLICK_TOKEN_INVALID' });
  }

  try {
    // Record the click event
    db.prepare("INSERT INTO email_events (email_queue_id, event_type, metadata) VALUES (?, 'click', ?)").run(
      id, JSON.stringify({ url: verified.target, userAgent: req.headers['user-agent'], ip: req.ip })
    );
    console.log(`[EmailTrack] Click recorded for email ${id} to ${verified.target}`);
  } catch (e: any) {
    console.error(`[EmailTrack] Error recording click:`, (e as Error).message);
  }

  // Redirect only to the signed target
  res.redirect(verified.target);
});

// Get email engagement analytics
app.get("/api/analytics/email-engagement", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { from, to } = req.query;
  let dateFilter = '';
  const params: any[] = [user.id];

  if (from && to) {
    dateFilter = ' AND eq.created_at >= ? AND eq.created_at <= ?';
    params.push(from, to);
  }

  // Get email stats
  const emailStats = db.prepare(`
    SELECT
      COUNT(*) as total_sent,
      SUM(CASE WHEN eq.status = 'SENT' THEN 1 ELSE 0 END) as sent,
      SUM(CASE WHEN eq.status = 'FAILED' THEN 1 ELSE 0 END) as failed
    FROM email_queue eq
    WHERE eq.user_id = ? ${dateFilter}
  `).get(...params) as any;

  // Get open stats
  const openStats = db.prepare(`
    SELECT
      COUNT(DISTINCT ee.email_queue_id) as unique_opens,
      COUNT(*) as total_opens
    FROM email_events ee
    JOIN email_queue eq ON eq.id = ee.email_queue_id
    WHERE eq.user_id = ? AND ee.event_type = 'open' ${dateFilter}
  `).get(...params) as any;

  // Get click stats
  const clickStats = db.prepare(`
    SELECT
      COUNT(DISTINCT ee.email_queue_id) as unique_clicks,
      COUNT(*) as total_clicks
    FROM email_events ee
    JOIN email_queue eq ON eq.id = ee.email_queue_id
    WHERE eq.user_id = ? AND ee.event_type = 'click' ${dateFilter}
  `).get(...params) as any;

  // Calculate rates
  const totalSent = emailStats.sent || 0;
  const openRate = totalSent > 0 ? Math.round((openStats.unique_opens / totalSent) * 100) : 0;
  const clickRate = totalSent > 0 ? Math.round((clickStats.unique_clicks / totalSent) * 100) : 0;

  res.json({
    total_sent: totalSent,
    unique_opens: openStats.unique_opens || 0,
    total_opens: openStats.total_opens || 0,
    unique_clicks: clickStats.unique_clicks || 0,
    total_clicks: clickStats.total_clicks || 0,
    open_rate: openRate,
    click_rate: clickRate,
    failed: emailStats.failed || 0
  });
});

// --- WhatsApp QR bridge (Baileys, personal-number client) ---
// Replaces the WhatsApp Business API stub. The bridge is a standalone worker
// (app/workers/whatsapp-bridge/bridge.js) that connects to a QR-linked
// personal number via Baileys and exposes GET /health, POST /send, etc.
// Env: WHATSAPP_BRIDGE_URL, WHATSAPP_BRIDGE_PORT (default 3000),
//      WHATSAPP_SESSION_DIR (bridge session dir).
const WHATSAPP_BRIDGE_URL =
  process.env.WHATSAPP_BRIDGE_URL || `http://localhost:${process.env.WHATSAPP_BRIDGE_PORT || '3000'}`;

// GET /api/whatsapp/status — Check if the bridge is configured/healthy.
app.get("/api/whatsapp/status", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  try {
    const health = await fetch(`${WHATSAPP_BRIDGE_URL}/health`);
    const body = await health.json();
    res.json({ configured: body.status === 'connected', bridge: body });
  } catch {
    res.json({
      configured: false,
      bridgeStatus: 'disconnected',
      bridgeUrl: WHATSAPP_BRIDGE_URL,
      session: process.env.WHATSAPP_SESSION_DIR,
    });
  }
});

// POST /api/whatsapp/send — Send a message to a lead via the local Baileys bridge.
// Re-points the Business-API stub: the bridge sends over the QR-linked
// personal number's JID (<e164>@s.whatsapp.net) from its own session dir.
app.post("/api/whatsapp/send", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { lead_id, message, type = 'text', templateName, templateParams } = req.body;
  if (!lead_id || !message) {
    return replyOnce(res)(400, { error: 'lead_id and message are required' });
  }

  // Look up lead's phone
  const lead = db.prepare("SELECT lead_id, name, phone FROM leads WHERE lead_id = ? AND user_id = ?").get(lead_id, user.id) as any;
  if (!lead) return replyOnce(res)(404, { error: 'lead not found' });
  if (!lead.phone) return replyOnce(res)(400, { error: 'lead has no phone number' });

  // PDPL consent gate (F7): 'found' leads get exactly one 'reach' first touch;
  // the QR bridge is the WhatsApp transport — no Business-API credentials and
  // no template path here. Plain text is sent to the linked personal number.
  const pdpl = assertSendAllowed(db, String(lead.lead_id), 'reach');
  if (!pdpl.allowed) {
    return replyOnce(res)(403, { error: 'Send not permitted', reason: ('reason' in pdpl ? pdpl.reason : 'send_not_permitted') });
  }

  // The QR bridge is the WhatsApp transport — no Business-API credentials and
  // no template path here. Plain text is sent to the linked personal number.
  const bridgeUrl = process.env.WHATSAPP_BRIDGE_URL || `http://localhost:${process.env.WHATSAPP_BRIDGE_PORT || '3000'}`;
  const chatId = formatPhone(lead.phone) + '@s.whatsapp.net';
  const payload = { chatId, message };

  try {
    const outbound = await fetch(`${bridgeUrl}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const result = await outbound.json();
    if (!outbound.ok) {
      // The transport refused the message: give the single `reach` back.
      releaseReach(db, String(lead.lead_id));
      return replyOnce(res)(502, { error: result.error || 'Bridge send failed' });
    }
    // The bridge owns the message store (bounded in-memory); do not duplicate
    // the Business-API 'whatsapp_messages' / 'activity_log' log here.
    const messageId = result.messageId || (Array.isArray(result.messageIds) && result.messageIds.length > 0 ? result.messageIds[result.messageIds.length - 1] : undefined);
    replyOnce(res)(200, { status: 'sent', messageId });
  } catch (err) {
    console.error('[WhatsApp Bridge send] error:', err);
    // Transport failed before delivery: give the single `reach` back.
    releaseReach(db, String(lead.lead_id));
    replyOnce(res)(503, { error: 'WhatsApp bridge unavailable' });
  }
});

// GET /api/whatsapp/messages/:lead_id — Get message history for a lead.
// Re-pointed at the local bridge: the bridge keeps only a bounded in-memory
// message store, so history is served from the app's persistent
// whatsapp_messages log (the bridge has no per-lead history endpoint).
app.get("/api/whatsapp/messages/:lead_id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { lead_id } = req.params;
  const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(lead_id, user.id) as any;
  if (!lead) return res.status(404).json({ error: 'lead not found' });

  const messages = db.prepare(`
    SELECT id, wa_message_id, direction, phone, message_type, content, status, created_at
    FROM whatsapp_messages
    WHERE lead_id = ? AND user_id = ?
    ORDER BY created_at ASC
  `).all(lead_id, user.id);

  res.json({ messages });
});

// GET /api/whatsapp/webhook — Meta/WhatsApp webhook verification handshake.
// Kept token-verified even though the Baileys bridge is now the WhatsApp
// ingress: an unauthenticated 200 on this path is an open endpoint, and the
// contract is asserted by tests/whatsapp.test.ts 6.3.
app.get("/api/whatsapp/webhook", (req, res) => {
  const mode = req.query['hub.mode'] as string;
  const token = req.query['hub.verify_token'] as string;
  const challenge = req.query['hub.challenge'] as string;

  const expectedToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  if (!expectedToken) {
    console.error('[WhatsApp Webhook] WHATSAPP_WEBHOOK_VERIFY_TOKEN not set');
    return res.status(500).send('Webhook verify token not configured');
  }

if (mode === 'subscribe' && safeSecretEqual(token, expectedToken)) {
    console.log('[WhatsApp Webhook] Verification successful');
    return res.status(200).send(challenge);
  }

  console.warn('[WhatsApp Webhook] Verification failed — token mismatch or wrong mode');
  res.status(403).send('Forbidden');
});

// POST /api/whatsapp/webhook — Incoming messages and status updates from
// Meta. Re-pointed at the local bridge: the bridge is now the WhatsApp
// ingress and owns the connection, so this app no longer parses
// Business-API payloads. Always respond 200 quickly to Meta to prevent retries.
app.post("/api/whatsapp/webhook", (req, res) => {
  res.status(200).send('OK');

  // NOTE: Business-API payload parsing was removed. The Baileys bridge
  // (a sibling worker on 127.0.0.1:<WHATSAPP_BRIDGE_PORT>) receives Webhook
  // events from WhatsApp and exposes them via GET /messages.
});

// --- WhatsApp Sequences ---

// POST /api/wa-sequences — Create a new sequence
app.post("/api/wa-sequences", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { name, description, steps, settings } = req.body;
  if (!name || !steps || !Array.isArray(steps) || steps.length === 0) {
    return res.status(400).json({ error: 'name and steps array are required' });
  }

  // Validate first step is template type (WhatsApp API requirement)
  const firstStep = steps[0];
  if (!firstStep || firstStep.type !== 'template') {
    return res.status(400).json({ error: 'First step must be type "template" — WhatsApp API requires a template to initiate conversations' });
  }

  // Validate all steps
  for (const step of steps) {
    if (!step.type || !['template', 'text'].includes(step.type)) {
      return res.status(400).json({ error: `Invalid step type "${step.type}". Must be "template" or "text"` });
    }
    if (step.type === 'template' && !step.templateName) {
      return res.status(400).json({ error: 'Template steps require a templateName' });
    }
    if (step.type === 'text' && !step.message) {
      return res.status(400).json({ error: 'Text steps require a message' });
    }
  }

  const result = db.prepare(
    "INSERT INTO wa_sequences (user_id, name, description, status, steps_json, settings_json) VALUES (?, ?, ?, 'draft', ?, ?)"
  ).run(user.id, name, description || null, JSON.stringify(steps), settings ? JSON.stringify(settings) : null);

  const sequence = db.prepare("SELECT * FROM wa_sequences WHERE id = ?").get(result.lastInsertRowid) as any;
  sequence.steps = JSON.parse(sequence.steps_json);
  sequence.settings = sequence.settings_json ? JSON.parse(sequence.settings_json) : null;
  res.status(201).json(sequence);
});

// GET /api/wa-sequences — List all sequences with enrollment counts
app.get("/api/wa-sequences", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const sequences = db.prepare(`
    SELECT s.*,
      COUNT(CASE WHEN e.status = 'active' THEN 1 END) as active_enrollments,
      COUNT(CASE WHEN e.status = 'completed' THEN 1 END) as completed_enrollments,
      COUNT(CASE WHEN e.status = 'paused' THEN 1 END) as paused_enrollments,
      COUNT(e.id) as total_enrollments
    FROM wa_sequences s
    LEFT JOIN wa_enrollments e ON e.sequence_id = s.id
    WHERE s.user_id = ?
    GROUP BY s.id
    ORDER BY s.created_at DESC
  `).all(user.id) as any[];

  const mapped = sequences.map((s: any) => ({
    ...s,
    steps: JSON.parse(s.steps_json),
    settings: s.settings_json ? JSON.parse(s.settings_json) : null,
  }));
  res.json(mapped);
});

// GET /api/wa-sequences/:id — Get single sequence with stats
app.get("/api/wa-sequences/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT * FROM wa_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: 'Sequence not found' });

  const stats = db.prepare(`
    SELECT
      COUNT(CASE WHEN status = 'active' THEN 1 END) as active,
      COUNT(CASE WHEN status = 'completed' THEN 1 END) as completed,
      COUNT(CASE WHEN status = 'paused' THEN 1 END) as paused,
      COUNT(CASE WHEN status = 'unenrolled' THEN 1 END) as unenrolled,
      COUNT(*) as total
    FROM wa_enrollments WHERE sequence_id = ?
  `).get(seq.id) as any;

  res.json({
    ...seq,
    steps: JSON.parse(seq.steps_json),
    settings: seq.settings_json ? JSON.parse(seq.settings_json) : null,
    stats,
  });
});

// PUT /api/wa-sequences/:id — Update sequence
app.put("/api/wa-sequences/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT * FROM wa_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: 'Sequence not found' });

  const { name, description, steps, settings, status } = req.body;

  if (steps !== undefined) {
    if (!Array.isArray(steps) || steps.length === 0) {
      return res.status(400).json({ error: 'steps must be a non-empty array' });
    }
    if (steps[0]?.type !== 'template') {
      return res.status(400).json({ error: 'First step must be type "template"' });
    }
  }

  const newName = name ?? seq.name;
  const newDesc = description !== undefined ? description : seq.description;
  const newSteps = steps ? JSON.stringify(steps) : seq.steps_json;
  const newSettings = settings !== undefined ? JSON.stringify(settings) : seq.settings_json;
  const newStatus = status ?? seq.status;

  db.prepare(
    "UPDATE wa_sequences SET name = ?, description = ?, steps_json = ?, settings_json = ?, status = ? WHERE id = ? AND user_id = ?"
  ).run(newName, newDesc, newSteps, newSettings, newStatus, seq.id, user.id);

  const updated = db.prepare("SELECT * FROM wa_sequences WHERE id = ?").get(seq.id) as any;
  res.json({
    ...updated,
    steps: JSON.parse(updated.steps_json),
    settings: updated.settings_json ? JSON.parse(updated.settings_json) : null,
  });
});

// DELETE /api/wa-sequences/:id — Delete sequence (and all its enrollments)
app.delete("/api/wa-sequences/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // L9.15: enrollments + sequence + audit row in one transaction; a missing
  // or foreign sequence writes a refusal row and changes nothing.
  const result = runAudited(
    db,
    {
      actorType: 'user',
      actorId: String(user.id),
      action: 'wa_sequence.delete',
      targetType: 'wa_sequence',
      targetId: String(req.params.id),
    },
    () => {
      const seq = db.prepare("SELECT * FROM wa_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
      if (!seq) return { ok: false as const, reason: 'sequence_not_found' };

      db.prepare("DELETE FROM wa_enrollments WHERE sequence_id = ?").run(seq.id);
      const deleted = db.prepare("DELETE FROM wa_sequences WHERE id = ? AND user_id = ?").run(seq.id, user.id);
      if (deleted.changes === 0) return { ok: false as const, reason: 'sequence_not_found' };
      return { ok: true as const, value: { id: seq.id } };
    },
  );

  if (result.ok === false) return res.status(404).json({ error: 'Sequence not found' });
  res.json({ status: 'ok' });
});

// POST /api/wa-sequences/:id/activate — Activate sequence
app.post("/api/wa-sequences/:id/activate", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT * FROM wa_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: 'Sequence not found' });

  db.prepare("UPDATE wa_sequences SET status = 'active' WHERE id = ? AND user_id = ?").run(seq.id, user.id);
  res.json({ status: 'ok', sequence_status: 'active' });
});

// POST /api/wa-sequences/:id/pause — Pause sequence
app.post("/api/wa-sequences/:id/pause", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT * FROM wa_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: 'Sequence not found' });

  db.prepare("UPDATE wa_sequences SET status = 'paused' WHERE id = ? AND user_id = ?").run(seq.id, user.id);
  res.json({ status: 'ok', sequence_status: 'paused' });
});

// POST /api/wa-sequences/:id/enroll — Enroll leads into a sequence
app.post("/api/wa-sequences/:id/enroll", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT * FROM wa_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: 'Sequence not found' });

  if (seq.status === 'draft') {
    return res.status(400).json({ error: 'Cannot enroll leads in a draft sequence. Activate it first.' });
  }

  const { lead_ids } = req.body;
  if (!lead_ids || !Array.isArray(lead_ids) || lead_ids.length === 0) {
    return res.status(400).json({ error: 'lead_ids array is required' });
  }

  const insertEnrollment = db.prepare(`
    INSERT OR IGNORE INTO wa_enrollments (sequence_id, lead_id, user_id, current_step, status, next_send_at)
    VALUES (?, ?, ?, 0, 'active', datetime('now'))
  `);

  let enrolled = 0;
  let skipped = 0;
  const enrollErrors: string[] = [];

  for (const lead_id of lead_ids) {
    const lead = db.prepare("SELECT lead_id, phone, name, do_not_contact FROM leads WHERE lead_id = ? AND user_id = ?").get(lead_id, user.id) as any;
    if (!lead) {
      enrollErrors.push(`Lead ${lead_id} not found`);
      continue;
    }
    if (lead.do_not_contact) {
      enrollErrors.push(`Lead ${lead_id} has do_not_contact set`);
      skipped++;
      continue;
    }
    if (!lead.phone) {
      enrollErrors.push(`Lead ${lead_id} (${lead.name || 'unknown'}) has no phone number`);
      skipped++;
      continue;
    }
    const r = insertEnrollment.run(seq.id, lead_id, user.id);
    if (r.changes > 0) enrolled++;
    else skipped++; // UNIQUE constraint — already enrolled
  }

  res.json({ status: 'ok', enrolled, skipped, errors: enrollErrors });
});

// POST /api/wa-sequences/:id/unenroll — Unenroll leads from a sequence
app.post("/api/wa-sequences/:id/unenroll", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT * FROM wa_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: 'Sequence not found' });

  const { lead_ids } = req.body;
  if (!lead_ids || !Array.isArray(lead_ids) || lead_ids.length === 0) {
    return res.status(400).json({ error: 'lead_ids array is required' });
  }

  let unenrolled = 0;
  for (const lead_id of lead_ids) {
    const r = db.prepare(
      "UPDATE wa_enrollments SET status = 'unenrolled' WHERE sequence_id = ? AND lead_id = ? AND user_id = ?"
    ).run(seq.id, lead_id, user.id);
    if (r.changes > 0) unenrolled++;
  }

  res.json({ status: 'ok', unenrolled });
});

// GET /api/wa-sequences/:id/enrollments — List enrollments for a sequence
app.get("/api/wa-sequences/:id/enrollments", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT * FROM wa_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: 'Sequence not found' });

  const statusFilter = req.query.status as string | undefined;
  const limit = Math.min(parseInt(req.query.limit as string || '50', 10), 200);
  const offset = parseInt(req.query.offset as string || '0', 10);

  const whereExtra = statusFilter ? " AND e.status = ?" : "";
  const baseParams: any[] = [seq.id, user.id];
  if (statusFilter) baseParams.push(statusFilter);

  const enrollments = db.prepare(`
    SELECT e.*, l.name as lead_name, l.company as lead_company, l.phone as lead_phone, l.title as lead_title
    FROM wa_enrollments e
    LEFT JOIN leads l ON l.lead_id = e.lead_id
    WHERE e.sequence_id = ? AND e.user_id = ?${whereExtra}
    ORDER BY e.enrolled_at DESC LIMIT ? OFFSET ?
  `).all(...baseParams, limit, offset);

  const total = (db.prepare(
    `SELECT COUNT(*) as n FROM wa_enrollments WHERE sequence_id = ? AND user_id = ?${whereExtra}`
  ).get(...baseParams) as any).n;

  res.json({ enrollments, total, limit, offset });
});

// --- Enrichment Credits ---

// GET /api/credits/balance — returns current balance, totals, and last 20 transactions
app.get("/api/credits/balance", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const row = db.prepare("SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?").get(user.id) as any;
  const total = row?.enrichment_credits ?? 0;
  const used = row?.enrichment_credits_used ?? 0;
  const balance = total - used;

  const transactions = db.prepare(
    "SELECT id, amount, balance_after, type, description, reference_id, created_at FROM credit_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20"
  ).all(user.id);

  res.json({ balance, used, total, transactions });
});

// POST /api/admin/grant-credits — admin-only: grant enrichment credits to a user
app.post("/api/admin/grant-credits", (req, res) => {
  if (!requireAdmin(req, res)) return;

  const { userId, amount, reason } = req.body;
  if (!userId || !amount || typeof amount !== 'number' || amount <= 0) {
    return res.status(400).json({ error: "userId and positive amount required" });
  }
  const admin = res.locals.adminUser as { id: number };

  // L9.15: the credit grant (balance + ledger row) and its audit row commit
  // in one transaction. A missing target writes a refusal row and no credit.
  const result = runAudited(
    db,
    {
      actorType: 'admin',
      actorId: String(admin.id),
      action: 'admin.credit.grant',
      targetType: 'user',
      targetId: String(userId),
    },
    () => {
      const targetUser = db.prepare("SELECT id, email FROM users WHERE id = ?").get(userId) as { id: number; email: string } | undefined;
      if (!targetUser) return { ok: false as const, reason: 'user_not_found' };
      grantEnrichmentCredits(userId, amount, 'admin_grant', reason || `Admin grant of ${amount} credits`);
      const updated = db.prepare("SELECT enrichment_credits, enrichment_credits_used FROM users WHERE id = ?").get(userId) as any;
      const newBalance = (updated?.enrichment_credits ?? 0) - (updated?.enrichment_credits_used ?? 0);
      return { ok: true as const, value: { userId, email: targetUser.email, granted: amount, newBalance } };
    },
  );

  if (result.ok === false) {
    return res.status(404).json({ error: "user not found" });
  }
  res.json({ status: "ok", ...result.value });
});

// --- Intent Signals Endpoints ---

// Helper: insert signals into DB, deduplicating by title+company
function insertSignals(signals: any[], leadId: string | null, userId: number | null): number {
  let inserted = 0;
  for (const sig of signals) {
    const exists = db.prepare(
      "SELECT 1 FROM intent_signals WHERE company = ? AND title = ? LIMIT 1"
    ).get(sig.company, sig.title);
    if (!exists) {
      db.prepare(`
        INSERT INTO intent_signals (lead_id, company, signal_type, title, description, source, url, confidence, detected_at, user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        leadId ?? null,
        sig.company,
        sig.type,
        sig.title,
        sig.description ?? null,
        sig.source ?? null,
        sig.url ?? null,
        sig.confidence ?? 50,
        sig.detected_at ?? new Date().toISOString(),
        userId ?? null
      );
      inserted++;
    }
  }
  return inserted;
}

// POST /api/signals/detect — detect and store signals for a lead or company
app.post("/api/signals/detect", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { lead_id, company: companyOverride, domain } = req.body;

  let company = companyOverride;
  let resolvedLeadId = lead_id ?? null;

  if (lead_id && !company) {
    const lead = db.prepare("SELECT company FROM leads WHERE lead_id = ? AND user_id = ?").get(lead_id, user.id) as any;
    if (!lead) return replyOnce(res)(404, { error: "Lead not found" });
    company = lead.company;
  }

  if (!company) {
    return replyOnce(res)(400, { error: "Provide lead_id or company" });
  }

  try {
    const signals = await intentSignalService.detectSignals(company, domain);
    const inserted = insertSignals(signals, resolvedLeadId, user.id);

    // Return the signals from DB (includes IDs)
    const stored = resolvedLeadId
      ? db.prepare("SELECT * FROM intent_signals WHERE lead_id = ? AND user_id = ? ORDER BY detected_at DESC LIMIT 50").all(resolvedLeadId, user.id)
      : db.prepare("SELECT * FROM intent_signals WHERE company = ? AND user_id = ? ORDER BY detected_at DESC LIMIT 50").all(company, user.id);

    replyOnce(res)(200, { signals: stored, detected: signals.length, inserted });
  } catch (e: any) {
    console.error('[Signals] detect error:', (e as Error).message);
    replyOnce(res)(500, { error: "Failed to detect signals", });
  }
});

// GET /api/signals — list all signals for the authenticated user's leads, newest first
app.get("/api/signals", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const signals = db.prepare(
    "SELECT * FROM intent_signals WHERE user_id = ? AND dismissed = 0 ORDER BY detected_at DESC LIMIT 100"
  ).all(user.id);

  res.json(signals);
});

// GET /api/signals/lead/:lead_id — signals for a specific lead
app.get("/api/signals/lead/:lead_id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { lead_id } = req.params;

  // Scope to the authenticated user's own signals. A lead that has no signals
  // (or does not belong to the caller) returns an empty list, not a 404.
  const signals = db.prepare(
    "SELECT * FROM intent_signals WHERE lead_id = ? AND user_id = ? ORDER BY detected_at DESC"
  ).all(lead_id, user.id);

  res.json(signals);
});

// POST /api/signals/:id/dismiss — dismiss a signal
app.post("/api/signals/:id/dismiss", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;
  const signal = db.prepare("SELECT id, user_id FROM intent_signals WHERE id = ?").get(Number(id)) as any;

  if (!signal) return res.status(404).json({ error: "Signal not found" });
  if (signal.user_id !== user.id) return res.status(403).json({ error: "Forbidden" });

  db.prepare("UPDATE intent_signals SET dismissed = 1 WHERE id = ?").run(Number(id));
  res.json({ ok: true });
});

// --- Intelligence Hub: CRM Schema Upgrade Routes ---

// GET /api/leads/pipeline — Get all leads grouped by outreach_status
app.get("/api/leads/pipeline", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  try {
    const pipeline = getLeadPipeline(user.id);
    const metrics = getPipelineMetrics(user.id);
    replyOnce(res)(200, { pipeline, metrics });
  } catch (error: any) {
    console.error('[IntelligenceHub] Pipeline error:', error.message);
    replyOnce(res)(500, { error: "Failed to fetch pipeline" });
  }
});

// GET /api/leads/:id/score — Get composite score for a lead
app.get("/api/leads/:id/score", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;

  // Verify lead belongs to user
  const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(id, user.id) as any;
  if (!lead) {
    return replyOnce(res)(404, { error: "Lead not found" });
  }

  try {
    const score = getLeadScore(id);
    replyOnce(res)(200, { lead_id: id, score });
  } catch (error: any) {
    console.error('[IntelligenceHub] Score error:', error.message);
    replyOnce(res)(500, { error: "Failed to calculate score" });
  }
});

// PUT /api/leads/:id/intelligence — Update lead intelligence data
app.put("/api/leads/:id/intelligence", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;
  const intelligenceData: UpdateIntelligenceInput = req.body;

  // Verify lead belongs to user
  const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(id, user.id) as any;
  if (!lead) {
    return replyOnce(res)(404, { error: "Lead not found" });
  }

  try {
    const updatedLead = await updateLeadIntelligence(id, intelligenceData);
    replyOnce(res)(200, { status: "ok", lead: updatedLead });
  } catch (error: any) {
    console.error('[IntelligenceHub] Update error:', error.message);
    replyOnce(res)(500, { error: "Failed to update intelligence", });
  }
});

// POST /api/leads/:id/hunt-process — Process hunt result for a lead (Hunter → Verifier → CRM)
app.post("/api/leads/:id/hunt-process", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;
  const { huntResult, options } = req.body;

  // Verify lead belongs to user
  const lead = db.prepare("SELECT * FROM leads WHERE lead_id = ? AND user_id = ?").get(id, user.id) as any;
  if (!lead) {
    return replyOnce(res)(404, { error: "Lead not found" });
  }

  try {
    const processed = await processHuntResult(id, huntResult, options);
    replyOnce(res)(200, { status: "ok", lead: processed });
  } catch (error: any) {
    console.error('[IntelligenceHub] Hunt process error:', error.message);
    replyOnce(res)(500, { error: "Failed to process hunt result", });
  }
});

// POST /api/leads/:id/outreach-sent — Track outreach sent (Writer → CRM)
app.post("/api/leads/:id/outreach-sent", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;
  const { craftedOutreach } = req.body;

  // Verify lead belongs to user
  const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(id, user.id) as any;
  if (!lead) {
    return replyOnce(res)(404, { error: "Lead not found" });
  }

  try {
    await processOutreachSent(id, craftedOutreach, user.id);
    replyOnce(res)(200, { status: "ok", message: "Outreach tracked" });
  } catch (error: any) {
    console.error('[IntelligenceHub] Outreach tracking error:', error.message);
    replyOnce(res)(500, { error: "Failed to track outreach", });
  }
});

// POST /api/leads/:id/reply-received — Process reply received (Reply Manager → CRM)
app.post("/api/leads/:id/reply-received", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;
  const { classification, replyBody } = req.body;

  // Verify lead belongs to user
  const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(id, user.id) as any;
  if (!lead) {
    return replyOnce(res)(404, { error: "Lead not found" });
  }

  try {
    await processReplyReceived(id, classification, replyBody);
    // 20-feature wiring (F6): one reply stops the whole company's sequence on
    // every intake path, through the same implementation the mailbox poller
    // calls. A manually submitted reply carries no Message-ID, so it is not
    // matched back to the poller's seen list; the poller's own dedupe still
    // prevents the same mailbox message being read twice.
    const stopped = stopSequenceForCompany(db, String(id));
    if (stopped > 0) console.log(`[ReplyIntake] stopped ${stopped} enrolment(s) for lead ${id}`);
    replyOnce(res)(200, { status: "ok", message: "Reply processed", classification: classification.category, enrollmentsStopped: stopped });
  } catch (error: any) {
    console.error('[IntelligenceHub] Reply processing error:', error.message);
    replyOnce(res)(500, { error: "Failed to process reply", });
  }
});

// POST /api/leads/:id/vision-alignment — Update vision alignment score
app.post("/api/leads/:id/vision-alignment", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;
  const { score, primaryProgram, secondaryPrograms, reasoning } = req.body;

  // Verify lead belongs to user
  const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(id, user.id) as any;
  if (!lead) {
    return replyOnce(res)(404, { error: "Lead not found" });
  }

  try {
    await updateVisionAlignment(id, { score, primaryProgram, secondaryPrograms, reasoning });
    replyOnce(res)(200, { status: "ok", message: "Vision alignment updated" });
  } catch (error: any) {
    console.error('[IntelligenceHub] Vision alignment error:', error.message);
    replyOnce(res)(500, { error: "Failed to update vision alignment", });
  }
});

// GET /api/intelligence/metrics — Get pipeline metrics and analytics
app.get("/api/intelligence/metrics", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  try {
    const metrics = getPipelineMetrics(user.id);
    replyOnce(res)(200, metrics);
  } catch (error: any) {
    console.error('[IntelligenceHub] Metrics error:', error.message);
    replyOnce(res)(500, { error: "Failed to fetch metrics", });
  }
});

// ---------------------------------------------------------------------------
// Module 5: Intelligence Hub - CRM Routes
// ---------------------------------------------------------------------------

// POST /api/lead-score/:id — Get AI-enhanced lead score
app.post("/api/lead-score/:id", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;

  // Verify lead belongs to user
  const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(id, user.id) as any;
  if (!lead) {
    return res.status(404).json({ error: "Lead not found" });
  }

  try {
    // Get API key (user-specific or system)
    const apiKeyRow = db.prepare("SELECT api_key FROM users WHERE id = ?").get(user.id) as any;
    const apiKey = apiKeyRow?.api_key || process.env.API_KEY;

    // Get base score and engagement metrics
    const score = getLeadScore(id);
    const engagement = calculateEngagementMetrics(id);
    const history = getRelationshipHistory(id);

    // AI-enhanced insights via genaiClient (LOCAL mode by default — Ollama).
    // No cloud API key required; getGenAI() dispatches LEADJIN_PROVIDER.
    let aiInsights = null;
    {
      try {
        const ai = getGenAI();
        const prompt = `Analyze this lead for CRM intelligence:

Lead: ${id}
Score: ${score.overall}/100
Engagement: ${engagement.engagement_score}/100
Response Rate: ${engagement.response_rate}%
Interactions: ${history.interaction_count}

Provide brief analysis in JSON: { "hotLead": boolean, "keyInsight": string, "priority": "high|medium|low" }`;

        const aiResponse = await ai.models.generateContent({
          model: 'flash-2.5-flash',
          contents: prompt,
          config: { responseMimeType: 'application/json' }
        });

        const text = aiResponse.text || '';
        const cleaned = text.replace(/\`\`\`json\n?|\n?\`\`\`/g, '').trim();
        aiInsights = JSON.parse(cleaned);
      } catch (aiError: any) {
        console.log('[LeadScore] AI enhancement skipped:', aiError.message);
      }
    }

    replyOnce(res)(200, {
      lead_id: id,
      score,
      engagement,
      history: {
        interaction_count: history.interaction_count,
        last_interaction_at: history.last_interaction_at,
      },
      ai_insights: aiInsights,
      generated_at: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[IntelligenceHub] Lead score error:', error.message);
    replyOnce(res)(500, { error: "Failed to calculate lead score" });
  }
});

// POST /api/pipeline-view — Get pipeline view with relationship tracking
app.post("/api/pipeline-view", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  try {
    const pipeline = getPipelineView(user.id);
    const metrics = getPipelineMetrics(user.id);

    // Enhance pipeline with relationship data
    const enhancedPipeline = pipeline.map(group => ({
      ...group,
      leads: group.leads.map(lead => {
        const engagement = calculateEngagementMetrics(lead.lead_id);
        const history = getRelationshipHistory(lead.lead_id);
        return {
          ...lead,
          engagement,
          recent_interactions: history.events.slice(0, 5),
        };
      }),
    }));

    replyOnce(res)(200, {
      pipeline: enhancedPipeline,
      metrics,
      generated_at: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[IntelligenceHub] Pipeline view error:', error.message);
    replyOnce(res)(500, { error: "Failed to fetch pipeline view", });
  }
});

// POST /api/next-action/:id — Get AI-powered next best action recommendation
app.post("/api/next-action/:id", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;

  // Verify lead belongs to user
  const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(id, user.id) as any;
  if (!lead) {
    return res.status(404).json({ error: "Lead not found" });
  }

  try {
    // Get API key (user-specific or system)
    const apiKeyRow = db.prepare("SELECT api_key FROM users WHERE id = ?").get(user.id) as any;
    const apiKey = apiKeyRow?.api_key || process.env.API_KEY;

    // Get next action recommendation
    const recommendation = await getNextAction(id, apiKey);

    // Get supporting data
    const score = getLeadScore(id);
    const engagement = calculateEngagementMetrics(id);
    const history = getRelationshipHistory(id);

    res.json({
      lead_id: id,
      recommendation,
      context: {
        score: score.overall,
        engagement: engagement.engagement_score,
        status: (db.prepare("SELECT outreach_status FROM leads WHERE lead_id = ?").get(id) as any)?.outreach_status,
        recent_interactions: history.events.slice(0, 3),
      },
      generated_at: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[IntelligenceHub] Next action error:', error.message);
    return providerErrorResponse(res, error, "Failed to generate recommendation");
  }
});

// POST /api/relationship/:id/track — Track relationship events
app.post("/api/relationship/:id/track", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;
  const { events } = req.body;

  if (!Array.isArray(events)) {
    return replyOnce(res)(400, { error: "events array is required" });
  }

  // Verify lead belongs to user
  const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(id, user.id) as any;
  if (!lead) {
    return replyOnce(res)(404, { error: "Lead not found" });
  }

  try {
    const history = trackRelationship(id, events);
    replyOnce(res)(200, {
      status: "ok",
      history,
      tracked_at: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[IntelligenceHub] Track relationship error:', error.message);
    replyOnce(res)(500, { error: "Failed to track relationship", });
  }
});

// GET /api/relationship/:id/history — Get relationship history
app.get("/api/relationship/:id/history", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { id } = req.params;

  // Verify lead belongs to user
  const lead = db.prepare("SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?").get(id, user.id) as any;
  if (!lead) {
    return replyOnce(res)(404, { error: "Lead not found" });
  }

  try {
    const history = getRelationshipHistory(id);
    const engagement = calculateEngagementMetrics(id);

    replyOnce(res)(200, {
      lead_id: id,
      history,
      engagement,
      generated_at: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[IntelligenceHub] Get relationship history error:', error.message);
    replyOnce(res)(500, { error: "Failed to fetch relationship history", });
  }
});

// --- Protocol Manager: Reply Classification ---

// POST /api/classify-reply — Classify email reply and generate response
app.post("/api/classify-reply", async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { emailBody, originalOutreach, options } = req.body;

  // Validate required fields
  if (!emailBody || typeof emailBody !== 'string') {
    return res.status(400).json({ error: "emailBody is required" });
  }
  if (!originalOutreach || typeof originalOutreach !== 'string') {
    return res.status(400).json({ error: "originalOutreach is required" });
  }

  // A lead id from the request body is only ever processed when it belongs to
  // the caller. Resolve it through the caller's own scope before any
  // classification or write: a foreign id is indistinguishable from a missing
  // one (same 404 and body) and is never read, sent to the model, or written.
  // Normalize once: the id may arrive as a JSON number, and the pipeline and
  // the response must carry the same canonical TEXT lead id.
  const requestedLeadId = options?.lead_id != null ? String(options.lead_id) : undefined;
  if (requestedLeadId) {
    if (!ownedLead(db, requestedLeadId, user.id)) {
      return replyOnce(res)(404, { error: "Lead not found" });
    }
  }

  // Get API key (user-specific or system)
  const apiKeyRow = db.prepare("SELECT api_key FROM users WHERE id = ?").get(user.id) as any;
  const apiKey = apiKeyRow?.api_key || process.env.API_KEY;


  // Get user info for context
  const userInfo = db.prepare("SELECT company_name, full_name FROM users WHERE id = ?").get(user.id) as any;
  const classifyOptions: ClassifyOptions & { lead_id?: string } = {
    meetingLinkPlaceholder: options?.meetingLinkPlaceholder || '[MEETING_LINK]',
    userCompanyName: options?.userCompanyName || userInfo?.company_name || 'Our Company',
    userName: options?.userName || userInfo?.full_name || 'The Team',
    userServices: options?.userServices || 'our services',
    lead_id: requestedLeadId
  };

  try {
    const protocolManager = new ProtocolManager(apiKey);
    const result = await protocolManager.classifyReply(emailBody, originalOutreach, classifyOptions);

    // Log the classification for analytics
    console.log(`[ProtocolManager] Reply classified as ${result.category} with ${result.confidence}% confidence for user ${user.id}`);

    // If REFERRAL with extracted contact, optionally add to pipeline
    if (result.category === 'REFERRAL' && result.extractedData?.referredContact?.email) {
      const referred = result.extractedData.referredContact;
      // Return hint that caller can add to pipeline
      (result as any).actions = {
        canAddReferralToPipeline: true,
        referredContact: referred
      };
    }

    // If OOO with return date, note the scheduled resend
    if (result.category === 'OOO' && result.extractedData?.scheduledResendDate) {
      (result as any).actions = {
        ...(result as any).actions,
        scheduleResend: true,
        resendDate: result.extractedData.scheduledResendDate
      };
    }

    // If lead_id is provided in options, auto-process through Intelligence Hub.
    // The lead was ownership-checked at route entry (requestedLeadId, above):
    // processReplyReceived writes by id, so an id that is not the caller's is
    // refused there rather than processed here (L9.15 intent, already in HEAD).
    if (requestedLeadId) {
      try {
        await processReplyReceived(requestedLeadId, result, emailBody);
        (result as any).intelligenceHub = { processed: true, lead_id: requestedLeadId };
      } catch (ihError: any) {
        console.warn('[ProtocolManager] Intelligence Hub processing failed:', ihError.message);
        (result as any).intelligenceHub = { processed: false, error: ihError.message };
      }
    }

    replyOnce(res)(200, result);
  } catch (error: any) {
    console.error('[ProtocolManager] Classification error:', error.message);
    replyOnce(res)(500, {
      error: "Failed to classify reply",
      // F-27: error detail intentionally omitted from response
      category: 'NOT_INTERESTED',
      confidence: 0,
      suggestedResponse: 'Unable to classify - manual review required'
    });
  }
});

// --- Intent Signals Background Monitor (every 6 hours) ---
// LJ-011: the timer starts in startServer(); only the scan body lives here.
async function runIntentSignalsScan() {
  console.log('[SignalsMonitor] Running scheduled intent signals scan...');
  try {
    const TARGET_NICHES = ['Oil & Gas', 'Real Estate & Property Development', 'Fintech & Banking', 'Fashion & Retail'];

    // LJ-011: per-workspace scan. Every read of a tenant table carries its
    // workspace filter (security invariants, L9.15); the background job
    // iterates the workspace list instead of reading one global set, so a
    // scheduled scan can never aggregate another tenant's rows.
    const companyMap = new Map<string, { lead_id: string; user_id: number; industry: string; company: string }[]>();
    const workspaceIds = db.prepare("SELECT id FROM users").all() as { id: number }[];
    for (const workspace of workspaceIds) {
      const leads = db.prepare(
        "SELECT lead_id, company, industry, user_id FROM leads WHERE status != 'CLOSED' AND company IS NOT NULL AND company != '' AND user_id = ?"
      ).all(workspace.id) as { lead_id: string; company: string; industry: string; user_id: number }[];
      for (const lead of leads) {
        const key = lead.company.toLowerCase();
        if (!companyMap.has(key)) companyMap.set(key, []);
        companyMap.get(key)!.push({ lead_id: lead.lead_id, user_id: lead.user_id, industry: lead.industry, company: lead.company });
      }
    }

    if (companyMap.size === 0) return;

    // Sort: target niche companies first, then others
    const companies = [...companyMap.keys()].sort((a, b) => {
      const aIsTarget = companyMap.get(a)!.some(e => TARGET_NICHES.some(n => (e.industry || '').includes(n.split(' ')[0])));
      const bIsTarget = companyMap.get(b)!.some(e => TARGET_NICHES.some(n => (e.industry || '').includes(n.split(' ')[0])));
      return (bIsTarget ? 1 : 0) - (aIsTarget ? 1 : 0);
    });

    console.log(`[SignalsMonitor] Scanning ${Math.min(companies.length, 60)} unique companies (target niches first)...`);

    const CONCURRENCY = 3;
    for (let i = 0; i < companies.length && i < 60; i += CONCURRENCY) {
      const batch = companies.slice(i, i + CONCURRENCY);
      await Promise.all(batch.map(async (companyKey) => {
        const entries = companyMap.get(companyKey)!;
        const companyName = entries[0].company || companyKey;
        const isTargetNiche = entries.some(e => TARGET_NICHES.some(n => (e.industry || '').includes(n.split(' ')[0])));
        try {
          // Target niche companies get KSA-specific signal detection PLUS general
          const [generalSignals, ksaSignals] = await Promise.all([
            intentSignalService.detectSignals(companyName),
            isTargetNiche ? intentSignalService.detectKSASignals(companyName) : Promise.resolve([]),
          ]);
          const allSignals = [...generalSignals, ...ksaSignals];
          for (const entry of entries) {
            insertSignals(allSignals, entry.lead_id, entry.user_id);
          }
        } catch (e: any) {
          console.warn(`[SignalsMonitor] Error for "${companyName}":`, (e as Error).message);
        }
      }));
    }

    intentSignalService.pruneCache();
    console.log('[SignalsMonitor] Scan complete.');
  } catch (e: any) {
    console.error('[SignalsMonitor] Fatal error:', (e as Error).message);
  }
}

// --- WhatsApp Sequence Processor ---
// Replaces template variables in a string: {{name}}, {{company}}, {{title}}
function interpolateWaTemplate(template: string, lead: any): string {
  return template
    .replace(/\{\{name\}\}/gi, lead.name || '')
    .replace(/\{\{company\}\}/gi, lead.company || '')
    .replace(/\{\{title\}\}/gi, lead.title || '');
}

// Send one WhatsApp sequence step through the QR bridge (Baileys).
// The bridge is the only WhatsApp transport: no Meta Business-API gate,
// no WHATSAPP_PHONE_NUMBER_ID / WHATSAPP_ACCESS_TOKEN requirement.
// Template steps have no bridge equivalent, so they are rendered as plain
// text from their params (the bridge sends `text` only).
async function sendWaViaBridge(chatId: string, message: string): Promise<{ success: boolean; messageId?: string; error?: string }> {
  const bridgeUrl = (process.env.WHATSAPP_BRIDGE_URL || `http://localhost:${process.env.WHATSAPP_BRIDGE_PORT || '3000'}`).replace(/\/+$/, '') + '/send';
  try {
    const outbound = await fetch(bridgeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, message }),
    });
    const result: any = await outbound.json().catch(() => ({}));
    if (!outbound.ok || result.success === false) {
      return { success: false, error: result.error || `Bridge send failed (HTTP ${outbound.status})` };
    }
    const messageId = result.messageId
      || (Array.isArray(result.messageIds) && result.messageIds.length > 0 ? result.messageIds[result.messageIds.length - 1] : undefined);
    return { success: true, messageId };
  } catch (err: any) {
    return { success: false, error: err.message || 'WhatsApp bridge unavailable' };
  }
}

async function processWaSequences() {
  // N1: Respect Ramadan/Eid pause
  const isHoliday = isIslamicHolidayPause();

  // Business-API gate removed (T3): sequences route through the QR bridge
  // directly. No isConfigured() check, no Meta credentials needed. If the
  // bridge is down, each send logs WA_SEQUENCE_ERROR and retries next cycle;
  // the processor itself never early-returns on Business-API config.

  // Find all due active enrollments whose sequence is also active
  const dueEnrollments = db.prepare(`
    SELECT e.*, s.steps_json, s.status as seq_status, s.name as seq_name
    FROM wa_enrollments e
    JOIN wa_sequences s ON s.id = e.sequence_id
    WHERE e.status = 'active'
      AND s.status = 'active'
      AND (e.next_send_at IS NULL OR e.next_send_at <= datetime('now'))
    LIMIT 20
  `).all() as any[];

  for (const enrollment of dueEnrollments) {
    try {
      // N1: Check user ramadan override before sending
      if (isHoliday) {
        const enrollUser = db.prepare("SELECT ramadan_override FROM users WHERE id = ?").get(enrollment.user_id) as any;
        if (!enrollUser?.ramadan_override) {
          console.log(`[WaSeqProcessor] Skipping enrollment ${enrollment.id} — Ramadan/Eid pause active`);
          continue;
        }
      }

      const steps: any[] = JSON.parse(enrollment.steps_json);
      const currentStepIndex = enrollment.current_step;

      // All steps done — mark completed
      if (currentStepIndex >= steps.length) {
        db.prepare("UPDATE wa_enrollments SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?").run(enrollment.id);
        console.log(`[WaSeqProcessor] Enrollment ${enrollment.id} completed all steps`);
        continue;
      }

      const step = steps[currentStepIndex];

      // Get the lead
      const lead = db.prepare("SELECT * FROM leads WHERE lead_id = ? AND user_id = ?").get(enrollment.lead_id, enrollment.user_id) as any;
      if (!lead) {
        console.warn(`[WaSeqProcessor] Lead ${enrollment.lead_id} not found for enrollment ${enrollment.id} — skipping`);
        db.prepare("UPDATE wa_enrollments SET status = 'paused' WHERE id = ?").run(enrollment.id);
        continue;
      }

      // Skip leads without phone numbers
      if (!lead.phone) {
        console.warn(`[WaSeqProcessor] Lead ${enrollment.lead_id} (${lead.name || 'unknown'}) has no phone — skipping enrollment ${enrollment.id}`);
        db.prepare("UPDATE wa_enrollments SET status = 'paused' WHERE id = ?").run(enrollment.id);
        logActivity(db, lead.lead_id, enrollment.user_id, 'WA_SEQUENCE_SKIP', `Sequence "${enrollment.seq_name}" skipped: no phone number`);
        continue;
      }

      // Check do_not_contact
      if (lead.do_not_contact) {
        console.warn(`[WaSeqProcessor] Lead ${enrollment.lead_id} has do_not_contact — pausing enrollment ${enrollment.id}`);
        db.prepare("UPDATE wa_enrollments SET status = 'paused' WHERE id = ?").run(enrollment.id);
        continue;
      }

      // Auto-pause if lead has replied (inbound message exists since enrollment)
      const inboundReply = db.prepare(`
        SELECT id FROM whatsapp_messages
        WHERE lead_id = ? AND user_id = ? AND direction = 'inbound'
          AND created_at >= ?
        LIMIT 1
      `).get(enrollment.lead_id, enrollment.user_id, enrollment.enrolled_at) as any;

      if (inboundReply) {
        console.log(`[WaSeqProcessor] Lead ${enrollment.lead_id} replied — auto-pausing enrollment ${enrollment.id}`);
        db.prepare("UPDATE wa_enrollments SET status = 'paused' WHERE id = ?").run(enrollment.id);
        logActivity(db, lead.lead_id, enrollment.user_id, 'WA_SEQUENCE_PAUSED', `Sequence "${enrollment.seq_name}" auto-paused: lead replied`);
        continue;
      }

      // PDPL consent gate (F7): the QR bridge is the only WhatsApp transport;
      // a 'found' lead gets exactly one 'reach' first touch before any step.
      const pdpl = assertSendAllowed(db, String(lead.lead_id), 'reach');
      if (!pdpl.allowed) {
        const pdplReason = 'reason' in pdpl ? pdpl.reason : 'send_not_permitted';
        console.warn(`[WaSeqProcessor] Lead ${enrollment.lead_id} PDPL reach not permitted (${pdplReason}) — skipping step ${currentStepIndex + 1} of "${enrollment.seq_name}"`);
        logActivity(db, lead.lead_id, enrollment.user_id, 'WA_SEQUENCE_SKIP', `Sequence "${enrollment.seq_name}" step ${currentStepIndex + 1} skipped: PDPL reach not permitted (${pdplReason})`);
        continue;
      }

      const formattedPhone = formatPhone(lead.phone);
      const bridgeChatId = `${formattedPhone}@s.whatsapp.net`;
      let sendResult: { success: boolean; messageId?: string; error?: string };
      let messageContent = '';
      let messageType = '';

      if (step.type === 'template') {
        // The QR bridge sends plain text only, so a legacy template step is
        // rendered from its params (each may contain {{name}} etc.).
        const params: string[] = (step.params || []).map((p: string) => interpolateWaTemplate(p, lead));
        const rendered = params.length > 0 ? params.join('\n') : String(step.templateName || '');
        sendResult = await sendWaViaBridge(bridgeChatId, rendered);
        messageContent = JSON.stringify({ templateName: step.templateName, params });
        messageType = 'template';
      } else {
        // text step via the QR bridge
        const message = interpolateWaTemplate(step.message, lead);
        sendResult = await sendWaViaBridge(bridgeChatId, message);
        messageContent = message;
        messageType = 'text';
      }

      if (!sendResult.success) {
        console.error(`[WaSeqProcessor] Failed to send step ${currentStepIndex + 1} to lead ${enrollment.lead_id}: ${sendResult.error}`);
        // Transport refused the message: give the single `reach` back so a
        // bridge outage does not consume the contact's one permitted touch.
        releaseReach(db, String(lead.lead_id));
        // Log failure but don't stop the enrollment — it will retry next cycle
        logActivity(db, lead.lead_id, enrollment.user_id, 'WA_SEQUENCE_ERROR', `Sequence "${enrollment.seq_name}" step ${currentStepIndex + 1} failed: ${sendResult.error}`);
        continue;
      }

      // Log to whatsapp_messages
      db.prepare(`
        INSERT INTO whatsapp_messages (user_id, lead_id, wa_message_id, direction, phone, message_type, content, status)
        VALUES (?, ?, ?, 'outbound', ?, ?, ?, 'sent')
      `).run(enrollment.user_id, enrollment.lead_id, sendResult.messageId || null, formattedPhone, messageType, messageContent);

      // Log to activity_log
      logActivity(db, lead.lead_id, enrollment.user_id, 'WA_SEQUENCE_SENT', `Sequence "${enrollment.seq_name}" step ${currentStepIndex + 1}/${steps.length} sent`);

      console.log(`[WaSeqProcessor] Sent step ${currentStepIndex + 1}/${steps.length} to lead ${enrollment.lead_id} (${lead.name || 'unknown'})`);

      // Advance to next step
      const nextStepIndex = currentStepIndex + 1;
      const isLastStep = nextStepIndex >= steps.length;

      if (isLastStep) {
        db.prepare("UPDATE wa_enrollments SET current_step = ?, status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?")
          .run(nextStepIndex, enrollment.id);
        console.log(`[WaSeqProcessor] Enrollment ${enrollment.id} completed (all ${steps.length} steps sent)`);
      } else {
        // Calculate next_send_at based on next step's delay_hours
        const nextStep = steps[nextStepIndex];
        const delayHours = nextStep.delay_hours ?? 24;
        db.prepare(`
          UPDATE wa_enrollments
          SET current_step = ?,
              next_send_at = datetime('now', ? || ' hours')
          WHERE id = ?
        `).run(nextStepIndex, String(delayHours), enrollment.id);
      }
    } catch (err: any) {
      console.error(`[WaSeqProcessor] Unexpected error for enrollment ${enrollment.id}:`, err.message);
    }
  }
}

// LJ-011: the WA sequence processor timer starts in startServer().

// ---------------------------------------------------------------------------
// Email Sequence / Cadence Engine
// ---------------------------------------------------------------------------

// POST /api/sequences — Create a new sequence
app.post("/api/sequences", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const { name, description, steps, settings } = req.body;
  if (!name || !Array.isArray(steps) || steps.length === 0) {
    return res.status(400).json({ error: "name and steps array are required" });
  }

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!s.subject || !s.body) {
      return res.status(400).json({ error: `Step ${i + 1} requires subject and body` });
    }
    if (typeof s.delay_hours !== 'number' || s.delay_hours < 0) {
      return res.status(400).json({ error: `Step ${i + 1} requires a non-negative delay_hours` });
    }
  }

  const normalisedSteps = steps.map((s: any, idx: number) => ({
    step: idx + 1,
    type: s.type || 'email',
    subject: s.subject,
    body: s.body,
    delay_hours: s.delay_hours ?? 0,
  }));

  const info = db.prepare(
    "INSERT INTO email_sequences (user_id, name, description, steps_json, settings_json) VALUES (?, ?, ?, ?, ?)"
  ).run(user.id, name, description || null, JSON.stringify(normalisedSteps), settings ? JSON.stringify(settings) : null);

  res.status(201).json({
    id: info.lastInsertRowid,
    name,
    description: description || null,
    status: 'draft',
    steps: normalisedSteps,
    settings: settings || null,
  });
});

// GET /api/sequences — List user sequences with enrollment counts
app.get("/api/sequences", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const sequences = db.prepare(`
    SELECT
      s.*,
      COUNT(e.id) AS total_enrollments,
      SUM(CASE WHEN e.status = 'active' THEN 1 ELSE 0 END) AS active_enrollments,
      SUM(CASE WHEN e.status = 'completed' THEN 1 ELSE 0 END) AS completed_enrollments
    FROM email_sequences s
    LEFT JOIN sequence_enrollments e ON e.sequence_id = s.id
    WHERE s.user_id = ?
    GROUP BY s.id
    ORDER BY s.created_at DESC
  `).all(user.id) as any[];

  res.json(sequences.map((s: any) => ({
    ...s,
    steps: JSON.parse(s.steps_json || '[]'),
    settings: s.settings_json ? JSON.parse(s.settings_json) : null,
    steps_json: undefined,
    settings_json: undefined,
  })));
});

// GET /api/sequences/:id — Get one sequence with steps + enrollment stats
app.get("/api/sequences/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT * FROM email_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: "Sequence not found" });

  const stats = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status = 'paused' THEN 1 ELSE 0 END) AS paused,
      SUM(CASE WHEN status = 'unsubscribed' THEN 1 ELSE 0 END) AS unsubscribed
    FROM sequence_enrollments
    WHERE sequence_id = ?
  `).get(seq.id) as any;

  res.json({
    ...seq,
    steps: JSON.parse(seq.steps_json || '[]'),
    settings: seq.settings_json ? JSON.parse(seq.settings_json) : null,
    steps_json: undefined,
    settings_json: undefined,
    enrollment_stats: stats,
  });
});

// PUT /api/sequences/:id — Update sequence
app.put("/api/sequences/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT * FROM email_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: "Sequence not found" });

  const { name, description, steps, settings } = req.body;
  const updates: string[] = ["updated_at = CURRENT_TIMESTAMP"];
  const params: any[] = [];

  if (name !== undefined) { updates.push("name = ?"); params.push(name); }
  if (description !== undefined) { updates.push("description = ?"); params.push(description); }
  if (settings !== undefined) { updates.push("settings_json = ?"); params.push(JSON.stringify(settings)); }

  if (steps !== undefined) {
    if (!Array.isArray(steps) || steps.length === 0) {
      return res.status(400).json({ error: "steps must be a non-empty array" });
    }
    const normSteps = steps.map((s: any, idx: number) => ({
      step: idx + 1,
      type: s.type || 'email',
      subject: s.subject,
      body: s.body,
      delay_hours: s.delay_hours ?? 0,
    }));
    updates.push("steps_json = ?");
    params.push(JSON.stringify(normSteps));
  }

  if (updates.length === 1) return res.status(400).json({ error: "Nothing to update" });

  params.push(req.params.id, user.id);
  db.prepare(`UPDATE email_sequences SET ${updates.join(", ")} WHERE id = ? AND user_id = ?`).run(...params);

  const updated = db.prepare("SELECT * FROM email_sequences WHERE id = ?").get(req.params.id) as any;
  res.json({
    ...updated,
    steps: JSON.parse(updated.steps_json || '[]'),
    settings: updated.settings_json ? JSON.parse(updated.settings_json) : null,
    steps_json: undefined,
    settings_json: undefined,
  });
});

// DELETE /api/sequences/:id — Only if no active enrollments
app.delete("/api/sequences/:id", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  // L9.15: the active-enrollment guard, the enrollment/sequence deletes and
  // the audit row commit in one transaction. The 409 is a refusal: no rows
  // and no success audit row.
  const result = runAudited(
    db,
    {
      actorType: 'user',
      actorId: String(user.id),
      action: 'sequence.delete',
      targetType: 'sequence',
      targetId: String(req.params.id),
    },
    () => {
      const seq = db.prepare("SELECT * FROM email_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
      if (!seq) return { ok: false as const, reason: 'sequence_not_found' };

      const activeCount = (db.prepare(
        "SELECT COUNT(*) as c FROM sequence_enrollments WHERE sequence_id = ? AND status = 'active'"
      ).get(seq.id) as any).c;

      if (activeCount > 0) {
        return { ok: false as const, reason: `active_enrollments:${activeCount}` };
      }

      db.prepare("DELETE FROM sequence_enrollments WHERE sequence_id = ?").run(seq.id);
      const deleted = db.prepare("DELETE FROM email_sequences WHERE id = ? AND user_id = ?").run(req.params.id, user.id);
      if (deleted.changes === 0) return { ok: false as const, reason: 'sequence_not_found' };
      return { ok: true as const, value: { id: seq.id } };
    },
  );

  if (result.ok === false) {
    if (result.reason.startsWith('active_enrollments:')) {
      const count = result.reason.split(':')[1];
      return res.status(409).json({
        error: `Cannot delete sequence with ${count} active enrollment(s). Pause or unenroll leads first.`,
      });
    }
    return res.status(404).json({ error: "Sequence not found" });
  }
  res.json({ deleted: true });
});

// POST /api/sequences/:id/activate — Set status to active
app.post("/api/sequences/:id/activate", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const result = db.prepare(
    "UPDATE email_sequences SET status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?"
  ).run(req.params.id, user.id);

  if (result.changes === 0) return res.status(404).json({ error: "Sequence not found" });
  res.json({ status: "active" });
});

// POST /api/sequences/:id/pause — Set status to paused
app.post("/api/sequences/:id/pause", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const result = db.prepare(
    "UPDATE email_sequences SET status = 'paused', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?"
  ).run(req.params.id, user.id);

  if (result.changes === 0) return res.status(404).json({ error: "Sequence not found" });
  res.json({ status: "paused" });
});

// POST /api/sequences/:id/enroll — Enroll leads into a sequence
app.post("/api/sequences/:id/enroll", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT * FROM email_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: "Sequence not found" });
  if (seq.status === 'draft') {
    return res.status(400).json({ error: "Sequence must be activated before enrolling leads" });
  }

  const { lead_ids } = req.body;
  if (!Array.isArray(lead_ids) || lead_ids.length === 0) {
    return res.status(400).json({ error: "lead_ids array required" });
  }

  const steps: any[] = JSON.parse(seq.steps_json || '[]');
  if (steps.length === 0) return res.status(400).json({ error: "Sequence has no steps" });

  const firstDelayHours = steps[0]?.delay_hours ?? 0;
  const nextSendAt = new Date(Date.now() + firstDelayHours * 60 * 60 * 1000)
    .toISOString().replace('T', ' ').split('.')[0];

  const insertEnrollment = db.prepare(`
    INSERT OR IGNORE INTO sequence_enrollments (sequence_id, lead_id, user_id, current_step, status, next_send_at)
    VALUES (?, ?, ?, 0, 'active', ?)
  `);

  let enrolled = 0;
  let skipped = 0;

  const enrollTx = db.transaction((ids: string[]) => {
    for (const lead_id of ids) {
      const lead = db.prepare(
        "SELECT lead_id, do_not_contact FROM leads WHERE lead_id = ? AND user_id = ?"
      ).get(lead_id, user.id) as any;
      if (!lead || lead.do_not_contact) { skipped++; continue; }

      const r = insertEnrollment.run(seq.id, lead_id, user.id, nextSendAt);
      if (r.changes > 0) {
        enrolled++;
        logActivity(db, lead_id, user.id, 'SEQUENCE_ENROLLED', `Enrolled in sequence: ${seq.name}`);
      } else {
        skipped++; // UNIQUE constraint — already enrolled
      }
    }
  });

  enrollTx(lead_ids);
  res.json({ enrolled, skipped });
});

// POST /api/sequences/:id/unenroll — Remove leads from active enrollment
app.post("/api/sequences/:id/unenroll", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT id FROM email_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: "Sequence not found" });

  const { lead_ids } = req.body;
  if (!Array.isArray(lead_ids) || lead_ids.length === 0) {
    return res.status(400).json({ error: "lead_ids array required" });
  }

  let unenrolled = 0;
  const unenrollTx = db.transaction((ids: string[]) => {
    for (const lead_id of ids) {
      const r = db.prepare(
        "UPDATE sequence_enrollments SET status = 'unsubscribed' WHERE sequence_id = ? AND lead_id = ? AND user_id = ? AND status = 'active'"
      ).run(seq.id, lead_id, user.id);
      if (r.changes > 0) {
        unenrolled++;
        logActivity(db, lead_id, user.id, 'SEQUENCE_UNENROLLED', `Unenrolled from sequence ${seq.id}`);
      }
    }
  });

  unenrollTx(lead_ids);
  res.json({ unenrolled });
});

// GET /api/sequences/:id/enrollments — List enrolled leads with current state
app.get("/api/sequences/:id/enrollments", (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;

  const seq = db.prepare("SELECT id FROM email_sequences WHERE id = ? AND user_id = ?").get(req.params.id, user.id) as any;
  if (!seq) return res.status(404).json({ error: "Sequence not found" });

  const enrollments = db.prepare(`
    SELECT
      e.*,
      l.name    AS lead_name,
      l.email   AS lead_email,
      l.company AS lead_company
    FROM sequence_enrollments e
    LEFT JOIN leads l ON l.lead_id = e.lead_id
    WHERE e.sequence_id = ? AND e.user_id = ?
    ORDER BY e.enrolled_at DESC
  `).all(seq.id, user.id);

  res.json(enrollments);
});

// ---------------------------------------------------------------------------
// Email Sequence Background Processor — finds due enrollments, queues emails
// ---------------------------------------------------------------------------
async function processEmailSequences() {
  try {
    const due = db.prepare(`
      SELECT
        e.*,
        s.steps_json,
        s.settings_json,
        s.status AS seq_status,
        s.name   AS seq_name
      FROM sequence_enrollments e
      JOIN email_sequences s ON s.id = e.sequence_id
      WHERE e.status = 'active'
        AND s.status = 'active'
        AND e.next_send_at <= datetime('now')
      LIMIT 50
    `).all() as any[];

    if (due.length === 0) return;

    const isHoliday = isIslamicHolidayPause();

    for (const enrollment of due) {
      try {
        // N1: Respect Ramadan/Eid pause — unless user has override enabled
        if (isHoliday) {
          const enrollUser = db.prepare(
            "SELECT ramadan_override FROM users WHERE id = ?"
          ).get(enrollment.user_id) as any;
          if (!enrollUser?.ramadan_override) {
            console.log(`[SequenceWorker] Skipping enrollment ${enrollment.id} — Ramadan/Eid pause`);
            continue;
          }
        }

        const steps: any[] = JSON.parse(enrollment.steps_json || '[]');
        const currentStepIdx: number = enrollment.current_step;

        // Guard: complete if already past last step
        if (currentStepIdx >= steps.length) {
          db.prepare(
            "UPDATE sequence_enrollments SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?"
          ).run(enrollment.id);
          continue;
        }

        const step = steps[currentStepIdx];

        // Fetch lead data for personalisation and checks
        const lead = db.prepare(
          "SELECT * FROM leads WHERE lead_id = ? AND user_id = ?"
        ).get(enrollment.lead_id, enrollment.user_id) as any;

        if (!lead) {
          // Lead deleted after enrollment — mark completed
          db.prepare(
            "UPDATE sequence_enrollments SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?"
          ).run(enrollment.id);
          continue;
        }

        if (lead.do_not_contact) {
          // DNC set after enrollment — pause
          db.prepare("UPDATE sequence_enrollments SET status = 'paused' WHERE id = ?").run(enrollment.id);
          continue;
        }

        if (lead.email) {
          // Auto-pause if any engagement (open/click) detected since enrollment —
          // indicates reply-like interaction that warrants a human follow-up
          const engagementCheck = db.prepare(`
            SELECT ee.id
            FROM email_events ee
            JOIN email_queue eq ON eq.id = ee.email_queue_id
            WHERE eq.lead_id = ?
              AND eq.user_id = ?
              AND ee.created_at >= ?
            LIMIT 1
          `).get(lead.lead_id, enrollment.user_id, enrollment.enrolled_at) as any;

          if (engagementCheck) {
            db.prepare("UPDATE sequence_enrollments SET status = 'paused' WHERE id = ?").run(enrollment.id);
            logActivity(db, lead.lead_id, enrollment.user_id, 'SEQUENCE_PAUSED', `Sequence "${enrollment.seq_name}" auto-paused — engagement (open/click) detected`);
            console.log(`[SequenceWorker] Enrollment ${enrollment.id} auto-paused — engagement for lead ${lead.lead_id}`);
            continue;
          }

          // Personalise with {{name}}, {{company}}, {{title}} merge tags
          const personalise = (text: string) =>
            (text || '')
              .replace(/\{\{name\}\}/gi, lead.name || '')
              .replace(/\{\{company\}\}/gi, lead.company || '')
              .replace(/\{\{title\}\}/gi, lead.title || '');

          const subject = personalise(step.subject);
          const body = personalise(step.body);

          // Queue email using the existing email_queue pattern
          db.prepare(
            "INSERT INTO email_queue (lead_id, user_id, to_email, subject, body) VALUES (?, ?, ?, ?, ?)"
          ).run(lead.lead_id, enrollment.user_id, lead.email, subject, body);

          logActivity(db, lead.lead_id, enrollment.user_id, 'SEQUENCE_EMAIL_QUEUED', `Sequence "${enrollment.seq_name}" step ${currentStepIdx + 1} queued: ${subject}`);
        } else {
          // No email yet — advance step without sending (lead may be enriched later)
          console.log(`[SequenceWorker] Lead ${lead.lead_id} has no email — advancing step without send`);
        }

        // Advance to next step
        const nextStepIdx = currentStepIdx + 1;

        if (nextStepIdx >= steps.length) {
          // All steps complete
          db.prepare(
            "UPDATE sequence_enrollments SET current_step = ?, status = 'completed', completed_at = CURRENT_TIMESTAMP, next_send_at = NULL WHERE id = ?"
          ).run(nextStepIdx, enrollment.id);
        } else {
          // Schedule next step using its delay_hours
          const nextStep = steps[nextStepIdx];
          const nextDelayHours: number =
            typeof nextStep?.delay_hours === 'number' ? nextStep.delay_hours : 24;
          const nextSendAt = new Date(Date.now() + nextDelayHours * 60 * 60 * 1000)
            .toISOString().replace('T', ' ').split('.')[0];

          db.prepare(
            "UPDATE sequence_enrollments SET current_step = ?, next_send_at = ? WHERE id = ?"
          ).run(nextStepIdx, nextSendAt, enrollment.id);
        }
      } catch (enrollErr: any) {
        console.error(`[SequenceWorker] Error on enrollment ${enrollment.id}:`, enrollErr.message);
      }
    }

    console.log(`[SequenceWorker] Processed ${due.length} due enrollment(s)`);
  } catch (err: any) {
    console.error('[SequenceWorker] Fatal error:', err.message);
  }
}

// LJ-011: the email sequence processor timer starts in startServer().

// --- Vite Integration ---
// --- Background Workers ---

// ===========================================================================
// Autopilot v1 — producer routes. Every route calls requireAuth itself,
// matching the rest of this file (there is no global /api auth middleware).
// ===========================================================================
const interviewStates = new Map<string, ReturnType<typeof createInterview>>();

// F7 — PDPL customer-is-controller gate.
app.post('/api/pdpl/basis', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  ensureConsentSchema(db);
  // Same tenant boundary as withdrawal: a basis row may not be created for a
  // contact the caller does not own.
  const basisContact = String((req.body ?? {}).contact_id ?? '');
  if (basisContact) {
    const owned = db
      .prepare('SELECT 1 FROM leads WHERE lead_id = ? AND user_id = ?')
      .get(basisContact, user.id);
    if (!owned) return res.status(404).json({ error: 'lead_not_found' });
  }
  // A refused basis is a 422, never a 200: the client must not treat a
  // refusal as success. The body carries the reason and the actionable message.
  const outcome = recordBasis(db, req.body);
  if (!outcome.ok) return res.status(422).json(outcome);
  res.json(outcome);
});
app.post('/api/pdpl/withdraw', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { contact_id, action } = req.body ?? {};
  const withdrawal = withdrawConsent(
    db,
    String(contact_id ?? ''),
    String(action ?? 'unspecified'),
    user.id,
  );
  // `withdrawal.ok === false` alone does not narrow the WithdrawResult
  // union under this tsconfig (no strict); the `in` check does, and keeps the
  // lane's existing fix intact through the merge.
  if ('reason' in withdrawal && withdrawal.reason === 'not_found') {
    return res.status(404).json({ error: 'lead_not_found' });
  }
  res.json(withdrawal);
});
app.get('/api/pdpl/check', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { contact_id, channel } = req.query;
  // Read-only: checkSendAllowed never stamps, so a UI pre-check cannot burn a
  // contact's single permitted `reach`.
  res.json(checkSendAllowed(db, String(contact_id ?? ''), String(channel ?? 'email')));
});
// L8.6 — read-only compliance view for the lead record: the recorded basis, the
// jurisdiction it resolves to, the retention due date and the gate's refusal.
// SELECT + pure gate evaluation only: no write path, no new table, no default
// jurisdiction (a lead with no basis reports no_basis, never SA).
app.get('/api/leads/:lead_id/compliance', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { lead_id } = req.params;
  const owned = db.prepare('SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?').get(lead_id, user.id);
  if (!owned) return res.status(404).json({ error: 'lead_not_found' });
  res.json(buildComplianceLead(db, lead_id));
});
app.get('/api/pdpl/send-sites', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json(sendSiteInventory(process.cwd()));
});

// F5 — Autopilot loop: scheduler, run history, decision inbox. Nothing executes in a tick.
app.post('/api/autopilot/tick', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const checked = validateGoal(req.body);
  if (!checked.ok) return res.status(400).json({ error: 'invalid_goal', reason: ('reason' in checked ? checked.reason : 'invalid_goal') });
  const goal = checked.goal;
  const result = tickScheduler(goal, new Date());
  const run = startRun(db, goal.id, String(user.id));
  const report = beginRunReport('autopilot-tick');
  const delegated: string[] = [];
  const skipped: string[] = [];
  for (const job of result.jobs) {
    if (job.due) {
      const row = recordDelegatedRun(db, goal.id, job.job);
      delegated.push(row.id);
      recordStage(report, { stage: job.job, ok: true, engine: 'delegated', ms: 0, cost_usd: 0 });
    } else {
      skipped.push(`${job.job}:${job.reason ?? 'not_due'}`);
      recordStage(report, { stage: job.job, ok: false, engine: 'scheduler', ms: 0, cost_usd: 0, reason: job.reason ?? 'not_due' });
    }
  }
  const runReport = finishRunReport(report);
  finishRun(db, run.id, {
    status: 'finished', produced: delegated.length, engines_used: 'scheduler',
    errors: skipped.join('; '), cost_usd: runReport.cost_usd, latency_ms: runReport.latency_ms,
  });
  res.json({ goal_id: result.goal_id, tick_bucket: result.tick_bucket, delegated, report: runReport, totals: summarise([runReport]) });
});
app.get('/api/autopilot/decisions', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const goalId = String(req.query.goal_id ?? '');
  res.json(pendingDecisions(db, goalId || undefined, String(user.id)));
});

// G1/G2/G3/G8 wiring — new read/write routes. Every route requires auth and
// scopes rows to the authenticated user (user.id = tenant).

// Type guards for the module decision helpers. `if (!result.ok)` does not narrow
// the discriminated union under this project's tsconfig, so the guards give the
// handler sites an explicit, verifiable narrowing instead.
function isRegisterPurposeError(
  result: RegisterPurposeResult,
): result is { ok: false; reason: RegisterPurposeReason } {
  return result.ok === false;
}

function isRecordOutcomeError(
  result: RecordOutcomeResult,
): result is { ok: false; reason: 'missing_lead_id' | 'missing_user_id' | 'invalid_outcome' | 'missing_recorded_at' | 'missing_recorded_by' } {
  return result.ok === false;
}

function isSetWeightsError(
  result: SetWeightsResult,
): result is { ok: false; reason: 'unknown_weight_factor' | 'weight_out_of_range' | 'weights_sum_must_be_positive' } {
  return result.ok === false;
}

function isRequestResultError(
  result: RequestResult,
): result is { ok: false; reason: 'unknown_request' | 'request_already_fulfilled' | 'request_refused' | 'request_already_refused' } {
  return result.ok === false;
}

function isAccessReportError(
  result: AccessReport,
): result is { ok: false; reason: 'unknown_lead' } {
  return result.ok === false;
}

function isCreateRequestError(
  result: CreateRequestResult,
): result is { ok: false; reason: 'missing_lead_id' | 'missing_user_id' | 'invalid_type' | 'unknown_lead' | 'empty_evidence_ref' } {
  return result.ok === false;
}

function toEnum<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
): T | undefined {
  if (value === undefined) return undefined;
  const hit = allowed.find((v) => v === value);
  if (hit === undefined) return undefined;
  return hit;
}

// ---- G2: purpose lookup / registration (purposeGate) ----
app.get('/api/privacy/purposes', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  ensureProcessingPurposesSchema(db);
  const jurisdiction = activeJurisdiction({ ...process.env }) ?? 'SA';
  const rows = db.prepare(
    `SELECT purpose, jurisdiction, lawful_basis, data_categories, retention_days,
            evidence_ref, active, created_at
     FROM processing_purposes
     WHERE jurisdiction = ? AND active = 1
     ORDER BY purpose ASC`,
  ).all(jurisdiction);
  res.json({ purposes: rows, scope: { jurisdiction } });
});

app.post('/api/privacy/purposes', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const result = registerPurpose(db, req.body ?? {});
  if (isRegisterPurposeError(result)) return res.status(400).json({ error: result.reason });
  res.status(201).json({ ok: true, id: result.id });
});

// ---- G3: outcome persistence (leadOutcomes) ----
app.post('/api/leads/:id/outcome', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const result = recordOutcome(db, {
    ...req.body ?? {},
    lead_id: req.params.id,
    user_id: user.id,
  });
  if (isRecordOutcomeError(result)) return res.status(400).json({ error: result.reason });
  res.json({ ok: true, id: result.id });
});

app.get('/api/leads/:id/outcomes', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const rows = listOutcomes(db, req.params.id, String(user.id));
  res.json({ outcomes: rows });
});

app.get('/api/outcomes/stats', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json(outcomeStats(db, String(user.id)));
});

// ---- G3: prioritization settings + explainable scoring (leadPrioritization) ----
app.get('/api/leads/prioritization/settings', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json(getWeights(db, String(user.id)));
});

app.post('/api/leads/prioritization/settings', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const result = setWeights(db, String(user.id), req.body ?? {});
  if (isSetWeightsError(result)) return res.status(400).json({ error: result.reason });
  res.json(result);
});

app.get('/api/leads/:id/priority', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const lead = db.prepare(
    'SELECT lead_id, company, sector FROM leads WHERE lead_id = ? AND user_id = ?',
  ).get(req.params.id, user.id) as any;
  if (!lead) return res.status(404).json({ error: 'lead_not_found' });
  const weights = getWeights(db, String(user.id)).weights;
  const signals: LeadSignals = {};
  const outcome = latestOutcome(db, req.params.id);
  if (outcome) signals.latestOutcome = outcome;
  if (String(req.query.explain) === '1') {
    const { score, factors } = scoreLead(lead, signals, weights);
    return res.json({ score, factors, source: 'computed' });
  }
  res.json(scoreLeadForLead(db, String(user.id), lead, signals, weights));
});

// ---- G8: privacy requests (privacyRequests) ----
app.post('/api/privacy/requests', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const raw = req.body ?? {};
  const type = toEnum(raw.type as string, PRIVACY_REQUEST_TYPES);
  if (type === undefined) return res.status(400).json({ error: 'invalid_type' });
  const leadId = String(raw.lead_id ?? '');
  // A DSAR can only be opened on a lead the caller owns; the tenant comes from
  // the session, never from the body.
  if (!ownedLead(db, leadId, user.id)) return res.status(404).json({ error: 'lead_not_found' });
  const result = createRequest(db, {
    lead_id: leadId,
    user_id: String(user.id),
    type,
  });
  if (isCreateRequestError(result)) return res.status(400).json({ error: result.reason });
  res.json({ ok: true, id: result.id });
});

app.get('/api/privacy/requests', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const filters: RequestListFilters = {
    user_id: String(user.id),
    lead_id: req.query.lead_id != null ? String(req.query.lead_id) : undefined,
    type: toEnum(req.query.type as string, PRIVACY_REQUEST_TYPES),
    status: toEnum(req.query.status as string, PRIVACY_REQUEST_STATUSES),
    limit: req.query.limit != null ? Number(req.query.limit) : undefined,
    offset: req.query.offset != null ? Number(req.query.offset) : undefined,
  };
  res.json(listRequests(db, filters));
});

app.post('/api/privacy/requests/:id/fulfil', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  // Migrate the shape first so a legacy table does not 500 before the check,
  // then refuse a request the caller does not own.
  ensurePrivacyRequestsSchema(db);
  if (!ownedPrivacyRequest(db, req.params.id, user.id)) {
    return res.status(404).json({ error: 'request_not_found' });
  }
  const result = fulfilRequest(db, req.params.id, String(user.id));
  if (isRequestResultError(result)) return res.status(400).json({ error: result.reason });
  res.json(result);
});

// G8 DSAR actions. A request is a data action, not a status toggle: the caller
// resolves their own request through the same ownership guard the fulfil route
// uses, then the correction writes the person fields or the deletion scrubs the
// row inside one transaction. A request the caller does not own is a 404, so the
// route cannot be used to read, mutate or close another tenant's request.
app.post('/api/privacy/requests/:id/correct', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  ensurePrivacyRequestsSchema(db);
  if (!ownedPrivacyRequest(db, req.params.id, user.id)) {
    return res.status(404).json({ error: 'request_not_found' });
  }
  const body = (req.body ?? {}) as { updates?: Record<string, unknown> };
  const updates =
    body.updates !== null && typeof body.updates === 'object'
      ? body.updates
      : (body as Record<string, unknown>);
  const result = db.transaction(() =>
    correctData(db, { requestId: String(req.params.id), updates }, String(user.id)),
  )();
  if (!result.ok) {
    const failure = result as Extract<typeof result, { ok: false }>;
    return res.status(400).json({ error: failure.reason });
  }
  res.json(result);
});

app.post('/api/privacy/requests/:id/delete', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  ensurePrivacyRequestsSchema(db);
  if (!ownedPrivacyRequest(db, req.params.id, user.id)) {
    return res.status(404).json({ error: 'request_not_found' });
  }
  const result = runAudited(
    db,
    {
      actorType: 'user',
      actorId: String(user.id),
      action: 'privacy.delete_data',
      targetType: 'privacy_request',
      targetId: String(req.params.id),
    },
    () => {
      // deleteData writes consent events, suppression rows and nulled person
      // fields. It runs inside this transaction (better-sqlite3 savepoint), so
      // the audit row commits with the data changes and an audit failure
      // rolls the deletion back. The tenant-scoped (db, id, userId) signature
      // and the stable refusal reason are HEAD's; the audit row carries that
      // same stable reason, never a payload.
      const outcome = deleteData(db, String(req.params.id), String(user.id));
      if (outcome.ok === false) {
        console.warn('[privacy.delete_data] refused:', (outcome as { reason?: string }).reason);
        return { ok: false as const, reason: outcome.reason };
      }
      return { ok: true as const, value: outcome };
    },
  );
  if (result.ok === false) {
    return res.status(400).json({ error: result.reason });
  }
  res.json(result.value);
});

app.post('/api/privacy/requests/:id/refuse', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  ensurePrivacyRequestsSchema(db);
  if (!ownedPrivacyRequest(db, req.params.id, user.id)) {
    return res.status(404).json({ error: 'request_not_found' });
  }
  const result = db.transaction(() => refuseRequest(db, String(req.params.id), String(user.id)))();
  if (!result.ok) {
    const failure = result as Extract<typeof result, { ok: false }>;
    return res.status(400).json({ error: failure.reason });
  }
  res.json(result);
});

app.get('/api/privacy/access/:leadId', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const lead = db.prepare(
    'SELECT lead_id FROM leads WHERE lead_id = ? AND user_id = ?',
  ).get(req.params.leadId, user.id) as any;
  if (!lead) return res.status(404).json({ error: 'lead_not_found' });
  const report = accessReport(db, req.params.leadId, String(user.id));
  if (isAccessReportError(report)) return res.status(404).json({ error: report.reason });
  res.json(report);
});

app.post('/api/autopilot/decisions/resolve', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const { id, choice } = req.body ?? {};
  res.json(resolveDecision(db, String(id ?? ''), String(choice ?? ''), String(user.id)));
});
app.get('/api/autopilot/runs', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const goalId = String(req.query.goal_id ?? '');
  const limit = Number(req.query.limit ?? 50);
  res.json(listRuns(db, goalId, Number.isFinite(limit) ? limit : 50, String(user.id)));
});
app.get('/api/autopilot/runs/:id', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const run = getRun(db, String(req.params.id ?? ''), String(user.id));
  if (!run) return res.status(404).json({ error: 'run_not_found' });
  res.json(run);
});

// F3/F4 — safe brain-slot status (provider/model/base_url only, no key material).
app.get('/api/autopilot/brain-slot', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json(describeBrainSlot());
});

// F2 — five-question company interview, one question per call.
app.post('/api/company/interview/start', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const mode = String(req.body?.mode ?? 'answers');
  if (mode !== 'answers' && mode !== 'website' && mode !== 'cr') {
    return res.status(400).json({ error: 'invalid_mode' });
  }
  const state = createInterview({ mode, website: req.body?.website ?? null, cr: req.body?.cr ?? null, company: req.body?.company ?? null });
  interviewStates.set(String(user.id), state);
  res.json({ state, next: nextQuestion(state) });
});
app.post('/api/company/interview/answer', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const state = interviewStates.get(String(user.id));
  if (!state) return res.status(404).json({ error: 'interview_not_started' });
  const { field, value, source } = req.body ?? {};
  answer(state, field, String(value ?? ''), source ?? 'stated');
  res.json({ state, next: nextQuestion(state) });
});
app.post('/api/company/interview/card', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const state = interviewStates.get(String(user.id));
  if (!state) return res.status(404).json({ error: 'interview_not_started' });
  const card = buildCard(state.answers, state.sources);
  if (!validateCard(card)) return res.status(422).json({ error: 'card_has_unsourced_field' });
  res.json({ card });
});


// LJ-011: registry of every long-lived background timer this module starts.
// startServer() is the single boot point for all of them and stopServer()
// clears them, so importing this file starts nothing and can be torn down.
const backgroundTimers: ReturnType<typeof setInterval>[] = [];
let perpetualCrawlDelay: ReturnType<typeof setTimeout> | null = null;
let verificationTimer: ReturnType<typeof setTimeout> | null = null;

function startBackgroundTimer(fn: () => void, ms: number): ReturnType<typeof setInterval> {
  const timer = setInterval(fn, ms);
  timer.unref();
  backgroundTimers.push(timer);
  return timer;
}

// Stop every background timer started by startServer(). Safe to call more than
// once; the registry empties as it clears.
function stopServer(): void {
  while (backgroundTimers.length > 0) {
    const timer = backgroundTimers.pop();
    if (timer) clearInterval(timer);
  }
  if (perpetualCrawlDelay) { clearTimeout(perpetualCrawlDelay); perpetualCrawlDelay = null; }
  if (verificationTimer) { clearTimeout(verificationTimer); verificationTimer = null; }
}

async function startServer() {
  const isDev = process.env.NODE_ENV !== 'production';
  console.log(`Starting server in ${isDev ? 'development' : 'production'} mode.`);
  console.log(`[PATH] Project root: ${PROJECT_ROOT}`);

  if (isDev) {
    const vite = await createViteServer({
      root: PROJECT_ROOT,
      // HMR off in test mode: tests never need hot reload, and a pinned HMR
      // port (24700) collides whenever more than one server under test runs
      // in the same suite ("WebSocket server error: Port 24700 is already in
      // use"). Real dev keeps the pinned port.
      server: { middlewareMode: true, hmr: process.env.NODE_ENV === 'test' ? false : { port: 24700 } },
      appType: "custom",
    });
    app.use(vite.middlewares);

    // Explicit SPA fallback for dev - serve index.html for page routes
    // This MUST be a GET handler, not app.use, to avoid interfering with Vite's middleware
    app.get("*", async (req, res, next) => {
      // Skip API routes
      if (req.url.startsWith("/api")) return next();

      // Skip Vite internal paths - these should be handled by Vite middleware
      if (req.url.startsWith("/@") ||
          req.url.startsWith("/node_modules/") ||
          req.url.startsWith("/src/")) {
        return next();
      }

      // Skip static file requests (have file extensions but aren't .html)
      // Vite should handle these
      if (/\.[^/]+$/.test(req.url) && !req.url.endsWith('.html')) {
        return next();
      }

      // Only serve HTML for page navigation requests
      // Check Accept header - browsers sending */* or text/html should get HTML
      const accept = req.headers.accept || "";

      // If the request explicitly wants something other than HTML, skip
      if (accept &&
          !accept.includes("text/html") &&
          !accept.includes("*/*") &&
          !accept.includes("application/xhtml+xml")) {
        // Might be an API or asset request - let it 404 naturally
        return next();
      }

      try {
        const fs = await import("fs");
        const indexPath = path.resolve(PROJECT_ROOT, "index.html");
        console.log(`[VITE] Serving HTML for: ${req.url} (Accept: ${accept || 'none'})`);
        const template = fs.readFileSync(indexPath, "utf-8");
        const html = await vite.transformIndexHtml(req.url, template);
        res.status(200).set({ "Content-Type": "text/html" }).end(html);
      } catch (e: unknown) {
        console.error(`[VITE] Error serving HTML:`, e);
        vite.ssrFixStacktrace(e as Error);
        next(e);
      }
    });
  } else {
    // Serve static files from dist (includes copied public/ assets)
    app.use(express.static(path.join(PROJECT_ROOT, "dist")));
    // Serve public folder explicitly for PWA assets (manifest, icons, sw.js)
    app.use(express.static(path.join(PROJECT_ROOT, "public")));
    app.get("*", (req, res) => {
      // L10.6: the SPA catch-all must never swallow /api/* — an unmatched API
      // path gets the JSON 404 shape, not index.html with a 200. (Today the
      // /api 404 registered at module level wins by ordering; this guard is
      // the belt to that braces, so a future route-order change cannot make
      // an API probe silently return the SPA.)
      if (req.path === "/api" || req.path.startsWith("/api/")) {
        res.status(404).json({ error: "Not Found", code: "not_found" });
        return;
      }
      const accept = req.headers.accept || "";
      console.log(`[SPA] Serving index.html for: ${req.url} (Accept: ${accept || 'none'})`);
      res.sendFile(path.join(PROJECT_ROOT, "dist", "index.html"));
    });
  }

  // Harvest jobs are reaped at boot and on a timer so a killed process or a
  // hung pipeline cannot leave a job stuck in 'running' forever.
  try {
    const reaped = reapStaleHarvestJobs(db);
    if (reaped > 0) console.log(`[Harvest] Reaped ${reaped} stale job(s) older than 30 minutes.`);
  } catch (err: any) {
    console.error('[Harvest] Boot reap failed:', err?.message);
  }
  startBackgroundTimer(() => {
    try { reapStaleHarvestJobs(db); } catch (err: any) { console.error('[Harvest] Reaper failed:', err?.message); }
  }, 10 * 60 * 1000);

  // ── Background workers (LJ-011) ────────────────────────────────────────────
  // Every worker/housekeeping timer starts here instead of at module import:
  // importing this file starts nothing, and stopServer() clears everything.
  startBackgroundTimer(runSessionCleanup, 60 * 60 * 1000); // session cleanup, hourly

  // Dedupe rows are immutable records of processed provider events; expire them
  // after the retention window so the table cannot grow without bound.
  startBackgroundTimer(() => {
    try {
      const pruned = pruneWebhookEvents(db);
      if (pruned > 0) console.log(`[WebhookDedupe] Pruned ${pruned} expired dedupe rows.`);
    } catch (err: any) {
      console.error('[WebhookDedupe] Prune failed:', err?.message);
    }
  }, 24 * 60 * 60 * 1000); // dedupe retention sweep, daily

  startBackgroundTimer(pruneSessionCache, 5 * 60 * 1000); // in-memory session cache prune

  startBackgroundTimer(pruneCsvUploadStore, 5 * 60 * 1000); // CSV upload store expiry

  // Email queue processor (cadence knob: EMAIL_WORKER_INTERVAL_MS)
  {
    const emailWorkerIntervalMs = Number(process.env.EMAIL_WORKER_INTERVAL_MS);
    startBackgroundTimer(
      processEmailQueue,
      Number.isFinite(emailWorkerIntervalMs) && emailWorkerIntervalMs > 0 ? emailWorkerIntervalMs : 60000,
    );
    // Initial call on server startup
    processEmailQueue();
    console.log('[EmailWorker] Email queue processor started');
  }

  // Inbox reply poller (F5 reply read, F6 company-wide stop). Starts only when a
  // mailbox credential exists; otherwise it reports imap_unconfigured once and
  // stays quiet. It never blocks the email worker.
  try {
    ensurePollerTables(db);
    const replyPoller = createInboxPoller({
      db,
      account: { address: process.env.MAIL_REPLY_TO || process.env.SMTP_FROM || process.env.SMTP_USER || 'outreach@leadjin.ai' },
      imapFactory: imapReplySourceFactory,
    });
    const initialPoll = replyPoller.pollOnce();
    initialPoll
      .then((result) => console.log('[InboxPoller] first poll', JSON.stringify(result)))
      .catch((error: any) => console.error('[InboxPoller] first poll failed:', error?.message));
    startBackgroundTimer(() => {
      replyPoller
        .pollOnce()
        .then((result) => {
          if (result.recorded > 0 || result.sequencesStopped > 0) {
            console.log('[InboxPoller] poll', JSON.stringify(result));
          }
        })
        .catch((error: any) => console.error('[InboxPoller] poll failed:', error?.message));
    }, 5 * 60 * 1000);
    console.log('[InboxPoller] reply poller scheduled every 5 minutes');
  } catch (error: any) {
    console.error('[InboxPoller] not started:', error?.message);
  }

  // Intent signals background monitor, 6h cadence
  startBackgroundTimer(runIntentSignalsScan, 6 * 60 * 60 * 1000);

  // WhatsApp sequence processor: every 60s, with an initial run at startup
  startBackgroundTimer(processWaSequences, 60 * 1000);
  processWaSequences();

  // Email sequence processor: every 60s, with an initial run at startup
  startBackgroundTimer(processEmailSequences, 60000);
  processEmailSequences();
  console.log('[SequenceWorker] Email sequence processor started');

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`LEADJIN Engine running at http://localhost:${PORT}`);

    // ── First-Boot Seed: Vision 2030 case study data ─────────────────────
    // If no leads exist, seed the default case study data so the system has
    // leads to work with. In production this is gated behind founder auth; in
    // development it runs automatically so the app is never empty.
    try {
      const leadCount = db.prepare(
        "SELECT COUNT(*) as cnt FROM leads"
      ).get().cnt;

      if (leadCount === 0) {
        if (process.env.NODE_ENV !== 'production') {
          // Development: auto-seed without auth
          const FOUNDER_EMAIL = process.env.FOUNDER_EMAIL || 'founder@leadjin.test';
          const isFounderFound = false; // always allow in dev

          const devUser = db.prepare(
            "SELECT id FROM users WHERE email = 'dev-user@leadjin.test' ORDER BY id LIMIT 1"
          ).get() as { id: number } | undefined;
          if (isFounderFound && devUser) {
            // Use the existing seed logic
            const existingLeads = db.prepare(
              "SELECT COUNT(*) as cnt FROM leads WHERE user_id = ?"
            ).get(devUser.id) as { cnt: number };

            if (existingLeads.cnt > 0) {
              console.log('[First-Boot] Leads already exist, skipping re-seed.');
            } else {
              const saudiLeads = [
                { id: 'l1', name: 'Ahmed Al-Sudairy', company: 'NEOM Tech Solutions', title: 'Director of Innovation', email: 'ahmed@neom.sa', industry: 'Technology', score: 94, status: 'CLOSED', v2030: 95, vProg: 'PIF Program' },
                { id: 'l2', name: 'Sara Bin Ladin', company: 'Red Sea Global', title: 'VP Strategy', email: 'sara@redseaglobal.com', industry: 'Tourism', score: 88, status: 'PROPOSAL', v2030: 92, vProg: 'Quality of Life' },
                { id: 'l3', name: 'Khalid Al-Faisal', company: 'Aramco Digital', title: 'Head of AI', email: 'khalid@aramco.sa', industry: 'Energy', score: 91, status: 'MEETING', v2030: 85, vProg: 'NIDLP' },
                { id: 'l4', name: 'Noura Al-Saud', company: 'PIF (Public Investment Fund)', title: 'Investment Manager', email: 'noura@pif.gov.sa', industry: 'Finance', score: 96, status: 'REPLIED', v2030: 98, vProg: 'PIF Program' },
                { id: 'l5', name: 'Fahad Al-Rashid', company: 'King Abdullah Financial District', title: 'CEO', email: 'fahad@kafd.sa', industry: 'Real Estate', score: 85, status: 'CONTACTED', v2030: 80, vProg: 'Housing Program' },
                { id: 'l6', name: 'Mona Al-Zahrani', company: 'STC Solutions', title: 'CTO', email: 'mona@stc.com.sa', industry: 'Telecom', score: 82, status: 'NEW', v2030: 75, vProg: 'Digital Transformation' },
                { id: 'l7', name: 'Omar Al-Ghamdi', company: 'SABIC', title: 'Supply Chain Director', email: 'omar@sabic.com', industry: 'Manufacturing', score: 79, status: 'NEW', v2030: 70, vProg: 'NIDLP' },
                { id: 'l8', name: 'Laila Al-Otaibi', company: 'Ministry of Investment', title: 'Advisor', email: 'laila@misa.gov.sa', industry: 'Government', score: 92, status: 'CONTACTED', v2030: 90, vProg: 'Privatization' },
                { id: 'l9', name: 'Yousef Al-Harbi', company: 'Riyadh Air', title: 'Digital Transformation Lead', email: 'yousef@riyadhair.sa', industry: 'Aviation', score: 87, status: 'NEW', v2030: 88, vProg: 'NIDLP' },
                { id: 'l10', name: 'Reem Al-Dossary', company: 'Lucid Motors Middle East', title: 'Regional Manager', email: 'reem@lucidmotors.com', industry: 'Automotive', score: 84, status: 'NEW', v2030: 82, vProg: 'Sustainability' }
              ];

              const insertLead = db.prepare("INSERT INTO leads (lead_id, name, company, title, email, industry, lead_score, status, vision_2030_score, vision_2030_program, user_id, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");

              saudiLeads.forEach((l: any) => {
                insertLead.run(l.id, l.name, l.company, l.title, l.email, l.industry, l.score, l.status, l.v2030, l.vProg, devUser.id, tenantIdForUser(db, devUser.id));
              });

              console.log('[First-Boot] Auto-seeded 10 Vision 2030 case study leads.');
            }
          }
        } else {
          // Production: note that seeding is available via /api/test/seed (founder-only)
          console.log('[First-Boot] No leads found; run POST /api/test/seed (founder) to seed case study data.');
        }
      }
    } catch (e: unknown) {
      console.error('[First-Boot] Seed check failed:', (e as Error).message);
    }

    // ── PERPETUAL CRAWL — gated by ENABLE_PERPETUAL_CRAWL=true ──
    const crawlEnabled = process.env.ENABLE_PERPETUAL_CRAWL === 'true';

    if (!crawlEnabled) {
      console.log('[PreCrawler] disabled (set ENABLE_PERPETUAL_CRAWL=true to enable)');
    } else {
      const totalCities = CRAWL_PHASES.reduce((s, p) => s + p.cities.length, 0);
      console.log(`[PreCrawler] PERPETUAL CRAWL starting in 10s — ${CRAWL_PHASES.length} phases, ${totalCities} cities, ${INDUSTRIES.length} industries`);

      perpetualCrawlDelay = setTimeout(() => {
        startPerpetualCrawl(db, '', 3000).catch(err => {
          console.error('[PreCrawler] Perpetual crawl crashed:', err.message ?? '');
        });
      }, 10000);
      perpetualCrawlDelay.unref();

      // ── JIN AI EMPLOYEE INITIALIZATION ──
      console.log('[Jin] AI Employee initialized and ready');
    }

    // ── CONTINUOUS VERIFICATION — cadence controlled by VERIFICATION_INTERVAL_MS (default 6h) ──
    const verificationIntervalMs = parseInt(process.env.VERIFICATION_INTERVAL_MS || '', 10) || (6 * 60 * 60 * 1000); // Default: 6 hours

    const scheduleVerification = () => {
      verificationTimer = setTimeout(async () => {
        try {
          console.log('[Verify] === VERIFICATION CYCLE STARTED ===');
          await runDailyVerification(db, 50); // 50 per cycle keeps it fast
          console.log('[Verify] === VERIFICATION CYCLE COMPLETE ===');
        } catch (err: any) {
          console.error('[Verify] Verification failed:', err.message);
        }
        scheduleVerification();
      }, verificationIntervalMs);
      verificationTimer.unref();
    };

    // Run first verification after one interval (not immediately)
    scheduleVerification();
  });
  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n[ERROR] Port ${PORT} is already in use.`);
      console.error(`Run this to free it: npx kill-port ${PORT}`);
      console.error(`Or set PORT env var: PORT=3001 npx tsx server.ts\n`);
      process.exit(1);
    }
    throw err;
  });
}

// --- 20-feature routes (2026-12-03) -----------------------------------------
// Public inbound is deliberately unauthenticated (a prospect has no account);
// every other route uses the existing requireAuth helper.

app.get('/api/send/guard/status', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const sentToday = db
    .prepare("SELECT COUNT(*) AS c FROM email_queue WHERE user_id = ? AND status = 'SENT' AND date(sent_at) = date('now')")
    .get(user.id) as { c: number };
  res.json({ office_hours: officeHoursState(), sent_today: Number(sentToday?.c ?? 0), queued: null });
});

app.get('/api/drafts/pending', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  ensureApprovalTable(db);
  res.json({ drafts: listPendingApprovals(db, Number(user.id)) });
});

app.post('/api/drafts/:id/approve', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  try {
    const draftId = Number(req.params.id);
    const owned = db
      .prepare('SELECT id FROM draft_approvals WHERE id = ? AND user_id = ?')
      .get(draftId, Number(user.id));
    if (!owned) return res.status(404).json({ error: 'draft_not_found' });
    const row = approveDraft(db, draftId, Number(user.id), String(user.email || user.id));
    res.json({ status: 'approved', draft: row });
  } catch (error: any) {
    res.status(409).json({ error: error.message });
  }
});

app.post('/api/drafts/:id/reject', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  try {
    const draftId = Number(req.params.id);
    const owned = db
      .prepare('SELECT id FROM draft_approvals WHERE id = ? AND user_id = ?')
      .get(draftId, Number(user.id));
    if (!owned) return res.status(404).json({ error: 'draft_not_found' });
    const row = rejectDraft(db, draftId, Number(user.id), String(req.body?.reason || 'rejected by reviewer'));
    res.json({ status: 'rejected', draft: row });
  } catch (error: any) {
    res.status(409).json({ error: error.message });
  }
});

app.get('/api/public/form/:slug', (req, res) => {
  const form = getPublicForm(db, String(req.params.slug));
  if (!form) return res.status(404).json({ error: 'form_not_found' });
  res.json({ form });
});

app.post('/api/public/form/:slug', (req, res) => {
  const values = (req.body?.values ?? req.body ?? {}) as Record<string, unknown>;
  const basis = String(req.body?.consent_basis ?? req.body?.consentBasis ?? '');
  const result = submitForm(db, String(req.params.slug), values, basis);
  if (!result.ok) return res.status(400).json({ error: result.reason });
  res.json(result);
});

app.get('/api/public/book/:token', (req, res) => {
  const booking = getBooking(db, String(req.params.token));
  if (!booking) return res.status(404).json({ error: 'unknown_token' });
  res.json({ booking });
});

app.post('/api/public/book/:token', (req, res) => {
  const result = consumeBookingToken(db, String(req.params.token));
  if (!result.ok) return res.status(400).json({ error: result.reason });
  res.json(result);
});

app.get('/api/cohorts', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json({ cohorts: listCohorts(db, Number(user.id)) });
});

app.post('/api/cohorts', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const filters = (req.body?.filters ?? {}) as Record<string, unknown>;
  if (req.body?.name) {
    const saved = saveCohort(db, String(req.body.name), filters as any, Number(user.id));
    return res.json({ saved, preview: buildCohort(db, filters as any, Number(user.id)) });
  }
  res.json({ preview: buildCohort(db, filters as any, Number(user.id)) });
});

app.get('/api/signals/hiring', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const rows = db
    .prepare(
      "SELECT id, company, title, url, confidence, detected_at FROM intent_signals WHERE signal_type = 'hiring' AND user_id = ? ORDER BY detected_at DESC LIMIT 100",
    )
    .all(user.id);
  res.json({ signals: rows });
});

app.post('/api/signals/hiring/scan', async (req, res) => {
  // This trigger hits a third-party board and persists a signal, so only an
  // admin (secret header + is_admin session) may start one. A non-admin gets
  // 403 before any fetch or write; the signal is stored under the admin.
  if (!requireAdmin(req, res)) return;
  const admin = getUserFromTokenCached(req) as any;
  if (!admin) {
    res.status(403).json({ error: 'admin access requires authenticated admin user' });
    return;
  }
  const kind = String(req.body?.kind || '');
  const handle = String(req.body?.handle || '');
  if (!['greenhouse', 'lever', 'ashby', 'workable'].includes(kind) || !handle) {
    return res.status(400).json({ error: 'kind and handle are required' });
  }
  const scan = await scanBoard(kind as any, handle, fetch);
  if (!scan.signal) return res.json({ signal: null, reason: scan.reason ?? 'no_matching_role' });
  const stored = persistHiringSignals(db, [scan.signal], null, Number(admin.id));
  res.json({ signal: scan.signal, stored });
});

app.get('/api/signals/hiring/portals', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const query = String(req.query.q || 'sales');
  const region = req.query.region ? String(req.query.region) : '';
  const list = (region ? portalsForRegion(region as any) : REGIONAL_PORTALS).map((portal) => ({
    key: portal.key,
    name: portal.name,
    region: portal.region,
    kind: portal.kind,
    note: portal.note,
    search_url: portal.searchUrl(query),
  }));
  res.json({ query, region: region || 'all', portals: list, count: list.length });
});

app.get('/api/discovery/presets', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json({ presets: DISCOVERY_PRESETS });
});

app.post('/api/discovery/quote', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const sources = Array.isArray(req.body?.sources) ? req.body.sources.map(String) : [];
  if (!sources.length) return res.status(400).json({ error: 'sources is required' });
  res.json({ quote: quoteDiscoveryRun(sources), status: sources.map((s: string) => ({ source: s, status: discoverySourceStatus(s) })) });
});

// --- Wave 3 routes (2026-12-03): verification, mentions, CRM, social, voice, workspaces ---

app.get('/api/verification/providers', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json({ providers: allProviderStatus(process.env) });
});

app.post('/api/verification/check', async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const email = String(req.body?.email || '').trim();
  const provider = String(req.body?.provider || 'reoon') as any;
  if (!email) return res.status(400).json({ error: 'email is required' });
  if (!['reoon', 'zerobounce', 'hunter'].includes(provider)) return res.status(400).json({ error: 'unknown provider' });
  const result = await verifyEmailWithProvider(email, provider);
  recordVerification(db, email, result);
  res.json({ email, result });
});

app.get('/api/mentions', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json({ mentions: listMentions(db, Number(user.id), Number(req.query.limit || 50)) });
});

app.post('/api/mentions/scan', async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const brand = String(req.body?.brand || '').trim();
  if (!brand) return res.status(400).json({ error: 'brand is required' });
  const scan = await scanMentions(db, { brand, locale: req.body?.locale, userId: Number(user.id) });
  res.json(scan);
});

app.get('/api/crm/status', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json({ adapters: crmStatus(db, Number(user.id)) });
});

app.post('/api/crm/push', async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const leadId = String(req.body?.lead_id || '').trim();
  if (!leadId) return res.status(400).json({ error: 'lead_id is required' });
  // A push may only move the caller's own lead. Another user's id is a 404, not
  // a 403, so the endpoint does not leak whether the lead exists.
  if (!ownedLead(db, leadId, user.id)) {
    return res.status(404).json({ error: 'lead_not_found' });
  }
  const result = await pushDeal(db, { leadId, stage: req.body?.stage, adapter: req.body?.adapter, validStages: VALID_LEAD_STATUSES });
  res.status(result.status === 'unconfigured' ? 503 : 200).json(result);
});

app.get('/api/crm/history', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const leadId = req.query.lead_id ? String(req.query.lead_id) : undefined;
  // A lead id the caller does not own is a 404, not an empty cross-tenant view.
  if (leadId && !ownedLead(db, leadId, user.id)) {
    return res.status(404).json({ error: 'lead_not_found' });
  }
  res.json({ history: crmHistory(db, leadId, Number(user.id)) });
});

app.get('/api/social/posts', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json({
    publisher: publisherStatus(db, Number(user.id)),
    posts: listPosts(db, Number(user.id), req.query.status as any),
  });
});

app.post('/api/social/posts', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const result = createPost(db, {
    userId: Number(user.id),
    platform: String(req.body?.platform || '') as any,
    body: String(req.body?.body || ''),
    mediaUrl: req.body?.media_url ?? null,
    scheduledAt: req.body?.scheduled_at ?? null,
    queue: Boolean(req.body?.queue),
  });
  if (!result.ok) return res.status(400).json({ error: result.reason });
  res.json({ post: result.post });
});

app.post('/api/social/posts/:id/publish', async (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  const result = await publishPost(db, Number(req.params.id), { userId: Number(user.id) });
  if (result.reason === 'post_not_found') return res.status(404).json(result);
  if (result.status === 'unconfigured') return res.status(503).json(result);
  if (result.status === 'failed') {
    // The publisher answered (or threw): nothing was published. Report it as a
    // service failure instead of a 200 with ok:false, so a failed publish can
    // never be read as a successful no-op by the caller or by an automation.
    return res.status(503).json({ ...result, error: 'publisher_unavailable' });
  }
  res.status(200).json(result);
});

// A caller has no account, so the voice turn endpoint is public: it answers in
// text, and the phone or browser widget speaks it. No TTS vendor is involved.
app.post('/api/voice/inbound', (req, res) => {
  const transcript = String(req.body?.transcript || '');
  const locale = req.body?.locale === 'en' ? 'en' : 'ar';
  const result = voiceTurn({ transcript, locale });
  res.json({ call_id: req.body?.call_id ?? null, ...result });
});

app.get('/api/voice/calls', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json({ calls: listCalls(db, Number(user.id), Number(req.query.limit || 50)) });
});

app.get('/api/workspaces', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json({ workspaces: workspaceSummary(db, Number(user.id)) });
});

app.post('/api/workspaces', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  try {
    const workspace = createWorkspace(db, {
      slug: String(req.body?.slug || ''),
      name: String(req.body?.name || req.body?.slug || ''),
      userId: Number(user.id),
    });
    res.json({ workspace });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/workspaces/:slug/leads', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  try {
    const workspace = resolveWorkspace(db, Number(user.id), String(req.params.slug));
    res.json({ workspace: { id: workspace.id, slug: workspace.slug, name: workspace.name }, leads: listWorkspaceLeads(db, workspace.id) });
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

// --- Jin Telegram channel (settings > integrations) ---

app.get('/api/jin/telegram', (req, res) => {
  const user = requireAuth(req, res) as any;
  if (!user) return;
  res.json({ status: telegramStatus(db), steps: TELEGRAM_SETUP_STEPS });
});

app.post('/api/jin/telegram', (req, res) => {
  // This route writes ONE global bot configuration, not the caller's, so only
  // an admin (secret header + is_admin session) may change it. Any other
  // authenticated user gets 403 and the global state is untouched.
  if (!requireAdmin(req, res)) return;
  const result = saveTelegramConfig(db, {
    token: req.body?.token,
    allowedUsers: req.body?.allowed_users ?? req.body?.allowedUsers,
    homeChannel: req.body?.home_channel ?? req.body?.homeChannel ?? null,
  });
  if (!result.ok) return res.status(400).json({ error: result.reason });
  res.json({ status: telegramStatus(db) });
});

app.post('/api/jin/telegram/test', async (req, res) => {
  // S14: the test drives the GLOBAL bot configuration (and can reach the
  // admin's channel), so only an admin may run it. Any other authenticated
  // user gets 403; the global state is untouched.
  if (!requireAdmin(req, res)) return;
  const result = await testTelegram(db);
  if (result.reason === 'not_configured') return res.status(400).json({ error: 'not_configured' });
  res.json({ result, status: telegramStatus(db) });
});

app.post('/api/jin/telegram/send', async (req, res) => {
  // LJ-038: this sends as the operator's bot to any chat id, so only an admin
  // (secret header + is_admin session) may use it. Any other authenticated
  // user gets 403 with code ADMIN_REQUIRED; anonymous gets 401. Nothing is sent.
  if (!requireAdmin(req, res)) return;
  const chatId = req.body?.chat_id ?? telegramStatus(db).home_channel;
  if (!chatId) return res.status(400).json({ error: 'chat_id is required' });
  const result = await sendTelegramMessage(db, chatId, String(req.body?.text || ''));
  res.status(result.ok ? 200 : 400).json(result);
});

// ── L2.1: JSON 404 for unmatched /api/* (LJ-045 part) ──
// Registered after every route so unknown /api/* paths get a JSON 404
// instead of falling through to the SPA HTML catch-all.
app.use("/api", (req: express.Request, res: express.Response) => {
  res.status(404).json({ error: "Not Found", code: "not_found" });
});

// ── L2.1: global error middleware (one error middleware) ──
// Express 4 does not catch async handler rejections, but every handler that
// throws synchronously, or forwards an error via next(err), funnels here.
// Every API failure is answered with the stable { error, code } JSON shape;
// raw error text is never returned to clients.
const API_ERROR_CATALOG: Record<string, { status: number; error: string }> = {
  not_found: { status: 404, error: "Not Found" },
  bad_request: { status: 400, error: "Bad Request" },
  unauthorized: { status: 401, error: "Unauthorized" },
  forbidden: { status: 403, error: "Forbidden" },
  payload_too_large: { status: 413, error: "Payload Too Large" },
  unsupported_media_type: { status: 415, error: "Unsupported Media Type" },
  provider_error: { status: 502, error: "Provider Error" },
  model_not_configured: { status: 503, error: "Model Not Configured" },
  internal_error: { status: 500, error: "Internal Server Error" },
};

/** Typed provider/model configuration failure: a rejected provider leg
 *  must surface as a coded error, never as success content. */
class ProviderError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
  }
}

function apiErrorMeta(code: string): { status: number; error: string } {
  return API_ERROR_CATALOG[code] ?? API_ERROR_CATALOG.internal_error;
}

function classifyApiError(err: unknown): { status: number; code: string; error: string } {
  if (err instanceof UsageError) {
    return { status: 402, code: err.code, error: err.message };
  }
  if (err instanceof ProviderError) {
    return { ...apiErrorMeta(err.code), code: err.code };
  }
  const candidate = err as { code?: unknown; name?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; type?: unknown } | null;
  if (candidate && typeof candidate === "object") {
    // body-parser tags its http-errors with a `type`; map the entity faults
    // to truthful codes so e.g. a 413 is not answered as a generic bad_request.
    const parserType = typeof candidate.type === "string" ? candidate.type : "";
    if (parserType === "entity.too.large") {
      return { ...apiErrorMeta("payload_too_large"), code: "payload_too_large" };
    }
    if (parserType === "charset.unsupported" || parserType === "encoding.unsupported") {
      return { ...apiErrorMeta("unsupported_media_type"), code: "unsupported_media_type" };
    }
    if (typeof candidate.code === "string" && API_ERROR_CATALOG[candidate.code]) {
      return { ...apiErrorMeta(candidate.code), code: candidate.code };
    }
    if (candidate.name === "ProviderError") {
      return { ...apiErrorMeta("provider_error"), code: "provider_error" };
    }
    // http-errors (body-parser etc.) attach a numeric status/statusCode;
    // honour it so e.g. a malformed JSON body is a 400, not a 500.
    const numeric = typeof candidate.status === "number"
      ? candidate.status
      : typeof candidate.statusCode === "number"
        ? candidate.statusCode
        : null;
    if (numeric !== null && numeric >= 400 && numeric <= 599) {
      for (const [code, meta] of Object.entries(API_ERROR_CATALOG)) {
        if (meta.status === numeric) {
          return { ...meta, code };
        }
      }
      return {
        status: numeric,
        error: numeric >= 500 ? "Internal Server Error" : "Bad Request",
        code: numeric >= 500 ? "internal_error" : "bad_request",
      };
    }
    const message = String(candidate.message ?? err ?? "").toLowerCase();
    if (message.includes("model_not_configured") || message.includes("model not configured")) {
      return { ...apiErrorMeta("model_not_configured"), code: "model_not_configured" };
    }
    if (/(fetch failed|econnrefused|enotfound|etimedout|connection refused|provider (unavailable|not available)|gateway)/.test(message)) {
      return { ...apiErrorMeta("provider_error"), code: "provider_error" };
    }
  }
  return { ...apiErrorMeta("internal_error"), code: "internal_error" };
}

app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent || res.writableEnded) return next(err);
  const { status, code, error } = classifyApiError(err);
  // LJ-14.2: the single structured-log + metrics boundary (error path only).
  // Logs/records status + classified code + route pattern only — never the
  // raw error, headers, cookies, tokens or bodies. Request counting happens
  // on response finish (see stamp middleware) so error_rate stays truthful.
  metrics.recordError(code);
  logHttpError({
    route: `${req.method} ${typeof req.path === 'string' ? req.path : 'unmatched'}`,
    status,
    code,
    correlationId: correlationIdFromHeaders(req.headers),
    durationMs: durationSince((req as any)[REQUEST_STARTED_AT]),
  });
  res.status(status).json({ error, code });
});

// LJ-14.1: stamp the schema version after every table and migration above has
// run, so the readiness probe never observes a schema this build did not
// apply. A newer version is left alone: this build must not downgrade a
// database it does not understand. A failure here must not take the process
// down — the readiness probe reports it as a 503 with a named reason instead.
let appliedSchemaVersion = 0;
try {
  appliedSchemaVersion = db.pragma("user_version", { simple: true }) as number;
  if (appliedSchemaVersion < EXPECTED_SCHEMA_VERSION) {
    db.pragma(`user_version = ${EXPECTED_SCHEMA_VERSION}`);
    console.log(`[Schema] user_version set to ${EXPECTED_SCHEMA_VERSION} (was ${appliedSchemaVersion}).`);
  }
} catch (error) {
  console.error('[Schema] could not read/write user_version; readiness will report the schema as not ready:', (error as Error).message);
}

// Export the app for the integration test harness, which listens on its own
// port or (since LJ-010) calls the exported startServer() in-process. Production
// starts as `tsx server.ts` via the entry-module guard below.
export { app, startServer, stopServer };

// LJ-010: start only when this module is the process entry point. The old
// `process.env.VITEST !== 'true'` guard was inherited by every throwaway server
// the tests spawn with `...process.env`, so those children never listened and
// the harness health wait timed out. Comparing `process.argv[1]` to this
// module's URL starts the real entry (`tsx server.ts`) and leaves an importing
// test harness with no listener.
const isEntryModule = (() => {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
})();

// Union of both merge sides: listen only as the entry module (transform/LJ-010)
// and only when LEADJIN_NO_LISTEN is not set (production main harness guard).
if (isEntryModule && process.env.LEADJIN_NO_LISTEN !== '1') {
  startServer();
}

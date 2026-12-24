/**
 * jinTools.ts — Jin structured tools (P2-08/09). No keyword router: plain
 * chat text never hijacks into a tool. The JinRuntime tool loop (or another
 * structured caller) invokes executeJinTool(name, args, ctx) explicitly.
 * discover_leads only enqueues an async hunt job intent (job_id +
 * idempotency) through the injected dispatcher; it never runs the pipeline
 * inline and never passes an empty/legacy key. save_crm persists only
 * verified provenance, tenant-scoped, duplicate-safe.
 */
import { createHash } from 'node:crypto';
import { performTripleCheck } from './jinHandsVerifier.js';
import { craftOutreach } from './visionStrategist.js';
import { tenantIdForUser } from './tenantContext.js';
import { isCallerModelConfigured } from './userBrainClient.js';
import { JIN_PROFILE } from '../jin/profile.js';

export interface JinToolResult { tool: string; ok: boolean; summary: string; data?: unknown; error?: string }

export interface HuntJobIntent {
  tenantId: string | number | null; userId: number | null;
  targetIndustry: string; geography: string[]; limit: number;
  idempotencyKey: string;
}
export interface HuntJobReceipt { jobId: string; status: string }

export interface JinCtx {
  db: unknown;
  userId?: number | null;
  tenantId?: string | number | null;
  /** Injected by server wiring: enqueue async hunt, return receipt fast. */
  enqueueHuntJob?: (intent: HuntJobIntent) => Promise<HuntJobReceipt>;
  /** True when the runtime injected a model client (tests); otherwise the
   * caller-settings check decides. Never a founder/env key. */
  modelConfigured?: boolean;
  toolCall?: { name: string; args?: Record<string, unknown> };
}

export const JIN_TOOL_DEFINITIONS = JIN_PROFILE.tools.map((name) => ({ name }));

function fail(tool: string, error: string, summary?: string): JinToolResult {
  return { tool, ok: false, summary: summary || `Jin could not run ${tool}.`, error };
}

async function discoverLeads(args: Record<string, any>, ctx: JinCtx): Promise<JinToolResult> {
  if (!(ctx.modelConfigured ?? isCallerModelConfigured())) {
    return fail('discover_leads', 'model_not_configured: connect your own model before Jin hunts');
  }
  if (!ctx.enqueueHuntJob) {
    return fail('discover_leads', 'hunt_job_dispatcher_not_configured: server wiring must inject enqueueHuntJob');
  }
  const targetIndustry = String(args.targetIndustry || args.industry || '').trim();
  if (!targetIndustry) return fail('discover_leads', 'targetIndustry is required');
  const geography = Array.isArray(args.geography) ? args.geography.map(String) : args.geography ? [String(args.geography)] : [];
  const limit = Math.max(1, Math.min(Number(args.limit) || 10, 50));
  const idempotencyKey = String(args.idempotencyKey || '').trim() ||
    createHash('sha256').update(JSON.stringify({ t: ctx.tenantId ?? ctx.userId, targetIndustry, geography, limit })).digest('hex').slice(0, 32);
  try {
    const receipt = await ctx.enqueueHuntJob({
      tenantId: ctx.tenantId ?? null, userId: ctx.userId ?? null,
      targetIndustry, geography, limit, idempotencyKey,
    });
    return {
      tool: 'discover_leads', ok: true,
      summary: `Jin queued hunt job ${receipt.jobId} (${receipt.status}). Poll the job for shipped/blocked rows.`,
      data: { jobId: receipt.jobId, status: receipt.status, idempotencyKey },
    };
  } catch (e: any) { return fail('discover_leads', e?.message ?? String(e)); }
}

async function verifyTool(args: Record<string, any>, ctx: JinCtx): Promise<JinToolResult> {
  try {
    const result = await performTripleCheck(
      String(args.stakeholderId || ''), args.email || undefined, args.phone || undefined,
      String(args.domain || ''), String(args.domain || 'unknown'), '', ctx.db as any,
    );
    return {
      tool: 'verify', ok: result.overallStatus === 'verified',
      summary: `Jin triple-check: ${result.overallStatus} (score ${result.verificationScore}).`,
      data: { result },
    };
  } catch (e: any) { return fail('verify', e?.message ?? String(e)); }
}

function saveCrm(args: Record<string, any>, ctx: JinCtx): JinToolResult {
  const lead = (args.lead || {}) as Record<string, any>;
  const prov = (args.provenance || {}) as Record<string, any>;
  const company = String(lead.company || '').trim();
  const email = String(lead.email || '').trim().toLowerCase();
  const website = String(lead.website || '').trim();
  if (!company && !email) return fail('save_crm', 'unverified_provenance: lead needs company or email from a verified source');
  if (prov.verified !== true || !prov.sourceUrl || !prov.verificationId) {
    return fail('save_crm', 'unverified_provenance: save requires provenance {sourceUrl, verified:true, verificationId}; unverified rows are held, never saved as CRM leads');
  }
  try { new URL(String(prov.sourceUrl)); } catch { return fail('save_crm', 'unverified_provenance: sourceUrl must be a valid URL'); }
  const db = ctx.db as any;
  const tenantId = ctx.tenantId ?? (ctx.userId ? tenantIdForUser(db, ctx.userId) : null);
  const dedupeKey = email || `${company.toLowerCase()}|${website.toLowerCase()}`;
  const leadId = `jin_${createHash('sha256').update(`${tenantId}:${dedupeKey}`).digest('hex').slice(0, 24)}`;
  try {
    const existing = db.prepare(
      'SELECT lead_id FROM leads WHERE tenant_id IS ? AND (lead_id = ? OR (email IS NOT NULL AND lower(email) = ?)) LIMIT 1',
    ).get(tenantId, leadId, email || '\0') as any;
    if (existing) {
      return { tool: 'save_crm', ok: true, summary: `Already in CRM as ${existing.lead_id}; no duplicate saved.`,
        data: { leadId: existing.lead_id, duplicate: true } };
    }
    const info = db.prepare(`INSERT INTO leads (
      lead_id, user_id, tenant_id, name, title, company, industry, email, phone, linkedin, twitter, website,
      lead_score, email_source, created_at, provenance_url
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      leadId, ctx.userId ?? null, tenantId,
      lead.name || null, lead.title || null, company || null, lead.industry || null,
      email || null, lead.phone || null, lead.linkedin || null, null, website || null,
      typeof lead.leadScore === 'number' ? lead.leadScore : null,
      `verified_provenance:${prov.verificationId}`, new Date().toISOString(), String(prov.sourceUrl),
    );
    if (!info.changes) return fail('save_crm', 'insert_ignored: lead was not saved');
    return { tool: 'save_crm', ok: true, summary: `Jin saved verified lead ${leadId} to your CRM.`,
      data: { leadId, duplicate: false, provenanceUrl: String(prov.sourceUrl) } };
  } catch (e: any) { return fail('save_crm', e?.message ?? String(e)); }
}

async function draftOutreach(args: Record<string, any>): Promise<JinToolResult> {
  const lead = (args.lead || {}) as Record<string, any>;
  if (!lead.company && !lead.name) return fail('draft_outreach', 'lead company or name is required; Jin does not draft to nobody');
  try {
    const outreach = await craftOutreach(
      { name: lead.name || '', title: lead.title || '', company: lead.company || '' } as any,
      { service: 'email', senderCompany: args.senderCompany || 'LeadJin', senderName: 'Jin' } as any,
      '', // credential comes from caller settings via userBrainClient, never a passed key
    );
    return { tool: 'draft_outreach', ok: true, summary: `Jin drafted outreach for approval (subject: ${outreach.subject}). Nothing sent.`,
      data: { outreach, approvalRequired: true } };
  } catch (e: any) { return fail('draft_outreach', e?.message ?? String(e)); }
}

/** Structured tool execution — the only tool entry point. */
export async function executeJinTool(name: string, args: Record<string, unknown> = {}, ctx: JinCtx): Promise<JinToolResult> {
  switch (name) {
    case 'discover_leads': return discoverLeads(args as any, ctx);
    case 'verify': return verifyTool(args as any, ctx);
    case 'save_crm': return saveCrm(args as any, ctx);
    case 'draft_outreach': return draftOutreach(args as any);
    default: return fail(name, `unknown_tool: ${name}`);
  }
}

/**
 * Compatibility shim for chat routes: plain text is conversation, never a
 * keyword hijack. Only an explicit structured ctx.toolCall runs a tool.
 * Server wiring should move chat to JinRuntime (see jinRuntime.ts).
 */
export async function dispatchJinCommand(text: string, ctx: JinCtx): Promise<JinToolResult | null> {
  if (!text.trim() || !ctx.toolCall) return null;
  return executeJinTool(ctx.toolCall.name, ctx.toolCall.args || {}, ctx);
}

/**
 * crmSync.ts — push deals to our own CRM (F19).
 *
 * Two adapters, both real:
 *   • attio   — Attio's REST API v2 (our CRM). Needs ATTIO_API_KEY.
 *   • webhook — any CRM or Zapier endpoint the customer owns, signed with HMAC.
 *
 * A push is idempotent per (lead, stage, adapter): the same deal never lands
 * twice. A push without a configured adapter is a typed `unconfigured`, never a
 * silent success.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';
import { createHmac } from 'crypto';

type Db = Database.Database;

export type CrmAdapter = 'internal' | 'attio' | 'webhook';

export interface CrmStatus {
  adapter: CrmAdapter;
  status: 'ready' | 'unconfigured';
  reason: string;
}

export function crmStatus(env: NodeJS.ProcessEnv = process.env): CrmStatus[] {
  return [
    {
      adapter: 'internal',
      status: 'ready',
      reason: 'built_in_pipeline: LeadJin\'s own CRM needs no outside account',
    },
    {
      adapter: 'attio',
      status: env.ATTIO_API_KEY ? 'ready' : 'unconfigured',
      reason: env.ATTIO_API_KEY ? 'api_key_present' : 'missing:ATTIO_API_KEY (optional mirror)',
    },
    {
      adapter: 'webhook',
      status: env.CRM_WEBHOOK_URL ? 'ready' : 'unconfigured',
      reason: env.CRM_WEBHOOK_URL ? 'webhook_url_present' : 'missing:CRM_WEBHOOK_URL (optional mirror)',
    },
  ];
}

export interface DealPayload {
  lead_id: string;
  company: string | null;
  contact: string | null;
  email: string | null;
  phone: string | null;
  stage: string;
  website: string | null;
  source: string | null;
  score: number | null;
}

/** The deal shape we send: only fields we actually hold, never a guess. */
export function buildDealPayload(lead: Record<string, any>, stage: string): DealPayload {
  return {
    lead_id: String(lead.lead_id ?? ''),
    company: lead.company ?? null,
    contact: lead.name ?? null,
    email: lead.email ?? null,
    phone: lead.phone ?? null,
    stage: String(stage || lead.status || 'NEW'),
    website: lead.website ?? null,
    source: lead.provenance_url ?? lead.email_source ?? null,
    score: typeof lead.lead_score === 'number' ? lead.lead_score : null,
  };
}

export function ensureCrmSyncTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS crm_sync_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id TEXT NOT NULL,
      adapter TEXT NOT NULL,
      stage TEXT NOT NULL,
      status TEXT NOT NULL,
      external_id TEXT,
      error TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(lead_id, adapter, stage)
    )
  `);
}

export interface PushResult {
  ok: boolean;
  adapter: CrmAdapter;
  status: 'pushed' | 'already_pushed' | 'unconfigured' | 'failed';
  externalId?: string;
  reason: string;
}

function sign(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export async function pushDeal(
  db: Db,
  options: {
    leadId: string;
    stage?: string;
    adapter?: CrmAdapter;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    /** The pipeline's own stage list, so a push can never invent a stage. */
    validStages?: string[];
  },
): Promise<PushResult> {
  const env = options.env ?? process.env;
  // Default is LeadJin's own CRM: the pipeline it already has. An outside CRM is
  // an optional mirror, never a requirement.
  const adapter: CrmAdapter = options.adapter ?? 'internal';
  ensureCrmSyncTable(db);

  const lead = db.prepare('SELECT * FROM leads WHERE lead_id = ?').get(options.leadId) as Record<string, any> | undefined;
  if (!lead) return { ok: false, adapter, status: 'failed', reason: 'lead_not_found' };
  const payload = buildDealPayload(lead, options.stage ?? String(lead.status ?? 'NEW'));
  if (options.validStages?.length && !options.validStages.includes(payload.stage)) {
    return { ok: false, adapter, status: 'failed', reason: `unknown_stage:${payload.stage}` };
  }

  const prior = db
    .prepare("SELECT external_id FROM crm_sync_log WHERE lead_id = ? AND adapter = ? AND stage = ? AND status = 'pushed'")
    .get(options.leadId, adapter, payload.stage) as { external_id: string | null } | undefined;
  if (prior) return { ok: true, adapter, status: 'already_pushed', externalId: prior.external_id ?? undefined, reason: 'idempotent' };

  const fetchImpl = options.fetchImpl ?? fetch;
  let status: PushResult['status'] = 'failed';
  let externalId: string | undefined;
  let reason = '';

  try {
    if (adapter === 'internal') {
      // The built-in pipeline: move the deal stage on our own lead row, append the
      // move to its interaction history and log it, so the product's CRM is the
      // source of truth with no outside account.
      const columns = db.prepare('PRAGMA table_info(leads)').all() as Array<{ name: string }>;
      const has = (name: string) => columns.some((column) => column.name === name);
      // Match the product's own stage move (POST /api/leads/status): the stage
      // and its entry timestamp move together, so the funnel and the ageing
      // charts never read a stale stage_entered_at.
      if (has('status') && has('stage_entered_at')) {
        db.prepare('UPDATE leads SET status = ?, stage_entered_at = CURRENT_TIMESTAMP WHERE lead_id = ?').run(payload.stage, options.leadId);
      } else if (has('status')) {
        db.prepare('UPDATE leads SET status = ? WHERE lead_id = ?').run(payload.stage, options.leadId);
      }
      if (has('outreach_status')) db.prepare("UPDATE leads SET outreach_status = ? WHERE lead_id = ?").run(payload.stage.toLowerCase(), options.leadId);
      if (has('last_interaction_at')) db.prepare('UPDATE leads SET last_interaction_at = CURRENT_TIMESTAMP WHERE lead_id = ?').run(options.leadId);
      if (has('interaction_history')) {
        const current = db.prepare('SELECT interaction_history FROM leads WHERE lead_id = ?').get(options.leadId) as
          | { interaction_history: string | null }
          | undefined;
        let history: unknown[] = [];
        try {
          const parsed = JSON.parse(String(current?.interaction_history ?? '[]'));
          if (Array.isArray(parsed)) history = parsed;
        } catch {
          history = [];
        }
        history.push({ type: 'crm_stage', stage: payload.stage, at: new Date().toISOString() });
        db.prepare('UPDATE leads SET interaction_history = ? WHERE lead_id = ?').run(JSON.stringify(history.slice(-50)), options.leadId);
      }
      const hasActivity = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'activity_log'")
        .get() as { name: string } | undefined;
      if (hasActivity) {
        db.prepare('INSERT INTO activity_log (lead_id, user_id, type, description) VALUES (?, ?, ?, ?)').run(
          options.leadId,
          Number(lead.user_id ?? 0),
          'STATUS_CHANGE',
          `Status updated to ${payload.stage} (crm push)`,
        );
      }
      status = 'pushed';
      externalId = `internal:${options.leadId}:${payload.stage}`;
    } else if (adapter === 'attio') {
      const key = env.ATTIO_API_KEY;
      if (!key) return { ok: false, adapter, status: 'unconfigured', reason: 'missing:ATTIO_API_KEY' };
      const res = await fetchImpl('https://api.attio.com/v2/objects/companies/records', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({
          data: {
            values: {
              name: payload.company ?? payload.lead_id,
              description: `LeadJin ${payload.stage}${payload.website ? ` · ${payload.website}` : ''}`,
            },
          },
        }),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (!res.ok) {
        status = 'failed';
        reason = `attio_http_${res.status}`;
      } else {
        status = 'pushed';
        externalId = String(body?.data?.id?.record_id ?? body?.data?.id ?? '') || undefined;
        if (!externalId) {
          status = 'failed';
          reason = 'attio_no_record_id';
        }
      }
    } else {
      const url = env.CRM_WEBHOOK_URL;
      if (!url) return { ok: false, adapter, status: 'unconfigured', reason: 'missing:CRM_WEBHOOK_URL' };
      const body = JSON.stringify(payload);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (env.CRM_WEBHOOK_SECRET) headers['x-leadjin-signature'] = sign(env.CRM_WEBHOOK_SECRET, body);
      const res = await fetchImpl(url, { method: 'POST', headers, body });
      const text = await res.text().catch(() => '');
      if (!res.ok) {
        status = 'failed';
        reason = `webhook_http_${res.status}`;
      } else {
        status = 'pushed';
        externalId = text.slice(0, 120) || `webhook_${Date.now()}`;
      }
    }
  } catch (error) {
    status = 'failed';
    reason = `fetch_failed:${(error as Error).message.slice(0, 90)}`;
  }

  db.prepare(
    `INSERT INTO crm_sync_log (lead_id, adapter, stage, status, external_id, error)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(lead_id, adapter, stage) DO UPDATE SET
       status = excluded.status, external_id = excluded.external_id, error = excluded.error, created_at = CURRENT_TIMESTAMP`,
  ).run(options.leadId, adapter, payload.stage, status, externalId ?? null, status === 'failed' ? reason : null);

  return { ok: status === 'pushed', adapter, status, externalId, reason: reason || 'pushed' };
}

export function crmHistory(db: Db, leadId: string | undefined, userId: number): unknown[] {
  ensureCrmSyncTable(db);
  // The history is the caller's own CRM sync log, joined to the leads they own.
  // A lead_id that is not theirs can only ever produce an empty, non-leaking
  // result; the route turns that into a 404 before calling.
  if (leadId) {
    return db
      .prepare(
        `SELECT c.* FROM crm_sync_log c
          JOIN leads l ON l.lead_id = c.lead_id
         WHERE c.lead_id = ? AND l.user_id = ?
         ORDER BY c.id DESC`,
      )
      .all(leadId, userId);
  }
  return db
    .prepare(
      `SELECT c.* FROM crm_sync_log c
        JOIN leads l ON l.lead_id = c.lead_id
       WHERE l.user_id = ?
       ORDER BY c.id DESC
       LIMIT 100`,
    )
    .all(userId);
}

/**
 * tools.ts — the declarative MCP tool surface (L3.2, LJ-044).
 *
 * Three tools. That is the honest subset of the leads data layer for a
 * credential-scoped read API: list a page, read one, search within the bound
 * workspace. The data layer has no dedicated full-text index, so search_leads
 * is a parameterized, tenant-scoped substring scan; it does not claim FTS
 * quality or ranking, and it does not search across workspaces.
 *
 * Declarative: TOOL_REGISTRY is the single source of truth for name, schema
 * and handler. tools/list serialises the same objects the dispatcher executes,
 * so the published contract cannot drift from the implementation.
 */

import { createHmac } from 'crypto';
import type Database from 'better-sqlite3';
import { constantTimeEqual } from './secret.js';
import { validateSchema, type JsonSchema } from './schema.js';
import { ToolError, type ToolContext, type ToolDefinition } from './types.js';

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 25;

// --- lead projections -------------------------------------------------------

/** Columns the summary tool returns. Every one exists in the leads table. */
const SUMMARY_COLUMNS = [
  'lead_id',
  'name',
  'title',
  'company',
  'email',
  'phone',
  'website',
  'industry',
  'status',
  'lead_score',
  'created_at',
] as const;

/** Columns the single-lead tool returns. Excludes internal signal blobs. */
const FULL_COLUMNS = [
  'lead_id',
  'name',
  'title',
  'company',
  'email',
  'phone',
  'linkedin',
  'twitter',
  'website',
  'industry',
  'status',
  'lead_score',
  'email_verified',
  'do_not_contact',
  'created_at',
  'stage_entered_at',
  'verified_real',
  'meeting_ready',
  'provenance_url',
  'outreach_status',
  'last_contacted_at',
] as const;

/** Return the requested columns that actually exist on this leads table. */
function existingColumns(db: Database.Database, columns: readonly string[]): string[] {
  const rows = db.prepare('PRAGMA table_info(leads)').all() as Array<{ name: string }>;
  const present = new Set(rows.map((row) => row.name));
  return columns.filter((column) => present.has(column));
}

const leadSummarySchema: JsonSchema = {
  type: 'object',
  required: ['lead_id'],
  additionalProperties: false,
  properties: {
    lead_id: { type: 'string', minLength: 1, maxLength: 128 },
    name: { type: ['string', 'null'] },
    title: { type: ['string', 'null'] },
    company: { type: ['string', 'null'] },
    email: { type: ['string', 'null'] },
    phone: { type: ['string', 'null'] },
    website: { type: ['string', 'null'] },
    industry: { type: ['string', 'null'] },
    status: { type: ['string', 'null'] },
    lead_score: { type: ['integer', 'null'] },
    created_at: { type: ['string', 'null'] },
  },
};

const leadFullSchema: JsonSchema = {
  type: 'object',
  required: ['lead_id'],
  additionalProperties: false,
  properties: {
    lead_id: { type: 'string', minLength: 1, maxLength: 128 },
    name: { type: ['string', 'null'] },
    title: { type: ['string', 'null'] },
    company: { type: ['string', 'null'] },
    email: { type: ['string', 'null'] },
    phone: { type: ['string', 'null'] },
    linkedin: { type: ['string', 'null'] },
    twitter: { type: ['string', 'null'] },
    website: { type: ['string', 'null'] },
    industry: { type: ['string', 'null'] },
    status: { type: ['string', 'null'] },
    lead_score: { type: ['integer', 'null'] },
    email_verified: { type: ['boolean', 'null'] },
    do_not_contact: { type: ['boolean', 'null'] },
    created_at: { type: ['string', 'null'] },
    stage_entered_at: { type: ['string', 'null'] },
    verified_real: { type: ['boolean', 'null'] },
    meeting_ready: { type: ['boolean', 'null'] },
    provenance_url: { type: ['string', 'null'] },
    outreach_status: { type: ['string', 'null'] },
    last_contacted_at: { type: ['string', 'null'] },
  },
};

const pageOutputSchema = (item: JsonSchema): JsonSchema => ({
  type: 'object',
  required: ['leads', 'next_cursor'],
  additionalProperties: false,
  properties: {
    leads: { type: 'array', items: item },
    next_cursor: { type: ['string', 'null'] },
  },
});

// --- cursor -----------------------------------------------------------------

/** Opaque, tamper-evident continuation token. Scoping is re-applied regardless. */
function encodeCursor(leadId: string): string {
  const payload = Buffer.from(leadId, 'utf8').toString('base64url');
  const signature = createHmac('sha256', process.env.MCP_TOKEN_PEPPER ?? '')
    .update(`cursor-v1.${leadId}`)
    .digest('base64url');
  return `${payload}.${signature}`;
}

function decodeCursor(cursor: string): string {
  const [payload, signature] = cursor.split('.');
  if (!payload || !signature) throw new ToolError('invalid_cursor', 'cursor is not a valid continuation token');
  let leadId: string;
  try {
    leadId = Buffer.from(payload, 'base64url').toString('utf8');
  } catch {
    throw new ToolError('invalid_cursor', 'cursor is not a valid continuation token');
  }
  const expected = createHmac('sha256', process.env.MCP_TOKEN_PEPPER ?? '')
    .update(`cursor-v1.${leadId}`)
    .digest('base64url');
  // constantTimeEqual hashes both sides to fixed 32-byte digests before
  // timingSafeEqual, so a wrong-length signature costs the same work and no
  // length check can short-circuit the comparison.
  if (!constantTimeEqual(signature, expected)) {
    throw new ToolError('invalid_cursor', 'cursor is not a valid continuation token');
  }
  return leadId;
}

function parseLimit(raw: unknown, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new ToolError('invalid_arguments', 'limit must be an integer');
  }
  if (raw < 1 || raw > MAX_LIMIT) {
    throw new ToolError('invalid_arguments', `limit must be between 1 and ${MAX_LIMIT}`);
  }
  return raw;
}

function optionalString(raw: unknown, field: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new ToolError('invalid_arguments', `${field} must be a string`);
  return raw;
}

// --- query -------------------------------------------------------------------

interface PageOptions {
  limit: number;
  cursor: string | null;
  status?: string;
  /** Already LIKE-escaped with surrounding wildcards. */
  needle?: string;
}

function likeNeedle(raw: string): string {
  const escaped = raw
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
  return `%${escaped}%`;
}

function selectLeadPage(db: Database.Database, scope: ToolContext['scope'], options: PageOptions) {
  const columns = existingColumns(db, SUMMARY_COLUMNS);
  const select = columns.join(', ');
  const params: Record<string, unknown> = {
    tenant: scope.workspaceId,
    user: scope.userId,
    limit: options.limit + 1,
    cursor: options.cursor ?? '',
    status: options.status ?? null,
    needle: options.needle ?? null,
  };

  const sql = `
    SELECT ${select}
      FROM leads
     WHERE tenant_id = @tenant
       AND user_id = @user
       AND (@status IS NULL OR status = @status)
       AND (@needle IS NULL OR (
             name LIKE @needle ESCAPE '\\'
          OR company LIKE @needle ESCAPE '\\'
          OR email LIKE @needle ESCAPE '\\'
          OR website LIKE @needle ESCAPE '\\'
          OR industry LIKE @needle ESCAPE '\\'
          OR title LIKE @needle ESCAPE '\\'
          OR linkedin LIKE @needle ESCAPE '\\'
       ))
       AND (@cursor IS NULL OR lead_id > @cursor)
     ORDER BY lead_id
     LIMIT @limit
  `;

  const rows = db.prepare(sql).all(params) as Array<Record<string, unknown>>;
  const hasMore = rows.length > options.limit;
  const page = hasMore ? rows.slice(0, options.limit) : rows;

  return {
    leads: page.map((row) => toSummary(row, columns)),
    next_cursor: hasMore && page.length > 0 ? encodeCursor(String(page[page.length - 1].lead_id)) : null,
  };
}

function toSummary(row: Record<string, unknown>, columns: string[]) {
  const out: Record<string, unknown> = {};
  for (const column of columns) out[column] = row[column] ?? null;
  return out;
}

function toFull(row: Record<string, unknown>, columns: string[]) {
  const out: Record<string, unknown> = {};
  for (const column of columns) out[column] = row[column] ?? null;
  // Flags are stored as 0/1 integers; the contract exposes booleans.
  for (const flag of ['email_verified', 'do_not_contact', 'verified_real', 'meeting_ready']) {
    if (flag in out) out[flag] = out[flag] === null ? null : Boolean(out[flag]);
  }
  return out;
}

// --- tools -------------------------------------------------------------------

export const TOOL_REGISTRY: ToolDefinition[] = [
  {
    name: 'list_leads',
    description:
      'List a page of leads in the credential\'s bound workspace, newest lead_id first. ' +
      'Only rows owned by the credential\'s user and in its workspace are returned. ' +
      'Pass next_cursor from a previous response to fetch the next page.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIMIT,
          default: DEFAULT_LIMIT,
          description: `Page size, 1-${MAX_LIMIT} (default ${DEFAULT_LIMIT}).`,
        },
        cursor: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description: 'Opaque continuation token from a previous response next_cursor.',
        },
      },
    },
    outputSchema: pageOutputSchema(leadSummarySchema),
    handler: (ctx) => {
      const limit = parseLimit(ctx.args.limit, DEFAULT_LIMIT);
      const cursor = optionalString(ctx.args.cursor, 'cursor');
      return selectLeadPage(ctx.db, ctx.scope, { limit, cursor: cursor ? decodeCursor(cursor) : null });
    },
  },
  {
    name: 'get_lead',
    description:
      'Read one lead in the credential\'s bound workspace. Returns the CRM contact ' +
      'record without internal signal blobs. Returns an error when the lead does not ' +
      'exist or is not visible to this credential; the two cases are not distinguished.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['lead_id'],
      properties: {
        lead_id: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
    outputSchema: {
      $defs: { lead: leadFullSchema },
      type: 'object',
      required: ['lead'],
      additionalProperties: false,
      properties: { lead: { $ref: '#/$defs/lead' } },
    },
    handler: (ctx) => {
      const leadId = ctx.args.lead_id;
      if (typeof leadId !== 'string' || leadId.length === 0) {
        throw new ToolError('invalid_arguments', 'lead_id is required');
      }
      const columns = existingColumns(ctx.db, FULL_COLUMNS);
      const select = columns.join(', ');
      const row = ctx.db
        .prepare(`SELECT ${select} FROM leads WHERE lead_id = ? AND tenant_id = ? AND user_id = ?`)
        .get(leadId, ctx.scope.workspaceId, ctx.scope.userId) as Record<string, unknown> | undefined;

      if (!row) throw new ToolError('not_found', 'lead not found or not visible with these credentials');
      return { lead: toFull(row, columns) };
    },
  },
  {
    name: 'search_leads',
    description:
      'Search leads in the credential\'s bound workspace by substring across name, ' +
      'company, email, website, industry, title and LinkedIn. The search is scoped ' +
      'to the bound workspace and owner and is case-insensitive for ASCII. It is ' +
      'a parameterized scan, not a ranked full-text index: an empty result means ' +
      'no match, never that the tool failed. An unknown status matches zero rows.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S', description: 'Non-blank substring to match.' },
        status: {
          type: 'string',
          pattern: '^[A-Z_]{1,32}$',
          description: 'Optional exact CRM status filter (for example NEW). Unknown values match nothing.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIMIT,
          default: DEFAULT_LIMIT,
          description: `Page size, 1-${MAX_LIMIT} (default ${DEFAULT_LIMIT}).`,
        },
        cursor: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description: 'Opaque continuation token from a previous response next_cursor.',
        },
      },
    },
    outputSchema: pageOutputSchema(leadSummarySchema),
    handler: (ctx) => {
      const query = ctx.args.query;
      if (typeof query !== 'string' || query.trim().length === 0) {
        throw new ToolError('invalid_arguments', 'query is required and must be non-empty');
      }
      const limit = parseLimit(ctx.args.limit, DEFAULT_LIMIT);
      const cursor = optionalString(ctx.args.cursor, 'cursor');
      const status = optionalString(ctx.args.status, 'status');
      return selectLeadPage(ctx.db, ctx.scope, {
        limit,
        cursor: cursor ? decodeCursor(cursor) : null,
        status,
        needle: likeNeedle(query.trim()),
      });
    },
  },
];

export const TOOL_BY_NAME = new Map(TOOL_REGISTRY.map((tool) => [tool.name, tool]));

/** Validate arguments against a tool's input schema. Returns the first error text. */
export function validateToolArgs(tool: ToolDefinition, args: unknown): string | null {
  const value = args ?? {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'arguments must be an object';
  }
  const errors = validateSchema(tool.inputSchema, tool.inputSchema, value as Record<string, unknown>);
  return errors.length === 0 ? null : errors[0];
}

/** The tool descriptors published by tools/list (schemas only, no handlers). */
export function publicTools() {
  return TOOL_REGISTRY.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
  }));
}
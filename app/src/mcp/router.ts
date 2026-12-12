/**
 * router.ts — HTTP transport for the MCP surface (L3.2).
 *
 * Mount at /api/mcp inside the Express app (server.ts). Every route except the
 * admin revoke requires a valid, unrevoked MCP credential bound to one
 * (user, workspace). There is no anonymous path and no query-param tenant:
 * the tenant comes only from the credential.
 *
 * Routes
 *   POST /                       MCP JSON-RPC (initialize, tools/list, tools/call, ping)
 *   GET  /credentials/me         Metadata for the credential used for this call
 *   POST /credentials/self-revoke  Revoke the credential used for this call
 *   POST /admin/credentials/:id/revoke  Operator revoke (LEADJIN_ADMIN_SECRET)
 */

import express, { type Router } from "express";
import type Database from 'better-sqlite3';
import { dispatch } from './jsonrpc.js';
import {
  revokeCredential,
  isVerified,
  selfRevoke,
  verifyCredential,
  type RevokeResult,
} from './credentials.js';
import { constantTimeEqual } from './secret.js';
import { writeAdminAudit, type AdminAuditEntry } from './audit.js';
import type { McpServerInfo, ResolvedScope } from './types.js';

export interface McpRouterDeps {
  db: Database.Database;
  /** Deployment admin secret for operator revoke. Required for that route; unset disables it. */
  adminSecret?: string;
  serverInfo?: McpServerInfo;
  /**
   * Injection seam for tests: every admin-secret comparison goes through this.
   * Defaults to the constant-time comparator; a test can pass a wrapper around
   * it to prove the route calls the helper rather than comparing inline.
   */
  compareSecrets?: (provided: unknown, expected: string) => boolean;
}

interface AuthRequest extends express.Request {
  mcpScope?: ResolvedScope;
}

function jsonRpcError(id: string | number | null, code: number, message: string, data?: unknown) {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

const UNAUTHORIZED_CODE = -32001;

function deny(res: express.Response): void {
  // One generic response for every failure: no oracle for unknown vs revoked,
  // and no credential material in the response.
  res.status(401).set('WWW-Authenticate', 'Bearer realm="leadjin-mcp", error="invalid_token"').json(
    jsonRpcError(null, UNAUTHORIZED_CODE, 'invalid or revoked MCP credential'),
  );
}

function bearerToken(req: express.Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

export function createMcpRouter(deps: McpRouterDeps): Router {
  const router = express.Router();
  router.use(express.json({ limit: '64kb', strict: true }));

  /** Authenticate the MCP credential and attach its resolved scope. */
  const authenticate = (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    const token = bearerToken(req);
    if (!token) {
      deny(res);
      return;
    }
    const verified = verifyCredential(deps.db, token);
    if (!isVerified(verified)) {
      deny(res);
      return;
    }
    const scope: ResolvedScope = {
      credentialId: verified.credential.id,
      userId: verified.credential.user_id,
      workspaceId: verified.credential.workspace_id,
      workspaceSlug: verified.workspaceSlug,
      label: verified.credential.label,
    };
    res.locals.mcpToken = token;
    res.locals.mcpScope = scope;
    next();
  };

  // Operator revoke is authenticated by the admin secret alone (see header):
  // it must be reachable without a (possibly revoked) MCP credential, so it
  // is registered before the credential-authenticate middleware below.
  router.post('/admin/credentials/:id/revoke', (req, res) => {
    const compareSecrets = deps.compareSecrets ?? constantTimeEqual;
    const rawId = String(req.params.id ?? '').slice(0, 64);
    const id = Number(rawId);

    const audit = (entry: Pick<AdminAuditEntry, 'outcome' | 'refusalReason' | 'details'>): void => {
      writeAdminAudit(deps.db, {
        actorType: 'admin',
        actorId: 'admin',
        action: 'mcp.admin.credential.revoke',
        targetType: 'credential',
        targetId: rawId,
        ...entry,
      });
    };

    const expected = deps.adminSecret;
    if (!expected) {
      audit({ outcome: 'refused', refusalReason: 'admin_secret_not_configured' });
      res.status(503).json(jsonRpcError(null, -32001, 'admin revoke is not configured', { code: 'admin_secret_not_configured' }));
      return;
    }

    const provided = req.headers['x-admin-secret'];
    if (!compareSecrets(provided, expected)) {
      // Same status and body for a wrong-length and a wrong-value secret: the
      // difference is not observable, and neither value is logged.
      audit({ outcome: 'refused', refusalReason: 'invalid_admin_secret' });
      res.status(403).json(jsonRpcError(null, -32001, 'administrator credential required'));
      return;
    }

    const result = revokeCredential(deps.db, id, { reason: 'admin_revoke', revokedBy: 'admin' });
    if (!result) {
      audit({ outcome: 'refused', refusalReason: 'credential_not_found' });
      res.status(404).json(jsonRpcError(null, -32602, 'credential not found', { code: 'credential_not_found' }));
      return;
    }

    audit({ outcome: 'success', details: { already_revoked: result.already_revoked } });
    res.status(200).json({
      revoked: true,
      credential_id: result.id,
      revoked_at: result.revoked_at,
      already_revoked: result.already_revoked,
    });
  });

  router.use(authenticate);

  router.post('/', (req, res) => {
    if (!req.is('application/json')) {
      res.status(415).json(jsonRpcError(null, -32600, 'content type must be application/json'));
      return;
    }
    const response = dispatch(
      { db: deps.db, scope: res.locals.mcpScope as ResolvedScope, serverInfo: deps.serverInfo },
      req.body,
    );
    if (response === null) {
      res.status(204).end();
      return;
    }
    res.status(200).json(response);
  });

  router.get('/credentials/me', (_req, res) => {
    const scope = res.locals.mcpScope as ResolvedScope;
    const credential = deps.db
      .prepare(
        `SELECT id, label, token_prefix, workspace_id, user_id, created_at, last_used_at, revoked_at
           FROM mcp_credentials WHERE id = ?`,
      )
      .get(scope.credentialId) as
      | {
          id: number;
          label: string;
          token_prefix: string;
          workspace_id: number;
          user_id: number;
          created_at: string;
          last_used_at: string | null;
          revoked_at: string | null;
        }
      | undefined;

    if (!credential) {
      res.status(401).json(jsonRpcError(null, UNAUTHORIZED_CODE, 'invalid or revoked MCP credential'));
      return;
    }

    res.status(200).json({
      id: credential.id,
      label: credential.label,
      token_prefix: credential.token_prefix,
      workspace: { id: credential.workspace_id, slug: scope.workspaceSlug },
      user_id: credential.user_id,
      created_at: credential.created_at,
      last_used_at: credential.last_used_at,
      revoked_at: credential.revoked_at,
    });
  });

  router.post('/credentials/self-revoke', (req, res) => {
    const token = res.locals.mcpToken as string;
    const scope = res.locals.mcpScope as ResolvedScope;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.slice(0, 200) : 'self_revoke';

    const result: RevokeResult | null = selfRevoke(deps.db, token, reason);
    if (!result) {
      // Refused between authentication and the write (credential revoked in
      // another request): still audited, with the refusal reason.
      writeAdminAudit(deps.db, {
        actorType: 'credential',
        actorId: `credential:${scope.credentialId}`,
        action: 'mcp.credential.self_revoke',
        targetType: 'credential',
        targetId: String(scope.credentialId),
        outcome: 'refused',
        refusalReason: 'credential_not_found_or_revoked',
      });
      res.status(401).json(jsonRpcError(null, UNAUTHORIZED_CODE, 'invalid or revoked MCP credential'));
      return;
    }

    // The reason text is not copied into the audit: only the outcome and the
    // credential id are recorded, so free-form client text cannot smuggle a
    // token into the audit trail.
    writeAdminAudit(deps.db, {
      actorType: 'credential',
      actorId: `credential:${scope.credentialId}`,
      action: 'mcp.credential.self_revoke',
      targetType: 'credential',
      targetId: String(scope.credentialId),
      outcome: 'success',
      details: { actor_via: 'self' },
    });

    res.status(200).json({
      revoked: true,
      credential_id: result.id,
      revoked_at: result.revoked_at,
      already_revoked: result.already_revoked,
      next_call: 'will_fail_with_401',
    });
  });

  // Body-parser failures must be JSON-RPC/JSON, not an HTML stack page.
  router.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent || res.writableEnded) return next(err);
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json(jsonRpcError(null, -32600, 'body is not valid JSON'));
      return;
    }
    if (err?.type === 'entity.too.large') {
      res.status(413).json(jsonRpcError(null, -32600, 'request body too large'));
      return;
    }
    res.status(500).json(jsonRpcError(null, -32603, 'internal error'));
  });

  return router;
}
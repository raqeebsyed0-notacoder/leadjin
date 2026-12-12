/**
 * modelSettingsRoutes.ts — Per-user model & API-key settings (HERMES-DESKTOP-Style
 * model selection: use a local model OR bring your own API key).
 *
 * Exports `createModelSettingsRouter(db)` which returns an Express router with:
 *   GET  /model  → the caller's model settings (never the apiKey value)
 *   PUT  /model  → upsert mode + provider + (encrypted) apiKey
 *                  (an omitted apiKey keeps the stored key; an explicit empty
 *                  string clears it)
 *   POST /model/test → prove the caller's key or local model actually answers
 *                      (never the key value back; the provider's own error text)
 *
 * The user record lives in the `users` table; settings are stored as JSON in the
 * `preferences` column. The apiKey is encrypted with the same AES-256-GCM helper
 * that server.ts uses (ADMIN_ENCRYPTION_KEY from LEADJIN_ADMIN_SECRET).
 *
 * NOTE: `db` is a better-sqlite3 database instance bound by the host app.
 *       `getUserFromToken` is the host's session resolver (getUserFromTokenCached
 *       in server.ts). It is invoked by a router-level middleware that attaches
 *       the resolved user to `req.user`, the same contract jinCompleteRoutes /
 *       artisanRoutes rely on. Unauthenticated requests get no `req.user` and
 *       therefore a 401 from each handler.
 */

import { Router, type Request } from 'express';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';
import { safeFetch, SafeFetchRefusal } from './safeFetch.js';

// ---------------------------------------------------------------------------
// Encryption helpers (mirrors server.ts:871-890). The apiKey is never stored in
// plaintext and never returned to the caller.
// ---------------------------------------------------------------------------

const ADMIN_ENCRYPTION_KEY = process.env.LEADJIN_ADMIN_SECRET
  ? scryptSync(process.env.LEADJIN_ADMIN_SECRET, 'salt', 32)
  : null;

function encryptApiKey(key: string): string {
  if (!ADMIN_ENCRYPTION_KEY) return key; // Fallback — no secret, plaintext (dev only)
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', ADMIN_ENCRYPTION_KEY as Buffer, iv);
  let encrypted = cipher.update(key, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

export function decryptApiKey(encryptedKey: string): string {
  if (!ADMIN_ENCRYPTION_KEY || !encryptedKey.includes(':')) {
    throw new Error(
      'ApiKey is not encrypted (missing "version:key" prefix); run migration to encrypt stored keys.'
    );
  }
  const [ivHex, authTagHex, encrypted] = encryptedKey.split(':');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    ADMIN_ENCRYPTION_KEY as Buffer,
    Buffer.from(ivHex, 'hex'),
  );
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

// ---------------------------------------------------------------------------

export interface ModelSettings {
  mode: 'local' | 'byok';        // local → Ollama (gemma4:e4b); byok → user key + provider
  provider?: string;             // e.g. ollama | gateway | openrouter | together | nvidia | nous
  apiKey?: string;               // stored encrypted; never returned by GET
  updatedAt?: string;
}

function parsePreferences(existing: any): ModelSettings {
  const defaults: ModelSettings = { mode: 'local', provider: undefined };
  const parsed = (typeof existing === 'string') ? JSON.parse(existing) : existing;
  if (parsed && typeof parsed === 'object') {
    return { ...defaults, ...parsed };
  }
  return defaults;
}

// ---------------------------------------------------------------------------
// Connection-test helpers. Global fetch + AbortController only, no deps.
// ---------------------------------------------------------------------------

/** Run `work` with a hard timeout; the signal is aborted when it fires. */
async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

/** Ollama GET /api/tags returns [{name, ...}]; accept bare strings too. */
function parseOllamaModels(body: any): string[] {
  const raw = Array.isArray(body?.models) ? body.models : [];
  const names: string[] = raw
    .map((m: any) => (typeof m === 'string' ? m : m?.name ?? m?.model))
    .filter((n: unknown): n is string => typeof n === 'string' && n.trim().length > 0);
  const unique: string[] = [];
  for (const name of names.map((n) => n.trim())) {
    if (!unique.includes(name)) unique.push(name);
  }
  return unique;
}

/** The provider's own message text, or a status-derived fallback. Never a key. */
function extractProviderError(body: any, httpStatus: number, rawText: string): string {
  const candidates: unknown[] = [
    body?.error?.message,
    body?.error?.detail,
    body?.error?.info?.message,
    body?.error,
    body?.message,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 500);
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return `Provider rejected the credentials (HTTP ${httpStatus})`;
  }
  if (typeof rawText === 'string' && rawText.trim()) return rawText.trim().slice(0, 500);
  return `Provider returned HTTP ${httpStatus}`;
}

/** The caller's stored (decrypted) key, or undefined. Never logged or returned. */
function getStoredApiKey(db: any, userId: string): string | undefined {
  try {
    const row = db.prepare('SELECT preferences FROM users WHERE id = ?').get(userId) as any;
    const prefs = row?.preferences
      ? (typeof row.preferences === 'string' ? JSON.parse(row.preferences) : row.preferences)
      : null;
    const stored = prefs?.apiKey;
    if (typeof stored !== 'string' || stored.length === 0) return undefined;
    return decryptApiKey(stored);
  } catch {
    return undefined; // unreadable/undecryptable: treat as "no key", never a leak
  }
}

export function createModelSettingsRouter(
  db: any,
  getUserFromToken: (req: Request) => any | null
): Router {
  const router = Router();

  // Resolve the host session and attach the user to req.user for the handlers
  // below. Mirrors the requireAuth contract of jinCompleteRoutes/artisanRoutes;
  // it does not itself reject — the handlers keep their existing 401 checks.
  router.use((req, _res, next) => {
    (req as any).user = getUserFromToken(req);
    next();
  });

  // GET /model → read the caller's settings; the apiKey is never returned.
  router.get('/model', (req, res) => {
    const userId = (req as any).user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const row = db.prepare('SELECT preferences FROM users WHERE id = ?').get(userId) as any;
    const prefs = parsePreferences(row?.preferences || '{}');

    res.json({
      mode: prefs.mode || 'local',
      provider: prefs.provider || 'ollama',
      hasKey: Boolean(prefs.apiKey),
      updatedAt: prefs.updatedAt,
    });
  });

  // PUT /model → upsert the caller's model settings.
  router.put('/model', (req, res) => {
    const userId = (req as any).user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const body = req.body as { mode?: string; provider?: string; apiKey?: string; apiKeyEncrypted?: never };
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'Request body required' });
    }
    const { mode, provider, apiKey } = body;
    // An omitted apiKey means "keep the stored key" (re-saving mode/provider
    // must not force a re-paste); an explicit empty string clears the key.
    const hasApiKeyField = Object.prototype.hasOwnProperty.call(body, 'apiKey') && apiKey !== undefined;

    if (mode !== 'local' && mode !== 'byok') {
      return res.status(400).json({ error: 'mode must be "local" or "byok"' });
    }
    // When byok, provider is expected; the key is required only when none is stored.
    if (mode === 'byok' && !provider) {
      return res.status(400).json({ error: 'provider is required when mode=byok' });
    }

    const row = db.prepare('SELECT preferences FROM users WHERE id = ?').get(userId) as any;
    const existing = row ? JSON.parse(row.preferences || '{}') : {};
    if (mode === 'byok' && !hasApiKeyField && !existing.apiKey) {
      return res.status(400).json({ error: 'apiKey is required when mode=byok' });
    }

    const apiKeyValue = typeof apiKey === 'string' ? apiKey : '';
    const merged = {
      ...existing,
      mode,
      provider: provider || existing.provider,
      apiKey: !hasApiKeyField
        ? existing.apiKey
        : apiKeyValue === ''
          ? undefined
          : encryptApiKey(apiKeyValue),
      updatedAt: new Date().toISOString(),
    };
    db.prepare('UPDATE users SET preferences = ? WHERE id = ?').run(JSON.stringify(merged), userId);

    // Return the reduced safe view (no key).
    res.json({
      mode: merged.mode,
      provider: merged.provider,
      hasKey: Boolean(merged.apiKey),
      updatedAt: merged.updatedAt,
    });
  });

  // POST /model/test → prove the caller's key or local model actually answers
  // before they save it. The key is never echoed, logged, or returned.
  router.post('/model/test', async (req, res) => {
    const userId = (req as any).user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const body = (req.body || {}) as any;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'Request body required' });
    }

    const mode = body.mode;
    if (mode !== 'local' && mode !== 'byok') {
      return res.status(400).json({ error: 'mode must be "local" or "byok"' });
    }

    // http/https only; refuse file:, data:, ftp: and anything unparsable.
    const rawBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    const baseUrl = rawBaseUrl || (mode === 'local' ? 'http://localhost:11434' : '');
    if (!baseUrl) {
      return res.status(400).json({ error: 'baseUrl is required when mode=byok' });
    }
    let parsedBaseUrl: URL;
    try {
      parsedBaseUrl = new URL(baseUrl);
    } catch {
      return res.status(400).json({ error: 'baseUrl must be a valid URL' });
    }
    if (parsedBaseUrl.protocol !== 'http:' && parsedBaseUrl.protocol !== 'https:') {
      return res.status(400).json({ error: 'baseUrl must start with http:// or https://' });
    }

    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    const apiKey = typeof body.apiKey === 'string' && body.apiKey
      ? body.apiKey
      : getStoredApiKey(db, userId);
    if (mode === 'byok' && !apiKey) {
      return res.status(400).json({ error: 'apiKey is required when mode=byok (and none is stored)' });
    }

    const startedAt = Date.now();
    const latencyMs = () => Date.now() - startedAt;
    const origin = baseUrl.replace(/\/+$/, '');

    if (mode === 'local') {
      try {
        const reply = await withTimeout(async (signal) => {
          const response = await safeFetch(
            `${origin}/api/tags`,
            {
              signal,
              headers: { Accept: 'application/json' },
            },
            { timeoutMs: 5000 },
          );
          return {
            httpStatus: response.status,
            body: (await response.json().catch(() => null)) as any,
          };
        }, 5000);

        const models = parseOllamaModels(reply.body);
        const result: Record<string, any> = {
          ok: false,
          kind: 'local',
          status: reply.httpStatus,
          model: model ?? null,
          models,
          latencyMs: latencyMs(),
          error: null,
        };

        if (!reply.body) {
          result.reason = 'ollama_unreachable';
          result.error = `Ollama answered HTTP ${reply.httpStatus} with an unreadable body`;
          return res.json(result);
        }
        if (model && !models.includes(model)) {
          result.reason = 'model_not_pulled';
          result.error = `Model "${model}" is not installed locally (Ollama lists ${models.length})`;
          return res.json(result);
        }
        // A reachable server that cannot load the model is not a working
        // connection: probe one real token before reporting success.
        // 2026-12-09: gemma4:e4b was listed by /api/tags while its blob was
        // missing, so a tags-only check passed a dead model.
        const probeModel = model || models[0];
        if (!probeModel) {
          result.reason = 'no_model_selected';
          result.error = 'Ollama is reachable but no model is installed';
          return res.json(result);
        }
        try {
          const completion = await withTimeout(async (signal) => {
            const response = await safeFetch(
              `${origin}/v1/chat/completions`,
              {
                method: 'POST',
                signal,
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({
                  model: probeModel,
                  messages: [{ role: 'user', content: 'ping' }],
                  max_tokens: 1,
                }),
              },
              { timeoutMs: 20000 },
            );
            return {
              httpStatus: response.status,
              body: (await response.json().catch(() => null)) as any,
            };
          }, 20000);
          if (completion.httpStatus >= 400 || completion.body?.error) {
            result.ok = false;
            result.reason = 'model_unloadable';
            result.error = extractProviderError(completion.body, completion.httpStatus, '');
            result.model = probeModel;
            result.latencyMs = latencyMs();
            return res.json(result);
          }
        } catch (probeErr) {
          if (probeErr instanceof SafeFetchRefusal) {
            result.ok = false;
            result.reason = 'blocked_target';
            result.error = `Target refused by the outbound guard: ${probeErr.code}`;
            result.model = probeModel;
            result.latencyMs = latencyMs();
            return res.json(result);
          }
          result.ok = false;
          result.reason = isAbortError(probeErr) ? 'model_timeout' : 'model_unloadable';
          result.error = isAbortError(probeErr)
            ? `Model "${probeModel}" did not answer within 20 seconds`
            : `Model "${probeModel}" could not be loaded: ${(probeErr as Error).message}`;
          result.model = probeModel;
          result.latencyMs = latencyMs();
          return res.json(result);
        }
        result.ok = true;
        result.model = probeModel;
        result.error = null;
        return res.json(result);
      } catch (err) {
        if (err instanceof SafeFetchRefusal) {
          return res.json({
            ok: false,
            kind: 'local',
            status: 0,
            model: model ?? null,
            models: [],
            latencyMs: latencyMs(),
            reason: 'blocked_target',
            error: `Target refused by the outbound guard: ${err.code}`,
          });
        }
        return res.json({
          ok: false,
          kind: 'local',
          status: 0,
          model: model ?? null,
          models: [],
          latencyMs: latencyMs(),
          reason: isAbortError(err) ? 'ollama_timeout' : 'ollama_unreachable',
          error: isAbortError(err)
            ? 'Local model server did not answer within 5 seconds'
            : 'Local model server is unreachable; is Ollama running?',
        });
      }
    }

    // byok: one-token chat completion, provider's own error text on failure.
    try {
      const reply = await withTimeout(async (signal) => {
        const response = await safeFetch(
          `${origin}/chat/completions`,
          {
            method: 'POST',
            signal,
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              ...(model ? { model } : {}),
              max_tokens: 1,
              messages: [{ role: 'user', content: 'ping' }],
            }),
          },
          { timeoutMs: 10000 },
        );
        const rawText = await response.text();
        let body: any = null;
        try {
          body = rawText ? JSON.parse(rawText) : null;
        } catch {
          body = null;
        }
        return { httpStatus: response.status, body, rawText };
      }, 10000);

      const success = reply.httpStatus >= 200 && reply.httpStatus < 300;
      const result: Record<string, any> = {
        ok: success,
        status: reply.httpStatus,
        model: model ?? null,
        latencyMs: latencyMs(),
        error: success ? null : extractProviderError(reply.body, reply.httpStatus, reply.rawText),
      };
      return res.json(result);
    } catch (err) {
      if (err instanceof SafeFetchRefusal) {
        return res.json({
          ok: false,
          status: 0,
          model: model ?? null,
          latencyMs: latencyMs(),
          error: `Target refused by the outbound guard: ${err.code}`,
        });
      }
      return res.json({
        ok: false,
        status: 0,
        model: model ?? null,
        latencyMs: latencyMs(),
        error: isAbortError(err)
          ? 'Provider did not answer within 10 seconds'
          : 'Provider request failed',
      });
    }
  });

  return router;
}

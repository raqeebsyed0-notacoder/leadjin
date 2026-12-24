/**
 * jinRuntime.ts — JinRuntime interface + in-process Hermes-profile runtime
 * (P2-11). Hosted vs user topology sits behind this interface; this
 * implementation runs the versioned Jin profile (src/jin/profile.ts) as a
 * tool loop over the caller's own model route. The model emits either
 * {"tool_call":{"name","args"}} or {"final":"..."}; tools execute through
 * executeJinTool / tenant-scoped memory, results feed back, max 4 turns.
 * No keyword routing, no founder key, hunts are async job intents only.
 */
import { getJinModel, isCallerModelConfigured, resolveCallerProvider, type JinModelClient } from './userBrainClient.js';
import { executeJinTool, type JinCtx, type JinToolResult } from './jinTools.js';
import { JIN_PROFILE } from '../jin/profile.js';

export interface MemoryScope { tenantId: string | number; userId: number | string }
export interface JinMemoryStore {
  write(scope: MemoryScope, key: string, value: string): Promise<void>;
  recall(scope: MemoryScope, key: string): Promise<string | null>;
  delete(scope: MemoryScope, key: string): Promise<boolean>;
  list(scope: MemoryScope): Promise<string[]>;
}

/** Default: per-process user-space store, keyed tenant+user. Not pooled
 *  across tenants; production wiring injects the subscribing user's store. */
export function createInMemoryUserSpaceMemory(): JinMemoryStore {
  const rows = new Map<string, string>();
  const id = (s: MemoryScope, k: string) => `${s.tenantId}|${s.userId}|${k}`;
  const prefix = (s: MemoryScope) => `${s.tenantId}|${s.userId}|`;
  return {
    async write(s, k, v) { rows.set(id(s, k), v); },
    async recall(s, k) { return rows.get(id(s, k)) ?? null; },
    async delete(s, k) { return rows.delete(id(s, k)); },
    async list(s) { return [...rows.keys()].filter((k) => k.startsWith(prefix(s))).map((k) => k.slice(prefix(s).length)); },
  };
}

/** SQLite user-space memory: table lives in the subscribing user's space
 *  (injected db), every row tenant+user scoped. */
export function createSqliteUserSpaceMemory(db: any): JinMemoryStore {
  db.exec(`CREATE TABLE IF NOT EXISTS jin_memory (
    tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    updated_at TEXT NOT NULL, PRIMARY KEY (tenant_id, user_id, key))`);
  return {
    async write(s, k, v) {
      db.prepare(`INSERT INTO jin_memory (tenant_id,user_id,key,value,updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(tenant_id,user_id,key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
        .run(String(s.tenantId), String(s.userId), k, v, new Date().toISOString());
    },
    async recall(s, k) {
      const row = db.prepare('SELECT value FROM jin_memory WHERE tenant_id=? AND user_id=? AND key=?')
        .get(String(s.tenantId), String(s.userId), k) as any;
      return row?.value ?? null;
    },
    async delete(s, k) {
      return db.prepare('DELETE FROM jin_memory WHERE tenant_id=? AND user_id=? AND key=?')
        .run(String(s.tenantId), String(s.userId), k).changes > 0;
    },
    async list(s) {
      return (db.prepare('SELECT key FROM jin_memory WHERE tenant_id=? AND user_id=? ORDER BY key')
        .all(String(s.tenantId), String(s.userId)) as any[]).map((r) => r.key);
    },
  };
}

export interface JinRuntimeDeps {
  tenantId: string | number;
  userId: number;
  db?: unknown;
  memory?: JinMemoryStore;
  /** Injectable for tests/mock provider; default = caller-route client. */
  modelClient?: JinModelClient;
  enqueueHuntJob?: JinCtx['enqueueHuntJob'];
  maxToolTurns?: number;
}
export interface JinChatResult { text: string; profileVersion: string; toolCalls: JinToolResult[] }
export interface JinRuntime {
  profileVersion: string;
  chat(input: { message: string }): Promise<JinChatResult>;
  health(): { profileVersion: string; provider: string; configured: boolean; payer: 'user' };
  memory: JinMemoryStore;
}

function parseModelTurn(text: string): { tool?: { name: string; args: Record<string, unknown> }; final?: string } {
  const t = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try {
    const obj = JSON.parse(t);
    if (obj?.tool_call?.name) return { tool: { name: String(obj.tool_call.name), args: obj.tool_call.args || {} } };
    if (typeof obj?.final === 'string') return { final: obj.final };
  } catch { /* plain prose is a final answer */ }
  return { final: text };
}

export function createJinRuntime(deps: JinRuntimeDeps): JinRuntime {
  const memory = deps.memory ?? createInMemoryUserSpaceMemory();
  const scope: MemoryScope = { tenantId: deps.tenantId, userId: deps.userId };
  const maxTurns = deps.maxToolTurns ?? 4;

  async function runTool(name: string, args: Record<string, unknown>): Promise<JinToolResult> {
    if (name === 'memory_write' || name === 'memory_recall' || name === 'memory_delete') {
      const key = String((args as any).key || '').trim();
      if (!key) return { tool: name, ok: false, summary: 'Memory key required.', error: 'key_required' };
      if (name === 'memory_write') {
        await memory.write(scope, key, String((args as any).value ?? ''));
        return { tool: name, ok: true, summary: `Remembered ${key}.`, data: { key } };
      }
      if (name === 'memory_recall') {
        const value = await memory.recall(scope, key);
        return { tool: name, ok: value !== null, summary: value !== null ? `Recalled ${key}.` : `No memory for ${key}.`, data: { key, value } };
      }
      const deleted = await memory.delete(scope, key);
      return { tool: name, ok: deleted, summary: deleted ? `Forgot ${key}.` : `No memory for ${key}.`, data: { key, deleted } };
    }
    return executeJinTool(name, args, {
      db: deps.db, userId: deps.userId, tenantId: deps.tenantId, enqueueHuntJob: deps.enqueueHuntJob,
      modelConfigured: deps.modelClient ? true : undefined,
    });
  }

  return {
    profileVersion: JIN_PROFILE.version,
    memory,
    health() {
      return {
        profileVersion: JIN_PROFILE.version,
        provider: deps.modelClient ? 'injected' : resolveCallerProvider(),
        configured: deps.modelClient ? true : isCallerModelConfigured(),
        payer: 'user',
      };
    },
    async chat({ message }) {
      const client = deps.modelClient ?? getJinModel(); // throws model_not_configured, zero dispatch
      const system = [
        JIN_PROFILE.soul, ...JIN_PROFILE.contract,
        `Tools: ${JIN_PROFILE.tools.join(', ')}. Reply with {"tool_call":{"name":"...","args":{...}}} to use a tool, or {"final":"..."} to answer.`,
      ].join('\n');
      const toolCalls: JinToolResult[] = [];
      let prompt = `${system}\n\nUser: ${message}`;
      for (let turn = 0; turn <= maxTurns; turn++) {
        const res = await client.models.generateContent({ model: 'fast', contents: prompt });
        const parsed = parseModelTurn(res.text || '');
        if (!parsed.tool) return { text: parsed.final || '', profileVersion: JIN_PROFILE.version, toolCalls };
        if (turn === maxTurns) break;
        const result = await runTool(parsed.tool.name, parsed.tool.args);
        toolCalls.push(result);
        prompt = `${system}\n\nUser: ${message}\nTool ${result.tool} result: ${JSON.stringify({ ok: result.ok, summary: result.summary, data: result.data ?? null, error: result.error ?? null })}\nContinue: tool_call or final.`;
      }
      return { text: 'Jin stopped after the tool-turn limit; see tool results.', profileVersion: JIN_PROFILE.version, toolCalls };
    },
  };
}

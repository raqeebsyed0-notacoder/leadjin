/**
 * brainSlot.ts — Jin's brain slot from CALLER settings only (P2-02/06).
 * Env/host/founder keys never select a slot: passing an env-shaped object
 * resolves unavailable with a named reason. Canonical model/base come from
 * userBrainClient's provider table via resolveCallerRoute.
 */
import { resolveCallerRoute, type UserAiPreferences } from './userBrainClient.js';

export type BrainProvider = string;
export type BrainProviderResolution = string;
export interface BrainMessage { role: string; content: string }
export interface BrainChatOptions { timeoutMs?: number; model?: string; temperature?: number }
export interface BrainSlot { id: string; chat(messages: BrainMessage[], opts?: BrainChatOptions): Promise<string> }
export interface BrainSlotResolution { slot: BrainSlot; provider: BrainProviderResolution; reason?: string }
export interface BrainSlotDescription { provider: BrainProviderResolution; model: string; base_url: string; payer?: 'user'; reason?: string }

export class BrainSlotError extends Error {
  readonly provider: BrainProviderResolution; readonly reason: string; readonly status?: number;
  constructor(message: string, init: { provider: BrainProviderResolution; reason: string; status?: number }) {
    super(message); this.name = 'BrainSlotError'; this.provider = init.provider; this.reason = init.reason;
    if (init.status !== undefined) this.status = init.status;
  }
}

const descriptions = new WeakMap<BrainSlot, BrainSlotDescription>();
function unavailable(reason: string): BrainSlotResolution {
  const slot: BrainSlot = { id: 'brain-unavailable', chat: async () => {
    throw new BrainSlotError(`brain provider unavailable: ${reason}`, { provider: 'unavailable', reason });
  } };
  descriptions.set(slot, { provider: 'unavailable', model: '', base_url: '', reason });
  return { slot, provider: 'unavailable', reason };
}

function looksLikeEnv(obj: unknown): boolean {
  return Boolean(obj && typeof obj === 'object' && Object.keys(obj as object).some((k) => k.startsWith('LEADJIN_') || k === 'API_SERVER_KEY'));
}

/** Resolve from caller settings (UserAiPreferences). No settings = unavailable. */
export function resolveBrainSlot(
  settings?: UserAiPreferences | Record<string, string | undefined> | null,
  deps: { fetchImpl?: typeof fetch } = {},
): BrainSlotResolution {
  if (!settings) return unavailable('model_not_configured: connect your own model');
  if (looksLikeEnv(settings)) return unavailable('env_brain_removed: host env keys never run Jin; use caller settings');
  let route;
  try { route = resolveCallerRoute(settings as UserAiPreferences); }
  catch (e: any) { return unavailable(e?.message ?? 'model_not_configured'); }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const slot: BrainSlot = {
    id: `brain-${route.provider}`,
    async chat(messages, opts = {}) {
      if (!Array.isArray(messages) || messages.length === 0) {
        throw new BrainSlotError('chat requires at least one message', { provider: route.provider, reason: 'empty_messages' });
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (route.apiKey) headers.Authorization = `Bearer ${route.apiKey}`;
      let response: Response;
      try {
        response = await fetchImpl(route.chatUrl, {
          method: 'POST', headers, redirect: 'error',
          body: JSON.stringify({ model: opts.model?.trim() || route.model, messages, ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}) }),
          signal: AbortSignal.timeout(opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 20_000),
        });
      } catch (error) {
        throw new BrainSlotError(`brain slot request failed: ${error instanceof Error ? error.message : String(error)}`,
          { provider: route.provider, reason: 'request_failed' });
      }
      if (!response.ok) {
        throw new BrainSlotError(`brain slot HTTP ${response.status}`, { provider: route.provider, reason: `http_${response.status}`, status: response.status });
      }
      const data = (await response.json().catch(() => null)) as any;
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content) {
        throw new BrainSlotError('brain slot returned an empty completion', { provider: route.provider, reason: 'empty_completion' });
      }
      return content;
    },
  };
  descriptions.set(slot, { provider: route.provider, model: route.model, base_url: route.baseUrl, payer: 'user' });
  return { slot, provider: route.provider };
}

export function describeBrainSlot(from?: BrainSlot | BrainSlotResolution): BrainSlotDescription {
  if (from === undefined) return describeBrainSlot(resolveBrainSlot(null));
  const slot: BrainSlot = 'slot' in from ? from.slot : from;
  return { ...(descriptions.get(slot) ?? { provider: 'unavailable', model: '', base_url: '', reason: 'unknown_slot' }) };
}

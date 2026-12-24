/**
 * userBrainClient.ts — caller-owned model routing only (P2-01..07).
 *
 * Jin runs on the subscribing user's own brain: guided Nous account, user
 * API key (BYOK), or user local endpoint. There is NO process-env, founder,
 * host-gateway, or local-host fallback: with no caller settings every call
 * fails model_not_configured before any network dispatch, even when host
 * env keys exist. A legacy explicit key argument alone is not caller
 * settings and never runs a call (hunt legacy-key rule, P2-07).
 *
 * One canonical provider table below is the single source for provider
 * allowlist, default baseUrl and default model id; settings, catalogue,
 * health and brainSlot all derive from it (P2-06).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  estimateCostMicroUsd, estimatePromptTokens, getModelUsageTracker,
  BudgetExceededError, UnattributedCallError, UsageError,
  type CallerIdentity, type Reservation, type SettledUsage,
} from './modelUsage.js';
import { currentItemSignal } from './itemDeadline.js';

export type ModelTier = 'fast' | 'pro' | 'preview';

/** Free Solar lane on the user's own Nous account (Solar Mini 4.5). */
export const NOUS_FREE_MODEL = 'upstage/solar-mini-4-5:free';
export const NOUS_FREE_MODEL_LABEL = 'Solar Mini 4.5 (free lane)';
export const NOUS_SUBSCRIPTION_MONTHLY_USD = 20;

export interface ProviderDefault { label: string; baseUrl: string; model: string; keyRequired: boolean; local?: boolean }

/** Canonical provider allowlist. Gateway/anthropic/unknown are absent on
 *  purpose: no paid host gateway fallback exists (P2-05). `custom`/`openai`
 *  are OpenAI-compatible BYOK legs routed to the user's saved baseUrl. */
export const PROVIDER_DEFAULTS: Record<string, ProviderDefault> = {
  nous:       { label: 'Nous Portal (your account)', baseUrl: 'https://inference-api.nousresearch.com/v1', model: NOUS_FREE_MODEL, keyRequired: true },
  openrouter: { label: 'OpenRouter (your key)', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/auto', keyRequired: true },
  together:   { label: 'Together (your key)', baseUrl: 'https://api.together.xyz/v1', model: 'Qwen/Qwen3-8B', keyRequired: true },
  nvidia:     { label: 'NVIDIA (your key)', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'meta/llama-3.1-8b-instruct', keyRequired: true },
  openai:     { label: 'OpenAI (your key)', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', keyRequired: true },
  custom:     { label: 'Custom OpenAI-compatible (your key)', baseUrl: '', model: '', keyRequired: true },
  ollama:     { label: 'Your local model endpoint', baseUrl: '', model: '', keyRequired: false, local: true },
};
export const SUPPORTED_PROVIDERS: readonly string[] = Object.keys(PROVIDER_DEFAULTS);
export function isSupportedProvider(p: unknown): p is string {
  return typeof p === 'string' && Object.prototype.hasOwnProperty.call(PROVIDER_DEFAULTS, p.toLowerCase());
}
/** Canonical default model id for a provider ('' when user must choose). */
export function canonicalModelFor(provider: string): string {
  return PROVIDER_DEFAULTS[provider?.toLowerCase()]?.model ?? '';
}
export function canonicalBaseUrlFor(provider: string): string {
  return PROVIDER_DEFAULTS[provider?.toLowerCase()]?.baseUrl ?? '';
}
/** Deprecated label only: primary onboarding provider. Never a routing
 *  fallback; routing requires caller settings. */
export const LEADJIN_PROVIDER = 'nous';

export class ModelNotConfiguredError extends Error {
  readonly code = 'model_not_configured';
  constructor(detail = 'connect your own model in Settings → AI connection') {
    super(`model_not_configured: ${detail}`); this.name = 'ModelNotConfiguredError';
  }
}
/** Back-compat name; gateway leg no longer exists. */
export class GatewayKeyMissingError extends ModelNotConfiguredError {
  constructor() { super('gateway provider is not supported; connect your own model'); this.name = 'GatewayKeyMissingError'; }
}

export type NousOnboardingState = 'not_started' | 'guided_signup' | 'free_solar' | 'subscribed_20';
export interface NousOnboarding {
  state: NousOnboardingState;
  /** Real mechanism, labelled honestly: guided signup in Nous Portal, then
   *  the user connects their own account by pasting their own Nous API key.
   *  No OAuth/login-sharing mechanism is proven or claimed. */
  mechanism: 'guided_signup_then_user_api_key';
  payer: 'user';
  freeModel: string; freeModelLabel: string;
  monthlyUsd: number;
  /** Subscription state is user-declared (mock) until a Nous-side check exists. */
  subscriptionVerified: false;
  subscriptionSource: 'user_declared_mock';
}
export function nousOnboarding(state: NousOnboardingState = 'not_started'): NousOnboarding {
  return {
    state, mechanism: 'guided_signup_then_user_api_key', payer: 'user',
    freeModel: NOUS_FREE_MODEL, freeModelLabel: NOUS_FREE_MODEL_LABEL,
    monthlyUsd: NOUS_SUBSCRIPTION_MONTHLY_USD,
    subscriptionVerified: false, subscriptionSource: 'user_declared_mock',
  };
}

export interface UserAiPreferences {
  mode: 'local' | 'byok';
  provider?: string;
  baseUrl?: string;   // user-saved endpoint; routed verbatim (validated)
  model?: string;     // user-saved model id; wins over tier literals
  apiKey?: string;    // decrypted by host; never logged/returned
  nousState?: NousOnboardingState;
  confirmedUserEndpoint?: boolean; // local: user confirmed this is their endpoint
  updatedAt?: string;
}
/** Hunt caller settings: the only settings shape hunt may run on. */
export interface HuntCallerSettings extends UserAiPreferences { userId: number | string; tenantId?: string | number | null }

export interface CallerRoute {
  provider: string; baseUrl: string; model: string; apiKey: string | null;
  mode: 'local' | 'byok'; payer: 'user'; chatUrl: string;
}

const BLOCKED_HOSTS = new Set(['metadata.google.internal', 'metadata', 'instance-data']);
function isPrivateOrLoopback(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
function isMetadataHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return BLOCKED_HOSTS.has(h) || h === '169.254.169.254' || h.startsWith('169.254.') || h === 'fd00:ec2::254';
}

/** Validate a user-supplied baseUrl. BYOK: https public only. Local: user's
 *  confirmed endpoint may be private/loopback, metadata never (P2-04/13).
 *  Residual: DNS rebinding on custom BYOK hosts is checked at settings-test
 *  time via safeFetch; routing re-validates the literal host every call. */
export type ValidateBaseUrlResult =
  | { ok: true; baseUrl: string; error?: undefined }
  | { ok: false; baseUrl?: undefined; error: string };
export function validateModelBaseUrl(raw: string, opts: { local?: boolean; confirmedUserEndpoint?: boolean } = {}): ValidateBaseUrlResult {
  let u: URL;
  try { u = new URL(String(raw || '').trim()); } catch { return { ok: false, error: 'baseUrl must be a valid URL' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, error: 'baseUrl must start with http:// or https://' };
  if (u.username || u.password) return { ok: false, error: 'baseUrl must not contain credentials' };
  if (isMetadataHost(u.hostname)) return { ok: false, error: 'baseUrl target is blocked (metadata endpoint)' };
  if (opts.local) {
    if (isPrivateOrLoopback(u.hostname) && !opts.confirmedUserEndpoint) {
      return { ok: false, error: 'user_endpoint_not_confirmed: confirm this is your own local endpoint' };
    }
  } else {
    if (u.protocol !== 'https:') return { ok: false, error: 'baseUrl must be https for BYOK providers' };
    if (isPrivateOrLoopback(u.hostname)) return { ok: false, error: 'baseUrl target is blocked (private/loopback)' };
  }
  return { ok: true, baseUrl: u.toString().replace(/\/+$/, '') };
}

/** Resolve the caller's route or throw model_not_configured. No env reads. */
export function resolveCallerRoute(prefs?: UserAiPreferences | null): CallerRoute {
  if (!prefs) throw new ModelNotConfiguredError();
  if (prefs.mode === 'local') {
    const provider = (prefs.provider || 'ollama').toLowerCase();
    if (provider !== 'ollama') throw new ModelNotConfiguredError(`unsupported_provider: ${provider} for local mode`);
    if (!prefs.baseUrl) throw new ModelNotConfiguredError('local mode needs your own endpoint baseUrl (host Ollama is never used)');
    const v = validateModelBaseUrl(prefs.baseUrl, { local: true, confirmedUserEndpoint: prefs.confirmedUserEndpoint });
    if (!v.ok) throw new ModelNotConfiguredError(v.error);
    if (!prefs.model?.trim()) throw new ModelNotConfiguredError('local mode needs your model id');
    const base = v.baseUrl;
    const chatUrl = base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
    return { provider, baseUrl: base, model: prefs.model.trim(), apiKey: prefs.apiKey || null, mode: 'local', payer: 'user', chatUrl };
  }
  if (prefs.mode !== 'byok') throw new ModelNotConfiguredError();
  const provider = (prefs.provider || '').toLowerCase();
  if (!isSupportedProvider(provider) || provider === 'ollama') {
    throw new ModelNotConfiguredError(`unsupported_provider: ${provider || '(none)'} — supported: ${SUPPORTED_PROVIDERS.join(', ')}`);
  }
  if (!prefs.apiKey) throw new ModelNotConfiguredError(`${provider} needs your own API key`);
  const rawBase = prefs.baseUrl?.trim() || canonicalBaseUrlFor(provider);
  if (!rawBase) throw new ModelNotConfiguredError(`${provider} needs a baseUrl`);
  const v = validateModelBaseUrl(rawBase);
  if (!v.ok) throw new ModelNotConfiguredError(v.error);
  const model = prefs.model?.trim() || canonicalModelFor(provider);
  if (!model) throw new ModelNotConfiguredError(`${provider} needs a model id`);
  const base = v.baseUrl;
  return { provider, baseUrl: base, model, apiKey: prefs.apiKey, mode: 'byok', payer: 'user', chatUrl: `${base}/chat/completions` };
}

const TIER_LITERALS = new Set(['fast', 'pro', 'preview', 'flash', 'flash-lite', 'flash-preview',
  'flash-2.5-flash', 'flash-2.5-flash-lite', 'flash-1.5-flash', 'flash-1.5-flash-lite',
  'flash-3.1-pro', 'flash-3.1-pro-preview', 'flash-2.5-pro', 'flash-2.5-pro-preview',
  'models/flash-2.5-flash', 'models/flash-1.5-flash']);
/** Tier/legacy literals collapse to the canonical (or user-saved) model. */
export function resolveModel(provider: string, model?: string): string {
  const prefs = getUserAiPreferences();
  if (prefs?.model?.trim() && (prefs.provider || '').toLowerCase() === (provider || '').toLowerCase()) return prefs.model.trim();
  const key = (model || '').trim();
  if (!key || TIER_LITERALS.has(key.toLowerCase())) return canonicalModelFor(provider) || key;
  return key;
}
export function routeModel(tier: ModelTier = 'fast', provider: string = LEADJIN_PROVIDER): string {
  return resolveModel(provider, tier);
}

// --- request-scoped caller prefs / identity / item budget (ALS) ---
const aiPreferencesStore = new AsyncLocalStorage<UserAiPreferences | undefined>();
export function setUserAiPreferences(prefs: UserAiPreferences | undefined): void { aiPreferencesStore.enterWith(prefs); }
export function clearUserAiPreferences(): void { aiPreferencesStore.enterWith(undefined); }
export function runWithUserAiPreferences<T>(prefs: UserAiPreferences | undefined, fn: () => T): T {
  return aiPreferencesStore.run(prefs, fn);
}
/** Caller prefs from ALS only. Env BYOK leg removed (founder/host spend). */
export function getUserAiPreferences(): UserAiPreferences | undefined { return aiPreferencesStore.getStore(); }
export function runWithHuntCallerSettings<T>(settings: HuntCallerSettings, fn: () => T): T {
  return runWithUserAiPreferences(settings, fn);
}
/** Hunt gate: route for the hunt caller, or model_not_configured. */
export function getHuntCallerRoute(): CallerRoute { return resolveCallerRoute(getUserAiPreferences()); }

export interface CallerContext { userId: number | null; tenantId: string | null }
const callerContextStore = new AsyncLocalStorage<CallerContext | undefined>();
export function runWithCallerContext<T>(c: CallerContext | undefined, fn: () => T): T { return callerContextStore.run(c, fn); }
export function getCallerContext(): CallerContext | undefined { return callerContextStore.getStore(); }
export function clearCallerContext(): void { callerContextStore.enterWith(undefined); }
export function requireCallerIdentity(): CallerIdentity {
  const userId = getCallerContext()?.userId ?? null;
  if (userId === null || !Number.isInteger(userId) || userId <= 0) throw new UnattributedCallError();
  return { userId, tenantId: getCallerContext()?.tenantId ?? null };
}
export interface ItemBudget { reservation: Reservation; identity: CallerIdentity; denied?: UsageError }
const itemBudgetStore = new AsyncLocalStorage<ItemBudget | undefined>();
export function runWithItemBudget<T>(reservation: Reservation, fn: () => Promise<T>): Promise<T> {
  return itemBudgetStore.run({ reservation, identity: requireCallerIdentity() }, fn);
}
export function getItemBudget(): ItemBudget | undefined { return itemBudgetStore.getStore(); }

export function resolveCallerProvider(): string {
  const prefs = getUserAiPreferences();
  if (!prefs) return 'not_configured';
  return (prefs.provider || (prefs.mode === 'local' ? 'ollama' : '')).toLowerCase() || 'not_configured';
}
export function isCallerModelConfigured(): boolean {
  try { resolveCallerRoute(getUserAiPreferences()); return true; } catch { return false; }
}

// --- dispatch ---
export interface JinModelResult { text: string; model?: string; usage?: { promptTokens: number; completionTokens: number }; fallbackFrom?: string; fallbackReason?: string }
export interface JinModelClient { models: {
  generateContent(params: { model?: string; contents: unknown; config?: Record<string, unknown> }): Promise<JinModelResult>;
  generateContentStream(params: { model?: string; contents: unknown; config?: Record<string, unknown> }): Promise<AsyncIterable<{ text: string; model?: string }>>;
} }
export interface JinModelDeps { fetchImpl?: typeof fetch }

function buildMessages(contents: unknown): Array<{ role: string; content: string }> {
  if (typeof contents === 'string') return [{ role: 'user', content: contents }];
  if (Array.isArray(contents)) {
    const msgs: Array<{ role: string; content: string }> = [];
    for (const item of contents as any[]) {
      if (typeof item === 'string') msgs.push({ role: 'user', content: item });
      else if (item && typeof item === 'object') {
        const text = item.text ?? item.content ??
          (Array.isArray(item.parts) ? item.parts.map((p: any) => p?.text ?? '').join('') : '');
        if (text) msgs.push({ role: item.role === 'model' ? 'assistant' : (item.role || 'user'), content: String(text) });
      }
    }
    if (msgs.length) return msgs;
  }
  return [{ role: 'user', content: JSON.stringify(contents ?? '') }];
}

async function callRoute(route: CallerRoute, params: { contents: unknown; config?: Record<string, unknown> }, fetchImpl: typeof fetch): Promise<JinModelResult> {
  const body: Record<string, unknown> = {
    model: route.model, messages: buildMessages(params.contents), stream: false,
    temperature: typeof params.config?.temperature === 'number' ? params.config.temperature : 0.7,
  };
  if (typeof params.config?.maxTokens === 'number') body.max_tokens = params.config.maxTokens;
  if (typeof params.config?.topP === 'number') body.top_p = params.config.topP;
  if (params.config?.responseMimeType === 'application/json') body.response_format = { type: 'json_object' };
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (route.apiKey) headers.Authorization = `Bearer ${route.apiKey}`;
  if (route.provider === 'openrouter') headers['HTTP-Referer'] = 'https://leadjin.app';
  const res = await fetchImpl(route.chatUrl, {
    method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
    signal: currentItemSignal() ?? AbortSignal.timeout(300_000),
  });
  if (!res.ok) throw new Error(`Provider ${route.provider} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json()) as any;
  const text = data.choices?.[0]?.message?.content || data.message?.content || '';
  if (!text) throw new Error('Provider returned an empty completion');
  const usage = data.usage ? { promptTokens: data.usage.prompt_tokens ?? 0, completionTokens: data.usage.completion_tokens ?? 0 } : undefined;
  return { text, model: data.model || route.model, usage };
}

async function* streamRoute(route: CallerRoute, params: { contents: unknown; config?: Record<string, unknown> }, fetchImpl: typeof fetch): AsyncIterable<{ text: string; model?: string }> {
  const body: Record<string, unknown> = { model: route.model, messages: buildMessages(params.contents), stream: true };
  if (typeof params.config?.maxTokens === 'number') body.max_tokens = params.config.maxTokens;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  if (route.apiKey) headers.Authorization = `Bearer ${route.apiKey}`;
  const res = await fetchImpl(route.chatUrl, {
    method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
    signal: currentItemSignal() ?? AbortSignal.timeout(300_000),
  });
  if (!res.ok || !res.body) throw new Error(`Provider ${route.provider} stream failed (${res.status})`);
  const reader = res.body.getReader(); const decoder = new TextDecoder(); let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n'); buf = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim(); if (!t) continue;
        const payload = t.startsWith('data:') ? t.slice(5).trim() : t;
        if (payload === '[DONE]') return;
        try {
          const parsed = JSON.parse(payload) as any;
          const content = parsed.choices?.[0]?.delta?.content ?? parsed.message?.content;
          if (content) yield { text: content, model: route.model };
        } catch { /* skip malformed chunk */ }
      }
    }
  } finally { reader.releaseLock(); }
}

/** Streaming primitive kept for compat; caller route is the only route. */
export async function* generateContentStream(params: {
  base: string; chatPath: string; model: string; apiKey: string | null;
  messages: Array<{ role: string; content: string }>; config?: Record<string, unknown>;
}): AsyncIterable<{ text: string; model?: string }> {
  const route = resolveCallerRoute(getUserAiPreferences());
  yield* streamRoute(route, { contents: params.messages, config: params.config }, fetch);
}

function readMaxOutputTokens(config?: Record<string, unknown>): number {
  const v = config?.maxTokens ?? config?.max_tokens ?? config?.max_completion_tokens;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/** Usage accounting wrapper (L4.2/L4.4), unchanged contract. */
function withUsageAccounting(inner: JinModelClient, route: CallerRoute): JinModelClient {
  const tracker = getModelUsageTracker();
  if (!tracker) return inner;
  return { models: {
    async generateContent(params) {
      const identity = requireCallerIdentity();
      const maxOut = readMaxOutputTokens(params.config);
      const estimate = estimateCostMicroUsd(estimatePromptTokens(params.contents), maxOut);
      const bucket = getItemBudget();
      if (bucket) {
        const held = tracker.heldMicroUsd(bucket.reservation.id);
        if (estimate > held) {
          try { tracker.topUpItem(bucket.reservation.id, estimate - held); }
          catch (err) { bucket.denied = err instanceof UsageError ? err : new UsageError('budget_exceeded', String(err)); throw err; }
        }
        const started = Date.now();
        try {
          const result = await inner.models.generateContent(params);
          tracker.chargeItem(bucket.reservation.id, {
            provider: route.provider, model: result.model ?? route.model,
            promptTokens: result.usage?.promptTokens ?? estimatePromptTokens(params.contents),
            completionTokens: result.usage?.completionTokens ?? maxOut,
            latencyMs: Date.now() - started, status: 'recorded', estimated: !result.usage, tenantId: identity.tenantId,
          });
          return result;
        } catch (err) { if (err instanceof BudgetExceededError) bucket.denied = err; throw err; }
      }
      const reservation = tracker.reserve(identity, estimate);
      const started = Date.now();
      try {
        const result = await inner.models.generateContent(params);
        tracker.settle(reservation, {
          provider: route.provider, model: result.model ?? route.model,
          promptTokens: result.usage?.promptTokens ?? estimatePromptTokens(params.contents),
          completionTokens: result.usage?.completionTokens ?? maxOut,
          latencyMs: Date.now() - started, status: 'recorded', estimated: !result.usage, tenantId: identity.tenantId,
        } as SettledUsage);
        return result;
      } catch (err) { tracker.release(reservation, err instanceof Error ? err.message : String(err)); throw err; }
    },
    async generateContentStream(params) {
      const identity = requireCallerIdentity();
      const maxOut = readMaxOutputTokens(params.config);
      const estimate = estimateCostMicroUsd(estimatePromptTokens(params.contents), maxOut);
      const reservation = tracker.reserve(identity, estimate);
      const started = Date.now();
      try {
        const stream = await inner.models.generateContentStream(params);
        return (async function* () {
          try {
            for await (const chunk of stream) yield chunk;
            tracker.settle(reservation, {
              provider: route.provider, model: route.model,
              promptTokens: estimatePromptTokens(params.contents), completionTokens: maxOut,
              latencyMs: Date.now() - started, status: 'recorded', estimated: true, tenantId: identity.tenantId,
            } as SettledUsage);
          } catch (err) { tracker.release(reservation, err instanceof Error ? err.message : String(err)); throw err; }
        })();
      } catch (err) { tracker.release(reservation, err instanceof Error ? err.message : String(err)); throw err; }
    },
  } };
}

/**
 * Build the client for the current caller. The legacy explicit-key argument
 * is ignored as a credential: caller settings (ALS) are the only route, so
 * a founder/legacy key passed by old call sites can never spend.
 */
export function createJinModelClient(_legacyUserApiKey?: string, deps: JinModelDeps = {}): JinModelClient {
  const route = resolveCallerRoute(getUserAiPreferences()); // throws model_not_configured, zero dispatch
  const fetchImpl = deps.fetchImpl ?? fetch;
  return withUsageAccounting({ models: {
    async generateContent(params) { return callRoute(route, params, fetchImpl); },
    async generateContentStream(params) { return streamRoute(route, params, fetchImpl); },
  } }, route);
}
export function getJinModel(userApiKey?: string, deps: JinModelDeps = {}): JinModelClient {
  return createJinModelClient(userApiKey, deps);
}

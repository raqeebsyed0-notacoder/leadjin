/**
 * providerHealth.ts — the three-state truth about the model leg (L10.6).
 *
 * `configured: false` alone told an operator nothing: it conflated "the
 * local model is deliberately off" with "a key is missing" with "the provider
 * is configured but down". This module names the state plainly:
 *
 *   - `configured_answering` — usable configuration AND the probe answered.
 *   - `configured_failing`   — usable configuration, probe failed; the last
 *                              error CLASS is named (never a message, which
 *                              can embed URLs or credential material).
 *   - `not_configured`       — off, with `setting` naming the actual env var
 *                              or flag that turns it off and its raw value
 *                              (a flag value like `on`/unset is not a secret;
 *                              a key's value is never read into the report).
 *
 * Pure evaluation is split from the probe so every state is testable without
 * a network. The HTTP handler always answers 200 JSON (the UI reads the body
 * either way); `ready`/`configured` carry the verdict.
 */
import type { RequestHandler } from 'express';
import { resolveCallerRoute, isSupportedProvider, type UserAiPreferences } from './userBrainClient.js';
import { JIN_PROFILE } from '../jin/profile.js';

export type ProviderHealthState = 'configured_answering' | 'configured_failing' | 'not_configured' | 'unknown_provider';

export interface ProviderProbeResult {
  ok: boolean;
  /** Error class only (e.g. ECONNREFUSED, HTTP_500, AbortError). Never a message. */
  errorClass?: string;
}

export interface ProviderHealthInput {
  configuredProvider: string;
  /** Provider that would actually serve calls (after any legitimate fallback). */
  provider: string;
  model: string;
  keyPresent: boolean;
  keyRequired: boolean;
  /** Name (never value) of the env var that must hold this provider's key. */
  keyEnvName: string | null;
  /** Raw LEADJIN_LOCAL_MODEL value as read from the environment ('' when unset). */
  localModelSetting: string;
  nodeEnv: string | undefined;
}

export interface ProviderHealthSetting {
  name: string;
  /** Raw setting value for flags; null when unset or when the value is a secret. */
  value: string | null;
  requiredValue?: string;
}

export interface ProviderHealthReport {
  status: 'ok' | 'not_ready';
  state: ProviderHealthState;
  configuredProvider: string;
  provider: string;
  model: string;
  keyPresent: boolean;
  keyRequired: boolean;
  configured: boolean;
  ready: boolean;
  fallback: boolean;
  setting: ProviderHealthSetting | null;
  reason?: string;
  lastErrorClass?: string;
  payer?: 'user';
  jinProfileVersion?: string;
  baseUrl?: string;
}

const KNOWN_PROVIDERS = new Set(['ollama', 'openrouter', 'together', 'nvidia', 'nous', 'openai', 'custom']);

/** Keep only an error class/code-shaped token; anything else collapses safely. */
export function sanitizeErrorClass(error: unknown): string {
  if (typeof error === 'string') {
    return /^[A-Za-z0-9_.-]{1,64}$/.test(error) ? error : 'probe_failed';
  }
  const candidate =
    (error as { cause?: { code?: unknown }; code?: unknown; name?: unknown } | null)?.cause?.code ??
    (error as { code?: unknown } | null)?.code ??
    (error as { name?: unknown } | null)?.name;
  if (typeof candidate === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(candidate)) return candidate;
  return 'probe_failed';
}

function localAllowed(input: ProviderHealthInput): boolean {
  // Mirrors userBrainClient.localModelEnabled(): opt-in flag, or test runs.
  return input.localModelSetting.trim().toLowerCase() === 'on' || input.nodeEnv === 'test';
}

function notConfigured(
  input: ProviderHealthInput,
  reason: string,
  setting: ProviderHealthSetting,
): ProviderHealthReport {
  return {
    status: 'not_ready',
    state: 'not_configured',
    configuredProvider: input.configuredProvider,
    provider: input.provider,
    model: input.model,
    keyPresent: input.keyPresent,
    keyRequired: input.keyRequired,
    configured: false,
    ready: false,
    fallback: input.provider !== input.configuredProvider,
    setting,
    reason,
  };
}

export function evaluateProviderHealth(
  input: ProviderHealthInput,
  probe: ProviderProbeResult | null,
): ProviderHealthReport {
  if (!KNOWN_PROVIDERS.has(input.configuredProvider)) {
    return { ...notConfigured(input,
      `unknown_provider: "${input.configuredProvider}" is not a supported caller provider`,
      { name: 'provider', value: input.configuredProvider || null }),
      state: 'unknown_provider' as const, jinProfileVersion: JIN_PROFILE.version, payer: 'user' as const };
  }

  if (input.provider === 'ollama' && !localAllowed(input)) {
    const raw = input.localModelSetting.trim();
    return notConfigured(
      input,
      `local_model_disabled: LEADJIN_LOCAL_MODEL is ${raw ? `"${raw}"` : 'unset'} (required: "on") — connect your own model in Settings → AI connection`,
      { name: 'LEADJIN_LOCAL_MODEL', value: raw || null, requiredValue: 'on' },
    );
  }

  if (input.keyRequired && !input.keyPresent) {
    // User brain only: the missing setting is the caller's own key in
    // Settings, never a host/founder env var (keyEnvName is legacy input
    // and must not be named as the thing to set).
    return notConfigured(
      input,
      `provider_key_missing: ${input.provider} requires your own API key in Settings → AI connection`,
      { name: 'ai_connection_api_key', value: null },
    );
  }

  const base: ProviderHealthReport = {
    status: 'not_ready',
    state: 'configured_failing',
    configuredProvider: input.configuredProvider,
    provider: input.provider,
    model: input.model,
    keyPresent: input.keyPresent,
    keyRequired: input.keyRequired,
    configured: true,
    ready: false,
    fallback: input.provider !== input.configuredProvider,
    setting: null,
  };

  if (!probe) {
    return { ...base, lastErrorClass: 'probe_not_run', reason: 'provider_failing: probe not run (probe_not_run)' };
  }
  if (probe.ok) {
    return { ...base, status: 'ok', state: 'configured_answering', ready: true };
  }
  const errorClass = sanitizeErrorClass(probe.errorClass ?? 'probe_failed');
  return { ...base, lastErrorClass: errorClass, reason: `provider_failing: probe failed (${errorClass})` };
}

/**
 * Builds the /api/health/provider handler. The probe runs only when the
 * configuration is usable (an off leg costs no network call), and its result
 * is classified before it can reach the body — messages never escape.
 */
export function createProviderHealthHandler(deps: {
  resolveInput: () => ProviderHealthInput;
  probe: (input: ProviderHealthInput) => Promise<ProviderProbeResult>;
}): RequestHandler {
  return async (_req, res) => {
    const input = deps.resolveInput();
    const preliminary = evaluateProviderHealth(input, null);
    let probe: ProviderProbeResult | null = null;
    if (preliminary.state !== 'not_configured') {
      try {
        const raw = await deps.probe(input);
        probe = raw.ok ? { ok: true } : { ok: false, errorClass: sanitizeErrorClass(raw.errorClass ?? 'probe_failed') };
      } catch (error) {
        probe = { ok: false, errorClass: sanitizeErrorClass(error) };
      }
    }
    res.status(200).json({
      ...evaluateProviderHealth(input, probe),
      timestamp: new Date().toISOString(),
    });
  };
}

/**
 * Caller-scoped health (P2-02/10/11): truth for THIS user from their saved
 * settings only. Host env keys never make a caller configured. Four states:
 * not_configured / unknown_provider / configured_answering / configured_failing.
 */
export function evaluateCallerProviderHealth(
  prefs: UserAiPreferences | null | undefined,
  probe: ProviderProbeResult | null,
): ProviderHealthReport {
  const provider = (prefs?.provider || (prefs?.mode === 'local' ? 'ollama' : '')).toLowerCase();
  const base: ProviderHealthReport = {
    status: 'not_ready', state: 'not_configured',
    configuredProvider: provider || 'not_configured', provider: provider || 'not_configured',
    model: prefs?.model || '', keyPresent: Boolean(prefs?.apiKey), keyRequired: prefs?.mode !== 'local',
    configured: false, ready: false, fallback: false, setting: null,
    payer: 'user', jinProfileVersion: JIN_PROFILE.version, baseUrl: prefs?.baseUrl,
  };
  if (!prefs) return { ...base, reason: 'model_not_configured: connect your own model in Settings → AI connection' };
  if (provider && !isSupportedProvider(provider)) {
    return { ...base, state: 'unknown_provider', reason: `unknown_provider: "${provider}" is not supported` };
  }
  let route;
  try { route = resolveCallerRoute(prefs); }
  catch (e: any) { return { ...base, reason: e?.message ?? 'model_not_configured' }; }
  const configured = { ...base, configured: true, provider: route.provider, configuredProvider: route.provider,
    model: route.model, baseUrl: route.baseUrl, keyPresent: Boolean(route.apiKey) };
  if (!probe) return { ...configured, state: 'configured_failing', lastErrorClass: 'probe_not_run', reason: 'provider_failing: probe not run (probe_not_run)' };
  if (probe.ok) return { ...configured, status: 'ok', state: 'configured_answering', ready: true };
  const errorClass = sanitizeErrorClass(probe.errorClass ?? 'probe_failed');
  return { ...configured, state: 'configured_failing', lastErrorClass: errorClass, reason: `provider_failing: probe failed (${errorClass})` };
}

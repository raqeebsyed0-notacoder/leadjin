/**
 * AiConnectionSettings — Settings > AI.
 *
 * Lets a signed-in user point LeadJin at their own model in one of two modes,
 * presented as two mandatory tabs:
 *
 *   1. API key  — pick a provider, confirm its base URL, name the model and
 *                 paste a key. The key field is write-only: the server never
 *                 returns it, so it is never populated from a GET. When a key
 *                 is already stored we show "Key saved" and leave the field
 *                 empty.
 *   2. Local model — an OpenAI-compatible server on this machine (Ollama by
 *                 default), with Detect listing the models the catalogue
 *                 endpoint reports.
 *
 * Test never guesses: it POSTs /api/settings/model/test and renders the real
 * answer — green with the model and latency, red with the provider's own
 * message. A missing test endpoint (404) says the test is unavailable instead
 * of pretending the connection worked.
 *
 * The key is never logged, echoed, or stored in state after a successful save.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, KeyRound, Loader2, Save, Search, Server } from 'lucide-react';
import { i18n } from '../services/i18n';
import { ProviderHealthPanel } from './ProviderHealth';

export type ModelMode = 'byok' | 'local';

export type Provider =
  | 'nous'
  | 'openai'
  | 'openrouter'
  | 'anthropic'
  | 'together'
  | 'nvidia'
  | 'custom';

export interface ModelSettingsStatus {
  mode: ModelMode;
  provider?: string;
  hasKey?: boolean;
  updatedAt?: string;
}

export interface ModelTestResult {
  ok: boolean;
  model?: string | null;
  latencyMs?: number | null;
  error?: string | null;
}

export interface AiConnectionSettingsProps {
  authToken: string;
}

const LOCAL_BASE_URL = 'http://localhost:11434';
const LOCAL_MODEL = 'gemma4:e4b';

interface ProviderOption {
  value: Provider;
  /** i18n key for the label; proper nouns stay in the translation table. */
  labelKey: string;
  defaultBaseUrl: string;
}

const PROVIDERS: ProviderOption[] = [
  { value: 'nous', labelKey: 'aiProviderNous', defaultBaseUrl: 'https://inference-api.nousresearch.com/v1' },
  { value: 'openai', labelKey: 'aiProviderOpenai', defaultBaseUrl: 'https://api.openai.com/v1' },
  { value: 'openrouter', labelKey: 'aiProviderOpenrouter', defaultBaseUrl: 'https://openrouter.ai/api/v1' },
  { value: 'anthropic', labelKey: 'aiProviderAnthropic', defaultBaseUrl: 'https://api.anthropic.com/v1' },
  { value: 'together', labelKey: 'aiProviderTogether', defaultBaseUrl: 'https://api.together.xyz/v1' },
  { value: 'nvidia', labelKey: 'aiProviderNvidia', defaultBaseUrl: 'https://integrate.api.nvidia.com/v1' },
  { value: 'custom', labelKey: 'aiProviderCustom', defaultBaseUrl: '' },
];

const providerOption = (value: Provider): ProviderOption =>
  PROVIDERS.find((option) => option.value === value) ?? PROVIDERS[PROVIDERS.length - 1];

const providerLabel = (value: Provider): string => i18n.t(providerOption(value).labelKey);

/** Accepts the catalogue's several plausible shapes and returns model ids. */
function extractModelIds(data: unknown): string[] {
  if (Array.isArray(data)) {
    return data
      .map((entry) => {
        if (typeof entry === 'string') return entry.trim();
        if (entry && typeof entry === 'object') {
          const candidate = entry as Record<string, unknown>;
          const id = candidate.id ?? candidate.name ?? candidate.model ?? candidate.modelId;
          return typeof id === 'string' ? id.trim() : '';
        }
        return '';
      })
      .filter((id) => id.length > 0);
  }
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    for (const key of ['models', 'data', 'result', 'items']) {
      const ids = extractModelIds(record[key]);
      if (ids.length > 0) return ids;
    }
    // Provider-keyed catalogue: prefer the local provider's list.
    for (const key of ['ollama', 'local', 'lmstudio', 'openai']) {
      const ids = extractModelIds(record[key]);
      if (ids.length > 0) return ids;
    }
    for (const value of Object.values(record)) {
      const ids = extractModelIds(value);
      if (ids.length > 0) return ids;
    }
  }
  return [];
}

const inputClass =
  'w-full glass rounded-xl px-4 py-3 text-sm outline-none focus:border-app-accent transition-all';

const labelClass = 'type-caption font-bold uppercase tracking-widest opacity-40 block mb-2';

export default function AiConnectionSettings({ authToken }: AiConnectionSettingsProps) {
  const [mode, setMode] = useState<ModelMode>('byok');
  const [provider, setProvider] = useState<Provider>('openai');
  const [baseUrl, setBaseUrl] = useState(providerOption('openai').defaultBaseUrl);
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [keySaved, setKeySaved] = useState(false);

  const [localBaseUrl, setLocalBaseUrl] = useState(LOCAL_BASE_URL);
  const [localModel, setLocalModel] = useState(LOCAL_MODEL);
  const [detectedModels, setDetectedModels] = useState<string[] | null>(null);
  const [detectError, setDetectError] = useState<string | null>(null);
  const [detecting, setDetecting] = useState(false);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ModelTestResult | null>(null);
  const [testUnavailable, setTestUnavailable] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const authHeaders = useCallback(
    () => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` }),
    [authToken],
  );

  // Load the caller's stored mode. The apiKey is never part of this response.
  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch('/api/settings/model', { headers: { Authorization: `Bearer ${authToken}` } });
        if (!res.ok) return;
        const data = (await res.json()) as ModelSettingsStatus | null;
        if (cancelled || !data || typeof data !== 'object') return;

        const nextMode: ModelMode = data.mode === 'local' ? 'local' : 'byok';
        setMode(nextMode);

        if (nextMode === 'byok') {
          const savedProvider = typeof data.provider === 'string' && data.provider
            ? (data.provider as Provider)
            : 'openai';
          const known = PROVIDERS.some((option) => option.value === savedProvider);
          setProvider(known ? savedProvider : 'custom');
          setBaseUrl(known ? providerOption(savedProvider).defaultBaseUrl : '');
          setKeySaved(data.hasKey === true);
        } else {
          setKeySaved(false);
          setLocalBaseUrl(LOCAL_BASE_URL);
          setLocalModel(LOCAL_MODEL);
        }
      } catch {
        // Unreachable on first run: stay on the defaults rather than block the screen.
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authToken]);

  const buildBody = useCallback(
    () =>
      mode === 'byok'
        ? { mode: 'byok' as const, provider, baseUrl, model: model.trim() }
        : { mode: 'local' as const, baseUrl: localBaseUrl.trim(), model: localModel.trim() },
    [mode, provider, baseUrl, model, localBaseUrl, localModel],
  );

  const save = async () => {
    setError(null);
    setNotice(null);

    if (mode === 'byok') {
      if (!model.trim()) {
        setError(i18n.t('aiModelRequired'));
        return;
      }
      // The backend stores a key only when one is supplied, and will not accept
      // an empty one, so a save always needs the key in the field.
      if (!apiKey.trim()) {
        setError(i18n.t('aiKeyRequired'));
        return;
      }
    } else if (!localModel.trim()) {
      setError(i18n.t('aiModelRequired'));
      return;
    }

    setSaving(true);
    try {
      const body = mode === 'byok'
        ? { ...buildBody(), apiKey: apiKey.trim() }
        : buildBody();
      const res = await fetch('/api/settings/model', { method: 'PUT', headers: authHeaders(), body: JSON.stringify(body) });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setError(typeof data?.error === 'string' && data.error ? data.error : i18n.t('aiSaveError'));
        return;
      }
      setKeySaved(true);
      setApiKey(''); // The key stays on the server; never keep it in the field.
      setNotice(i18n.t('aiSaveSuccess'));
    } catch {
      setError(i18n.t('aiSaveError'));
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setError(null);
    setNotice(null);
    setTestResult(null);
    setTestUnavailable(false);
    setTesting(true);

    try {
      const res = await fetch('/api/settings/model/test', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(buildBody()),
      });

      if (res.status === 404 || res.status === 405) {
        setTestUnavailable(true);
        return;
      }

      const data = (await res.json().catch(() => null)) as ModelTestResult | null;
      if (!data || typeof data !== 'object') {
        setTestResult({ ok: false, error: i18n.t('aiTestMalformed') });
        return;
      }
      setTestResult({
        ok: data.ok === true,
        model: typeof data.model === 'string' ? data.model : null,
        latencyMs: typeof data.latencyMs === 'number' ? data.latencyMs : null,
        error: typeof data.error === 'string' ? data.error : null,
      });
    } catch {
      setTestResult({ ok: false, error: i18n.t('aiTestNetworkError') });
    } finally {
      setTesting(false);
    }
  };

  const detect = async () => {
    setDetecting(true);
    setDetectError(null);
    setDetectedModels(null);
    try {
      const res = await fetch('/api/settings/models', { headers: { Authorization: `Bearer ${authToken}` } });
      if (!res.ok) {
        setDetectError(i18n.t('aiCatalogUnavailable'));
        return;
      }
      const data: unknown = await res.json().catch(() => null);
      const ids = extractModelIds(data);
      if (ids.length === 0) {
        setDetectedModels([]);
        setDetectError(null);
        return;
      }
      setDetectedModels(ids);
    } catch {
      setDetectError(i18n.t('aiCatalogUnavailable'));
    } finally {
      setDetecting(false);
    }
  };

  const selectDetectedModel = (value: string) => {
    setLocalModel(value);
    setDetectedModels(null);
  };

  const actions = (
    <div className="flex flex-col sm:flex-row gap-3 pt-2">
      <button
        type="button"
        onClick={runTest}
        disabled={testing}
        className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl text-xs font-bold uppercase tracking-widest border border-app-border glass hover:bg-app-accent/10 transition-all disabled:opacity-40"
      >
        {testing ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />}
        {testing ? i18n.t('aiTesting') : i18n.t('aiTest')}
      </button>
      <button
        type="button"
        onClick={save}
        disabled={saving}
        className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl text-xs font-bold uppercase tracking-widest bg-app-accent text-app-bg hover:opacity-90 transition-all disabled:opacity-40"
      >
        {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
        {saving ? i18n.t('aiSaving') : i18n.t('aiSave')}
      </button>
    </div>
  );

  const testPanel = (
    <div className="space-y-3">
      {testUnavailable && (
        <div className="p-4 rounded-2xl border u-border-warning-soft u-bg-warning-soft flex items-start gap-3">
          <AlertCircle size={18} className="u-text-warning shrink-0 mt-0.5" />
          <p className="text-sm">{i18n.t('aiTestUnavailable')}</p>
        </div>
      )}
      {testResult && (
        <div
          className={`p-4 rounded-2xl border flex items-start gap-3 ${
            testResult.ok
              ? 'u-border-success-soft u-bg-success-soft'
              : 'u-border-danger-soft u-bg-danger-soft'
          }`}
        >
          {testResult.ok ? (
            <CheckCircle2 size={18} className="u-text-success shrink-0 mt-0.5" />
          ) : (
            <AlertCircle size={18} className="u-text-danger shrink-0 mt-0.5" />
          )}
          <div className="space-y-1 min-w-0">
            <p className={`type-caption font-bold uppercase tracking-widest ${testResult.ok ? 'u-text-success' : 'u-text-danger'}`}>
              {testResult.ok ? i18n.t('aiConnected') : i18n.t('aiTestFailed')}
            </p>
            {testResult.ok ? (
              <p className="text-sm">
                {testResult.model ? `${testResult.model} · ` : ''}
                {testResult.latencyMs !== null && testResult.latencyMs !== undefined
                  ? `${testResult.latencyMs} ms`
                  : ''}
              </p>
            ) : (
              <p className="text-sm break-words">{testResult.error || i18n.t('aiTestError')}</p>
            )}
          </div>
        </div>
      )}
      {!testResult && !testUnavailable && (
        <p className="type-caption opacity-40">{i18n.t('aiTestHint')}</p>
      )}
    </div>
  );

  const apiKeyPanel = (
    <div className="glass p-6 md:p-8 rounded-[24px] space-y-6">
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <label className={labelClass} htmlFor="ai-provider">{i18n.t('aiProviderLabel')}</label>
          {keySaved && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full type-caption font-bold uppercase tracking-widest u-bg-success-soft u-text-success border u-border-success-soft">
              <KeyRound size={12} /> {i18n.t('aiKeySaved')}
            </span>
          )}
        </div>
        <select
          id="ai-provider"
          value={provider}
          onChange={(event) => {
            const next = event.target.value as Provider;
            setProvider(next);
            setBaseUrl(providerOption(next).defaultBaseUrl);
            setTestResult(null);
          }}
          className={`${inputClass} ${keySaved ? 'opacity-100' : ''}`}
        >
          {PROVIDERS.map((option) => (
            <option key={option.value} value={option.value}>{providerLabel(option.value)}</option>
          ))}
        </select>
      </div>

      <div className="space-y-2">
        <label className={labelClass} htmlFor="ai-base-url">{i18n.t('aiBaseUrlLabel')}</label>
        <input
          id="ai-base-url"
          type="url"
          value={baseUrl}
          onChange={(event) => { setBaseUrl(event.target.value); setTestResult(null); }}
          placeholder={i18n.t('aiBaseUrlPlaceholder')}
          className={`${inputClass} font-mono`}
        />
      </div>

      <div className="space-y-2">
        <label className={labelClass} htmlFor="ai-model">{i18n.t('aiModelLabel')}</label>
        <input
          id="ai-model"
          type="text"
          value={model}
          onChange={(event) => { setModel(event.target.value); setTestResult(null); }}
          placeholder={i18n.t('aiModelPlaceholder')}
          className={`${inputClass} font-mono`}
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <label className={labelClass} htmlFor="ai-api-key">{i18n.t('aiApiKeyFieldLabel')}</label>
          {keySaved && <span className="type-caption opacity-40">{i18n.t('aiKeySavedNote')}</span>}
        </div>
        <input
          id="ai-api-key"
          type="password"
          autoComplete="new-password"
          value={apiKey}
          onChange={(event) => { setApiKey(event.target.value); setTestResult(null); }}
          placeholder={i18n.t('aiApiKeyPlaceholder')}
          className={`${inputClass} font-mono`}
        />
        <p className="type-caption opacity-40 leading-relaxed">{i18n.t('aiApiKeyHint')}</p>
      </div>

      {testPanel}
      {actions}
    </div>
  );

  const localPanel = (
    <div className="glass p-6 md:p-8 rounded-[24px] space-y-6">
      <div className="space-y-2">
        <label className={labelClass} htmlFor="ai-local-base-url">{i18n.t('aiLocalBaseUrlLabel')}</label>
        <input
          id="ai-local-base-url"
          type="url"
          value={localBaseUrl}
          onChange={(event) => { setLocalBaseUrl(event.target.value); setTestResult(null); }}
          placeholder={i18n.t('aiLocalBaseUrlPlaceholder')}
          className={`${inputClass} font-mono`}
        />
        <p className="type-caption opacity-40 leading-relaxed">{i18n.t('aiLocalHint')}</p>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <label className={labelClass} htmlFor="ai-local-model">{i18n.t('aiLocalModelLabel')}</label>
          <button
            type="button"
            onClick={detect}
            disabled={detecting}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl type-caption font-bold uppercase tracking-widest border border-app-border glass hover:bg-app-accent/10 transition-all disabled:opacity-40"
          >
            {detecting ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />}
            {detecting ? i18n.t('aiDetecting') : i18n.t('aiDetect')}
          </button>
        </div>
        <input
          id="ai-local-model"
          type="text"
          value={localModel}
          onChange={(event) => { setLocalModel(event.target.value); setTestResult(null); }}
          placeholder={i18n.t('aiLocalModelPlaceholder')}
          className={`${inputClass} font-mono`}
        />
      </div>

      {detectedModels !== null && detectedModels.length === 0 && (
        <div className="flex items-start gap-3 rounded-2xl border border-app-border glass px-4 py-3">
          <Search size={16} className="mt-0.5 shrink-0 opacity-40" aria-hidden="true" />
          <div className="space-y-1">
            <p className={labelClass}>{i18n.t('aiDetectedModels')}</p>
            <p className="text-sm">{i18n.t('aiNoModels')}</p>
          </div>
        </div>
      )}
      {detectedModels && detectedModels.length > 0 && (
        <div className="space-y-3">
          <p className={labelClass}>{i18n.t('aiDetectedModels')}</p>
          <div className="flex flex-wrap gap-2">
            {detectedModels.slice(0, 24).map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => selectDetectedModel(id)}
                className="px-3 py-2 rounded-xl type-caption font-mono border border-app-border glass hover:bg-app-accent/10 transition-all text-start"
              >
                {id}
              </button>
            ))}
          </div>
          {detectedModels.length > 24 && (
            <p className="type-caption opacity-40">
              {i18n.t('aiDetectedModels')} ({detectedModels.length})
            </p>
          )}
        </div>
      )}
      {detectError && (
        <div className="p-4 rounded-2xl border u-border-warning-soft u-bg-warning-soft">
          <p className="text-sm">{detectError}</p>
        </div>
      )}

      {testPanel}
      {actions}
    </div>
  );

  if (loading) {
    return (
      <div className="glass p-8 rounded-[32px] flex items-center gap-3">
        <Loader2 size={16} className="animate-spin" />
        <p className="type-caption opacity-40">{i18n.t('aiLoading')}</p>
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <div className="space-y-2">
        <div className="flex items-center gap-3">
          <Server className="text-app-accent" size={20} />
          <h3 className="text-xl font-light">{i18n.t('aiSectionTitle')}</h3>
        </div>
        <p className="type-caption opacity-40 leading-relaxed max-w-2xl">{i18n.t('aiSectionSubtitle')}</p>
      </div>

      <ProviderHealthPanel />

      <div role="tablist" aria-label={i18n.t('aiTabsLabel')} className="grid grid-cols-1 sm:grid-cols-2 gap-1 p-1 glass rounded-2xl">
        <button
          type="button"
          role="tab"
          id="ai-tab-byok"
          aria-selected={mode === 'byok'}
          aria-controls="ai-panel-byok"
          onClick={() => { setMode('byok'); setTestResult(null); }}
          className={`px-4 py-3 rounded-xl text-sm font-bold transition-all flex items-center justify-center gap-2 ${
            mode === 'byok' ? 'bg-app-accent text-app-bg shadow-sm' : 'opacity-60 hover:opacity-100'
          }`}
        >
          <KeyRound size={16} /> {i18n.t('aiTabApiKey')}
        </button>
        <button
          type="button"
          role="tab"
          id="ai-tab-local"
          aria-selected={mode === 'local'}
          aria-controls="ai-panel-local"
          onClick={() => { setMode('local'); setTestResult(null); }}
          className={`px-4 py-3 rounded-xl text-sm font-bold transition-all flex items-center justify-center gap-2 ${
            mode === 'local' ? 'bg-app-accent text-app-bg shadow-sm' : 'opacity-60 hover:opacity-100'
          }`}
        >
          <Server size={16} /> {i18n.t('aiTabLocal')}
        </button>
      </div>

      {mode === 'byok' ? (
        <div
          role="tabpanel"
          id="ai-panel-byok"
          aria-labelledby="ai-tab-byok"
          tabIndex={0}
          className="focus:outline-none"
        >
          {apiKeyPanel}
        </div>
      ) : (
        <div
          role="tabpanel"
          id="ai-panel-local"
          aria-labelledby="ai-tab-local"
          tabIndex={0}
          className="focus:outline-none"
        >
          {localPanel}
        </div>
      )}

      {error && (
        <div className="p-4 rounded-2xl border u-border-danger-soft u-bg-danger-soft flex items-start gap-3">
          <AlertCircle size={18} className="u-text-danger shrink-0 mt-0.5" />
          <p className="text-sm break-words">{error}</p>
        </div>
      )}
      {notice && !error && (
        <div className="p-4 rounded-2xl border u-border-success-soft u-bg-success-soft flex items-start gap-3">
          <CheckCircle2 size={18} className="u-text-success shrink-0 mt-0.5" />
          <p className="text-sm">{notice}</p>
        </div>
      )}
    </div>
  );
}
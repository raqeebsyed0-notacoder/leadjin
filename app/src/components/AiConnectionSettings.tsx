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
import { EmptyState } from './EmptyState';
import { api } from '@/src/api/client';

export type ModelMode = 'nous' | 'byok' | 'local';

export type Provider =
  | 'nous'
  | 'openai'
  | 'openrouter'
  | 'together'
  | 'nvidia'
  | 'custom';

export interface ModelSettingsStatus {
  mode: ModelMode | string;
  provider?: string;
  baseUrl?: string;
  model?: string;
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

const LOCAL_BASE_URL = ''; // user supplies + confirms their own endpoint; no host default
const LOCAL_MODEL = '';
const NOUS_BASE_URL = 'https://inference-api.nousresearch.com/v1';
const NOUS_FREE_MODEL = 'upstage/solar-mini-4-5:free';

interface ProviderOption {
  value: Provider;
  /** i18n key for the label; proper nouns stay in the translation table. */
  labelKey: string;
  defaultBaseUrl: string;
}

// Canonical caller providers only (mirrors userBrainClient PROVIDER_DEFAULTS).
// No direct Google AI, no gateway, no founder provider.
const PROVIDERS: ProviderOption[] = [
  { value: 'openrouter', labelKey: 'aiProviderOpenrouter', defaultBaseUrl: 'https://openrouter.ai/api/v1' },
  { value: 'together', labelKey: 'aiProviderTogether', defaultBaseUrl: 'https://api.together.xyz/v1' },
  { value: 'nvidia', labelKey: 'aiProviderNvidia', defaultBaseUrl: 'https://integrate.api.nvidia.com/v1' },
  { value: 'openai', labelKey: 'aiProviderOpenai', defaultBaseUrl: 'https://api.openai.com/v1' },
  { value: 'custom', labelKey: 'aiProviderCustom', defaultBaseUrl: '' },
];

const providerOption = (value: Provider): ProviderOption =>
  PROVIDERS.find((option) => option.value === value) ?? PROVIDERS[PROVIDERS.length - 1];

const providerLabel = (value: Provider): string => {
  const label = i18n.t(providerOption(value).labelKey);
  return label === providerOption(value).labelKey ? String(value) : label;
};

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
  const [mode, setMode] = useState<ModelMode>('nous');
  const [provider, setProvider] = useState<Provider>('openai');
  const [baseUrl, setBaseUrl] = useState(providerOption('openai').defaultBaseUrl);
  const [model, setModel] = useState('');
  const [nousModel, setNousModel] = useState(NOUS_FREE_MODEL);
  const [savedStatus, setSavedStatus] = useState<ModelSettingsStatus | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [keySaved, setKeySaved] = useState(false);

  const [localBaseUrl, setLocalBaseUrl] = useState(LOCAL_BASE_URL);
  const [localModel, setLocalModel] = useState(LOCAL_MODEL);
  const [confirmedUserEndpoint, setConfirmedUserEndpoint] = useState(false);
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

  // Load the caller's stored mode. The apiKey is never part of this response.
  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const data = (await api.get('/api/settings/model')) as ModelSettingsStatus | null;
        if (cancelled || !data || typeof data !== 'object') { if (!cancelled) setMode('nous'); return; }
        setSavedStatus(data);
        if (data.provider === 'nous' || data.mode === 'nous') {
          setMode('nous');
          if (data.model) setNousModel(data.model);
          setKeySaved(data.hasKey === true);
        } else if (data.mode === 'local' && (data.model || data.baseUrl)) {
          setMode('local');
          setKeySaved(false);
          if (data.baseUrl) setLocalBaseUrl(data.baseUrl);
          if (data.model) setLocalModel(data.model);
          if ((data as any).confirmedUserEndpoint) setConfirmedUserEndpoint(true);
        } else if (data.hasKey || data.provider) {
          setMode('byok');
          const savedProvider = (data.provider || 'openai') as Provider;
          const known = PROVIDERS.some((option) => option.value === savedProvider);
          setProvider(known ? savedProvider : 'custom');
          setBaseUrl(data.baseUrl || (known ? providerOption(savedProvider).defaultBaseUrl : ''));
          if (data.model) setModel(data.model);
          setKeySaved(data.hasKey === true);
        } else {
          setMode('nous');
        }
      } catch {
        if (!cancelled) setMode('nous');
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
      mode === 'nous'
        ? { mode: 'byok' as const, provider: 'nous', baseUrl: NOUS_BASE_URL, model: nousModel.trim() }
        : mode === 'byok'
          ? { mode: 'byok' as const, provider, baseUrl, model: model.trim() }
          : { mode: 'local' as const, baseUrl: localBaseUrl.trim(), model: localModel.trim(), confirmedUserEndpoint },
    [mode, provider, baseUrl, model, nousModel, localBaseUrl, localModel, confirmedUserEndpoint],
  );

  const save = async () => {
    setError(null);
    setNotice(null);

    if (mode === 'nous') {
      if (!nousModel.trim()) { setError(i18n.t('aiModelRequired')); return; }
      if (!apiKey.trim() && !keySaved) { setError(i18n.t('aiKeyRequired')); return; }
    } else if (mode === 'byok') {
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
    } else if (!localBaseUrl.trim() || !confirmedUserEndpoint) {
      setError('Supply your own local endpoint and confirm it is yours. Host models are never used.');
      return;
    } else if (!localModel.trim()) {
      setError(i18n.t('aiModelRequired'));
      return;
    }

    setSaving(true);
    try {
      const body = mode === 'local'
        ? buildBody()
        : { ...buildBody(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) };
      await api.put('/api/settings/model', body);
      setSavedStatus({ ...buildBody(), hasKey: mode !== 'local' });
      setKeySaved(mode !== 'local');
      setApiKey(''); // The key stays on the server; never keep it in the field.
      setNotice(i18n.t('aiSaveSuccess'));
    } catch (err: any) {
      setError(typeof err?.message === 'string' ? err.message : i18n.t('aiSaveError'));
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
      let data: ModelTestResult | null = null;
      try {
        data = await api.post('/api/settings/model/test', { ...buildBody(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
      } catch (err: any) {
        if (err.status === 404 || err.status === 405) {
          setTestUnavailable(true);
          return;
        }
        setTestResult({ ok: false, error: i18n.t('aiTestNetworkError') });
        return;
      }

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
      // Detect probes the user's own confirmed endpoint through the test
      // route, which returns its model list. The provider catalogue is not
      // a local model list and is never used as one.
      const data: unknown = await api.post('/api/settings/model/test', {
        mode: 'local', baseUrl: localBaseUrl.trim(), model: localModel.trim(), confirmedUserEndpoint,
      });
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

  const isAr = (i18n as any).locale === 'ar';
  const nousPanel = (
    <div className="glass p-6 md:p-8 rounded-[24px] space-y-6">
      <div className="space-y-2">
        <h4 className="text-base font-bold">{isAr ? 'التسجيل الموجّه في Nous Portal' : 'Guided Nous Portal signup'}</h4>
        <ol className="list-decimal ms-5 space-y-2 text-sm opacity-80 leading-relaxed">
          <li>{isAr ? 'أنشئ حسابك الخاص في Nous Portal.' : 'Create your own Nous Portal account.'} <a className="text-app-accent underline" href="https://portal.nousresearch.com" target="_blank" rel="noopener noreferrer">{isAr ? 'افتح Nous Portal' : 'Open Nous Portal'}</a></li>
          <li>{isAr ? 'ابدأ على نموذج Solar Mini 4.5 المجاني وجرّب Jin بعميل محتمل مجاني.' : 'Start on the free Solar Mini 4.5 model and prove Jin with a free lead.'}</li>
          <li>{isAr ? 'عندما تقتنع، اشترك بنفسك في Nous مقابل $20 شهرياً لنموذج أقوى. يعمل Jin على اشتراكك أنت.' : 'When satisfied, take your own $20/month Nous subscription for a stronger model. Jin runs on your subscription, never the founder\'s.'}</li>
          <li>{isAr ? 'الصق مفتاح Nous الخاص بك هنا، ثم اختبر واحفظ.' : 'Paste your own Nous key here, then test and save.'}</li>
        </ol>
        {keySaved && mode === 'nous' && <p className="type-caption u-text-success font-bold uppercase tracking-widest">{i18n.t('aiKeySaved')}</p>}
      </div>
      <div className="space-y-2">
        <label className={labelClass} htmlFor="ai-nous-model">{i18n.t('aiModelLabel')}</label>
        <input id="ai-nous-model" type="text" value={nousModel} onChange={(e) => { setNousModel(e.target.value); setTestResult(null); }} className={`${inputClass} font-mono`} />
        <p className="type-caption opacity-40">{isAr ? 'النموذج المجاني للبداية: Solar Mini 4.5. عدّله إلى معرف النموذج الدقيق في حسابك إن اختلف.' : 'Free starting model: Solar Mini 4.5. Edit to the exact model id in your Nous account if it differs.'}</p>
      </div>
      <div className="space-y-2">
        <label className={labelClass} htmlFor="ai-nous-key">{i18n.t('aiApiKeyFieldLabel')}</label>
        <input id="ai-nous-key" type="password" autoComplete="new-password" value={apiKey} onChange={(e) => { setApiKey(e.target.value); setTestResult(null); }} placeholder={i18n.t('aiApiKeyPlaceholder')} className={`${inputClass} font-mono`} />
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
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={confirmedUserEndpoint}
            onChange={(event) => { setConfirmedUserEndpoint(event.target.checked); setTestResult(null); }} />
          <span>This is my own local endpoint</span>
        </label>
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
        <EmptyState
          compact
          title={i18n.t('aiDetectedModels')}
          description={i18n.t('aiNoModels')}
        />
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

      <div role="status" className="glass p-4 rounded-2xl text-sm">
        {savedStatus && (savedStatus.hasKey || savedStatus.mode === 'local')
          ? `${isAr ? 'متصل عبر' : 'Connected via'} ${savedStatus.provider || savedStatus.mode}${savedStatus.model ? ` · ${savedStatus.model}` : ''}`
          : (isAr ? 'غير متصل بعد. اربط Nous أو مفتاح API أو نموذجاً محلياً لتشغيل Jin.' : 'Not connected yet. Connect Nous, an API key, or a local model to run Jin.')}
      </div>

      <div role="tablist" aria-label={i18n.t('aiTabsLabel')} className="grid grid-cols-1 sm:grid-cols-3 gap-1 p-1 glass rounded-2xl">
        <button
          type="button"
          role="tab"
          id="ai-tab-nous"
          aria-selected={mode === 'nous'}
          aria-controls="ai-panel-nous"
          onClick={() => { setMode('nous'); setTestResult(null); }}
          className={`px-4 py-3 rounded-xl text-sm font-bold transition-all flex items-center justify-center gap-2 ${
            mode === 'nous' ? 'bg-app-accent text-app-bg shadow-sm' : 'opacity-60 hover:opacity-100'
          }`}
        >
          <KeyRound size={16} /> Nous Portal
        </button>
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

      {mode === 'nous' ? (
        <div role="tabpanel" id="ai-panel-nous" aria-labelledby="ai-tab-nous" tabIndex={0} className="focus:outline-none">
          {nousPanel}
        </div>
      ) : mode === 'byok' ? (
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
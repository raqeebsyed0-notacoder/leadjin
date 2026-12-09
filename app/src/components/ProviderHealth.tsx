/**
 * ProviderHealth — the runtime AI model truth, read from GET /api/health/provider.
 *
 * The endpoint is the only source for model readiness. It answers
 * `{ ready: boolean, reason?: string, provider?, model? }`.
 *
 * Rules, so the UI can never claim a readiness the runtime did not report:
 *  - ready === true  -> ready (render provider/model when present)
 *  - ready === false -> not ready, and the server's `reason` verbatim
 *  - ready missing/not boolean, or the call fails -> unavailable, never ready
 *
 * `DEFAULT_NOT_READY_REASON` is the reason the runtime emits for the local
 * model being blocked in production. It is shown only when a not-ready
 * payload omits `reason`; the server's own `reason` always wins.
 *
 * Used by the AI connection surface (AutopilotHome) and Settings > AI
 * (AiConnectionSettings).
 */

import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import { i18n } from '../services/i18n';

export interface ProviderHealth {
  status?: string;
  provider?: string;
  model?: string;
  configured?: boolean;
  ready?: boolean;
  reason?: string;
  [key: string]: unknown;
}

export type ProviderHealthState = 'loading' | 'ready' | 'not-ready' | 'unavailable';

export interface ProviderHealthResult {
  health: ProviderHealth | null;
  state: ProviderHealthState;
}

export const DEFAULT_NOT_READY_REASON =
  'local_model_disabled: connect your own model in Settings → AI connection';

const COPY = {
  en: {
    loading: 'Checking model status…',
    notReadyTitle: 'AI model not ready',
    unavailableTitle: 'AI model status unavailable',
    unavailableHint:
      'The runtime did not report a ready model. Do not treat the model as ready.',
    readyHint: (provider: string, model: string) =>
      `Serving ${provider || 'the configured provider'}${model ? ` / ${model}` : ''}.`,
  },
  ar: {
    loading: 'جارٍ التحقق من حالة النموذج…',
    notReadyTitle: 'النموذج الذكي غير جاهز',
    unavailableTitle: 'حالة النموذج الذكي غير متاحة',
    unavailableHint:
      'لم يُبلّغ وقت التشغيل عن نموذج جاهز. لا تعتبر النموذج جاهزاً.',
    readyHint: (provider: string, model: string) =>
      `يُشغّل ${provider || 'المزوّد المُعد'}${model ? ` / ${model}` : ''}.`,
  },
} as const;

const copyForLocale = () => (i18n.locale === 'ar' ? COPY.ar : COPY.en);

export function useProviderHealth(): ProviderHealthResult {
  const [health, setHealth] = useState<ProviderHealth | null>(null);
  const [state, setState] = useState<ProviderHealthState>('loading');

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch('/api/health/provider');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as ProviderHealth;
        if (cancelled) return;
        setHealth(data);
        if (data.ready === true) setState('ready');
        else if (data.ready === false) setState('not-ready');
        else setState('unavailable');
      } catch {
        if (!cancelled) setState('unavailable');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return { health, state };
}

export function ProviderHealthPanel() {
  const { health, state } = useProviderHealth();
  const copy = copyForLocale();

  if (state === 'loading') {
    return (
      <div className="flex items-center gap-2 rounded-2xl border border-app-border glass px-4 py-3 text-xs opacity-60">
        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
        <span>{copy.loading}</span>
      </div>
    );
  }

  if (state === 'not-ready') {
    const reason =
      typeof health?.reason === 'string' && health.reason.trim()
        ? health.reason
        : DEFAULT_NOT_READY_REASON;

    return (
      <div
        role="alert"
        className="flex items-start gap-3 rounded-2xl border border-app-border u-bg-warning-soft px-4 py-3"
      >
        <AlertTriangle size={16} className="mt-0.5 shrink-0 u-text-warning" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <p className="type-caption font-bold uppercase tracking-widest opacity-60">
            {copy.notReadyTitle}
          </p>
          <p className="text-sm break-words">{reason}</p>
        </div>
      </div>
    );
  }

  if (state === 'unavailable') {
    return (
      <div
        role="status"
        className="flex items-start gap-3 rounded-2xl border border-app-border glass px-4 py-3"
      >
        <AlertTriangle size={16} className="mt-0.5 shrink-0 opacity-40" aria-hidden="true" />
        <div className="min-w-0">
          <p className="type-caption font-bold uppercase tracking-widest opacity-40">
            {copy.unavailableTitle}
          </p>
          <p className="text-sm break-words opacity-60">{copy.unavailableHint}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 rounded-2xl border border-app-border glass px-4 py-3 text-xs">
      <CheckCircle2 size={14} className="shrink-0 opacity-60" aria-hidden="true" />
      <span className="opacity-60">
        {copy.readyHint(health?.provider ?? '', health?.model ?? '')}
      </span>
    </div>
  );
}

export default ProviderHealthPanel;
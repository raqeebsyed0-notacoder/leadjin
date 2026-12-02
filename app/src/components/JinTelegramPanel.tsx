/**
 * JinTelegramPanel — Jin's Telegram channel, inside Settings > Integrations.
 *
 * Mirrors the Hermes desktop messaging page: one token field, the allowed user
 * ids, a home chat, a real "Test connection" that asks Telegram who the bot is,
 * and the BotFather steps beside the field. The token is never echoed back: the
 * server returns only its last four characters.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, KeyRound, Loader2, Send, Smartphone } from 'lucide-react';

export interface TelegramStatusShape {
  configured: boolean;
  token_hint: string | null;
  bot_username: string | null;
  bot_name: string | null;
  allowed_users: string[];
  home_channel: string | null;
  last_test_at: string | null;
  last_test_ok: boolean | null;
  last_error: string | null;
  steps: string[];
}

interface Props {
  authToken: string;
  isAr?: boolean;
}

const L = {
  en: {
    title: 'Jin on Telegram',
    blurb: 'Give Jin a bot so the team can talk to it from Telegram. Nothing is sent until you test the token.',
    token: 'Bot token',
    tokenPlaceholder: '8123456789:AAF… (paste what BotFather gave you)',
    allowed: 'Allowed Telegram user ids',
    allowedPlaceholder: '123456789, 987654321',
    home: 'Home chat id',
    homePlaceholder: '123456789',
    save: 'Save',
    test: 'Test connection',
    testing: 'Asking Telegram…',
    saved: 'Saved.',
    howto: 'How to get the token',
    connected: 'Connected as',
    notConfigured: 'Not configured yet',
    lastError: 'Last test failed',
    never: 'Not tested yet',
    tokenKept: 'A token is stored (ending in {hint}). Leave the field empty to keep it.',
    sendTest: 'Send a test message',
    sent: 'Message accepted by Telegram.',
    required: 'Add the numeric id so only your team can talk to Jin.',
  },
  ar: {
    title: 'جين على تيليجرام',
    blurb: 'أعطِ جين بوتاً ليتواصل معه الفريق من تيليجرام. لا يُرسل شيء قبل اختبار الرمز.',
    token: 'رمز البوت',
    tokenPlaceholder: '8123456789:AAF… (الصق ما أعطاك BotFather)',
    allowed: 'معرّفات المستخدمين المسموح لهم',
    allowedPlaceholder: '123456789, 987654321',
    home: 'معرّف المحادثة الرئيسية',
    homePlaceholder: '123456789',
    save: 'حفظ',
    test: 'اختبار الاتصال',
    testing: 'جارٍ سؤال تيليجرام…',
    saved: 'تم الحفظ.',
    howto: 'كيف تحصل على الرمز',
    connected: 'متصل باسم',
    notConfigured: 'لم يُضبط بعد',
    lastError: 'فشل آخر اختبار',
    never: 'لم يُختبر بعد',
    tokenKept: 'هناك رمز محفوظ ينتهي بـ {hint}. اتركه فارغاً للإبقاء عليه.',
    sendTest: 'إرسال رسالة تجريبية',
    sent: 'تم قبول الرسالة من تيليجرام.',
    required: 'أضف المعرّف الرقمي حتى يتحدث لفريقك فقط.',
  },
};

export default function JinTelegramPanel({ authToken, isAr = false }: Props) {
  const t = isAr ? L.ar : L.en;
  const [status, setStatus] = useState<TelegramStatusShape | null>(null);
  const [steps, setSteps] = useState<string[]>([]);
  const [token, setToken] = useState('');
  const [allowed, setAllowed] = useState('');
  const [home, setHome] = useState('');
  const [busy, setBusy] = useState<'' | 'save' | 'test' | 'send'>('');
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` };

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/jin/telegram', { headers });
      if (!res.ok) return;
      const body = await res.json();
      setStatus(body.status);
      setSteps(body.steps ?? body.status?.steps ?? []);
      setAllowed((body.status?.allowed_users ?? []).join(', '));
      setHome(body.status?.home_channel ?? '');
    } catch {
      /* the panel stays empty rather than inventing a state */
    }
  }, [authToken]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    setBusy('save');
    setMessage(null);
    try {
      const res = await fetch('/api/jin/telegram', {
        method: 'POST',
        headers,
        body: JSON.stringify({ token, allowed_users: allowed, home_channel: home || null }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error === 'token_format' ? 'That does not look like a BotFather token.' : body?.error || 'save_failed');
      setStatus(body.status);
      setToken('');
      setSteps(body.status?.steps ?? steps);
      setMessage({ kind: 'ok', text: t.saved });
    } catch (error) {
      setMessage({ kind: 'err', text: (error as Error).message });
    } finally {
      setBusy('');
    }
  }

  async function test() {
    setBusy('test');
    setMessage(null);
    try {
      const res = await fetch('/api/jin/telegram/test', { method: 'POST', headers, body: '{}' });
      const body = await res.json();
      if (body.status) setStatus(body.status);
      if (!res.ok || body?.result?.ok === false) {
        setMessage({ kind: 'err', text: body?.result?.reason || body?.error || 'test_failed' });
      } else {
        setMessage({ kind: 'ok', text: `${t.connected} @${body?.result?.bot_username ?? ''}` });
      }
    } catch (error) {
      setMessage({ kind: 'err', text: (error as Error).message });
    } finally {
      setBusy('');
    }
  }

  async function sendTest() {
    setBusy('send');
    setMessage(null);
    try {
      const res = await fetch('/api/jin/telegram/send', {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: isAr ? 'جين جاهز على تيليجرام.' : 'Jin is live on Telegram.' }),
      });
      const body = await res.json();
      if (!res.ok || !body?.ok) throw new Error(body?.reason || 'send_failed');
      setMessage({ kind: 'ok', text: t.sent });
    } catch (error) {
      setMessage({ kind: 'err', text: (error as Error).message });
    } finally {
      setBusy('');
    }
  }

  const connected = Boolean(status?.last_test_ok && status?.bot_username);
  const configured = Boolean(status?.configured);

  return (
    <section className="glass rounded-3xl p-6 sm:p-8 space-y-6" dir={isAr ? 'rtl' : 'ltr'}>
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-3">
          <Smartphone className="text-app-accent" size={20} />
          <div>
            <h3 className="text-xl font-light">{t.title}</h3>
            <p className="text-xs text-app-muted mt-1 max-w-xl">{t.blurb}</p>
          </div>
        </div>
        <span
          className={`text-[11px] px-3 py-1 rounded-full border ${
            connected
              ? 'border-emerald-400/30 text-emerald-300 bg-emerald-400/10'
              : configured
                ? 'border-amber-400/30 text-amber-300 bg-amber-400/10'
                : 'border-app-border text-app-muted'
          }`}
        >
          {connected ? `${t.connected} @${status?.bot_username}` : configured ? t.lastError : t.notConfigured}
        </span>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <label className="space-y-2 sm:col-span-2">
          <span className="text-xs uppercase tracking-widest text-app-muted flex items-center gap-2">
            <KeyRound size={13} /> {t.token}
          </span>
          <input
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder={t.tokenPlaceholder}
            className="w-full bg-transparent border border-app-border rounded-xl px-4 py-3 text-sm focus:outline-none focus:border-app-accent"
          />
          {configured && status?.token_hint && (
            <span className="text-[11px] text-app-muted">{t.tokenKept.replace('{hint}', status.token_hint)}</span>
          )}
        </label>

        <label className="space-y-2">
          <span className="text-xs uppercase tracking-widest text-app-muted">{t.allowed}</span>
          <input
            value={allowed}
            onChange={(event) => setAllowed(event.target.value)}
            placeholder={t.allowedPlaceholder}
            className="w-full bg-transparent border border-app-border rounded-xl px-4 py-3 text-sm focus:outline-none focus:border-app-accent"
          />
        </label>

        <label className="space-y-2">
          <span className="text-xs uppercase tracking-widest text-app-muted">{t.home}</span>
          <input
            value={home}
            onChange={(event) => setHome(event.target.value)}
            placeholder={t.homePlaceholder}
            className="w-full bg-transparent border border-app-border rounded-xl px-4 py-3 text-sm focus:outline-none focus:border-app-accent"
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={save}
          disabled={busy !== ''}
          className="px-5 py-2.5 rounded-xl bg-app-accent text-app-bg text-sm font-medium disabled:opacity-50"
        >
          {busy === 'save' ? <Loader2 size={15} className="animate-spin" /> : t.save}
        </button>
        <button
          onClick={test}
          disabled={busy !== '' || !configured}
          className="px-5 py-2.5 rounded-xl border border-app-border text-sm hover:border-app-accent disabled:opacity-50 flex items-center gap-2"
        >
          {busy === 'test' ? <Loader2 size={15} className="animate-spin" /> : <CheckCircle2 size={15} />}
          {busy === 'test' ? t.testing : t.test}
        </button>
        <button
          onClick={sendTest}
          disabled={busy !== '' || !connected || !status?.home_channel}
          className="px-5 py-2.5 rounded-xl border border-app-border text-sm hover:border-app-accent disabled:opacity-50 flex items-center gap-2"
        >
          {busy === 'send' ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
          {t.sendTest}
        </button>
        {configured && (status?.allowed_users?.length ?? 0) === 0 && (
          <span className="text-[11px] text-amber-300 flex items-center gap-1">
            <AlertCircle size={13} /> {t.required}
          </span>
        )}
      </div>

      {message && (
        <div
          className={`text-xs rounded-xl px-4 py-3 border ${
            message.kind === 'ok' ? 'border-emerald-400/30 text-emerald-300 bg-emerald-400/10' : 'border-red-400/30 text-red-300 bg-red-400/10'
          }`}
        >
          {message.text}
        </div>
      )}

      {steps.length > 0 && (
        <div className="border-t border-app-border pt-5">
          <h4 className="text-xs uppercase tracking-widest text-app-muted mb-3">{t.howto}</h4>
          <ol className="space-y-2 text-sm text-app-fg/80 list-decimal ps-5">
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <p className="text-[11px] text-app-muted mt-3">
            @BotFather · t.me/BotFather · @userinfobot · t.me/userinfobot
          </p>
        </div>
      )}
    </section>
  );
}

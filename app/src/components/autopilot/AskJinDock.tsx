/** Ask Jin chat dock (lane F9).

 * Presentational only. Props: open (visibility), messages (history),
 * onSend, onToggle, busy (input disabled while busy). Does not fetch.
 *
 * RTL: the dock inherits dir from the host document and uses logical
 * properties only. It never sets dir and never uses left/right CSS, so
 * it renders correctly in both directions.
 *
 * G9: every icon control carries an accessible name, the message list is a
 * polite live log, and keyboard focus uses the app-* token palette.
 */
import React, { useState } from 'react';
import { Bot, Send } from 'lucide-react';
import { i18n } from '../../services/i18n';
import { EmptyState } from '../EmptyState';

export interface AskJinMessage {
  id: string;
  role: 'user' | 'jin';
  text: string;
  at?: string;
}

export interface AskJinDockProps {
  open: boolean;
  messages: AskJinMessage[];
  onSend: (text: string) => void;
  onToggle: () => void;
  busy: boolean;
  onConnectModel?: () => void;
}

export function formatJinTime(at?: string): string {
  if (!at) return '';
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.toLocaleString('en-GB', { timeZone: 'Asia/Riyadh', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} Asia/Riyadh`;
}

export const AskJinDock: React.FC<AskJinDockProps> = ({
  open,
  messages,
  onSend,
  onToggle,
  busy,
  onConnectModel,
}) => {
  const t = i18n.t;
  const [value, setValue] = useState('');

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = value.trim();
    if (trimmed.length === 0 || busy) return;
    onSend(trimmed);
    setValue('');
  };

  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={onToggle}
          aria-label={t('askjin.title')}
          className="fixed bottom-20 md:bottom-4 end-4 z-40 flex items-center gap-2 rounded-full bg-app-accent px-4 py-3 text-xs font-bold text-app-on-accent shadow-lg transition-transform hover:scale-105 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-accent"
        >
          <Bot size={16} aria-hidden="true" />
          <span>{t('askjin.title')}</span>
        </button>
      )}
    <div
      className={`fixed bottom-20 md:bottom-4 end-4 z-40 flex flex-col gap-3 w-[min(92vw,28rem)] ${
        open ? 'flex' : 'hidden'
      }`}
    >
      <div className="glass flex flex-col gap-2 rounded-3xl p-4 w-full max-w-full overflow-hidden">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-bold">
            <Bot size={16} aria-hidden="true" />
            <span className="text-sm">{t('askjin.title')}</span>
          </div>
          <button
            type="button"
            onClick={onToggle}
            aria-label={t('askjin.toggle')}
            className="flex items-center gap-1 text-xs opacity-60 transition-opacity hover:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-accent"
          >
            {t('askjin.toggle')}
          </button>
        </div>

        <div
          role="log"
          aria-live="polite"
          aria-label={t('askjin.title')}
          className="flex max-h-56 flex-1 flex-col gap-2 overflow-y-auto rounded-2xl p-2"
        >
          {messages.length === 0 ? (
            <EmptyState compact title={t('askjin.noMessages')} />
          ) : (
            messages.map((message) => (
              <div
                key={message.id}
                className={`flex ${
                  message.role === 'user' ? 'justify-end' : 'justify-start'
                }`}
              >
                <div
                  className={`max-w-[80%] rounded-2xl px-3 py-2 text-xs ${
                    message.role === 'user'
                      ? 'bg-app-accent text-app-on-accent'
                      : 'bg-app-surface text-app-text'
                  }`}
                >
                  <p className="leading-relaxed break-words">{message.text}</p>
                  {message.text.includes('model_not_configured') && onConnectModel ? (
                    <button type="button" onClick={onConnectModel} className="mt-2 px-3 py-2 rounded-xl bg-app-accent text-app-on-accent text-xs font-bold">
                      Connect your model
                    </button>
                  ) : null}
                  {message.at ? (
                    <p className="mt-0.5 type-caption opacity-40">{formatJinTime(message.at)}</p>
                  ) : null}
                </div>
              </div>
            ))
          )}
        </div>

        <form onSubmit={handleSubmit} className="flex flex-wrap gap-2" aria-busy={busy}>
          <input
            aria-label={t('askjin.inputLabel')}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder={t('askjin.placeholder')}
            disabled={busy}
            aria-busy={busy}
            className="flex-1 min-w-0 glass rounded-2xl px-4 py-3 text-xs outline-none focus:border-app-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-app-accent transition-colors disabled:opacity-40"
          />
          <button
            type="submit"
            disabled={busy || value.trim().length === 0}
            aria-label={t('askjin.send')}
            className="flex items-center gap-1.5 rounded-2xl bg-app-accent px-4 py-3 text-xs font-bold text-app-on-accent transition-opacity focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-accent disabled:cursor-not-allowed disabled:opacity-40"
            >
            <Send size={14} aria-hidden="true" />
            <span className="hidden sm:inline">{t('askjin.send')}</span>
          </button>
        </form>
      </div>
    </div>
    </>
  );
};

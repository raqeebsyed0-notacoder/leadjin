/**
 * RecordPanel — opens beside the list, never navigates away.
 * Tabs: Details, Activity (real events only), Notes, Contacts (same company).
 * Keyboard: Esc closes, Tab is trapped, focus returns to the opener.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { daysInStage, domainOf, money, stageOf, text, type Lead } from './types';
import { EmptyState } from '../components/EmptyState';
import { api } from '@/src/api/client';
import { ComplianceBlock } from './compliance';
import type { ComplianceLead } from '../services/pdplCompliance';

interface Interaction { type: string; summary: string; date: string; outcome?: string }

interface Props {
  lead: Lead;
  allLeads: Lead[];
  authToken: string;
  onClose: () => void;
  onNote: (id: string, summary: string) => Promise<boolean>;
}

type Tab = 'details' | 'activity' | 'notes' | 'contacts';

export const RecordPanel: React.FC<Props> = ({ lead, allLeads, authToken, onClose, onNote }) => {
  const [tab, setTab] = useState<Tab>('details');
  const [events, setEvents] = useState<Interaction[] | null>(null);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [compliance, setCompliance] = useState<ComplianceLead | null>(null);
  const [complianceState, setComplianceState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [complianceError, setComplianceError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [noteState, setNoteState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const panelRef = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  useEffect(() => {
    opener.current = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    return () => { opener.current?.focus?.(); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setEvents(null); setEventsError(null);
    api.get(`/api/leads/${encodeURIComponent(lead.lead_id)}/interactions`)
      .then((rows) => { if (!cancelled) setEvents(Array.isArray(rows) ? rows : []); })
      .catch((err) => { if (!cancelled) { setEventsError(err instanceof Error ? err.message : 'Could not load activity'); setEvents([]); } });
    return () => { cancelled = true; };
  }, [lead.lead_id, authToken, tab]);

  // Compliance is a separate read: the basis row, the resolved pack and the
  // gate's refusal. It never writes and never changes when the tab changes.
  useEffect(() => {
    let cancelled = false;
    setCompliance(null);
    setComplianceError(null);
    setComplianceState('loading');
    api.get<ComplianceLead>(`/api/leads/${encodeURIComponent(lead.lead_id)}/compliance`)
      .then((data) => { if (!cancelled) { setCompliance(data); setComplianceState('ready'); } })
      .catch((err) => {
        if (!cancelled) {
          setComplianceError(err instanceof Error ? err.message : 'Could not load compliance');
          setComplianceState('error');
        }
      });
    return () => { cancelled = true; };
  }, [lead.lead_id, authToken]);

  const contacts = useMemo(() => {
    const domain = domainOf(lead);
    if (!domain) return [];
    return allLeads.filter((l) => l.lead_id !== lead.lead_id && domainOf(l) === domain);
  }, [allLeads, lead]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.stopPropagation(); onClose(); return; }
    if (e.key !== 'Tab') return;
    const nodes = panelRef.current?.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    if (!nodes || nodes.length === 0) return;
    const list = Array.from(nodes).filter((n) => !n.hasAttribute('disabled'));
    const first = list[0]; const last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };

  const saveNote = async () => {
    const value = note.trim();
    if (!value) return;
    setNoteState('saving');
    const ok = await onNote(lead.lead_id, value);
    if (ok) { setNoteState('saved'); setNote(''); setTab('activity'); }
    else setNoteState('error');
  };

  const stage = stageOf(lead.status);
  const days = daysInStage(lead);

  return (
    <aside
      ref={panelRef}
      className="crm-panel"
      role="dialog"
      aria-modal="false"
      aria-label={`Record: ${text(lead.company)}`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <header className="crm-panel__head">
        <span className="crm-avatar" aria-hidden="true">{text(lead.company).slice(0, 2)}</span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <h2 className="crm-panel__title" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{text(lead.company)}</h2>
          <p className="crm-panel__sub">{text(lead.name)}{lead.title ? ` · ${lead.title}` : ''}</p>
        </div>
        <button type="button" className="crm-icon-btn" aria-label="Close record" onClick={onClose}><X size={16} /></button>
      </header>

      <div className="crm-tabs" role="tablist" aria-label="Record sections">
        {(['details', 'activity', 'notes', 'contacts'] as Tab[]).map((t) => (
          <button key={t} type="button" role="tab" id={`tab-${t}`} aria-selected={tab === t} aria-controls={`panel-${t}`} className="crm-tab" onClick={() => setTab(t)}>
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>

      <div className="crm-panel__body" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === 'details' && (
          <>
            <ComplianceBlock
              data={compliance}
              loading={complianceState === 'loading'}
              error={complianceState === 'error' ? complianceError : null}
            />
            <dl style={{ margin: 0 }}>
            <div className="crm-field"><dt>Stage</dt><dd><span className="crm-dot" style={{ background: stage.dot, display: 'inline-block', marginInlineEnd: 6 }} aria-hidden="true" />{stage.label}</dd></div>
            <div className="crm-field"><dt>Days in stage</dt><dd>{days === null ? '—' : `${days} day(s)`}</dd></div>
            <div className="crm-field"><dt>Value</dt><dd>{money(lead.value)}</dd></div>
            <div className="crm-field"><dt>Watan score</dt><dd>{lead.watan_score === null || lead.watan_score === undefined ? '—' : Math.round(Number(lead.watan_score))}</dd></div>
            <div className="crm-field"><dt>Industry</dt><dd>{text(lead.industry)}{lead.industry_source ? <span className="crm-chip" style={{ marginInlineStart: 6 }}>{lead.industry_source}</span> : null}</dd></div>
            <div className="crm-field"><dt>Email</dt><dd>{text(lead.email)}</dd></div>
            <div className="crm-field"><dt>Phone</dt><dd>{text(lead.phone)}</dd></div>
            <div className="crm-field"><dt>Website</dt><dd>{lead.website ? <a href={lead.website} target="_blank" rel="noreferrer">{lead.website}</a> : '—'}</dd></div>
            <div className="crm-field"><dt>LinkedIn</dt><dd>{lead.linkedin ? <a href={lead.linkedin} target="_blank" rel="noreferrer">{'Open profile'}</a> : '—'}</dd></div>
            <div className="crm-field"><dt>Source</dt><dd>{lead.provenance_url ? <a href={lead.provenance_url} target="_blank" rel="noreferrer">Evidence</a> : '—'}</dd></div>
            <div className="crm-field"><dt>Created</dt><dd>{lead.created_at ? new Date(lead.created_at).toLocaleString('en-GB') : '—'}</dd></div>
            <div className="crm-field"><dt>Do not contact</dt><dd>{lead.do_not_contact ? 'Yes' : 'No'}</dd></div>
          </dl>
          </>
        )}

        {tab === 'activity' && (
          <>
            {events === null && <p className="type-label" style={{ color: 'var(--text-tertiary)' }}>Loading activity…</p>}
            {eventsError && <p role="alert" className="type-label" style={{ color: 'var(--state-danger-fg)' }}>{eventsError}</p>}
            {events && events.length === 0 && !eventsError && (
              <EmptyState
                compact
                title="No recorded activity"
                description="Only real events appear here."
              />
            )}
            {events && events.length > 0 && (
              <ul className="crm-timeline">
                {events.map((e, i) => (
                  <li key={`${e.date}-${i}`}>
                    <strong className="type-label">{e.type}</strong>
                    <span className="type-label" style={{ color: 'var(--text-secondary)' }}> {e.summary}</span>
                    <time dateTime={e.date}>{e.date ? new Date(e.date).toLocaleString('en-GB') : '—'}</time>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {tab === 'notes' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label className="type-label" htmlFor="crm-note">Add a note</label>
            <textarea id="crm-note" className="crm-textarea" value={note} onChange={(e) => setNote(e.target.value)} placeholder="What happened in this conversation?" />
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button type="button" className="crm-btn crm-btn--primary" onClick={() => void saveNote()} disabled={!note.trim() || noteState === 'saving'}>
                {noteState === 'saving' ? 'Saving…' : 'Save note'}
              </button>
              {noteState === 'error' && <span role="alert" className="type-caption" style={{ color: 'var(--state-danger-fg)' }}>Could not save</span>}
              {noteState === 'saved' && <span className="type-caption" style={{ color: 'var(--state-success-fg)' }}>Saved</span>}
            </div>
            <p className="type-caption" style={{ color: 'var(--text-tertiary)' }}>Notes are written to the lead's activity log and appear under Activity.</p>
          </div>
        )}

        {tab === 'contacts' && (
          contacts.length === 0
            ? <EmptyState compact title="No other contacts" description="This is the only contact at this company." />
            : (
              <ul className="crm-timeline">
                {contacts.map((c) => (
                  <li key={c.lead_id}>
                    <strong className="type-label">{text(c.name)}</strong>
                    <span className="type-label" style={{ color: 'var(--text-secondary)' }}> {text(c.title)}</span>
                    <time>{text(c.email)}</time>
                  </li>
                ))}
              </ul>
            )
        )}
      </div>
    </aside>
  );
};

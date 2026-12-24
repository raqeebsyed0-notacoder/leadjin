/**
 * CrmWorkspace — the record system surface: board, table, record panel,
 * command palette and a dockable live-hunt panel, all reading real lead rows.
 *
 * Honesty rules enforced here: unknown values render as an em dash, totals are
 * sums of stored invoice values, days in stage come from stage_entered_at, and
 * the only "probability" shown is the stored score — never a literal.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Activity, KanbanSquare, RefreshCw, Search, Table2, X } from 'lucide-react';
import { Board } from './Board';
import { TableView } from './TableView';
import { RecordPanel } from './RecordPanel';
import { CommandPalette, type Command } from './CommandPalette';
import { STAGES, money, text, type Lead } from './types';
import { useCrm } from './useCrm';
import { EmptyState } from '../components/EmptyState';
import { mintStreamTicket } from '../utils/streamTicket';
import './crm.css';

interface Props { authToken: string; onClose: () => void; }

const HuntDock: React.FC<{ authToken: string; onClose: () => void }> = ({ authToken, onClose }) => {
  const [lines, setLines] = useState<string[]>([]);
  const [state, setState] = useState<'connecting' | 'open' | 'error' | 'closed'>('connecting');

  useEffect(() => {
    let cancelled = false;
    let es: EventSource | undefined;
    // L1.5: short-lived stream ticket (?ticket=), never the session token in a URL.
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      const ticket = await mintStreamTicket(authToken);
      if (cancelled) return;
      if (!ticket) { setState('error'); return; }
      es = new EventSource(`/api/jin/hunt/stream?ticket=${encodeURIComponent(ticket)}`);
      es.onopen = () => { attempt = 0; setState('open'); };
      es.onmessage = (e) => {
        let line = String(e.data).slice(0, 300);
        try { const j = JSON.parse(line); line = String(j.label || j.message || j.kind || line); } catch {}
        setLines((prev) => [...prev.slice(-199), line]);
      };
      es.onerror = () => {
        es?.close();
        if (cancelled || attempt >= 5) { setState('error'); return; }
        attempt += 1;
        setState('connecting');
        timer = setTimeout(() => void connect(), Math.min(1000 * 2 ** attempt, 15000));
      };
    };
    void connect();
    return () => { cancelled = true; if (timer) clearTimeout(timer); es?.close(); };
  }, [authToken]);

  return (
    <section className="crm-panel" style={{ insetInlineStart: 0, insetInlineEnd: 'auto', width: 'min(420px, 100%)', borderInlineEnd: '1px solid var(--border-default)', borderInlineStart: 0 }} aria-label="Live hunt">
      <header className="crm-panel__head">
        <Activity size={16} aria-hidden="true" />
        <div style={{ flex: 1 }}>
          <h2 className="crm-panel__title">Live hunt</h2>
          <p className="crm-panel__sub">Stream state: {state}</p>
        </div>
        <button type="button" className="crm-icon-btn" aria-label="Close live hunt" onClick={onClose}><X size={16} /></button>
      </header>
      <div className="crm-panel__body">
        {lines.length === 0 ? (
          <p className="type-label" style={{ color: 'var(--text-tertiary)' }}>
            {state === 'error' ? 'The hunt stream is not available right now.' : 'Waiting for hunt events…'}
          </p>
        ) : (
          <ul className="crm-timeline">
            {lines.slice(-40).map((line, i) => <li key={i} className="type-caption" style={{ fontFamily: 'ui-monospace, monospace' }}>{line}</li>)}
          </ul>
        )}
      </div>
    </section>
  );
};

export const CrmWorkspace: React.FC<Props> = ({ authToken, onClose }) => {
  const crm = useCrm(authToken);
  const [view, setView] = useState<'board' | 'table'>('board');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Lead | null>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const [palette, setPalette] = useState(false);
  const [hunt, setHunt] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [online, setOnline] = useState<boolean>(typeof navigator === 'undefined' ? true : navigator.onLine);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p);
      }
      if (e.key === 'Escape' && !palette) {
        if (hunt) setHunt(false);
        else if (open) setOpen(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [palette, open, hunt]);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return crm.leads;
    return crm.leads.filter((l) => [l.company, l.name, l.title, l.email, l.industry].some((v) => String(v || '').toLowerCase().includes(q)));
  }, [crm.leads, query]);

  const pipelineValue = useMemo(() => crm.leads.reduce((sum, l) => sum + (typeof l.value === 'number' ? l.value : 0), 0), [crm.leads]);
  const unknownValue = useMemo(() => crm.leads.filter((l) => l.value === null || l.value === undefined).length, [crm.leads]);

  const move = async (ids: string[], status: string) => {
    const res = await crm.moveLeads(ids, status);
    setToast(res.failed ? `Moved ${res.ok}, failed ${res.failed}` : `Moved ${res.ok} to ${status}`);
  };

  const commands: Command[] = [
    { id: 'view-board', label: 'Switch to board view', group: 'View', run: () => setView('board') },
    { id: 'view-table', label: 'Switch to table view', group: 'View', run: () => setView('table') },
    { id: 'refresh', label: 'Refresh records', group: 'Data', run: () => void crm.reload() },
    { id: 'hunt', label: hunt ? 'Hide live hunt' : 'Show live hunt', group: 'Data', run: () => setHunt((h) => !h) },
    ...STAGES.map((s) => ({ id: `filter-${s.id}`, label: `Filter: ${s.label}`, group: 'Filter', run: () => { setView('table'); setQuery(''); } })),
  ];

  return (
    <div className="crm-root" role="dialog" aria-modal="true" aria-label="LeadJin CRM">
      <header className="crm-header">
        <div className="crm-header__title">
          <KanbanSquare size={18} aria-hidden="true" />
          <h1>CRM</h1>
        </div>
        <div className="crm-header__meta">
          <div className="crm-metric">
            <span className="crm-metric__label">Records</span>
            <span className="crm-metric__value">{crm.loading ? '—' : crm.leads.length}</span>
          </div>
          <div className="crm-metric">
            <span className="crm-metric__label">Pipeline value</span>
            <span className="crm-metric__value" title={unknownValue ? `${unknownValue} record(s) have no invoice value` : 'Sum of stored invoice values'}>{money(pipelineValue)}</span>
          </div>
          <div className="crm-metric">
            <span className="crm-metric__label">Cost / lead</span>
            <span className={`crm-metric__value${crm.costPerLeadKnown ? '' : ' is-unknown'}`} title={crm.costPerLeadKnown ? 'enrichment credits used / leads' : 'Not tracked for this account'}>
              {crm.costPerLeadKnown ? Number(crm.costPerLead).toLocaleString('en-US', { maximumFractionDigits: 2 }) : 'Not tracked'}
            </span>
          </div>
        </div>
        <div className="crm-search">
          <Search size={14} aria-hidden="true" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search records" aria-label="Search records" />
          <kbd>⌘K</kbd>
        </div>
        <div className="crm-segment" role="group" aria-label="View">
          <button type="button" aria-pressed={view === 'board'} onClick={() => setView('board')}><KanbanSquare size={14} aria-hidden="true" /> Board</button>
          <button type="button" aria-pressed={view === 'table'} onClick={() => setView('table')}><Table2 size={14} aria-hidden="true" /> Table</button>
        </div>
        <button type="button" className="crm-icon-btn" aria-label="Refresh" onClick={() => void crm.reload()}><RefreshCw size={16} className={crm.loading ? 'animate-spin' : ''} /></button>
        <button type="button" className="crm-icon-btn" aria-label="Close CRM" onClick={onClose}><X size={16} /></button>
      </header>

      {!online && (
        <div className="crm-offline" role="status">Offline — showing the last records loaded in this browser. Changes will not save until the connection returns.</div>
      )}

      <div style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex' }}>
        {crm.error ? (
          <div className="crm-state" role="alert" style={{ flex: 1 }}>
            <h2>Could not load records</h2>
            <p>{crm.error}</p>
            <button type="button" className="crm-btn" onClick={() => void crm.reload()}>Try again</button>
          </div>
        ) : crm.loading && crm.leads.length === 0 ? (
          <div className="crm-board" aria-label="Loading records" aria-busy="true" style={{ flex: 1 }}>
            {[0, 1, 2, 3].map((i) => <div key={i} className="crm-col"><div className="crm-skeleton" style={{ margin: 8 }} /></div>)}
          </div>
        ) : crm.leads.length === 0 ? (
          <EmptyState
            className="flex-1 min-h-[240px]"
            title="No leads yet"
            description="Run a harvest or import a CSV. The board fills from real lead rows only."
          />
        ) : view === 'board' ? (
          <Board leads={filtered} selectedId={open?.lead_id ?? null} onOpen={(lead) => setOpen(lead)} onMove={move} />
        ) : (
          <TableView
            leads={filtered}
            selectedIds={selection}
            onSelect={setSelection}
            onOpen={(lead) => setOpen(lead)}
            onMove={move}
            onUpdate={crm.updateLead}
            query={query}
            onQuery={setQuery}
          />
        )}

        {open && (
          <RecordPanel
            lead={open}
            allLeads={crm.leads}
            authToken={authToken}
            onClose={() => setOpen(null)}
            onNote={async (id, summary) => { const ok = await crm.logNote(id, summary); if (ok) setToast('Note saved'); return ok; }}
          />
        )}
        {hunt && <HuntDock authToken={authToken} onClose={() => setHunt(false)} />}
      </div>

      <footer className="crm-bottombar">
        <span>⌘K command palette</span>
        <span>Alt + ←/→ moves a focused card</span>
        <span>Double-click a table cell to edit</span>
        <span style={{ marginInlineStart: 'auto' }}>{text(crm.leadCount ?? crm.leads.length)} records</span>
      </footer>

      {palette && (
        <CommandPalette
          leads={crm.leads}
          commands={commands}
          onClose={() => setPalette(false)}
          onOpenLead={(lead) => { setOpen(lead); setPalette(false); }}
        />
      )}
      {toast && <div className="crm-toast" role="status">{toast}</div>}
    </div>
  );
};

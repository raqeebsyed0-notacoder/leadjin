/**
 * TableView — the same records as the board, in a data table: sortable and
 * resizable columns, column show/hide, multi-field filters, saved views,
 * inline edit, and bulk selection with actions.
 *
 * Every value comes from the row. An unknown value renders as an em dash; a
 * real zero renders as zero.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, Columns3, Filter, Save, X } from 'lucide-react';
import { STAGES, daysInStage, money, stageOf, text, type Lead } from './types';
import { EmptyState } from '../components/EmptyState';

type ColId = 'company' | 'name' | 'title' | 'status' | 'industry' | 'value' | 'score' | 'days' | 'email' | 'owner' | 'created';

interface ColumnDef {
  id: ColId;
  label: string;
  width: number;
  numeric?: boolean;
  editable?: boolean;
  field?: keyof Lead;
}

const COLUMNS: ColumnDef[] = [
  { id: 'company', label: 'Company', width: 220, editable: true, field: 'company' },
  { id: 'name', label: 'Contact', width: 180, editable: true, field: 'name' },
  { id: 'title', label: 'Title', width: 170, editable: true, field: 'title' },
  { id: 'status', label: 'Stage', width: 130 },
  { id: 'industry', label: 'Industry', width: 160, editable: true, field: 'industry' },
  { id: 'value', label: 'Value (SAR)', width: 120, numeric: true },
  { id: 'score', label: 'Score', width: 90, numeric: true },
  { id: 'days', label: 'Days in stage', width: 140, numeric: true },
  { id: 'email', label: 'Email', width: 210, editable: true, field: 'email' },
  { id: 'owner', label: 'Owner', width: 130 },
  { id: 'created', label: 'Created', width: 130 },
];

interface SavedView { name: string; query: string; statuses: string[]; industry: string; hidden: ColId[]; }

const viewsKey = () => { try { const uid = localStorage.getItem('leadjin_user_id'); return uid ? `leadjin:u:${uid}:crm_views` : 'leadjin:anon:crm_views'; } catch { return 'leadjin:anon:crm_views'; } };

interface Props {
  leads: Lead[];
  selectedIds: string[];
  onSelect: (ids: string[]) => void;
  onOpen: (lead: Lead, el: HTMLElement | null) => void;
  onMove: (ids: string[], status: string) => void;
  onUpdate: (id: string, patch: Record<string, unknown>) => Promise<boolean>;
  query: string;
  onQuery: (q: string) => void;
}

export const TableView: React.FC<Props> = ({ leads, selectedIds, onSelect, onOpen, onMove, onUpdate, query, onQuery }) => {
  const [sort, setSort] = useState<{ col: ColId; dir: 'asc' | 'desc' }>({ col: 'created', dir: 'desc' });
  const [widths, setWidths] = useState<Record<string, number>>(() => Object.fromEntries(COLUMNS.map((c) => [c.id, c.width])));
  const [hidden, setHidden] = useState<ColId[]>(['owner']);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [industry, setIndustry] = useState('');
  const [showColumns, setShowColumns] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [views, setViews] = useState<SavedView[]>(() => {
    try { return JSON.parse(localStorage.getItem(viewsKey()) || '[]'); } catch { return []; }
  });
  const [editing, setEditing] = useState<{ id: string; field: keyof Lead } | null>(null);
  const resizeRef = useRef<{ col: ColId; startX: number; startW: number } | null>(null);

  const industries = useMemo(() => {
    const set = new Set<string>();
    for (const l of leads) if (l.industry) set.add(l.industry);
    return [...set].sort();
  }, [leads]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    let out = leads.filter((l) => {
      if (statuses.length && !statuses.includes(stageOf(l.status).id)) return false;
      if (industry && l.industry !== industry) return false;
      if (!q) return true;
      return [l.company, l.name, l.title, l.email, l.industry].some((v) => String(v || '').toLowerCase().includes(q));
    });
    const dir = sort.dir === 'asc' ? 1 : -1;
    const val = (l: Lead): string | number => {
      switch (sort.col) {
        case 'company': return (l.company || '').toLowerCase();
        case 'name': return (l.name || '').toLowerCase();
        case 'title': return (l.title || '').toLowerCase();
        case 'status': return stageOf(l.status).label;
        case 'industry': return (l.industry || '').toLowerCase();
        case 'value': return typeof l.value === 'number' ? l.value : -1;
        case 'score': return typeof l.watan_score === 'number' ? l.watan_score : -1;
        case 'days': return daysInStage(l) ?? -1;
        case 'email': return (l.email || '').toLowerCase();
        case 'owner': return '';
        case 'created': return l.created_at ? new Date(l.created_at).getTime() : 0;
        default: return '';
      }
    };
    out = [...out].sort((a, b) => {
      const av = val(a); const bv = val(b);
      if (av === bv) return 0;
      if (typeof av === 'number' && typeof bv === 'number') return av > bv ? dir : -dir;
      return String(av) > String(bv) ? dir : -dir;
    });
    return out;
  }, [leads, query, statuses, industry, sort]);

  const visible = COLUMNS.filter((c) => !hidden.includes(c.id));

  // Column resize (pointer), committed on pointerup.
  useEffect(() => {
    const move = (e: PointerEvent) => {
      const r = resizeRef.current;
      if (!r) return;
      const next = Math.max(72, r.startW + (e.clientX - r.startX));
      setWidths((w) => ({ ...w, [r.col]: next }));
    };
    const up = () => { resizeRef.current = null; document.body.style.cursor = ''; };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
  }, []);

  const saveView = () => {
    const name = window.prompt('Name this view');
    if (!name) return;
    const view: SavedView = { name, query, statuses, industry, hidden };
    const next = [...views.filter((v) => v.name !== name), view];
    setViews(next);
    localStorage.setItem(viewsKey(), JSON.stringify(next));
  };

  const applyView = (v: SavedView) => {
    onQuery(v.query); setStatuses(v.statuses); setIndustry(v.industry); setHidden(v.hidden);
  };

  const allSelected = rows.length > 0 && rows.every((r) => selectedIds.includes(r.lead_id));
  const toggleAll = () => onSelect(allSelected ? [] : rows.map((r) => r.lead_id));
  const toggleOne = (id: string) => onSelect(selectedIds.includes(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id]);

  return (
    <div className="crm-table-wrap">
      <div className="crm-toolbar">
        <button type="button" className={`crm-btn${showFilters ? ' is-active' : ''}`} onClick={() => setShowFilters((s) => !s)} aria-expanded={showFilters}>
          <Filter size={14} aria-hidden="true" /> Filters
          {statuses.length + (industry ? 1 : 0) > 0 && <span className="crm-chip">{statuses.length + (industry ? 1 : 0)}</span>}
        </button>
        <div style={{ position: 'relative' }}>
          <button type="button" className={`crm-btn${showColumns ? ' is-active' : ''}`} onClick={() => setShowColumns((s) => !s)} aria-expanded={showColumns}>
            <Columns3 size={14} aria-hidden="true" /> Columns <ChevronDown size={12} aria-hidden="true" />
          </button>
          {showColumns && (
            <div role="menu" aria-label="Show or hide columns" className="crm-palette" style={{ position: 'absolute', insetBlockStart: '110%', insetInlineStart: 0, width: 260, inset: 'auto' }}>
              <ul>
                {COLUMNS.map((c) => (
                  <li key={c.id}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={!hidden.includes(c.id)}
                        onChange={() => setHidden((h) => (h.includes(c.id) ? h.filter((x) => x !== c.id) : [...h, c.id]))}
                      />
                      {c.label}
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <button type="button" className="crm-btn" onClick={saveView}><Save size={14} aria-hidden="true" /> Save view</button>
        {views.length > 0 && (
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            {views.map((v) => (
              <button key={v.name} type="button" className="crm-btn crm-btn--ghost" onClick={() => applyView(v)}>{v.name}</button>
            ))}
          </div>
        )}
        <span style={{ marginInlineStart: 'auto', color: 'var(--text-tertiary)', fontSize: 'var(--type-caption)' }}>
          {rows.length} of {leads.length} rows
        </span>
      </div>

      {showFilters && (
        <div className="crm-toolbar" role="group" aria-label="Filters" style={{ paddingBlockEnd: 8 }}>
          {STAGES.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`crm-btn${statuses.includes(s.id) ? ' is-active' : ''}`}
              aria-pressed={statuses.includes(s.id)}
              onClick={() => setStatuses((cur) => (cur.includes(s.id) ? cur.filter((x) => x !== s.id) : [...cur, s.id]))}
            >
              <span className="crm-dot" style={{ background: s.dot }} aria-hidden="true" /> {s.label}
            </button>
          ))}
          <select className="crm-btn" aria-label="Filter by industry" value={industry} onChange={(e) => setIndustry(e.target.value)}>
            <option value="">All industries</option>
            {industries.map((i) => <option key={i} value={i}>{i}</option>)}
          </select>
          {(statuses.length > 0 || Boolean(industry)) && (
            <button type="button" className="crm-btn crm-btn--ghost" onClick={() => { setStatuses([]); setIndustry(''); }}>
              <X size={14} aria-hidden="true" /> Clear
            </button>
          )}
        </div>
      )}

      {selectedIds.length > 0 && (
        <div className="crm-toolbar" role="region" aria-label="Bulk actions">
          <strong className="type-label">{selectedIds.length} selected</strong>
          <span style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            {STAGES.map((s) => (
              <button key={s.id} type="button" className="crm-btn" onClick={() => { onMove(selectedIds, s.id); onSelect([]); }}>
                Move to {s.label}
              </button>
            ))}
          </span>
          <button type="button" className="crm-btn crm-btn--ghost" onClick={() => onSelect([])}>Clear</button>
        </div>
      )}

      <table className="crm-table" aria-label="Leads table">
        <thead>
          <tr>
            <th style={{ width: 40 }}>
              <input type="checkbox" aria-label="Select all rows" checked={allSelected} onChange={toggleAll} />
            </th>
            {visible.map((c) => (
              <th key={c.id} className={c.numeric ? 'num' : undefined} style={{ width: widths[c.id], position: 'relative' }} aria-sort={sort.col === c.id ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <span className="crm-th">
                  <button type="button" onClick={() => setSort((s) => ({ col: c.id, dir: s.col === c.id && s.dir === 'asc' ? 'desc' : 'asc' }))}>
                    {c.label}
                    {sort.col === c.id && (sort.dir === 'asc' ? <ArrowUp size={12} aria-hidden="true" /> : <ArrowDown size={12} aria-hidden="true" />)}
                  </button>
                </span>
                <span
                  className="crm-th__resize"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`Resize ${c.label} column`}
                  onPointerDown={(e) => { resizeRef.current = { col: c.id, startX: e.clientX, startW: widths[c.id] }; document.body.style.cursor = 'col-resize'; }}
                />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((lead) => {
            const stage = stageOf(lead.status);
            const days = daysInStage(lead);
            const isSel = selectedIds.includes(lead.lead_id);
            return (
              <tr key={lead.lead_id} className={isSel ? 'is-selected' : ''} data-lead-row={lead.lead_id}>
                <td data-label="Select">
                  <input type="checkbox" aria-label={`Select ${text(lead.company)}`} checked={isSel} onChange={() => toggleOne(lead.lead_id)} />
                </td>
                {visible.map((c) => {
                  const editable = c.editable && c.field;
                  const raw = c.field ? (lead as any)[c.field] : null;
                  if (editable && editing?.id === lead.lead_id && editing.field === c.field) {
                    return (
                      <td key={c.id} data-label={c.label}>
                        <input
                          className="crm-cell-edit"
                          autoFocus
                          defaultValue={raw ?? ''}
                          aria-label={`Edit ${c.label}`}
                          onBlur={(e) => { void onUpdate(lead.lead_id, { [c.field as string]: e.target.value }); setEditing(null); }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                            if (e.key === 'Escape') { setEditing(null); }
                          }}
                        />
                      </td>
                    );
                  }
                  if (c.id === 'status') {
                    return (
                      <td key={c.id} data-label={c.label}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span className="crm-dot" style={{ background: stage.dot }} aria-hidden="true" />
                          {stage.label}
                        </span>
                      </td>
                    );
                  }
                  if (c.id === 'value') return <td key={c.id} data-label={c.label} className="num">{money(lead.value)}</td>;
                  if (c.id === 'score') return <td key={c.id} data-label={c.label} className="num">{lead.watan_score === null || lead.watan_score === undefined ? '—' : Math.round(Number(lead.watan_score))}</td>;
                  if (c.id === 'days') return <td key={c.id} data-label={c.label} className="num">{days === null ? '—' : days}</td>;
                  if (c.id === 'owner') return <td key={c.id} data-label={c.label}>—</td>;
                  if (c.id === 'created') return <td key={c.id} data-label={c.label}>{lead.created_at ? new Date(lead.created_at).toLocaleDateString('en-GB') : '—'}</td>;
                  return (
                    <td
                      key={c.id}
                      data-label={c.label}
                      onDoubleClick={() => { if (editable) setEditing({ id: lead.lead_id, field: c.field as keyof Lead }); }}
                      title={editable ? 'Double-click to edit' : undefined}
                    >
                      <button
                        type="button"
                        className="crm-cell-edit"
                        style={{ textAlign: 'start' }}
                        onClick={() => onOpen(lead, null)}
                        aria-label={`Open ${text(lead.company)}`}
                      >
                        {text(raw)}
                      </button>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>

      {rows.length === 0 && (
        <EmptyState
          className="crm-state flex-1 min-h-[200px]"
          title={leads.length === 0 ? 'No leads yet' : 'No rows match these filters'}
          description={leads.length === 0 ? 'Harvest leads or import a CSV to fill the pipeline.' : 'Clear the filters or change the search to see more records.'}
          actionLabel={statuses.length > 0 || industry || query ? 'Clear filters' : undefined}
          onAction={statuses.length > 0 || industry || query ? () => { setStatuses([]); setIndustry(''); onQuery(''); } : undefined}
        />
      )}
    </div>
  );
};

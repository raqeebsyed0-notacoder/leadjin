/**
 * Board — stage columns with real counts and totals, sticky headers, cards that
 * carry the fields we actually have, and drag that snaps into a column.
 *
 * Drag: HTML5 drag events for the pointer path; keyboard equivalent is
 * Alt+ArrowRight / Alt+ArrowLeft on a focused card (moves one stage).
 */
import React, { useMemo, useRef, useState } from 'react';
import { STAGES, daysInStage, initials, money, stageOf, text, type Lead } from './types';

interface BoardProps {
  leads: Lead[];
  selectedId: string | null;
  onOpen: (lead: Lead, el: HTMLElement | null) => void;
  onMove: (ids: string[], status: string) => void;
}

const Card: React.FC<{
  lead: Lead;
  selected: boolean;
  onOpen: (lead: Lead, el: HTMLElement | null) => void;
  onMove: (ids: string[], status: string) => void;
}> = ({ lead, selected, onOpen, onMove }) => {
  const ref = useRef<HTMLButtonElement>(null);
  const days = daysInStage(lead);
  const stage = stageOf(lead.status);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onOpen(lead, ref.current);
      return;
    }
    if (e.altKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      const idx = STAGES.findIndex((s) => s.id === stage.id);
      const next = STAGES[idx + (e.key === 'ArrowRight' ? 1 : -1)];
      if (next) { e.preventDefault(); onMove([lead.lead_id], next.id); }
    }
  };

  return (
    <button
      ref={ref}
      type="button"
      className={`crm-card${selected ? ' is-selected' : ''}`}
      draggable
      data-lead-id={lead.lead_id}
      aria-label={`${text(lead.company)} — ${text(lead.name)}, ${stage.label}, ${money(lead.value)}`}
      onClick={() => onOpen(lead, ref.current)}
      onKeyDown={onKeyDown}
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', lead.lead_id);
        e.dataTransfer.effectAllowed = 'move';
        (e.currentTarget as HTMLElement).classList.add('is-dragging');
      }}
      onDragEnd={(e) => (e.currentTarget as HTMLElement).classList.remove('is-dragging')}
    >
      <span className="crm-card__top">
        <span className="crm-avatar" aria-hidden="true">{initials(lead.name, lead.company)}</span>
        <span style={{ minWidth: 0, flex: 1 }}>
          <span className="crm-card__company" title={lead.company ?? undefined}>{text(lead.company)}</span>
          <span className="crm-card__person" title={lead.name ?? undefined}>{text(lead.name)}</span>
        </span>
      </span>
      <span className="crm-card__row">
        <span className="crm-chip">{text(lead.industry)}</span>
        <span title={days === null ? 'Stage date unknown' : `${days} day(s) in stage`}>
          {days === null ? '—' : `${days}d`}
        </span>
        <span className="crm-card__value">{money(lead.value)}</span>
      </span>
    </button>
  );
};

export const Board: React.FC<BoardProps> = ({ leads, selectedId, onOpen, onMove }) => {
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const byStage = useMemo(() => {
    const map = new Map<string, Lead[]>();
    for (const s of STAGES) map.set(s.id, []);
    for (const lead of leads) {
      const stage = stageOf(lead.status).id;
      map.get(stage)?.push(lead);
    }
    return map;
  }, [leads]);

  return (
    <div className="crm-board" role="region" aria-label="Pipeline board">
      {STAGES.map((stage) => {
        const rows = byStage.get(stage.id) ?? [];
        const total = rows.reduce((sum, l) => sum + (typeof l.value === 'number' ? l.value : 0), 0);
        const unknownValue = rows.filter((l) => l.value === null || l.value === undefined).length;
        return (
          <section
            key={stage.id}
            className={`crm-col${dropTarget === stage.id ? ' is-drop-target' : ''}`}
            aria-label={`${stage.label}: ${rows.length} leads`}
            onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setDropTarget(stage.id); }}
            onDragLeave={() => setDropTarget((t) => (t === stage.id ? null : t))}
            onDrop={(e) => {
              e.preventDefault();
              setDropTarget(null);
              const id = e.dataTransfer.getData('text/plain');
              if (id) onMove([id], stage.id);
            }}
          >
            <header className="crm-col__head">
              <span className="crm-dot" style={{ background: stage.dot }} aria-hidden="true" />
              <span className="crm-col__name">{stage.label}</span>
              <span className="crm-col__count">{rows.length}</span>
              <span className="crm-col__total" title={unknownValue ? `${unknownValue} lead(s) with no invoice value` : 'Sum of invoice values'}>
                {money(total)}
              </span>
            </header>
            <div className="crm-col__body">
              {rows.length === 0 ? (
                <p className="crm-empty-col" style={{ cursor: 'default' }}>No leads in this stage</p>
              ) : rows.map((lead) => (
                <Card
                  key={lead.lead_id}
                  lead={lead}
                  selected={selectedId === lead.lead_id}
                  onOpen={onOpen}
                  onMove={onMove}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
};

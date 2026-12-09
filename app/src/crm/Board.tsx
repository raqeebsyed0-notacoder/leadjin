/**
 * Board — stage columns with real counts and totals, sticky headers, cards that
 * carry the fields we actually have, and pointer drag that snaps into a column.
 *
 * Drag is pointer-based (not HTML5 DnD) so it behaves the same for mouse, pen
 * and touch and can be driven by automation. Keyboard equivalent: Alt+ArrowRight
 * / Alt+ArrowLeft on a focused card moves it one stage.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { STAGES, daysInStage, initials, money, stageOf, text, type Lead } from './types';
import { EmptyState } from '../components/EmptyState';

interface BoardProps {
  leads: Lead[];
  selectedId: string | null;
  onOpen: (lead: Lead, el: HTMLElement | null) => void;
  onMove: (ids: string[], status: string) => void;
}

const Card: React.FC<{
  lead: Lead;
  selected: boolean;
  dragging: boolean;
  onOpen: (lead: Lead, el: HTMLElement | null) => void;
  onMove: (ids: string[], status: string) => void;
  onPointerDown: (e: React.PointerEvent, lead: Lead) => void;
}> = ({ lead, selected, dragging, onOpen, onMove, onPointerDown }) => {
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
      className={`crm-card${selected ? ' is-selected' : ''}${dragging ? ' is-dragging' : ''}`}
      data-lead-id={lead.lead_id}
      aria-label={`${text(lead.company)} — ${text(lead.name)}, ${stage.label}, ${money(lead.value)}`}
      onClick={() => onOpen(lead, ref.current)}
      onKeyDown={onKeyDown}
      onPointerDown={(e) => onPointerDown(e, lead)}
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
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const drag = useRef<{ id: string; startX: number; startY: number; active: boolean } | null>(null);

  const columnAt = (x: number, y: number): string | null => {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    const col = el?.closest('[data-stage]') as HTMLElement | null;
    return col?.getAttribute('data-stage') ?? null;
  };

  useEffect(() => {
    const move = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      if (!d.active) {
        if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 5) return;
        d.active = true;
        setDraggingId(d.id);
      }
      setDropTarget(columnAt(e.clientX, e.clientY));
    };
    const up = (e: PointerEvent) => {
      const d = drag.current;
      drag.current = null;
      if (d?.active) {
        const stage = columnAt(e.clientX, e.clientY);
        if (stage) onMove([d.id], stage);
      }
      setDraggingId(null);
      setDropTarget(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [onMove]);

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
            data-stage={stage.id}
            aria-label={`${stage.label}: ${rows.length} leads`}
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
                <EmptyState
                  compact
                  title="No leads in this stage"
                  description="Drop a card here or add a lead to this stage."
                  className="min-h-[88px]"
                />
              ) : rows.map((lead) => (
                <Card
                  key={lead.lead_id}
                  lead={lead}
                  selected={selectedId === lead.lead_id}
                  dragging={draggingId === lead.lead_id}
                  onOpen={onOpen}
                  onMove={onMove}
                  onPointerDown={(e, l) => { drag.current = { id: l.lead_id, startX: e.clientX, startY: e.clientY, active: false }; }}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
};

/**
 * CommandPalette — Cmd/Ctrl-K. Searches leads and runs workspace actions.
 * Fully keyboard driven: Up/Down move, Enter runs, Esc closes.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { text, type Lead } from './types';

export interface Command {
  id: string;
  label: string;
  group: string;
  run: () => void;
}

interface Props {
  leads: Lead[];
  commands: Command[];
  onClose: () => void;
  onOpenLead: (lead: Lead) => void;
}

export const CommandPalette: React.FC<Props> = ({ leads, commands, onClose, onOpenLead }) => {
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); }, []);

  const items = useMemo(() => {
    const query = q.trim().toLowerCase();
    const cmdHits = commands
      .filter((c) => !query || c.label.toLowerCase().includes(query) || c.group.toLowerCase().includes(query))
      .map((c) => ({ kind: 'cmd' as const, id: c.id, label: c.label, group: c.group, run: c.run }));
    const leadHits = (query ? leads.filter((l) => [l.company, l.name, l.email].some((v) => String(v || '').toLowerCase().includes(query))) : leads.slice(0, 5))
      .slice(0, 8)
      .map((l) => ({ kind: 'lead' as const, id: l.lead_id, label: `${text(l.company)}${l.name ? ` — ${l.name}` : ''}`, group: 'Leads', run: () => onOpenLead(l) }));
    return [...cmdHits, ...leadHits].slice(0, 14);
  }, [commands, leads, q, onOpenLead]);

  useEffect(() => { setActive(0); }, [q]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(i + 1, items.length - 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    if (e.key === 'Enter') {
      e.preventDefault();
      const item = items[active];
      if (item) { onClose(); item.run(); }
    }
  };

  let lastGroup = '';
  return (
    <>
      <div className="crm-scrim" onClick={onClose} aria-hidden="true" />
      <div className="crm-palette" role="dialog" aria-modal="true" aria-label="Command palette" onKeyDown={onKeyDown}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingInline: 16 }}>
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search leads or run a command…"
            aria-label="Search leads or run a command"
            aria-controls="crm-palette-list"
            aria-activedescendant={items[active] ? `palette-${items[active].id}` : undefined}
          />
        </div>
        <ul id="crm-palette-list" role="listbox" aria-label="Results">
          {items.length === 0 && <li className="crm-palette__group">No matches</li>}
          {items.map((item, i) => {
            const header = item.group !== lastGroup ? item.group : null;
            lastGroup = item.group;
            return (
              <React.Fragment key={`${item.kind}-${item.id}`}>
                {header && <li className="crm-palette__group" role="presentation">{header}</li>}
                <li role="option" aria-selected={i === active} id={`palette-${item.id}`}>
                  <button type="button" data-active={i === active} onMouseEnter={() => setActive(i)} onClick={() => { onClose(); item.run(); }}>
                    {item.label}
                  </button>
                </li>
              </React.Fragment>
            );
          })}
        </ul>
      </div>
    </>
  );
};

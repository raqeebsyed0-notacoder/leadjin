// CalendarView — the booking surface, reachable from the main navigation.
// Reads GET /api/calendar/events and writes POST /api/calendar/book. Prayer
// conflicts and unknown leads are shown with the server's suggestion, never
// silently moved.
import React, { useCallback, useEffect, useState } from 'react';
import { CalendarDays, Plus, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { api, LeadJinApiError } from '@/src/api/client';

interface LeadOption { lead_id: string; name?: string | null; company?: string | null; email?: string | null }

interface Booking {
  id: number | string;
  lead_id: string;
  start_time: string;
  end_time: string;
  summary?: string | null;
  status?: string | null;
  created_at?: string | null;
}

interface Props {
  authToken: string;
  leads: LeadOption[];
}


const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const fmt = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : `${d.toLocaleString('en-GB', { timeZone: 'Asia/Riyadh', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })} Asia/Riyadh`;
};

export const CalendarView: React.FC<Props> = ({ authToken, leads }) => {
  const [events, setEvents] = useState<Booking[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [leadId, setLeadId] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [summary, setSummary] = useState('');
  const [state, setState] = useState<'idle' | 'saving' | 'done' | 'denied'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api.get('/api/calendar/events');
      setEvents(Array.isArray(data) ? data : data?.events ?? []);
      setLoadError(null);
    } catch (err: any) {
      setLoadError(err?.message || 'Could not load bookings.');
      setEvents(null);
    }
  }, [authToken]);

  useEffect(() => { void load(); }, [load]);

  const leadName = (id: string) => {
    const l = leads.find((x) => x.lead_id === id);
    return l ? [l.company, l.name].filter(Boolean).join(' — ') || 'Unnamed lead' : id;
  };

  const book = async () => {
    if (!leadId || !start || !end) {
      setConflict('Choose a lead, a start time and an end time.');
      setSuggestion(null);
      setState('denied');
      return;
    }
    const startMs = new Date(start).getTime();
    const endMs = new Date(end).getTime();
    if (!(endMs > startMs)) {
      setConflict('End time must be after start time.');
      setState('denied');
      return;
    }
    const overlap = (events ?? []).some((b) => startMs < new Date(b.end_time).getTime() && endMs > new Date(b.start_time).getTime());
    if (overlap) {
      setConflict('That time overlaps an existing booking (Asia/Riyadh). Pick another time.');
      setState('denied');
      return;
    }
    setState('saving');
    setConflict(null);
    setSuggestion(null);
    setMessage(null);
    try {
      const data = await api.post('/api/calendar/book', {
        lead_id: leadId,
        start_time: new Date(start).toISOString(),
        end_time: new Date(end).toISOString(),
        summary: summary.trim() || 'Discovery call',
      });
      if (data) {
        setState('done');
        setMessage(data.message || 'Booking confirmed.');
        await load();
        return;
      }
    } catch (err) {
      setState('denied');
      const data: any = err instanceof LeadJinApiError ? (err.body ?? {}) : {};
      const durationMs = Math.max(0, new Date(end).getTime() - new Date(start).getTime());
      if (data.error === 'prayer_time_conflict') {
        setConflict(data.message || 'The time overlaps a prayer.');
        setSuggestion(data.suggested_time ? toLocalInput(data.suggested_time) : null);
        if (data.suggested_time) setEnd(toLocalInput(new Date(new Date(data.suggested_time).getTime() + durationMs).toISOString()));
      } else if (data.error === 'lead_not_found') {
        setConflict('That lead no longer exists or is not in your workspace.');
      } else if (err instanceof LeadJinApiError) {
        setConflict(data.error || err.message || `Booking refused (HTTP ${err.status}).`);
      } else {
        setConflict('Could not reach the server. No booking was created.');
      }
    }
  };

  const useSuggestion = () => {
    if (!suggestion) return;
    const durationMs = Math.max(0, new Date(end).getTime() - new Date(start).getTime());
    setStart(suggestion);
    setEnd(toLocalInput(new Date(new Date(suggestion).getTime() + durationMs).toISOString()));
    setConflict(null);
    setSuggestion(null);
  };

  return (
    <div className="flex-1 flex flex-col p-5 md:p-10 pb-24 md:pb-10 overflow-y-auto min-w-0">
      <div className="max-w-4xl mx-auto w-full space-y-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-2xl md:text-3xl font-light tracking-tight">Calendar</h2>
            <p className="type-caption font-mono uppercase tracking-widest opacity-40 mt-1">Bookings and meeting requests, times in Asia/Riyadh</p>
          </div>
          <button type="button" onClick={() => void load()} className="px-4 py-2 rounded-full glass text-xs font-bold uppercase tracking-widest opacity-70 hover:opacity-100">
            Refresh
          </button>
        </div>

        {loadError && (
          <div role="alert" className="p-4 rounded-2xl bg-state-danger-soft border border-state-danger/30 text-xs">
            {loadError}
          </div>
        )}

        <div className="glass p-5 md:p-8 rounded-3xl space-y-4 border border-app-border">
          <h3 className="text-sm font-bold flex items-center gap-2"><Plus size={16} /> Book a meeting</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block type-caption font-bold uppercase tracking-widest opacity-60 mb-1">Lead</label>
              <select value={leadId} onChange={(e) => setLeadId(e.target.value)} className="w-full bg-app-bg border border-app-border rounded-xl px-4 py-3 text-sm outline-none focus:border-app-accent">
                <option value="">Select a lead</option>
                {leads.map((l) => (
                  <option key={l.lead_id} value={l.lead_id}>{[l.company, l.name].filter(Boolean).join(' — ') || 'Unnamed lead'}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block type-caption font-bold uppercase tracking-widest opacity-60 mb-1">Summary</label>
              <input value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="Discovery call" className="w-full bg-app-bg border border-app-border rounded-xl px-4 py-3 text-sm outline-none focus:border-app-accent" />
            </div>
            <div>
              <label className="block type-caption font-bold uppercase tracking-widest opacity-60 mb-1">Start</label>
              <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} className="w-full bg-app-bg border border-app-border rounded-xl px-4 py-3 text-sm outline-none focus:border-app-accent" />
            </div>
            <div>
              <label className="block type-caption font-bold uppercase tracking-widest opacity-60 mb-1">End</label>
              <input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} className="w-full bg-app-bg border border-app-border rounded-xl px-4 py-3 text-sm outline-none focus:border-app-accent" />
            </div>
          </div>
          <button type="button" onClick={book} disabled={state === 'saving'} className="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-app-accent text-app-bg text-xs font-bold uppercase tracking-widest hover:opacity-80 transition-opacity disabled:opacity-40">
            <CalendarDays size={16} /> {state === 'saving' ? 'Booking…' : 'Book meeting'}
          </button>
          <p className="type-caption opacity-50">The booking and its confirmation email commit together. A refused booking writes nothing.</p>
        </div>

        {state === 'done' && message && (
          <div role="status" className="flex items-start gap-3 p-4 rounded-2xl bg-app-accent/10 border border-app-accent/30 text-sm">
            <CheckCircle2 size={20} className="text-app-accent shrink-0 mt-0.5" /> {message}
          </div>
        )}

        {(state === 'denied' || conflict) && (
          <div role="alert" className="p-4 rounded-2xl bg-state-danger-soft border border-state-danger/30 text-xs space-y-2">
            <div className="flex items-start gap-3">
              <AlertTriangle size={20} className="text-state-danger shrink-0 mt-0.5" />
              <p className="font-bold">Booking not created</p>
            </div>
            <p>{conflict}</p>
            {suggestion && (
              <button type="button" onClick={useSuggestion} className="px-4 py-2 rounded-xl bg-app-accent text-app-bg text-xs font-bold uppercase tracking-widest">
                Use suggested time
              </button>
            )}
          </div>
        )}

        <div>
          <h3 className="text-sm font-bold uppercase tracking-widest opacity-60 mb-3">Bookings</h3>
          {events === null ? (
            <p className="text-xs opacity-60">Loading bookings…</p>
          ) : events.length === 0 ? (
            <div className="glass p-8 rounded-3xl border border-app-border text-center opacity-60">
              <CalendarDays size={28} className="mx-auto mb-2" />
              <p className="text-sm">No bookings yet.</p>
              <p className="type-caption mt-1">Book a meeting above and it appears here.</p>
            </div>
          ) : (
            <ul className="space-y-3">
              {events.map((b) => (
                <li key={String(b.id)} className="glass p-4 rounded-2xl border border-app-border flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-bold truncate">{b.summary || 'Meeting'}</p>
                    <p className="type-caption opacity-70 mt-0.5">{leadName(b.lead_id)}</p>
                  </div>
                  <div className="text-xs opacity-80 shrink-0">
                    <p>{fmt(b.start_time)}</p>
                    <p className="opacity-60">to {fmt(b.end_time)}</p>
                    <p className="type-caption mt-1 opacity-60">{b.status || '—'}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
};

export default CalendarView;
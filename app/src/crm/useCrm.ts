/**
 * useCrm — the workspace's single data path.
 *
 * Reads GET /api/leads (real rows with invoice value) and GET /api/jin/board
 * (cost per lead, null when unknown). Every mutation goes back to the API and
 * the list is re-read; nothing is invented locally.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Lead } from './types';

export interface CrmState {
  leads: Lead[];
  loading: boolean;
  error: string | null;
  costPerLead: number | null;
  costPerLeadKnown: boolean;
  leadCount: number | null;
  reload: () => Promise<void>;
  moveLeads: (ids: string[], status: string) => Promise<{ ok: number; failed: number }>;
  updateLead: (id: string, patch: Partial<Pick<Lead, 'name' | 'title' | 'company' | 'industry' | 'email' | 'phone' | 'linkedin'>>) => Promise<boolean>;
  logNote: (id: string, summary: string) => Promise<boolean>;
}

async function jsonOrThrow(res: Response) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as any)?.error || `Request failed (${res.status})`);
  return body;
}

export function useCrm(authToken: string): CrmState {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [leadCount, setLeadCount] = useState<number | null>(null);
  const [costPerLead, setCostPerLead] = useState<number | null>(null);
  const [costPerLeadKnown, setCostPerLeadKnown] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    if (!authToken) return;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setError(null);
    try {
      const headers = { Authorization: `Bearer ${authToken}` };
      const [leadsRes, boardRes] = await Promise.all([
        fetch('/api/leads', { headers, signal: controller.signal }),
        fetch('/api/jin/board', { headers, signal: controller.signal }),
      ]);
      const rows = await jsonOrThrow(leadsRes);
      if (controller.signal.aborted) return;
      setLeads(Array.isArray(rows) ? (rows as Lead[]) : []);
      try {
        const board = await jsonOrThrow(boardRes);
        const cpl = (board as any)?.costPerLead;
        setCostPerLead(typeof cpl === 'number' && Number.isFinite(cpl) ? cpl : null);
        setCostPerLeadKnown(typeof cpl === 'number' && Number.isFinite(cpl));
        setLeadCount(typeof (board as any)?.leadCount === 'number' ? (board as any).leadCount : null);
      } catch {
        setCostPerLead(null);
        setCostPerLeadKnown(false);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Could not load leads');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [authToken]);

  useEffect(() => { void reload(); return () => abort.current?.abort(); }, [reload]);

  const moveLeads = useCallback(async (ids: string[], status: string) => {
    let ok = 0;
    let failed = 0;
    for (const id of ids) {
      try {
        const res = await fetch('/api/leads/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
          body: JSON.stringify({ id, status }),
        });
        if (res.ok) ok += 1; else failed += 1;
      } catch { failed += 1; }
    }
    // Optimistic local move so the board does not jump, then re-read the truth.
    if (ok) {
      setLeads((prev) => prev.map((l) => (ids.includes(l.lead_id) ? { ...l, status, stage_entered_at: new Date().toISOString() } : l)));
      void reload();
    }
    return { ok, failed };
  }, [authToken, reload]);

  const updateLead = useCallback(async (id: string, patch: Record<string, unknown>) => {
    try {
      const res = await fetch(`/api/leads/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
        body: JSON.stringify(patch),
      });
      if (!res.ok) return false;
      setLeads((prev) => prev.map((l) => (l.lead_id === id ? { ...l, ...(patch as Partial<Lead>) } : l)));
      return true;
    } catch { return false; }
  }, [authToken]);

  const logNote = useCallback(async (id: string, summary: string) => {
    try {
      const res = await fetch(`/api/leads/${encodeURIComponent(id)}/interactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ type: 'NOTE', summary }),
      });
      return res.ok;
    } catch { return false; }
  }, [authToken]);

  return useMemo(() => ({
    leads, loading, error, costPerLead, costPerLeadKnown, leadCount,
    reload, moveLeads, updateLead, logNote,
  }), [leads, loading, error, costPerLead, costPerLeadKnown, leadCount, reload, moveLeads, updateLead, logNote]);
}

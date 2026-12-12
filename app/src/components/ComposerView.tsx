// ComposerView — the email composer, reachable from the main navigation.
// Sends through the same single gate as the API: /api/email/queue. A refusal
// renders the server's code and reason plus the next action; a success renders
// "queued" (the worker sends, this form never does).
import React, { useMemo, useState } from 'react';
import { Send, AlertTriangle, CheckCircle2, ArrowRight } from 'lucide-react';

interface LeadOption { lead_id: string; name?: string | null; company?: string | null; email?: string | null }

interface Props {
  authToken: string;
  leads: LeadOption[];
}

type State = 'idle' | 'sending' | 'queued' | 'denied';

const NEXT_STEPS: Record<string, string> = {
  pdpl_no_basis: 'No lawful basis is recorded for this contact. Next: open the lead → Compliance → add a basis (evidence, sender identity, purpose and permitted channel), then queue again.',
  pdpl_purpose_not_permitted: 'The recorded basis does not cover this channel and purpose. Next: update the basis purpose/permitted channels, or choose a contact whose basis permits this email.',
  gate_opt_out_key_missing: 'The send gate is misconfigured on the server (opt-out key missing). Nothing was queued; ask the administrator to set the opt-out key, then try again.',
  do_not_contact: 'This contact is flagged do not contact. Next: choose another contact or have the flag reviewed by a compliance owner.',
  suppressed: 'This address is suppressed (opt-out or bounce). Next: choose another contact.',
  trial_expired: 'The 14-day Pro trial has ended. Next: upgrade to continue sending outreach.',
  lead_not_found: 'That lead no longer exists or is not in your workspace. Next: refresh the lead list and choose it again.',
};

export const ComposerView: React.FC<Props> = ({ authToken, leads }) => {
  const [leadId, setLeadId] = useState('');
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [state, setState] = useState<State>('idle');
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  const selected = useMemo(() => leads.find((l) => l.lead_id === leadId), [leads, leadId]);

  const onLead = (id: string) => {
    setLeadId(id);
    const lead = leads.find((l) => l.lead_id === id);
    setTo(lead?.email || '');
    setSubject('');
    setBody('');
    setState('idle');
    setResult(null);
    setError(null);
  };

  const send = async () => {
    if (!leadId || !to.trim() || !subject.trim() || !body.trim()) {
      setError('Choose a lead and fill the recipient, subject and body before queueing.');
      setState('denied');
      return;
    }
    setState('sending');
    setError(null);
    try {
      const res = await fetch('/api/email/queue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ lead_id: leadId, to_email: to.trim(), subject: subject.trim(), body }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.queued) {
        setState('queued');
        setResult(data);
        return;
      }
      setState('denied');
      setResult(data);
      if (res.status === 404) setError('That lead no longer exists or is not in your workspace.');
      else if (res.status === 403) setError(data.message || 'Your subscription does not allow sending right now.');
      else if (res.status === 429) setError('Rate limit exceeded (50 emails/hour). Wait an hour and try again.');
      else setError(data.error || `Queue refused (HTTP ${res.status}).`);
    } catch {
      setState('denied');
      setError('Could not reach the server. Nothing was queued.');
    }
  };

  const code = result?.code as string | undefined;
  const next = code ? NEXT_STEPS[code] : null;

  return (
    <div className="flex-1 flex flex-col p-5 md:p-10 pb-24 md:pb-10 overflow-y-auto min-w-0">
      <div className="max-w-3xl mx-auto w-full space-y-6">
        <div>
          <h2 className="text-2xl md:text-3xl font-light tracking-tight">Email composer</h2>
          <p className="type-caption font-mono uppercase tracking-widest opacity-40 mt-1">Queue outreach through the PDPL gate</p>
        </div>

        <div className="glass p-5 md:p-8 rounded-3xl space-y-5 border border-app-border">
          {leads.length === 0 ? (
            <div className="glass p-8 rounded-3xl border border-app-border text-center opacity-70">
              <p className="text-sm font-bold">No leads in the workspace</p>
              <p className="type-caption mt-1">Harvest or import leads first, then come back to compose an email.</p>
            </div>
          ) : (
            <>
              <label className="block type-caption font-bold uppercase tracking-widest opacity-60">Lead</label>
              <select
                value={leadId}
                onChange={(e) => onLead(e.target.value)}
                className="w-full bg-app-bg border border-app-border rounded-xl px-4 py-3 text-sm outline-none focus:border-app-accent"
              >
                <option value="">Select a lead</option>
                {leads.map((l) => (
                  <option key={l.lead_id} value={l.lead_id}>
                    {[l.company, l.name].filter(Boolean).join(' — ') || 'Unnamed lead'}
                  </option>
                ))}
              </select>

              <label className="block type-caption font-bold uppercase tracking-widest opacity-60">To</label>
              <input
                type="email"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                placeholder="name@company.com"
                className="w-full bg-app-bg border border-app-border rounded-xl px-4 py-3 text-sm outline-none focus:border-app-accent"
              />

              <label className="block type-caption font-bold uppercase tracking-widest opacity-60">Subject</label>
              <input
                type="text"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                maxLength={200}
                placeholder="Short, specific subject"
                className="w-full bg-app-bg border border-app-border rounded-xl px-4 py-3 text-sm outline-none focus:border-app-accent"
              />

              <label className="block type-caption font-bold uppercase tracking-widest opacity-60">Body</label>
              <textarea
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={8}
                placeholder="Write the message. Arabic or English."
                className="w-full bg-app-bg border border-app-border rounded-xl px-4 py-3 text-sm outline-none focus:border-app-accent resize-y"
              />

              <button
                type="button"
                onClick={send}
                disabled={state === 'sending'}
                className="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-app-accent text-app-bg text-xs font-bold uppercase tracking-widest hover:opacity-80 transition-opacity disabled:opacity-40"
              >
                <Send size={16} />
                {state === 'sending' ? 'Queueing…' : 'Queue email'}
              </button>
              <p className="type-caption opacity-50">Queueing does not send by itself: the worker delivers queued mail. A refused send writes no row.</p>
            </>
          )}
        </div>

        {state === 'queued' && (
          <div role="status" className="flex items-start gap-3 p-4 rounded-2xl bg-app-accent/10 border border-app-accent/30">
            <CheckCircle2 size={20} className="text-app-accent shrink-0 mt-0.5" />
            <div>
              <p className="text-sm font-bold">Queued</p>
              <p className="text-xs opacity-70 mt-1">The email is queued for the worker. Status: queued.</p>
            </div>
          </div>
        )}

        {state === 'denied' && (
          <div role="alert" className="p-4 rounded-2xl bg-state-danger-soft border border-state-danger/30">
            <div className="flex items-start gap-3">
              <AlertTriangle size={20} className="text-state-danger shrink-0 mt-0.5" />
              <div className="space-y-2 min-w-0">
                <p className="text-sm font-bold">Send refused — nothing was queued</p>
                <p className="text-xs opacity-80">{error}</p>
                {code && (
                  <p className="type-caption font-mono opacity-70">
                    code: {code}{result?.reason ? ` · reason: ${result.reason}` : ''}
                  </p>
                )}
                {next && (
                  <p className="text-xs flex items-start gap-2">
                    <ArrowRight size={14} className="shrink-0 mt-0.5" />
                    {next}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ComposerView;
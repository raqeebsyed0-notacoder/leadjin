/**
 * CRM domain types — the shapes the API actually returns, and the honest
 * formatting rules the workspace obeys: null/undefined render as an em dash,
 * 0 is a real value, and nothing is invented client-side.
 */

export type LeadStatus = 'NEW' | 'CONTACTED' | 'REPLIED' | 'MEETING' | 'PROPOSAL' | 'CLOSED';

export interface Stage {
  id: LeadStatus;
  label: string;
  /** One colour per stage: colour carries meaning, it does not decorate. */
  dot: string;
}

export const STAGES: Stage[] = [
  { id: 'NEW', label: 'New', dot: 'var(--chart-1)' },
  { id: 'CONTACTED', label: 'Contacted', dot: 'var(--chart-2)' },
  { id: 'REPLIED', label: 'Replied', dot: 'var(--chart-6)' },
  { id: 'MEETING', label: 'Meeting', dot: 'var(--chart-5)' },
  { id: 'PROPOSAL', label: 'Proposal', dot: 'var(--chart-4)' },
  { id: 'CLOSED', label: 'Closed', dot: 'var(--chart-3)' },
];

export interface Lead {
  lead_id: string;
  name: string | null;
  title: string | null;
  company: string | null;
  email: string | null;
  phone: string | null;
  linkedin: string | null;
  website: string | null;
  industry: string | null;
  industry_source?: string | null;
  status: string | null;
  lead_score: number | null;
  vision_2030_score: number | null;
  vision_2030_program: string | null;
  watan_score: number | null;
  /** Real invoice sum in minor units; 0 means no invoices, not unknown. */
  value: number | null;
  stage_entered_at: string | null;
  created_at: string | null;
  email_verified: number | null;
  provenance_url: string | null;
  do_not_contact: number | null;
}

export const EM_DASH = '—';

export const isMissing = (v: unknown): boolean =>
  v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v));

export const text = (v: unknown): string => (isMissing(v) || v === '' ? EM_DASH : String(v));

export function daysInStage(lead: Pick<Lead, 'stage_entered_at' | 'created_at'>): number | null {
  const iso = lead.stage_entered_at || lead.created_at;
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((Date.now() - t) / 86400000));
}

/**
 * Money unit rule: API invoice/pipeline values are minor units (halalas).
 * SAR 1,150 is stored and returned as 115000 and must render as SAR 1,150,
 * never SAR 115,000. This is the one conversion point for CRM surfaces.
 */
export function money(value: number | null, currency = 'SAR'): string {
  if (isMissing(value)) return EM_DASH;
  return `${currency} ${(Number(value) / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

/** VAT is a fraction in the API: 0.15, shown as 15% only in labels. */
export function vatTotals(subtotal: number, vatRate = 0.15) {
  const vat = Math.round(subtotal * vatRate);
  return { subtotal, vatRate, vat, total: subtotal + vat };
}

export function initials(name: string | null, company: string | null): string {
  const source = (name || company || '').trim();
  if (!source) return EM_DASH;
  const parts = source.split(/\s+/).filter(Boolean);
  return (parts[0]?.[0] || '') + (parts[1]?.[0] || '');
}

export function stageOf(status: string | null): Stage {
  return STAGES.find((s) => s.id === (status || '').toUpperCase()) || STAGES[0];
}

export function domainOf(lead: Lead): string | null {
  const raw = lead.website || lead.email || '';
  if (!raw) return null;
  const v = raw.includes('@') ? raw.split('@').pop() || '' : raw.replace(/^[a-z]+:\/\//i, '');
  return v.replace(/^www\./, '').split('/')[0].toLowerCase() || null;
}

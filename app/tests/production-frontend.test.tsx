// @vitest-environment jsdom
/**
 * Team D production frontend/landing truth tests (2026-12-24).
 * Pattern: Mission Not Task + Honest Editor + Checked Assumed Couldnt Check.
 * OMH primary omh-frontend, verification omh-verification-gate.
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { resolveContent } from '../src/landing/landingContentSelector';
import { PRICING } from '../src/landing/pricingConfig';
import { money, vatTotals } from '../src/crm/types';
import { clearUserStorage, userStorageKey } from '../src/api/client';
import { AskJinDock } from '../src/components/autopilot/AskJinDock';
import { ComposerView } from '../src/components/ComposerView';
import AiConnectionSettings from '../src/components/AiConnectionSettings';
import { Footer } from '../src/landing/components/Footer';

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
const jsonResponse = (body: unknown, ok = true, status = 200) =>
  ({ ok, status, statusText: ok ? 'OK' : 'Error', json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) } as unknown as Response);

beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('landing truth copy', () => {
  it.each(['en', 'ar'] as const)('%s: no placeholders, dataset, credit wall, founder trial or auto-send', (lang) => {
    const text = JSON.stringify(resolveContent(lang));
    expect(text).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    expect(text).not.toMatch(/6,?700|30 credits|30 رصيد|dataset of more|Saudi company dataset|قاعدة بيانات الشركات السعودية|Attio/i);
    expect(text).not.toMatch(/model we provide|trial includes an AI model|نموذج نوفره|على حسابنا/i);
    expect(text).not.toMatch(/unless you set up autopilot|الوضع التلقائي/i);
    expect(text).toMatch(/Solar Mini 4\.5/);
    expect(text).toMatch(/\$20/);
    expect(text).toMatch(/CRM/);
    expect(text).toMatch(/ERP/);
  });
  it('free lead proof and all-in-one are explicit in English', () => {
    const text = JSON.stringify(resolveContent('en'));
    expect(text).toMatch(/free lead/i);
    expect(text).toMatch(/lead generation/i);
    expect(text).toMatch(/email/i);
    expect(text).not.toMatch(/Saudi Arabia is the only|Saudi-only/i);
  });
  it('footer omits dead legal links and shows original logo image', () => {
    render(<Footer t={resolveContent('en')} darkMode />);
    expect(screen.queryByText('Privacy policy')).toBeNull();
    expect(screen.queryByText('Terms of service')).toBeNull();
    const logo = screen.getByAltText('LeadJin') as HTMLImageElement;
    expect(logo.getAttribute('src')).toMatch(/leadjin-logo-(white|black)\.png/);
  });
});

describe('money and pricing single config', () => {
  it('VAT fraction golden: 1000 + 150 = 1150', () => {
    expect(vatTotals(1000)).toEqual({ subtotal: 1000, vatRate: 0.15, vat: 150, total: 1150 });
  });
  it('pipeline/CRM money is minor units shown as SAR major', () => {
    expect(money(115000)).toBe('SAR 1,150');
    expect(money(null)).toBe('—');
  });
  it('one pricing config, no 4999 anywhere in owned UI', () => {
    expect(PRICING.currency).toBe('SAR');
    expect(PRICING.vatRate).toBe(0.15);
    const owned = ['src/App.tsx', 'src/landing/landingContent.ts'].map(src).join('\n');
    expect(owned).not.toMatch(/4,?999/);
    expect(src('src/App.tsx')).toMatch(/vat_rate:\s*0\.15/);
  });
});

describe('storage namespace and logout clear', () => {
  it('namespaces per user and clears user data, keeps theme/lang', () => {
    expect(userStorageKey('42', 'leads')).toBe('leadjin:u:42:leads');
    localStorage.setItem('leadjin:u:42:leads', '[]');
    localStorage.setItem('leadjin_leads', '[]');
    localStorage.setItem('leadjin_token', 'x');
    localStorage.setItem('leadjin_theme', 'dark');
    localStorage.setItem('leadjin_lang', 'ar');
    clearUserStorage();
    expect(localStorage.getItem('leadjin:u:42:leads')).toBeNull();
    expect(localStorage.getItem('leadjin_leads')).toBeNull();
    expect(localStorage.getItem('leadjin_token')).toBeNull();
    expect(localStorage.getItem('leadjin_theme')).toBe('dark');
    expect(localStorage.getItem('leadjin_lang')).toBe('ar');
  });
});

describe('App wiring truth (static assertions)', () => {
  const app = () => src('src/App.tsx');
  it('hunt polls job, shipped/blocked split, reload resume, no client enrich pipeline', () => {
    const a = app();
    expect(a).toMatch(/\/api\/leads\/harvest\/\$\{/);
    expect(a).toMatch(/job_id/);
    expect(a).toMatch(/blocked/i);
    expect(a).toMatch(/missing_field_sources/);
    expect(a).not.toMatch(/\/api\/leads\/enrich'|enrich-linkedin|recalculate-scores/);
    expect(a).not.toMatch(/\/api\/test\/seed/);
  });
  it('no Jin/Rapid model buttons, no fabricated autopilot goal, drag rollback', () => {
    const a = app();
    expect(a).not.toMatch(/Jin API Key|label: 'Rapid'|label: 'Flash'|Pro 2\.5/);
    expect(a).not.toMatch(/goal=\{\{ id: 'default'/);
    expect(a).toMatch(/goal=\{null\}/);
    expect(a).toMatch(/setCrmLeads\(previousLeads\)/);
  });
  it('integrations shapes, analytics from/to, reset token, Google failure stays', () => {
    const a = app();
    expect(a).toMatch(/credits\.balance|data\.balance/);
    expect(a).toMatch(/configured/);
    expect(a).toMatch(/from=/);
    expect(a).not.toMatch(/analytics\/stats\?range=/);
    expect(a).toMatch(/resetTokenValue|authResetTokenValue/);
    expect(a).not.toMatch(/\.catch\(\(\) => setShowDashboard\(true\)\)/);
  });
  it('composer and calendar use shared api client, no bare fetch', () => {
    expect(src('src/components/ComposerView.tsx')).not.toMatch(/await fetch\(/);
    expect(src('src/components/CalendarView.tsx')).not.toMatch(/await fetch\(/);
    expect(src('src/components/CalendarView.tsx')).toMatch(/Asia\/Riyadh/);
  });
});

describe('components', () => {
  it('Ask Jin: human Asia/Riyadh timestamp and connect action on model_not_configured', () => {
    const onConnect = vi.fn();
    render(<AskJinDock open busy={false} onToggle={() => {}} onSend={() => {}} onConnectModel={onConnect}
      messages={[{ id: '1', role: 'jin', text: 'model_not_configured: connect your model first.', at: '2026-12-24T07:00:00.000Z' }]} />);
    expect(screen.queryByText(/2026-12-24T07:00/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /connect/i }));
    expect(onConnect).toHaveBeenCalled();
  });

  it('composer recipient is locked to the checked lead and queues via api client', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ queued: true, id: 'm1' }));
    vi.stubGlobal('fetch', fetchMock);
    localStorage.setItem('leadjin_token', 'tok');
    render(<ComposerView authToken="tok" leads={[{ lead_id: 'l1', name: 'Sara', company: 'Acme', email: 'sara@acme.example' }]} />);
    fireEvent.change(screen.getByLabelText(/lead/i), { target: { value: 'l1' } });
    const to = screen.getByLabelText(/^to$/i) as HTMLInputElement;
    expect(to.value).toBe('sara@acme.example');
    expect(to.readOnly).toBe(true);
    fireEvent.change(screen.getByLabelText(/subject/i), { target: { value: 'Hello' } });
    fireEvent.change(screen.getByLabelText(/body/i), { target: { value: 'Permission?' } });
    fireEvent.click(screen.getByRole('button', { name: /queue email/i }));
    await waitFor(() => expect(screen.getAllByText(/queued/i).length).toBeGreaterThan(0));
    expect(String((fetchMock.mock.calls as any[])[0][0])).toContain('/api/email/queue');
  });

  it('AI connection: three cards, Nous guided Solar then $20 for new user', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'none' }, false, 404)));
    render(<AiConnectionSettings authToken="tok" />);
    expect(await screen.findByRole('tab', { name: /nous portal/i })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /api key/i })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /local model/i })).toBeTruthy();
    expect((await screen.findAllByText(/Solar Mini 4\.5/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/\$20/).length).toBeGreaterThan(0);
  });
});

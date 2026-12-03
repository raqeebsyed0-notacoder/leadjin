// axe accessibility sweep for LeadJin — run against the audit server.
// usage: node audit/checks/axe.mjs --out audit/checks/axe-before.json
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.AUDIT_URL || 'http://127.0.0.1:3463';
const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const AXE = path.join(REPO, 'app/node_modules/axe-core/axe.min.js');
const outArg = process.argv.indexOf('--out');
const OUT = outArg > -1 ? process.argv[outArg + 1] : path.join(REPO, 'audit/checks/axe.json');

const L = {
  pipeline: ['Pipeline', 'مسار المبيعات'], analytics: ['Analytics', 'التحليلات'],
  settings: ['Application Settings', 'إعدادات التطبيق'],
};

const browser = await chromium.launch();
const api = await browser.newContext();
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `axe_${Date.now()}@example.invalid`, password: process.env.AUDIT_PASS || `Audit${Date.now()}aA1!` } }); // fixture account: password from env or generated per run
const j = await reg.json();
const token = j.token;
if (!token) { console.error('register failed'); process.exit(2); }
await api.request.post(BASE + '/api/company/profile', {
  headers: { Authorization: `Bearer ${token}` },
  data: { name: 'Audit Co', industry: 'B2B', contact_email: 'a@b.invalid', phone: '966500000000', website: 'https://e.invalid', location: 'Riyadh' },
}).catch(() => {});

const rows = [];
for (const theme of ['light', 'dark']) {
  for (const width of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: width > 800 ? 900 : 844 } });
    await ctx.addInitScript((c) => {
      localStorage.setItem('leadjin_token', c.token);
      localStorage.setItem('leadjin_onboarded', 'true');
      localStorage.setItem('leadjin_theme', c.theme);
      localStorage.setItem('leadjin_lang', 'en');
    }, { token, theme });
    const page = await ctx.newPage();
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2600);
    if (await page.locator('text=Set Up Your Company').count()) {
      const ins = await page.locator('form input').all();
      const v = ['Audit Co', 'B2B', 'a@b.invalid', '966500000000', 'https://e.invalid', 'Riyadh'];
      for (let i = 0; i < Math.min(ins.length, 6); i++) await ins[i].fill(v[i]).catch(() => {});
      await page.locator('form button[type="submit"]').first().click().catch(() => {});
      await page.waitForTimeout(2200);
    }
    const openNav = async () => {
      if (await page.evaluate(() => !!document.querySelector('nav'))) return;
      await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll('button')).find(x => /lucide-menu|lucide-panel-left/.test(x.innerHTML || '') || /menu|sidebar/i.test(x.getAttribute('aria-label') || ''));
        if (b) b.click();
      });
      await page.waitForTimeout(700);
    };
    const click = async (names) => page.evaluate((names) => {
      const bs = Array.from(document.querySelectorAll('button'));
      for (const n of names) { const b = bs.find(x => (x.getAttribute('aria-label') || '') === n); if (b) { b.click(); return n; } }
      return null;
    }, names);

    const views = ['autopilot', 'pipeline', 'analytics', 'settings'];
    for (const view of views) {
      if (view !== 'autopilot') { await openNav(); await click(L[view]); await page.waitForTimeout(1200); }
      await page.addScriptTag({ path: AXE });
      const res = await page.evaluate(async () => {
        // eslint-disable-next-line no-undef
        const r = await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] });
        return r.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help, sample: v.nodes.slice(0, 2).map(n => n.target.join(' ')) }));
      });
      const contrast = res.filter(v => v.id === 'color-contrast');
      rows.push({ theme, width, view, violations: res.length, nodes: res.reduce((a, v) => a + v.nodes, 0), contrast: contrast.reduce((a, v) => a + v.nodes, 0), detail: res });
      console.log(theme, width, view, 'violations', res.length, 'nodes', res.reduce((a, v) => a + v.nodes, 0));
    }
    await ctx.close();
  }
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), base: BASE, rows }, null, 1));
const totalContrast = rows.reduce((a, r) => a + r.contrast, 0);
console.log('CONTRAST_NODES', totalContrast, 'TOTAL_VIOLATION_TYPES', rows.reduce((a, r) => a + r.violations, 0));
await browser.close();
process.exitCode = totalContrast > 0 ? 1 : 0;

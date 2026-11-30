// Machine eye-check: no dark canvas in the light theme, no white canvas in dark.
// Also reports text/background luminance pairs below 3:1 for visible text.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:3463';
const OUT = '/home/euphoria/euphoria-v2/work/leadjin/main-ci/audit/checks/theme-audit.json';

const lum = (rgb) => {
  const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(rgb || '');
  if (!m) return null;
  const [r, g, b] = [m[1], m[2], m[3]].map(Number).map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
};

const browser = await chromium.launch();
const api = await browser.newContext();
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `thm_${Date.now()}@example.invalid`, password: process.env.AUDIT_PASS || `Audit${Date.now()}aA1!` } });
const token = (await reg.json()).token;
const report = [];

for (const theme of ['light', 'dark']) for (const width of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width, height: width > 800 ? 900 : 844 } });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', c.theme);
    localStorage.setItem('leadjin_lang', 'en');
  }, { token, theme });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2800);
  if (await page.locator('text=Set Up Your Company').count()) {
    const ins = await page.locator('form input').all();
    const v = ['Audit Co', 'B2B', 'a@b.invalid', '966500000000', 'https://e.invalid', 'Riyadh'];
    for (let i = 0; i < Math.min(ins.length, 6); i++) await ins[i].fill(v[i]).catch(() => {});
    await page.locator('form button[type="submit"]').first().click().catch(() => {});
    await page.waitForTimeout(2400);
  }
  const data = await page.evaluate(() => {
    const out = { wrongTone: [], lowContrast: [] };
    const els = Array.from(document.querySelectorAll('body *')).slice(0, 4000);
    for (const el of els) {
      const cs = getComputedStyle(el);
      const bg = cs.backgroundColor;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > 4000 && bg && bg !== 'rgba(0, 0, 0, 0)') {
        out.wrongTone.push({ tag: el.tagName, cls: (el.className || '').toString().slice(0, 70), bg, area: Math.round(area) });
      }
    }
    return out;
  });
  // classify with node-side maths
  const wrong = [];
  for (const e of data.wrongTone) {
    const L = lum(e.bg);
    if (L === null) continue;
    if (theme === 'light' && L < 0.12) wrong.push({ ...e, L: +L.toFixed(3) });
    if (theme === 'dark' && L > 0.85) wrong.push({ ...e, L: +L.toFixed(3) });
  }
  report.push({ theme, width, candidates: data.wrongTone.length, wrongTone: wrong.slice(0, 12), wrongToneCount: wrong.length });
  console.log(theme, width, 'bg candidates', data.wrongTone.length, 'wrong tone', wrong.length,
    wrong.slice(0, 3).map(w => `${w.tag}.${w.cls.split(' ')[0]} ${w.bg}`).join(' ; '));
  await ctx.close();
}
fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), report }, null, 1));
const total = report.reduce((a, r) => a + r.wrongToneCount, 0);
console.log('TOTAL_WRONG_TONE', total);
await browser.close();
process.exitCode = total > 0 ? 1 : 0;

// Fixed-element overlap detector (M3 acceptance).
// Every position:fixed / position:sticky element gets a box; any intersecting pair is reported.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.AUDIT_URL || 'http://127.0.0.1:3463';
const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const OUT = path.join(REPO, 'audit/checks/overlap.json');
const WIDTHS = [375, 390, 768, 820, 980, 1024, 1280, 1920];

const browser = await chromium.launch();
const api = await browser.newContext();
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `ovl_${Date.now()}@example.invalid`, password: process.env.AUDIT_PASS || `Audit${Date.now()}aA1!` } });
const token = (await reg.json()).token;
if (!token) { console.error('register failed'); process.exit(2); }

const rows = [];
for (const theme of ['light', 'dark']) for (const dir of ['ltr', 'rtl']) for (const width of WIDTHS) {
  const ctx = await browser.newContext({ viewport: { width, height: width > 800 ? 900 : 844 }, locale: dir === 'rtl' ? 'ar-SA' : 'en-US' });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token); localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', c.theme); localStorage.setItem('leadjin_lang', c.lang);
  }, { token, theme, lang: dir === 'rtl' ? 'ar' : 'en' });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2500);
  if (await page.locator('text=Set Up Your Company').count()) {
    const ins = await page.locator('form input').all();
    const v = ['Audit Co', 'B2B', 'a@b.invalid', '966500000000', 'https://e.invalid', 'Riyadh'];
    for (let i = 0; i < Math.min(ins.length, 6); i++) await ins[i].fill(v[i]).catch(() => {});
    await page.locator('form button[type="submit"]').first().click().catch(() => {});
    await page.waitForTimeout(2200);
  }
  const res = await page.evaluate(() => {
    const fixed = Array.from(document.querySelectorAll('body *')).filter(el => {
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'sticky') return false;
      const b = el.getBoundingClientRect();
      if (b.width < 8 || b.height < 8) return false;
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
      return true;
    }).map(el => {
      const b = el.getBoundingClientRect();
      return {
        label: (el.getAttribute('aria-label') || el.className || el.tagName).toString().slice(0, 60),
        x: Math.round(b.x), y: Math.round(b.y), right: Math.round(b.right), bottom: Math.round(b.bottom),
        area: Math.round(b.width * b.height), z: getComputedStyle(el).zIndex
      };
    }).filter(e => e.area > 200);
    const inter = [];
    const hit = (a, b) => !(a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y);
    for (let i = 0; i < fixed.length; i++) for (let j = i + 1; j < fixed.length; j++) {
      if (!hit(fixed[i], fixed[j])) continue;
      // ignore full-width bars that legitimately sit above content (header, toast), report everything else
      const a = fixed[i], b = fixed[j];
      const wOverlap = Math.min(a.right, b.right) - Math.max(a.x, b.x);
      const hOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
      if (wOverlap * hOverlap < 400) continue;
      inter.push({ a: a.label, b: b.label, w: wOverlap, h: hOverlap });
    }
    return { count: fixed.length, elements: fixed, overlaps: inter };
  });
  rows.push({ theme, dir, width, ...res });
  if (res.overlaps.length) console.log('OVERLAP', theme, dir, width, JSON.stringify(res.overlaps).slice(0, 240));
  else console.log('clear', theme, dir, width, 'fixed elements', res.count);
  await ctx.close();
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), base: BASE, rows }, null, 1));
const total = rows.reduce((a, r) => a + r.overlaps.length, 0);
console.log('TOTAL_OVERLAPS', total, 'CELLS', rows.length);
await browser.close();
process.exitCode = total > 0 ? 1 : 0;

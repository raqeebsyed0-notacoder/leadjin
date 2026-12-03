// WCAG 1.4.4 — 200% zoom. 1280x900 at 200% equals a 640x450 CSS viewport; content must reflow, not scroll sideways.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:3463';
const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const PW = 'Audit-' + Math.random().toString(36).slice(2);
const L = { advanced: 'Advanced', harvest: 'Harvest', pipeline: 'Pipeline', analytics: 'Analytics', settings: 'Application Settings' };

const res = await fetch(BASE + '/api/auth/register', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: `zoom_${Date.now()}@example.invalid`, password: PW }),
});
const { token } = await res.json();

const browser = await chromium.launch();
const out = [];
for (const [w, h, label] of [[640, 450, '200% of 1280x900'], [480, 320, '250% of 1280x900']]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2 });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', 'light');
    localStorage.setItem('leadjin_lang', 'en');
  }, { token });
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
  for (const view of ['autopilot', 'pipeline', 'analytics', 'settings']) {
    if (view !== 'autopilot') {
      if (!(await page.evaluate(() => !!document.querySelector('nav')))) {
        await page.evaluate(() => {
          const b = Array.from(document.querySelectorAll('button')).find(x => /Open navigation|menu|sidebar/i.test(x.getAttribute('aria-label') || ''));
          if (b) b.click();
        });
        await page.waitForTimeout(700);
      }
      await page.evaluate((l) => {
        const b = Array.from(document.querySelectorAll('button')).find(x => (x.getAttribute('aria-label') || '') === l);
        if (b) b.click();
      }, L[view]);
      await page.waitForTimeout(1200);
    }
    const m = await page.evaluate(() => {
      const de = document.documentElement;
      const clipped = Array.from(document.querySelectorAll('body *')).filter(el => {
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && (r.right > window.innerWidth + 2 || r.left < -2))) return false;
        if (getComputedStyle(el).position === 'fixed') return false;
        // inside a horizontal scroller is deliberate overflow (kanban), not clipping
        let a = el.parentElement;
        while (a && a !== document.body) {
          const cs = getComputedStyle(a);
          if ((cs.overflowX === 'auto' || cs.overflowX === 'scroll') && a.scrollWidth > a.clientWidth) return false;
          a = a.parentElement;
        }
        return true;
      }).slice(0, 3).map(el => `${el.tagName}.${(el.className || '').toString().split(' ')[0]}`);
      return {
        overflow: de.scrollWidth - window.innerWidth,
        vw: window.innerWidth,
        bodyFont: getComputedStyle(document.body).fontSize,
        clipped,
      };
    });
    if (view === 'autopilot') await page.screenshot({ path: `${REPO}/audit/device/zoom-${w}-autopilot.png` });
    out.push({ zoomLevel: label, width: w, view, ...m });
    console.log(label, w, view, 'overflow', m.overflow, 'clipped', m.clipped.length);
  }
  await ctx.close();
}
fs.writeFileSync(`${REPO}/audit/checks/zoom.json`, JSON.stringify({ at: new Date().toISOString(), out }, null, 1));
const bad = out.filter(r => r.overflow > 0);
const clippedCells = out.filter(r => Array.isArray(r.clipped) && r.clipped.length > 0);
console.log('CELLS', out.length, 'HORIZONTAL_OVERFLOW', bad.length, 'CLIPPED_CELLS', clippedCells.length);
await browser.close();
if (bad.length > 0 || clippedCells.length > 0) process.exitCode = 1;

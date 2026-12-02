// Why is the campaign pill not clickable? Report what sits at its centre point.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
const BASE = 'http://127.0.0.1:3463';
const PW = 'Audit-' + Math.random().toString(36).slice(2);
const browser = await chromium.launch();
const api = await browser.newContext();
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `pill_${Date.now()}@example.invalid`, password: PW } });
const token = (await reg.json()).token;
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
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
const info = await page.evaluate(() => {
  const btn = Array.from(document.querySelectorAll('button')).find(b => /campaign board/i.test(b.getAttribute('aria-label') || ''));
  if (!btn) return { found: false };
  const r = btn.getBoundingClientRect();
  const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
  const top = document.elementFromPoint(cx, cy);
  const chain = [];
  let el = top;
  while (el && chain.length < 4) { chain.push(`${el.tagName}.${(el.className || '').toString().split(' ').slice(0, 2).join('.')}`); el = el.parentElement; }
  return {
    found: true,
    rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    pillZ: getComputedStyle(btn).zIndex,
    pillPE: getComputedStyle(btn).pointerEvents,
    topAtCentre: chain[0] || null,
    chain,
    isSelf: btn === top || btn.contains(top),
  };
});
console.log(JSON.stringify(info, null, 1));
await browser.close();

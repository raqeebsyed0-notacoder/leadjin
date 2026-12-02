// Print the Arabic nav labels so the grid can address them.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
const BASE = 'http://127.0.0.1:3463';
const browser = await chromium.launch();
const api = await browser.newContext();
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `lbl_${Date.now()}@example.invalid`, password: process.env.AUDIT_PASS || `Audit${Date.now()}aA1!` } });
const token = (await reg.json()).token;
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'ar-SA' });
await ctx.addInitScript((c) => {
  localStorage.setItem('leadjin_token', c.token);
  localStorage.setItem('leadjin_onboarded', 'true');
  localStorage.setItem('leadjin_theme', 'light');
  localStorage.setItem('leadjin_lang', 'ar');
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
const labels = await page.evaluate(() => Array.from(document.querySelectorAll('button'))
  .map(b => ({ aria: b.getAttribute('aria-label'), text: (b.innerText || '').trim().slice(0, 24), nav: !!b.closest('nav') }))
  .filter(x => x.aria || x.text));
console.log(JSON.stringify(labels.filter(l => l.nav), null, 1));
await browser.close();

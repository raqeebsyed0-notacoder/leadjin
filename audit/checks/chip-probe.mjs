// Configure Profile: are the model chips clickable, and is the selected state visible?
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
const BASE = 'http://127.0.0.1:3463';
const PW = 'Audit-' + Math.random().toString(36).slice(2);
const browser = await chromium.launch();
const api = await browser.newContext();
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `chip_${Date.now()}@example.invalid`, password: PW } });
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
await page.evaluate(() => {
  const b = Array.from(document.querySelectorAll('button')).find(x => (x.getAttribute('aria-label') || '') === 'Advanced');
  if (b) b.click();
});
await page.waitForTimeout(1500);

const chips = page.locator('button', { hasText: /Harvest|Deep Scan|Max Intelligence/ });
const n = await chips.count();
console.log('chips found:', n);
const rows = [];
for (let i = 0; i < n; i++) {
  const chip = chips.nth(i);
  const before = await chip.evaluate(el => ({
    text: (el.textContent || '').trim().slice(0, 24),
    bg: getComputedStyle(el).backgroundColor,
    border: getComputedStyle(el).borderColor,
    opacity: getComputedStyle(el).opacity,
    pressed: el.getAttribute('aria-pressed'),
  }));
  await chip.click({ timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(500);
  const after = await chip.evaluate(el => ({
    bg: getComputedStyle(el).backgroundColor,
    border: getComputedStyle(el).borderColor,
    opacity: getComputedStyle(el).opacity,
    pressed: el.getAttribute('aria-pressed'),
  }));
  rows.push({ chip: before.text, before, after, changed: before.bg !== after.bg || before.border !== after.border });
  console.log(before.text, '| press', before.pressed, '->', after.pressed, '| bg', before.bg, '->', after.bg, '| changed', rows[rows.length - 1].changed);
}
// placeholder inputs: are they typeable?
for (const ph of ['10-50', 'Saudi Arabia', 'Founder']) {
  const inp = page.getByPlaceholder(new RegExp(ph.replace('-', '\\-'), 'i')).first();
  const c = await inp.count();
  let ok = false;
  if (c) { await inp.fill('audit probe').catch(() => {}); ok = (await inp.inputValue().catch(() => '')) === 'audit probe'; await inp.fill('').catch(() => {}); }
  console.log('input', ph, 'present', c, 'accepts text', ok);
}
await browser.close();

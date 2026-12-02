// Model chips + Configure Profile inputs: accessible name, clickability, selected vs unselected visual state.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');

const BASE = 'http://127.0.0.1:3463';
const PW = 'Audit-' + Math.random().toString(36).slice(2);
const browser = await chromium.launch();
const api = await browser.newContext();
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `chip2_${Date.now()}@example.invalid`, password: PW } });
const token = (await reg.json()).token;

async function openAdvanced() {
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
  await page.waitForTimeout(1600);
  return { ctx, page };
}

for (const label of ['Rapid', 'Flash', 'Pro 2.5']) {
  const { ctx, page } = await openAdvanced();
  const chip = page.getByRole('button', { name: new RegExp(`^${label}`) }).first();
  const count = await chip.count();
  if (!count) { console.log(label, 'NOT FOUND by accessible name'); await ctx.close(); continue; }
  const read = (el) => ({ pressed: el.getAttribute('aria-pressed'), bg: getComputedStyle(el).backgroundColor, border: getComputedStyle(el).borderColor, opacity: getComputedStyle(el).opacity, color: getComputedStyle(el).color });
  const before = await chip.evaluate(read);
  let clicked = true;
  await chip.click({ timeout: 6000 }).catch(() => { clicked = false; });
  await page.waitForTimeout(500);
  const after = await chip.evaluate(read).catch(() => null);
  console.log(label, '| clicked', clicked, '| pressed', before.pressed, '->', after && after.pressed,
    '| bg', before.bg, '->', after && after.bg, '| opacity', before.opacity, '->', after && after.opacity,
    '| selected visually', !!(after && after.pressed === 'true' && after.bg !== before.bg));
  await ctx.close();
}

const { ctx, page } = await openAdvanced();
for (const name of ['Company size range', 'Target geography', 'Target job titles']) {
  const inp = page.getByLabel(name, { exact: true });
  const c = await inp.count();
  let ok = false;
  if (c) { await inp.fill('audit probe').catch(() => {}); ok = (await inp.inputValue().catch(() => '')) === 'audit probe'; await inp.fill('').catch(() => {}); }
  console.log('input', name, '| found', c, '| accepts text', ok);
}
await ctx.close();
await browser.close();

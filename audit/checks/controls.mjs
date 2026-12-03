// M6 — control coverage sweep.
// Enumerates every interactive control in each view, exercises the safe ones,
// records expected/actual/result/evidence, and writes audit/controls-results.csv.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:3463';
const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const DESTRUCTIVE = /delete|remove|destroy|send|logout|sign ?out|upgrade|pay|purchase|charge|revoke|disconnect|reset|archive|cancel subscription|merge|dedupe/i;
const VIEWS = ['autopilot', 'advanced', 'harvest', 'pipeline', 'analytics', 'settings'];
const L = { advanced: ['Advanced', 'متقدم'], harvest: ['Harvest', 'اكتشف العملاء'], pipeline: ['Pipeline', 'مسار المبيعات'], analytics: ['Analytics', 'التحليلات'], settings: ['Application Settings', 'إعدادات التطبيق'] };

const browser = await chromium.launch();
const api = await browser.newContext();
const PW = 'Audit-' + Math.random().toString(36).slice(2);
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `ctl_${Date.now()}@example.invalid`, password: PW } }); // fixture account: PW is a per-run variable, never a stored credential
const token = (await reg.json()).token;
const rows = [];
const esc = (s) => String(s == null ? '' : s).replace(/"/g, '""').replace(/\s+/g, ' ').slice(0, 120);

for (const view of VIEWS) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', 'light');
    localStorage.setItem('leadjin_lang', 'en');
  }, { token });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 100)); });
  page.on('pageerror', e => errors.push(String(e).slice(0, 100)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2600);
  if (await page.locator('text=Set Up Your Company').count()) {
    const ins = await page.locator('form input').all();
    const v = ['Audit Co', 'B2B', 'a@b.invalid', '966500000000', 'https://e.invalid', 'Riyadh'];
    for (let i = 0; i < Math.min(ins.length, 6); i++) await ins[i].fill(v[i]).catch(() => {});
    await page.locator('form button[type="submit"]').first().click().catch(() => {});
    await page.waitForTimeout(2200);
  }
  if (view !== 'autopilot') {
    if (!(await page.evaluate(() => !!document.querySelector('nav')))) {
      await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll('button')).find(x => /lucide-menu|lucide-panel-left/.test(x.innerHTML || '') || /menu|sidebar/i.test(x.getAttribute('aria-label') || ''));
        if (b) b.click();
      });
      await page.waitForTimeout(700);
    }
    await page.evaluate((labels) => {
      const bs = Array.from(document.querySelectorAll('button'));
      for (const n of labels) { const b = bs.find(x => (x.getAttribute('aria-label') || '') === n); if (b) { b.click(); return; } }
    }, L[view]);
    await page.waitForTimeout(1300);
  }

  const controls = await page.evaluate(() => {
    const sel = 'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="switch"]';
    return Array.from(document.querySelectorAll(sel)).map((el, i) => {
      const r = el.getBoundingClientRect();
      return {
        i,
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || '',
        name: (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.name || '').trim().slice(0, 80),
        visible: r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden',
        disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
        required: el.required === true,
      };
    });
  });

  for (const c of controls) {
    const id = `${view}#${c.i}`;
    const label = `${c.tag}${c.type ? '[' + c.type + ']' : ''} ${c.name}`;
    if (!c.visible) { rows.push([id, view, esc(label), 'visible render', 'not rendered', 'skipped', 'hidden at 1280px']); continue; }
    if (DESTRUCTIVE.test(c.name)) { rows.push([id, view, esc(label), 'no destructive action', 'not clicked', 'skipped', 'destructive/monetary control — not exercised in an audit copy']); continue; }
    if (c.disabled) { rows.push([id, view, esc(label), 'stays disabled', 'n/a', 'skipped', 'control is disabled by design in this state']); continue; }
    const before = errors.length;
    let result = 'pass';
    let actual = '';
    try {
      const loc = page.locator('button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="switch"]').nth(c.i);
      if (['input', 'textarea'].includes(c.tag) && !['checkbox', 'radio', 'submit', 'button'].includes(c.type)) {
        await loc.fill('audit probe').catch(async () => { await loc.click({ timeout: 3000 }); });
        actual = 'accepted text';
        await loc.fill('').catch(() => {});
      } else if (c.tag === 'select') {
        const n = await loc.locator('option').count();
        actual = `${n} options`;
        if (n > 1) await loc.selectOption({ index: 1 }).catch(() => {});
      } else {
        await loc.click({ timeout: 4000 });
        actual = 'clicked, no page error';
      }
    } catch (e) {
      result = 'fail';
      actual = String(e).split('\n')[0].slice(0, 90);
    }
    await page.waitForTimeout(350);
    const newErrors = errors.slice(before);
    if (newErrors.length && result === 'pass') { result = 'fail'; actual = 'console error: ' + newErrors[0]; }
    // dismiss anything the click opened so the next control is reachable
    await page.keyboard.press('Escape').catch(() => {});
    rows.push([id, view, esc(label), 'responds without error', esc(actual), result, newErrors.length ? esc(newErrors[0]) : '']);
  }
  await ctx.close();
  console.log(view, 'controls', controls.length, 'rows so far', rows.length);
}

const header = ['id', 'view', 'control', 'expected', 'actual', 'result', 'evidence'];
const csv = [header.join(',')].concat(rows.map(r => r.map(v => `"${v}"`).join(','))).join('\n');
fs.writeFileSync(`${REPO}/audit/controls-results.csv`, csv + '\n');
const pass = rows.filter(r => r[5] === 'pass').length;
const fail = rows.filter(r => r[5] === 'fail').length;
const skip = rows.filter(r => r[5] === 'skipped').length;
console.log(`CONTROLS ${rows.length} pass ${pass} fail ${fail} skipped ${skip}`);
const noResult = rows.filter(r => !r[5]).length;
console.log('rows without a result:', noResult);
await browser.close();
process.exitCode = fail > 0 || noResult > 0 ? 1 : 0;

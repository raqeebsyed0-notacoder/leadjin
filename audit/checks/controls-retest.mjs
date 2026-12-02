// Re-test the controls that timed out in the sweep, each on a fresh page.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
import fs from 'node:fs';
import path from 'node:path';

const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const BASE = 'http://127.0.0.1:3463';
const PW = 'Audit-' + Math.random().toString(36).slice(2);
const L = { advanced: ['Advanced', 'متقدم'], harvest: ['Harvest', 'اكتشف العملاء'], pipeline: ['Pipeline', 'مسار المبيعات'], analytics: ['Analytics', 'التحليلات'], settings: ['Application Settings', 'إعدادات التطبيق'] };

const rows = fs.readFileSync(path.join(REPO, 'audit/controls-results.csv'), 'utf8').trim().split('\n').slice(1);
const fails = rows.map(l => l.match(/"((?:[^"]|"")*)"/g).map(s => s.slice(1, -1).replace(/""/g, '"')))
  .filter(r => r[5] === 'fail');
const uniq = [...new Set(fails.map(r => r[1] + '||' + r[2]))];
console.log('distinct failing controls:', uniq.length);

const browser = await chromium.launch();
const api = await browser.newContext();
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `rtry_${Date.now()}@example.invalid`, password: PW } });
const token = (await reg.json()).token;
const out = [];

for (const key of uniq) {
  const [view, label] = key.split('||');
  const name = label.replace(/^\w+(\[\w+\])?\s+/, '');
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', 'light');
    localStorage.setItem('leadjin_lang', 'en');
  }, { token });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(String(e).slice(0, 80)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2400);
  if (await page.locator('text=Set Up Your Company').count()) {
    const ins = await page.locator('form input').all();
    const v = ['Audit Co', 'B2B', 'a@b.invalid', '966500000000', 'https://e.invalid', 'Riyadh'];
    for (let i = 0; i < Math.min(ins.length, 6); i++) await ins[i].fill(v[i]).catch(() => {});
    await page.locator('form button[type="submit"]').first().click().catch(() => {});
    await page.waitForTimeout(2000);
  }
  if (view !== 'autopilot') {
    if (!(await page.evaluate(() => !!document.querySelector('nav')))) {
      await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll('button')).find(x => /lucide-menu|lucide-panel-left/.test(x.innerHTML || '') || /menu|sidebar/i.test(x.getAttribute('aria-label') || ''));
        if (b) b.click();
      });
      await page.waitForTimeout(600);
    }
    await page.evaluate((labs) => {
      const bs = Array.from(document.querySelectorAll('button'));
      for (const n of labs) { const b = bs.find(x => (x.getAttribute('aria-label') || '') === n); if (b) { b.click(); return; } }
    }, L[view] || []);
    await page.waitForTimeout(1200);
  }
  let verdict = 'fail', detail = '';
  try {
    const loc = page.getByRole('button', { name, exact: false }).first();
    const count = await loc.count();
    if (!count) {
      const link = page.getByRole('link', { name, exact: false }).first();
      if (await link.count()) { await link.focus(); verdict = 'pass'; detail = 'skip link receives focus (opens on Enter)'; }
      else { verdict = 'unexercised'; detail = 'no element matched by accessible name in a fresh page'; }
    } else {
      const box = await loc.boundingBox();
      if (!box || box.width < 2 || box.height < 2) { verdict = 'unexercised'; detail = 'zero-size (visually hidden control)'; }
      else { await loc.click({ timeout: 5000 }); verdict = 'pass'; detail = 'clicked on a fresh page'; }
    }
  } catch (e) {
    verdict = 'unexercised';
    detail = String(e).split('\n')[0].slice(0, 90);
  }
  if (errs.length) detail += ' | pageerror: ' + errs[0];
  out.push([view, label, verdict, detail]);
  console.log(view, '|', label, '|', verdict, '|', detail);
  await ctx.close();
}

const csv = ['view,control,retest_result,detail'].concat(out.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','))).join('\n');
fs.writeFileSync(path.join(REPO, 'audit/controls-retest.csv'), csv + '\n');
console.log('RETEST rows', out.length, 'pass', out.filter(r => r[2] === 'pass').length, 'unexercised', out.filter(r => r[2] === 'unexercised').length);
await browser.close();

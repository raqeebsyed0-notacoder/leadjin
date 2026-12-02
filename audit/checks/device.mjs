// Real Android device run: Chrome on the emulator, driven over CDP.
// Measures the same things the desktop grid does, on a true mobile browser.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const OUT = path.join(REPO, 'audit/device');
fs.mkdirSync(OUT, { recursive: true });
const HOST = 'http://10.0.2.2:3463';
const PW = 'Audit-' + Math.random().toString(36).slice(2);
const L = { advanced: ['Advanced', 'متقدم'], harvest: ['Harvest', 'اكتشف العملاء'], pipeline: ['Pipeline', 'مسار المبيعات'], analytics: ['Analytics', 'التحليلات'], settings: ['Application Settings', 'إعدادات التطبيق'] };
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// a real account, created against the audit copy
const res = await fetch('http://127.0.0.1:3463/api/auth/register', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: `dev_${Date.now()}@example.invalid`, password: PW }),
});
const { token } = await res.json();
if (!token) { console.log('could not create an account'); process.exit(2); }

const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
const ctx = browser.contexts()[0];
const page = ctx.pages()[0] || await ctx.newPage();

const rows = [];
for (const theme of ['light', 'dark']) {
  await page.goto(HOST + '/', { waitUntil: 'domcontentloaded' });
  await page.evaluate((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', c.theme);
    localStorage.setItem('leadjin_lang', 'en');
  }, { token, theme });
  await page.goto(HOST + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  if (await page.locator('text=Set Up Your Company').count()) {
    const ins = await page.locator('form input').all();
    const v = ['Audit Co', 'B2B', 'a@b.invalid', '966500000000', 'https://e.invalid', 'Riyadh'];
    for (let i = 0; i < Math.min(ins.length, 6); i++) await ins[i].fill(v[i]).catch(() => {});
    await page.locator('form button[type="submit"]').first().click().catch(() => {});
    await page.waitForTimeout(2500);
  }
  const openNav = async () => {
    if (await page.evaluate(() => !!document.querySelector('nav'))) return;
    await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find(x => /lucide-menu|lucide-panel-left/.test(x.innerHTML || '') || /menu|sidebar/i.test(x.getAttribute('aria-label') || ''));
      if (b) b.click();
    });
    await page.waitForTimeout(800);
  };
  const views = ['autopilot', 'advanced', 'harvest', 'pipeline', 'analytics', 'settings'];
  let prev = '';
  for (const view of views) {
    if (view !== 'autopilot') {
      await openNav();
      await page.evaluate((labs) => {
        const bs = Array.from(document.querySelectorAll('button'));
        for (const n of labs) { const b = bs.find(x => (x.getAttribute('aria-label') || '') === n); if (b) { b.click(); return; } }
      }, L[view]);
      await page.waitForTimeout(1400);
    }
    const metrics = await page.evaluate(() => ({
      w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio,
      theme: document.documentElement.getAttribute('data-theme'),
      bg: getComputedStyle(document.body).backgroundColor,
      color: getComputedStyle(document.body).color,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 600),
    }));
    if (metrics.text === prev) { rows.push({ view, theme, err: 'view-unchanged' }); continue; }
    prev = metrics.text;
    delete metrics.text;
    const f = path.join(OUT, `${view}_${theme}_device.png`);
    await page.screenshot({ path: f });
    rows.push({ view, theme, file: path.relative(REPO, f), sha: sha(f), ...metrics });
    console.log(view, theme, 'w', metrics.w, 'dpr', metrics.dpr, 'overflow', metrics.overflow, 'bg', metrics.bg);
  }
}

// axe on the device (real Chrome, real fonts)
await page.addScriptTag({ path: path.join(REPO, 'app/node_modules/axe-core/axe.min.js') });
const axe = await page.evaluate(async () => {
  // eslint-disable-next-line no-undef
  const r = await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] });
  return { violations: r.violations.length, contrast: r.violations.filter(v => v.id === 'color-contrast').reduce((a, v) => a + v.nodes.length, 0), ids: r.violations.map(v => v.id) };
});

const ua = await page.evaluate(() => navigator.userAgent);
fs.writeFileSync(path.join(REPO, 'audit/device-results.json'), JSON.stringify({ at: new Date().toISOString(), host: HOST, ua, axe, rows }, null, 1));
console.log('UA:', ua);
console.log('AXE device:', JSON.stringify(axe));
console.log('ROWS', rows.length, 'errors', rows.filter(r => r.err).length);
await browser.close();

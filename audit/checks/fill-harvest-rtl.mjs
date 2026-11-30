// Fill the RTL harvest cells (Arabic label is "اكتشف العملاء") and merge into m1-grid.json.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const OUT = path.join(REPO, 'audit/shots');
const BASE = 'http://127.0.0.1:3463';
const W = [375, 390, 768, 820, 980, 1024, 1280, 1920];
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

const browser = await chromium.launch();
const api = await browser.newContext();
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `hv_${Date.now()}@example.invalid`, password: process.env.AUDIT_PASS || `Audit${Date.now()}aA1!` } });
const token = (await reg.json()).token;
const added = [];

for (const theme of ['light', 'dark']) for (const width of W) {
  const ctx = await browser.newContext({ viewport: { width, height: width > 800 ? 900 : 844 }, deviceScaleFactor: 2, locale: 'ar-SA' });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', c.theme);
    localStorage.setItem('leadjin_lang', 'ar');
  }, { token, theme });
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
  const before = await page.evaluate(() => document.body.innerText.slice(0, 500));
  if (!(await page.evaluate(() => !!document.querySelector('nav')))) {
    await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find(x => /lucide-menu|lucide-panel-left/.test(x.innerHTML || '') || /menu|sidebar/i.test(x.getAttribute('aria-label') || ''));
      if (b) b.click();
    });
    await page.waitForTimeout(800);
  }
  const used = await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll('button')).find(x => (x.getAttribute('aria-label') || '') === 'اكتشف العملاء');
    if (!b) return false; b.click(); return true;
  });
  await page.waitForTimeout(1400);
  if (!used) { console.log('label not found', theme, width); await ctx.close(); continue; }
  const f = path.join(OUT, `harvest_${theme}_${width}_rtl.png`);
  await page.screenshot({ path: f });
  const ov = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  added.push({ page: 'harvest', theme, width, dir: 'rtl', vp: path.relative(REPO, f), vpSha: sha(f), overflow: ov, nav: 'اكتشف العملاء' });
  console.log('filled', theme, width, 'overflow', ov);
  await ctx.close();
}

const jf = path.join(REPO, 'audit/m1-grid.json');
const grid = JSON.parse(fs.readFileSync(jf, 'utf8'));
const kept = grid.results.filter(r => !(r.page === 'harvest' && r.dir === 'rtl' && r.err));
grid.results = kept.concat(added);
const by = {};
for (const r of grid.results) if (r.vpSha) (by[r.vpSha] = by[r.vpSha] || []).push(`${r.page}/${r.theme}/${r.width}/${r.dir}`);
grid.dupes = Object.entries(by).filter(([, v]) => v.length > 1);
fs.writeFileSync(jf, JSON.stringify(grid, null, 1));
const imgs = grid.results.filter(r => r.vpSha).length;
const errs = grid.results.filter(r => r.err).length;
console.log(`TOTAL cells ${grid.results.length} images ${imgs} errors ${errs} dupes ${grid.dupes.length}`);
await browser.close();
process.exitCode = grid.dupes.length === 0 && errs === 0 ? 0 : 1;

// Quick visual proof: light + dark at 1280 and 390, autopilot and pipeline.
import { createRequire } from 'node:module';
const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
import fs from 'node:fs';

const BASE = 'http://127.0.0.1:3463';
const OUT = '/home/euphoria/euphoria-v2/work/leadjin/main-ci/audit/checks/visual';
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const api = await browser.newContext();
const reg = await api.request.post(BASE + '/api/auth/register', { data: { email: `vis_${Date.now()}@example.invalid`, password: process.env.AUDIT_PASS || `Audit${Date.now()}aA1!` } });
const token = (await reg.json()).token;
const shots = [];
for (const theme of ['light', 'dark']) for (const width of [1280, 390]) {
  const ctx = await browser.newContext({ viewport: { width, height: width > 800 ? 900 : 844 }, deviceScaleFactor: 2 });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', c.theme);
    localStorage.setItem('leadjin_lang', 'en');
  }, { token, theme });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2800);
  if (await page.locator('text=Set Up Your Company').count()) {
    const ins = await page.locator('form input').all();
    const v = ['Audit Co', 'B2B', 'a@b.invalid', '966500000000', 'https://e.invalid', 'Riyadh'];
    for (let i = 0; i < Math.min(ins.length, 6); i++) await ins[i].fill(v[i]).catch(() => {});
    await page.locator('form button[type="submit"]').first().click().catch(() => {});
    await page.waitForTimeout(2400);
  }
  const f = `${OUT}/${theme}-${width}.png`;
  await page.screenshot({ path: f });
  const probe = await page.evaluate(() => {
    const body = getComputedStyle(document.body);
    const meta = document.querySelector('meta[name="theme-color"]');
    return {
      theme: document.documentElement.getAttribute('data-theme'),
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
      bodyBg: body.backgroundColor,
      bodyColor: body.color,
      themeColorMeta: meta && meta.getAttribute('content'),
    };
  });
  shots.push({ theme, width, file: f, ...probe });
  console.log(theme, width, JSON.stringify(probe));
  await ctx.close();
}
fs.writeFileSync(OUT + '/probe.json', JSON.stringify(shots, null, 1));
await browser.close();

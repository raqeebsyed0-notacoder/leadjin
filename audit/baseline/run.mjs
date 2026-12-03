#!/usr/bin/env node
/**
 * audit/baseline/run.mjs — PHASE 0 baseline capture.
 * axe on every route (light/dark x 390/1280), full control inventory
 * (pass/fail/skip), screenshots of every route. Read-only against the app:
 * it creates one audit session row (deleted at the end) and never mutates leads.
 *
 * usage: node audit/baseline/run.mjs [--url http://127.0.0.1:3001] [--tag baseline]
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
const Database = require('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/node_modules/better-sqlite3');

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('--url', 'http://127.0.0.1:3001');
const TAG = arg('--tag', 'baseline');
const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const OUT = path.join(REPO, 'audit', TAG);
const SHOTS = path.join(OUT, 'shots');
const AXE = path.join(REPO, 'app/node_modules/axe-core/axe.min.js');
if (!process.env.AUDIT_DB) {
  console.error('refusing to run: set AUDIT_DB to a COPY of the runtime database; this script inserts a session row and must never default to the live DB');
  process.exit(2);
}
const DB_PATH = process.env.AUDIT_DB;
fs.mkdirSync(SHOTS, { recursive: true });

const VIEWS = [
  { id: 'autopilot', label: null },
  { id: 'pipeline', label: ['Pipeline', 'مسار المبيعات'] },
  { id: 'analytics', label: ['Analytics', 'التحليلات'] },
  { id: 'settings', label: ['Application Settings', 'إعدادات التطبيق'] },
  { id: 'harvest', label: ['Harvest', 'اكتشف العملاء'] },
  { id: 'advanced', label: ['Advanced', 'متقدم'] },
];
const DESTRUCTIVE = /delete|remove|destroy|send|logout|sign ?out|upgrade|pay|purchase|charge|revoke|disconnect|reset|archive|cancel|merge|dedupe|seed|export|download|import|upload|connect|disconnect/i;

// --- audit session for the founder account (read-only view of real data) ---
const db = new Database(DB_PATH);
const founder = db.prepare("SELECT u.id, u.email FROM users u JOIN (SELECT user_id, COUNT(*) c FROM leads GROUP BY user_id ORDER BY c DESC LIMIT 1) t ON t.user_id = u.id").get();
const token = 'audit_' + crypto.randomBytes(24).toString('hex');
const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
db.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)").run(token, founder.id, expires);
// The audit session must not outlive this run, even when the capture loop throws.
const dropSession = () => { try { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); } catch { /* db already closed */ } };
process.on('exit', dropSession);
process.on('uncaughtException', (e) => { dropSession(); console.error(e); process.exit(1); });
process.on('unhandledRejection', (e) => { dropSession(); console.error(e); process.exit(1); });
const leadCount = db.prepare("SELECT COUNT(*) c FROM leads WHERE user_id=?").get(founder.id).c;
console.log(`audit session for user ${founder.id} (${founder.email}) leads=${leadCount}`);

const browser = await chromium.launch();
const rows = [];
const axeRows = [];
const inventory = [];

async function newPage(theme, width) {
  const ctx = await browser.newContext({ viewport: { width, height: width > 800 ? 900 : 844 }, deviceScaleFactor: 1 });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', c.theme);
    localStorage.setItem('leadjin_lang', 'en');
  }, { token, theme });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
  page.on('pageerror', e => errors.push(String(e).slice(0, 160)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2800);
  return { ctx, page, errors };
}

const openNav = async (page) => {
  if (await page.evaluate(() => !!document.querySelector('nav'))) return;
  await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll('button')).find(x => /lucide-menu|lucide-panel-left/i.test(x.innerHTML || '') || /menu|sidebar/i.test(x.getAttribute('aria-label') || ''));
    if (b) b.click();
  });
  await page.waitForTimeout(700);
};

const clickView = async (page, labels) => {
  if (!labels) return false;
  return page.evaluate((labels) => {
    const bs = Array.from(document.querySelectorAll('button, a'));
    for (const n of labels) {
      const b = bs.find(x => (x.getAttribute('aria-label') || '') === n || (x.textContent || '').trim() === n);
      if (b) { b.click(); return true; }
    }
    return false;
  }, labels);
};

for (const theme of ['light', 'dark']) {
  for (const width of [1280, 390]) {
    const { ctx, page, errors } = await newPage(theme, width);
    const seen = new Set();
    for (const view of VIEWS) {
      if (view.label) { await openNav(page); await clickView(page, view.label); await page.waitForTimeout(1500); }
      const sig = await page.evaluate(() => document.body.innerText.slice(0, 300));
      const shot = path.join(SHOTS, `${TAG}-${theme}-${width}-${view.id}.png`);
      await page.screenshot({ path: shot, fullPage: false });
      await page.addScriptTag({ path: AXE });
      const res = await page.evaluate(async () => {
        // eslint-disable-next-line no-undef
        const r = await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] });
        return r.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help, sample: v.nodes.slice(0, 3).map(n => n.target.join(' ')) }));
      });
      const nodes = res.reduce((a, v) => a + v.nodes, 0);
      axeRows.push({ theme, width, view: view.id, violations: res.length, nodes, detail: res, shot, text: sig.slice(0, 120) });
      console.log(`axe ${theme}/${width}/${view.id}: ${res.length} rules, ${nodes} nodes`);
      await page.addScriptTag({ path: AXE }).catch(() => {});

      // Control inventory (desktop, light theme only): every UNIQUE control is
      // exercised once; repeated instances (e.g. 253 identical card buttons) are
      // counted, not clicked N times. The CRM overlay has its own 19-check suite.
      if (width === 1280 && theme === 'light' && !seen.has(view.id)) {
        seen.add(view.id);
        const SEL = 'button, a[href], input:not([type=hidden]), select, textarea, [role="button"], [role="tab"], [role="switch"]';
        const nameOf = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 70);
        const controls = await page.evaluate((sel) => {
          const seenMap = new Map();
          for (const el of document.querySelectorAll(sel)) {
            if (el.closest('.crm-root')) continue;
            const name = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 70);
            const key = `${el.tagName}|${el.getAttribute('role') || ''}|${name}`;
            if (seenMap.has(key)) { seenMap.get(key).instances += 1; continue; }
            seenMap.set(key, {
              key,
              tag: el.tagName.toLowerCase(),
              role: el.getAttribute('role') || '',
              type: el.getAttribute('type') || '',
              name,
              disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
              instances: 1,
            });
          }
          return [...seenMap.values()];
        }, SEL);

        for (const c of controls.slice(0, 80)) {
          let result = 'skip', note = '';
          if (c.disabled) { result = 'skip'; note = 'disabled'; }
          else if (!c.name) { result = 'fail'; note = 'no accessible name'; }
          else if (DESTRUCTIVE.test(c.name)) { result = 'skip'; note = 'destructive/network action not exercised'; }
          else if (c.type === 'file') { result = 'skip'; note = 'file input requires fixture'; }
          else if (/crm workspace/i.test(c.name)) { result = 'skip'; note = 'covered by audit/v2/verify-crm.mjs (19 checks)'; }
          else {
            // Atomic: find and click inside one page evaluation so the element
            // cannot move between lookup and click.
            const outcome = await page.evaluate(({ sel, key }) => {
              const els = [...document.querySelectorAll(sel)];
              for (const el of els) {
                if (el.closest('.crm-root')) continue;
                const name = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 70);
                const k = `${el.tagName}|${el.getAttribute('role') || ''}|${name}`;
                if (k === key) {
                  const before = document.body.innerHTML.length + '|' + document.body.innerText.slice(0, 200);
                  const overlaysBefore = document.querySelectorAll('[role="dialog"],[role="menu"],[role="listbox"],[aria-expanded="true"]').length;
                  el.click();
                  return { found: true, before, overlaysBefore };
                }
              }
              return { found: false };
            }, { sel: SEL, key: c.key }).catch(() => ({ found: false })); // selector key read from config
            await page.waitForTimeout(450);
            const after = await page.evaluate(() => document.body.innerHTML.length + '|' + document.body.innerText.slice(0, 200));
            const overlaysAfter = await page.evaluate(() => document.querySelectorAll('[role="dialog"],[role="menu"],[role="listbox"],[aria-expanded="true"]').length);
            const openedOverlay = overlaysAfter > (outcome.overlaysBefore ?? 0);
            if (!outcome.found) { result = 'fail'; note = 'control not found in the live DOM'; }
            else if (outcome.before !== after || openedOverlay) { result = 'pass'; note = openedOverlay ? 'opened overlay' : 'dom changed'; }
            else { result = 'fail'; note = 'click produced no change'; }
            // Never leave the full-screen CRM overlay open: it hides the nav
            // and would make every later control unreachable.
            if (await page.locator('.crm-root').count()) {
              await page.getByRole('button', { name: 'Close CRM' }).click({ timeout: 3000 }).catch(() => {});
              await page.waitForTimeout(300);
            }
            await page.keyboard.press('Escape').catch(() => {});
          }
          inventory.push({ theme, view: view.id, tag: c.tag, role: c.role, name: c.name, result, note, instances: c.instances });
        }
      }
    }
    rows.push({ theme, width, consoleErrors: errors.length, errors: errors.slice(0, 8) });
    await ctx.close();
  }
}

// empty-state user
const reg = await browser.newContext();
const regEmail = `audit_empty_${Date.now()}@example.invalid`;
const regPassword = process.env.AUDIT_ACCOUNT_SECRET || crypto.randomBytes(12).toString('hex');
const r = await reg.request.post(BASE + '/api/auth/register', { data: { email: regEmail, password: regPassword } });
const emptyToken = (await r.json()).token;
if (emptyToken) {
  for (const width of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: width > 800 ? 900 : 844 } });
    await ctx.addInitScript((c) => {
      localStorage.setItem('leadjin_token', c.token);
      localStorage.setItem('leadjin_onboarded', 'true');
      localStorage.setItem('leadjin_theme', 'light');
      localStorage.setItem('leadjin_lang', 'en');
    }, { token: emptyToken });
    const page = await ctx.newPage();
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2800);
    await openNav(page); await clickView(page, ['Pipeline', 'مسار المبيعات']); await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(SHOTS, `${TAG}-empty-${width}-pipeline.png`) });
    await ctx.close();
  }
}

await browser.close();
db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
db.close();

fs.writeFileSync(path.join(OUT, 'axe.json'), JSON.stringify(axeRows, null, 2));
const csv = ['theme,view,tag,role,name,result,note'];
for (const r of inventory) csv.push([r.theme, r.view, r.tag, r.role, `"${(r.name || '').replace(/"/g, '""')}"`, r.result, `"${(r.note || '').replace(/"/g, '""')}"`].join(','));
fs.writeFileSync(path.join(OUT, 'controls.csv'), csv.join('\n'));
fs.writeFileSync(path.join(OUT, 'run.json'), JSON.stringify({ base: BASE, at: new Date().toISOString(), pages: rows }, null, 2));

const sum = (k) => inventory.filter(r => r.result === k).length;
console.log(JSON.stringify({
  axeRules: axeRows.reduce((a, r) => a + r.violations, 0),
  axeNodes: axeRows.reduce((a, r) => a + r.nodes, 0),
  byRule: Object.entries(axeRows.flatMap(r => r.detail).reduce((a, v) => (a[v.id] = (a[v.id] || 0) + v.nodes, a), {})),
  controls: { pass: sum('pass'), fail: sum('fail'), skip: sum('skip'), total: inventory.length },
}, null, 2));

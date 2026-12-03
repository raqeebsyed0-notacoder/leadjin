#!/usr/bin/env node
/**
 * audit/v2/capture.mjs — AFTER-state capture for the report.
 *
 * Pass 1: axe + screenshot for every view x theme x width, each in a FRESH
 *         browser context so no earlier interaction can change the theme,
 *         language or view.
 * Pass 2: control inventory — every unique control on each view clicked once in
 *         its own fresh context; repeated instances are counted, not clicked.
 *
 * usage: node audit/v2/capture.mjs [--url ...] [--db ...] [--out audit/v2final]
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
const Database = require('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/node_modules/better-sqlite3');

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('--url', 'http://127.0.0.1:3461');
const DB = arg('--db', '/tmp/v2int/leadjin.db');
const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const OUT = path.join(REPO, arg('--out', 'audit/v2final'));
const SHOTS = path.join(OUT, 'shots');
const AXE = path.join(REPO, 'app/node_modules/axe-core/axe.min.js');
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
const SEL = 'button, a[href], input:not([type=hidden]), select, textarea, [role="button"], [role="tab"], [role="switch"]';

if (String(DB).includes('/work/leadjin/app/leadjin.db')) {
  console.error('refusing to run: capture inserts a session row; point --db at a COPY of the runtime database');
  process.exit(2);
}
const db = new Database(DB);
const owner = db.prepare('SELECT user_id AS id, COUNT(*) c FROM leads GROUP BY user_id ORDER BY c DESC LIMIT 1').get();
const token = 'cap_' + crypto.randomBytes(20).toString('hex');
db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)')
  .run(token, owner.id, new Date(Date.now() + 15 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19));
// The capture session must not outlive this run, even when the loop throws.
const dropSession = () => { try { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); } catch { /* db already closed */ } };
process.on('exit', dropSession);
process.on('uncaughtException', (e) => { dropSession(); console.error(e); process.exit(1); });
process.on('unhandledRejection', (e) => { dropSession(); console.error(e); process.exit(1); });

const browser = await chromium.launch();
const axeRows = [];
const inventory = [];

async function fresh(theme, width) {
  const ctx = await browser.newContext({ viewport: { width, height: width > 800 ? 900 : 844 } });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', c.theme);
    localStorage.setItem('leadjin_lang', 'en');
  }, { token, theme });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2600);
  return { ctx, page };
}

const gotoView = async (page, view) => {
  if (!view.label) return;
  if (!(await page.evaluate(() => !!document.querySelector('nav')))) {
    await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find((x) => /lucide-menu|lucide-panel-left/i.test(x.innerHTML || '') || /menu|sidebar/i.test(x.getAttribute('aria-label') || ''));
      if (b) b.click();
    });
    await page.waitForTimeout(700);
  }
  await page.evaluate((labels) => {
    const bs = Array.from(document.querySelectorAll('button, a'));
    for (const n of labels) {
      const b = bs.find((x) => (x.getAttribute('aria-label') || '') === n || (x.textContent || '').trim() === n);
      if (b) { b.click(); return; }
    }
  }, view.label);
  await page.waitForTimeout(1400);
};

// ---- pass 1: axe + shots ----
const CONTROLS_ONLY = process.argv.includes('--controls-only');
if (!CONTROLS_ONLY) for (const theme of ['light', 'dark']) {
  for (const width of [1280, 390]) {
    for (const view of VIEWS) {
      const { ctx, page } = await fresh(theme, width);
      await gotoView(page, view);
      const shot = path.join(SHOTS, `v2-${theme}-${width}-${view.id}.png`);
      await page.screenshot({ path: shot });
      await page.addScriptTag({ path: AXE });
      const res = await page.evaluate(async () => {
        // eslint-disable-next-line no-undef
        const r = await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] });
        return r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, sample: v.nodes.slice(0, 3).map((n) => n.target.join(' ')) }));
      });
      const nodes = res.reduce((a, v) => a + v.nodes, 0);
      axeRows.push({ theme, width, view: view.id, violations: res.length, nodes, detail: res, shot });
      console.log(`axe ${theme}/${width}/${view.id}: ${res.length} rules, ${nodes} nodes`);
      await ctx.close();
    }
  }
}

// ---- pass 2: control inventory (light, 1280, own context per view) ----
for (const view of VIEWS) {
  const { ctx, page } = await fresh('light', 1280);
  await gotoView(page, view);
  const controls = await page.evaluate((sel) => {
    const map = new Map();
    for (const el of document.querySelectorAll(sel)) {
      if (el.closest('.crm-root')) continue;
      const name = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 70);
      const key = `${el.tagName}|${el.getAttribute('role') || ''}|${name}`;
      if (map.has(key)) { map.get(key).instances += 1; continue; }
      map.set(key, {
        key,
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || '',
        type: el.getAttribute('type') || '',
        name,
        disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
        instances: 1,
      });
    }
    return [...map.values()];
  }, SEL);

  // Put the page back on the right view before every control, so a click that
  // navigates or closes a panel cannot make later controls 'disappear'.
  const restore = async () => {
    await page.keyboard.press('Escape').catch(() => {});
    if (!(await page.evaluate(() => !!document.querySelector('nav')))) {
      await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll('button')).find((x) => /lucide-menu|lucide-panel-left/i.test(x.innerHTML || '') || /menu|sidebar/i.test(x.getAttribute('aria-label') || ''));
        if (b) b.click();
      });
      await page.waitForTimeout(250);
    }
    if (view.label) {
      await page.evaluate((labels) => {
        const bs = Array.from(document.querySelectorAll('button, a'));
        for (const n of labels) {
          const b = bs.find((x) => (x.getAttribute('aria-label') || '') === n || (x.textContent || '').trim() === n);
          if (b) { b.click(); return; }
        }
      }, view.label);
      await page.waitForTimeout(300);
    }
  };

  for (const c of controls) {
    let result = 'skip';
    let note = '';
    if (c.disabled) { result = 'skip'; note = 'disabled'; }
    else if (!c.name) { result = 'fail'; note = 'no accessible name'; }
    else if (DESTRUCTIVE.test(c.name)) { result = 'skip'; note = 'destructive/network action not exercised'; }
    else if (c.type === 'file') { result = 'skip'; note = 'file input requires fixture'; }
    else if (/crm workspace/i.test(c.name)) { result = 'skip'; note = 'covered by audit/v2/verify-crm.mjs'; }
    else {
      await restore();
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
      }, { sel: SEL, key: c.key }).catch(() => ({ found: false }));
      await page.waitForTimeout(400);
      const after = await page.evaluate(() => document.body.innerHTML.length + '|' + document.body.innerText.slice(0, 200));
      const overlaysAfter = await page.evaluate(() => document.querySelectorAll('[role="dialog"],[role="menu"],[role="listbox"],[aria-expanded="true"]').length);
      const openedOverlay = overlaysAfter > (outcome.overlaysBefore ?? 0);
      if (!outcome.found) { result = 'fail'; note = 'control not found in the live DOM'; }
      else if (outcome.before !== after || openedOverlay) { result = 'pass'; note = openedOverlay ? 'opened overlay' : 'dom changed'; }
      else { result = 'fail'; note = 'click produced no change'; }
      await page.keyboard.press('Escape').catch(() => {});
      // restore the view if a click navigated away
      if (!(await page.evaluate((labels) => {
        const bs = Array.from(document.querySelectorAll('button, a'));
        return labels ? bs.some((x) => x.getAttribute('aria-expanded') === 'true') : false;
      }, view.label))) {
        // nothing to do; the next control lookup is by name and will simply miss if the view changed
      }
    }
    inventory.push({ view: view.id, tag: c.tag, role: c.role, name: c.name, result, note, instances: c.instances });
  }
  await ctx.close();
}

await browser.close();
db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
db.close();

if (!CONTROLS_ONLY) fs.writeFileSync(path.join(OUT, 'axe.json'), JSON.stringify(axeRows, null, 2));
const csv = ['view,tag,role,name,result,note,instances'];
for (const r of inventory) csv.push([r.view, r.tag, r.role, `"${(r.name || '').replace(/"/g, '""')}"`, r.result, `"${(r.note || '').replace(/"/g, '""')}"`, r.instances].join(','));
fs.writeFileSync(path.join(OUT, 'controls.csv'), csv.join('\n'));

const by = (k) => inventory.filter((r) => r.result === k).length;
console.log(JSON.stringify({
  axeRules: axeRows.reduce((a, r) => a + r.violations, 0),
  axeNodes: axeRows.reduce((a, r) => a + r.nodes, 0),
  byRule: axeRows.flatMap((r) => r.detail).reduce((a, v) => (a[v.id] = (a[v.id] || 0) + v.nodes, a), {}),
  controls: { pass: by('pass'), fail: by('fail'), skip: by('skip'), total: inventory.length },
}, null, 2));

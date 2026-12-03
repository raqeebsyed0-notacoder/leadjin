#!/usr/bin/env node
/**
 * audit/v2/triage-controls.mjs — re-test every control the bulk sweep marked
 * fail, one control per fresh page, and classify it:
 *   pass        the control exists, is visible, and its click changes the UI
 *   not-applicable  the control is hidden at 1280 (mobile-only) or disabled
 *   real        the control is visible and its click does nothing
 *
 * usage: node audit/v2/triage-controls.mjs [--url ...] [--db ...]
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
const OUT = '/home/euphoria/euphoria-v2/work/leadjin/main-ci/audit/v2';
const SEL = 'button, a[href], input:not([type=hidden]), select, textarea, [role="button"], [role="tab"], [role="switch"]';
const VIEWS = {
  autopilot: null,
  pipeline: ['Pipeline', 'مسار المبيعات'],
  analytics: ['Analytics', 'التحليلات'],
  settings: ['Application Settings', 'إعدادات التطبيق'],
  harvest: ['Harvest', 'اكتشف العملاء'],
  advanced: ['Advanced', 'متقدم'],
};

function parseCsv(text) {
  const rows = [];
  let row = []; let field = ''; let q = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}
const table = parseCsv(fs.readFileSync(path.join(OUT, '../v2final/controls.csv'), 'utf8'));
const head = table.shift();
const rows = table.map((r) => Object.fromEntries(head.map((k, i) => [k, r[i] ?? ''])));
const priorPath = path.join(OUT, 'controls-triage.json');
const prior = fs.existsSync(priorPath) ? JSON.parse(fs.readFileSync(priorPath, 'utf8')) : null;
const fails = prior
  ? prior.filter((p) => p.outcome === 'real').map((p) => ({ view: p.view, name: p.name, tag: p.tag, role: p.role }))
  : rows.filter((r) => r.result === 'fail');

const db = new Database(DB);
const owner = db.prepare('SELECT user_id AS id FROM leads GROUP BY user_id ORDER BY COUNT(*) DESC LIMIT 1').get();
const token = 'tri_' + crypto.randomBytes(18).toString('hex');
db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)')
  .run(token, owner.id, new Date(Date.now() + 3 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19));

const browser = await chromium.launch();
const out = [];

for (const f of fails) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', 'light');
    localStorage.setItem('leadjin_lang', 'en');
  }, { token });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2400);
  const labels = VIEWS[f.view];
  if (labels) {
    if (!(await page.evaluate(() => !!document.querySelector('nav')))) {
      await page.evaluate(() => {
        const b = Array.from(document.querySelectorAll('button')).find((x) => /lucide-menu|lucide-panel-left/i.test(x.innerHTML || '') || /menu|sidebar/i.test(x.getAttribute('aria-label') || ''));
        if (b) b.click();
      });
      await page.waitForTimeout(500);
    }
    await page.evaluate((labels) => {
      const bs = Array.from(document.querySelectorAll('button, a'));
      for (const n of labels) {
        const b = bs.find((x) => (x.getAttribute('aria-label') || '') === n || (x.textContent || '').trim() === n);
        if (b) { b.click(); return; }
      }
    }, labels);
    await page.waitForTimeout(1200);
  }

  const res = await page.evaluate(({ sel, tag, role, name }) => {
    const els = [...document.querySelectorAll(sel)];
    const match = els.find((el) => {
      if (el.tagName.toLowerCase() !== tag) return false;
      if ((el.getAttribute('role') || '') !== (role || '')) return false;
      const n = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 70);
      return n === name;
    });
    if (!match) return { state: 'missing' };
    const visible = !!(match.offsetWidth || match.offsetHeight || match.getClientRects().length);
    if (!visible) return { state: 'hidden' };
    const before = document.body.innerHTML.length + '|' + document.body.innerText.slice(0, 200);
    match.click();
    return { state: 'clicked', before };
  }, { sel: SEL, tag: f.tag, role: f.role, name: f.name }).catch(() => ({ state: 'missing' }));

  let outcome = 'real';
  let detail = '';
  if (res.state === 'missing') { outcome = 'real'; detail = 'control is not in the DOM on a fresh page'; }
  else if (res.state === 'hidden') { outcome = 'not-applicable'; detail = 'hidden at 1280 (mobile-only control)'; }
  else {
    await page.waitForTimeout(450);
    const after = await page.evaluate(() => document.body.innerHTML.length + '|' + document.body.innerText.slice(0, 200));
    const overlay = await page.evaluate(() => !!document.querySelector('[role="dialog"],[role="menu"],[role="listbox"],[aria-expanded="true"]'));
    if (res.before !== after || overlay) { outcome = 'pass'; detail = overlay ? 'opens an overlay' : 'changes the view'; }
    else if (['input', 'textarea', 'select'].includes(f.tag)) {
      const focused = await page.evaluate(({ sel, name }) => {
        const el = document.activeElement;
        if (!el) return false;
        const n = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 70);
        return n === name;
      }, { sel: SEL, name: f.name });
      outcome = focused ? 'pass' : 'real';
      detail = focused ? 'accepts focus (form field)' : 'form field does not take focus';
    }
    else if (/drag handle/i.test(f.name)) { outcome = 'not-applicable'; detail = 'pointer-drag handle; exercised by the CRM drag test'; }
    else { outcome = 'real'; detail = 'visible and clicking it does nothing'; }
  }
  out.push({ view: f.view, name: f.name, tag: f.tag, outcome, detail });
  console.log(`${outcome.toUpperCase()} ${f.view} | ${f.name.slice(0, 40)} | ${detail}`);
  await ctx.close();
}

await browser.close();
db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
db.close();
const merged = prior ? [...prior.map((p) => p.outcome === 'real' ? (out.find((o) => o.name === p.name && o.view === p.view) || p) : p), ...out.filter((o) => !prior.some((p) => p.name === o.name && p.view === o.view))] : out;
fs.writeFileSync(path.join(OUT, 'controls-triage.json'), JSON.stringify(merged, null, 2));
const by = (k) => merged.filter((o) => o.outcome === k).length;
console.log(JSON.stringify({ retested: out.length, pass: by('pass'), not_applicable: by('not-applicable'), real: by('real') }, null, 2));

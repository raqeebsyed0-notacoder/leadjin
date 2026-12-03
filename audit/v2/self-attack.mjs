#!/usr/bin/env node
/**
 * audit/v2/self-attack.mjs — PHASE 4. Try to break the product, record what
 * happens, exit non-zero only if something breaks badly enough to block.
 *
 * usage: node audit/v2/self-attack.mjs [--url http://127.0.0.1:3460] [--db /tmp/v2ui/leadjin.db]
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const { chromium } = require('playwright');
const Database = require('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/node_modules/better-sqlite3');

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('--url', 'http://127.0.0.1:3460');
const DB_PATH = arg('--db', '/tmp/v2ui/leadjin.db');
const OUT = '/home/euphoria/euphoria-v2/work/leadjin/main-ci/audit/v2';
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const db = new Database(DB_PATH);
const user = db.prepare('SELECT user_id AS id FROM leads GROUP BY user_id ORDER BY COUNT(*) DESC LIMIT 1').get();
const token = 'attack_' + crypto.randomBytes(20).toString('hex');
const expires = new Date(Date.now() + 3 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)').run(token, user.id, expires);

const api = async (p, init = {}) => {
  const res = await fetch(BASE + p, { ...init, headers: { ...(init.headers || {}) } });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
};
const authed = (p, init = {}) => api(p, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } });

const results = [];
const record = (name, outcome, detail) => { results.push({ name, outcome, detail }); console.log(`${outcome.toUpperCase()} ${name} — ${detail}`); };

// ---- A. API attacks ----
{
  const domain = `attack-${Date.now()}.example.sa`;
  const payload = { leads: [{ company: `Attack Co ${Date.now()}`, website: `https://${domain}`, name: 'Same Person', email: 'same@example.sa' }] };
  const a = await authed('/api/leads/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const b = await authed('/api/leads/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  record('double submit (same lead twice)', b.body?.skipped_duplicates === 1 ? 'pass' : 'fail', `first synced=${a.body?.synced}, second synced=${b.body?.synced} dup=${b.body?.skipped_duplicates}`);

  const csv = 'name,company,email\nA,Attack CSV Co,a@example.sa';
  const up = await authed('/api/leads/upload-csv');
  void up;
}

// CSV upload requires multipart; use fetch FormData.
{
  const form = new FormData();
  form.append('file', new Blob(['name,company,email\nA,Attack CSV Co,a@example.sa'], { type: 'text/csv' }), 'a.csv');
  const res = await fetch(`${BASE}/api/leads/upload-csv`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  const body = await res.json();
  const c1 = await authed('/api/leads/upload-csv/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uploadId: body.uploadId }) });
  const c2 = await authed('/api/leads/upload-csv/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uploadId: body.uploadId }) });
  record('CSV confirm twice', c2.body?.replayed === true ? 'pass' : 'fail', `first imported=${c1.body?.imported}, second replayed=${c2.body?.replayed}`);

  const pdf = new FormData();
  pdf.append('file', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'x.pdf');
  const wrong = await fetch(`${BASE}/api/leads/upload-csv`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: pdf });
  record('wrong MIME type rejected', wrong.status === 415 ? 'pass' : 'fail', `status=${wrong.status}`);

  const rows = Array.from({ length: 10001 }, (_, i) => `P${i},Big Co ${i},p${i}@example.sa`).join('\n');
  const big = new FormData();
  big.append('file', new Blob([`name,company,email\n${rows}`], { type: 'text/csv' }), 'big.csv');
  const bigRes = await fetch(`${BASE}/api/leads/upload-csv`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: big });
  const bigBody = await bigRes.json().catch(() => ({}));
  record('oversized CSV rejected', bigRes.status === 413 ? 'pass' : 'fail', `status=${bigRes.status} code=${bigBody.code}`);
}

{
  const res = await api('/api/leads', { headers: { Authorization: 'Bearer expired-token-000' } });
  record('expired/invalid session rejected by API', res.status === 401 ? 'pass' : 'fail', `status=${res.status}`);
}

// ---- B. UI attacks ----
const browser = await chromium.launch();

async function pageWith(theme = 'light', width = 1280, storageToken = token) {
  const ctx = await browser.newContext({ viewport: { width, height: width > 900 ? 900 : 640 } });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.t);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', c.theme);
    localStorage.setItem('leadjin_lang', 'en');
  }, { t: storageToken, theme });
  const page = await ctx.newPage();
  return { ctx, page };
}

// offline: the CRM must tell the user it is showing cached data (or offer a retry)
{
  const { ctx, page } = await pageWith();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: 'Open the CRM workspace' }).click();
  await page.waitForSelector('.crm-root', { timeout: 15000 });
  await ctx.setOffline(true);
  await page.waitForTimeout(1200);
  const offlineText = await page.locator('.crm-offline').count()
    ? await page.locator('.crm-offline').innerText()
    : '';
  await page.screenshot({ path: path.join(SHOTS, 'attack-offline-crm.png') });
  await ctx.setOffline(false);
  record('offline: explicit offline/cached state, no silent stale data', /Offline/i.test(offlineText) ? 'pass' : 'fail', `banner="${offlineText.slice(0, 80)}"`);
  await ctx.close();
}

// expired session in the UI: must not crash; it should fall back to the auth surface
{
  const { ctx, page } = await pageWith('light', 1280, 'expired-token-zzz');
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 120)));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2600);
  const bodyText = await page.locator('body').innerText();
  await page.screenshot({ path: path.join(SHOTS, 'attack-expired-session.png') });
  record('expired session in UI: no crash, auth surface shown', (errors.length === 0 && /FREE TRIAL|BOOK A CALL|WHY LEADJIN|Log in|Sign in/i.test(bodyText)) ? 'pass' : 'fail', `errors=${errors.length}`);
  await ctx.close();
}

// two tabs: a change in one tab is visible after reload in the other
{
  const { ctx, page } = await pageWith();
  const page2 = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2400);
  await page2.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page2.waitForTimeout(2400);
  const target = db.prepare("SELECT lead_id, status FROM leads WHERE user_id = ? AND status = 'NEW' LIMIT 1").get(user.id);
  if (target) {
    await authed('/api/leads/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: target.lead_id, status: 'CONTACTED' }) });
    await page2.reload({ waitUntil: 'domcontentloaded' });
    await page2.waitForTimeout(1500);
    await page2.getByRole('button', { name: 'Open the CRM workspace' }).click();
    await page2.waitForSelector('.crm-card', { timeout: 15000 });
    const inContacted = await page2.locator('.crm-col').nth(1).locator(`.crm-card[data-lead-id="${target.lead_id}"]`).count();
    record('two tabs: second tab shows the committed change after reload', inContacted === 1 ? 'pass' : 'fail', `lead in Contacted column=${inContacted}`);
  } else {
    record('two tabs', 'skip', 'no NEW lead available');
  }
  await ctx.close();
}

// 200% zoom (640 CSS px wide at DPR 2): no horizontal overflow, board usable
{
  const ctx = await browser.newContext({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 2 });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.t);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', 'light');
    localStorage.setItem('leadjin_lang', 'en');
  }, { t: token });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2400);
  await page.getByRole('button', { name: 'Open the CRM workspace' }).click();
  await page.waitForSelector('.crm-card', { timeout: 15000 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const headerVisible = await page.locator('.crm-search').isVisible();
  await page.screenshot({ path: path.join(SHOTS, 'attack-zoom200.png') });
  record('200% zoom: no page overflow, controls reachable', (overflow <= 0 && headerVisible) ? 'pass' : 'fail', `overflow=${overflow} searchVisible=${headerVisible}`);
  await ctx.close();
}

// 3G: the loading state must appear and the board must eventually render
{
  const { ctx, page } = await pageWith();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: 400 * 1024 / 8, uploadThroughput: 400 * 1024 / 8 });
  const start = Date.now();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.waitForTimeout(2000);
  await page.getByRole('button', { name: 'Open the CRM workspace' }).click();
  await page.waitForSelector('.crm-card', { timeout: 120000 });
  const ms = Date.now() - start;
  await page.screenshot({ path: path.join(SHOTS, 'attack-3g-crm.png') });
  record('3G throttled: CRM still reaches real rows', ms < 120000 ? 'pass' : 'fail', `${ms} ms to first cards`);
  await ctx.close();
}

await browser.close();
db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
db.close();
fs.writeFileSync(path.join(OUT, 'self-attack.json'), JSON.stringify(results, null, 2));
const fails = results.filter((r) => r.outcome === 'fail');
console.log(JSON.stringify({ total: results.length, pass: results.filter((r) => r.outcome === 'pass').length, fail: fails.length, skip: results.filter((r) => r.outcome === 'skip').length }, null, 2));
process.exit(fails.length ? 1 : 0);

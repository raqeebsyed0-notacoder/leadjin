#!/usr/bin/env node
/**
 * audit/v2/verify-crm.mjs — driven evidence for the CRM workspace.
 * Opens the workspace on a real server, exercises board/table/panel/palette,
 * runs axe on the surface, and writes screenshots + a JSON result.
 *
 * usage: node audit/v2/verify-crm.mjs [--url http://127.0.0.1:3460] [--db /tmp/v2ui/leadjin.db]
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
const REPO = '/home/euphoria/euphoria-v2/work/leadjin/main-ci';
const OUT = path.join(REPO, 'audit/v2');
const SHOTS = path.join(OUT, 'shots');
const AXE = path.join(REPO, 'app/node_modules/axe-core/axe.min.js');
fs.mkdirSync(SHOTS, { recursive: true });

const db = new Database(DB_PATH);
const founder = db.prepare('SELECT u.id, u.email FROM users u JOIN (SELECT user_id, COUNT(*) c FROM leads GROUP BY user_id ORDER BY c DESC LIMIT 1) t ON t.user_id = u.id').get();
const token = 'crm_' + crypto.randomBytes(24).toString('hex');
const expires = new Date(Date.now() + 3 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)').run(token, founder.id, expires);

const result = { base: BASE, at: new Date().toISOString(), checks: [], axe: null, shots: [] };
const check = (name, pass, detail) => { result.checks.push({ name, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'} ${name} — ${detail}`); };

const browser = await chromium.launch();

async function open(theme, width) {
  const ctx = await browser.newContext({ viewport: { width, height: width > 900 ? 900 : 844 } });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', c.theme);
    localStorage.setItem('leadjin_lang', 'en');
  }, { token, theme });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2600);
  return { ctx, page, errors };
}

const shot = async (page, name) => {
  const p = path.join(SHOTS, `${name}.png`);
  await page.screenshot({ path: p });
  result.shots.push(p);
  return p;
};

// ---- 1. desktop light: board, table, panel, palette ----
{
  const { ctx, page, errors } = await open('light', 1280);
  await page.getByRole('button', { name: 'Open the CRM workspace' }).click();
  await page.waitForSelector('.crm-root', { timeout: 15000 });
  await page.waitForSelector('.crm-col', { timeout: 15000 });
  const cols = await page.locator('.crm-col').count();
  const cards = await page.locator('.crm-card').count();
  check('board renders six stage columns', cols === 6, `${cols} columns`);
  check('board renders real lead cards', cards > 0, `${cards} cards`);
  await shot(page, 'crm-board-light-1280');

  const totals = await page.locator('.crm-col__total').allInnerTexts();
  check('every column shows a real total', totals.length === 6 && totals.every((t) => t.trim().length > 0), totals.join(' | '));

  // palette keyboard
  await page.keyboard.press('Meta+k');
  const paletteVisible = await page.locator('.crm-palette').isVisible().catch(() => false);
  check('Cmd+K opens the command palette', paletteVisible, `visible=${paletteVisible}`);
  if (paletteVisible) {
    await shot(page, 'crm-palette-light-1280');
    await page.locator('.crm-palette input').fill('board');
    await page.waitForTimeout(200);
    const opts = await page.locator('.crm-palette [role="option"]').count();
    check('palette filters results', opts > 0, `${opts} options for "board"`);
    await page.keyboard.press('Escape');
    check('Escape closes the palette', !(await page.locator('.crm-palette').isVisible().catch(() => false)), 'closed');
  }

  // record panel opens beside the list and returns focus
  const firstCard = page.locator('.crm-card').first();
  const cardId = await firstCard.getAttribute('data-lead-id');
  await firstCard.click();
  await page.waitForSelector('.crm-panel', { timeout: 8000 });
  const tabs = await page.locator('.crm-tab').count();
  check('record panel opens with four tabs', tabs === 4, `${tabs} tabs`);
  await shot(page, 'crm-panel-light-1280');
  await page.locator('.crm-tab', { hasText: 'Activity' }).click();
  await page.waitForTimeout(900);
  const activityText = await page.locator('#panel-activity').innerText();
  check('activity tab reads real events (or an explicit empty state)', /No recorded activity|EMAIL|NOTE|STATUS/i.test(activityText), activityText.split('\n')[0]);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const panelGone = !(await page.locator('.crm-panel').count());
  const focusBack = await page.evaluate((id) => document.activeElement?.getAttribute('data-lead-id') === id, cardId);
  check('Escape closes the panel and returns focus to the card', panelGone && focusBack, `panelGone=${panelGone} focusBack=${focusBack}`);

  // axe on the workspace surface
  await page.addScriptTag({ path: AXE });
  const axeRes = await page.evaluate(async () => {
    // eslint-disable-next-line no-undef
    const r = await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] });
    return r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, sample: v.nodes.slice(0, 3).map((n) => n.target.join(' ')) }));
  });
  result.axe = { theme: 'light', width: 1280, violations: axeRes, nodes: axeRes.reduce((a, v) => a + v.nodes, 0) };
  check('axe: zero violations on the CRM surface (light)', axeRes.length === 0, JSON.stringify(axeRes.map((v) => `${v.id}:${v.nodes}`)));

  // table view
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await page.waitForSelector('.crm-table', { timeout: 8000 });
  const rows = await page.locator('.crm-table tbody tr').count();
  check('table shows the same records', rows > 0, `${rows} rows`);
  await shot(page, 'crm-table-light-1280');
  await page.locator('.crm-table thead button', { hasText: 'Company' }).click();
  const sortAttr = await page.locator('.crm-table thead th[aria-sort="ascending"], .crm-table thead th[aria-sort="descending"]').count();
  check('column sort is announced with aria-sort', sortAttr === 1, `${sortAttr} sorted header`);
  await page.getByRole('button', { name: 'Filters' }).click();
  await page.getByRole('button', { name: 'Contacted', exact: true }).click();
  await page.waitForTimeout(300);
  const filtered = await page.locator('.crm-table tbody tr').count();
  check('stage filter narrows the table', filtered < rows, `${filtered} of ${rows} rows`);
  await shot(page, 'crm-table-filtered-light-1280');

  // drag a card between stages and verify the API state
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await page.waitForSelector('.crm-card');
  const before = db.prepare('SELECT status FROM leads WHERE lead_id = ?').get(cardId)?.status;
  const src = page.locator(`.crm-card[data-lead-id="${cardId}"]`);
  const targetCol = page.locator('.crm-col').nth(1).locator('.crm-col__head'); // Contacted header
  await src.scrollIntoViewIfNeeded();
  const sBox = await src.boundingBox();
  const tBox = await targetCol.boundingBox();
  if (sBox && tBox) {
    await page.mouse.move(sBox.x + sBox.width / 2, sBox.y + 12);
    await page.mouse.down();
    await page.mouse.move(tBox.x + tBox.width / 2, tBox.y + 12, { steps: 14 });
    await page.mouse.up();
  }
  await page.waitForTimeout(1800);
  const after = db.prepare('SELECT status FROM leads WHERE lead_id = ?').get(cardId)?.status;
  check('drag changes the stage through the API', after !== before && String(after).length > 0, `${before} -> ${after}`);
  await shot(page, 'crm-board-after-drag-light-1280');

  // live hunt dock
  await page.keyboard.press('Meta+k');
  await page.locator('.crm-palette input').fill('live hunt');
  await page.waitForTimeout(250);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1200);
  const huntVisible = await page.locator('[aria-label="Live hunt"]').count();
  check('live-hunt dock opens from the palette', huntVisible === 1, `panels=${huntVisible}`);
  await shot(page, 'crm-hunt-light-1280');

  check('no page errors during the run', errors.length === 0, errors.slice(0, 3).join(' | ') || 'none');
  await ctx.close();
}

// ---- 2. desktop dark ----
{
  const { ctx, page } = await open('dark', 1280);
  await page.getByRole('button', { name: 'Open the CRM workspace' }).click();
  await page.waitForSelector('.crm-card', { timeout: 15000 });
  await shot(page, 'crm-board-dark-1280');
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await page.waitForSelector('.crm-table');
  await shot(page, 'crm-table-dark-1280');
  await page.addScriptTag({ path: AXE });
  const axeDark = await page.evaluate(async () => {
    // eslint-disable-next-line no-undef
    const r = await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] });
    return r.violations.map((v) => ({ id: v.id, nodes: v.nodes.length, sample: v.nodes.slice(0, 3).map((n) => n.target.join(' ')) }));
  });
  check('axe: zero violations in dark theme', axeDark.length === 0, JSON.stringify(axeDark.map((v) => `${v.id}:${v.nodes}`)));
  result.axeDark = axeDark;
  await ctx.close();
}

// ---- 3. mobile + RTL ----
{
  const { ctx, page } = await open('light', 390);
  await page.getByRole('button', { name: 'Open the CRM workspace' }).click();
  await page.waitForSelector('.crm-card', { timeout: 15000 });
  await shot(page, 'crm-board-light-390');
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await page.waitForSelector('.crm-table');
  await shot(page, 'crm-table-light-390');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('no horizontal overflow at 390px', overflow <= 0, `overflow=${overflow}px`);
  await ctx.close();
}
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((c) => {
    localStorage.setItem('leadjin_token', c.token);
    localStorage.setItem('leadjin_onboarded', 'true');
    localStorage.setItem('leadjin_theme', 'light');
    localStorage.setItem('leadjin_lang', 'ar');
  }, { token });
  const page = await ctx.newPage();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2600);
  await page.getByRole('button', { name: 'Open the CRM workspace' }).click();
  await page.waitForSelector('.crm-card', { timeout: 15000 });
  await page.waitForTimeout(600);
  const dir = await page.evaluate(() => document.documentElement.dir || document.body.dir || getComputedStyle(document.body).direction);
  await shot(page, 'crm-board-rtl-ar-1280');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('RTL renders and does not overflow', (dir === 'rtl' || (await page.evaluate(() => getComputedStyle(document.body).direction)) === 'rtl') && overflow <= 0, `dir=${dir} overflow=${overflow}`);
  await ctx.close();
}

await browser.close();
db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
db.close();
fs.writeFileSync(path.join(OUT, 'crm-verify.json'), JSON.stringify(result, null, 2));
const failed = result.checks.filter((c) => !c.pass);
console.log(JSON.stringify({ checks: result.checks.length, failed: failed.length, axeNodes: result.axe?.nodes ?? null, shots: result.shots.length }, null, 2));
process.exit(failed.length ? 1 : 0);

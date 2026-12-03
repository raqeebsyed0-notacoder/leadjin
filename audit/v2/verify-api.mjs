#!/usr/bin/env node
/**
 * audit/v2/verify-api.mjs — external acceptance for the backend repairs.
 * Seeds dated rows directly into the target DB (a copy), calls the live server
 * over HTTP, and prints the measured values. Writes audit/v2/api-verify.json.
 *
 * usage: node audit/v2/verify-api.mjs [--url http://127.0.0.1:3461] [--db /tmp/v2int/leadjin.db]
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const require = createRequire('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/');
const Database = require('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/node_modules/better-sqlite3');

const arg = (n, d) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('--url', 'http://127.0.0.1:3461');
const DB = arg('--db', '/tmp/v2int/leadjin.db');
const OUT = '/home/euphoria/euphoria-v2/work/leadjin/main-ci/audit/v2';

const db = new Database(DB);
const user = db.prepare('SELECT id FROM users WHERE is_founder = 1 ORDER BY id LIMIT 1').get();
const token = 'api_' + crypto.randomBytes(20).toString('hex');
db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)').run(token, user.id, new Date(Date.now() + 3600_000).toISOString().replace('T', ' ').slice(0, 19));

const call = async (p, init = {}) => {
  const res = await fetch(BASE + p, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  let body = null; try { body = await res.json(); } catch {}
  return { status: res.status, body };
};

const out = { base: BASE, db: DB, at: new Date().toISOString(), checks: [] };
const check = (name, pass, detail) => { out.checks.push({ name, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'} ${name} — ${detail}`); };

// D-01 — dated rows, then four windows
const marker = `apiverify-${Date.now()}`;
const cols = db.prepare('PRAGMA table_info(leads)').all().map((c) => c.name);
const hasDedupe = cols.includes('dedupe_key');
const insert = db.prepare(`INSERT OR REPLACE INTO leads (lead_id, user_id, name, company, website, status, created_at${hasDedupe ? ', dedupe_key' : ''}) VALUES (?,?,?,?,?,?,?${hasDedupe ? ',?' : ''})`);
for (const d of [1, 3, 6, 10, 20, 29, 45, 80, 120]) {
  const iso = new Date(Date.now() - d * 86400000).toISOString();
  if (hasDedupe) insert.run(`${marker}-${d}`, user.id, `Window ${d}`, `Window Co ${d}`, `https://window${d}.example.sa`, 'NEW', iso, `d:window${d}.example.sa`);
  else insert.run(`${marker}-${d}`, user.id, `Window ${d}`, `Window Co ${d}`, `https://window${d}.example.sa`, 'NEW', iso);
}
const harvest = async (r) => (await call(`/api/analytics/stats?range=${r}`)).body?.summary?.totalLeads;
const d7 = await harvest('7'); const d30 = await harvest('30'); const d90 = await harvest('90'); const all = await harvest('all');
check('D-01 range windows return different totals', new Set([d7, d30, d90, all]).size === 4 && d30 >= d7 + 3 && d90 >= d30 + 2 && all >= d90 + 1, `7=${d7} 30=${d30} 90=${d90} all=${all}`);
const badRange = await call('/api/analytics/stats?range=13');
check('D-01 unknown range rejected', badRange.status === 400, `status=${badRange.status}`);
const echo = await call('/api/analytics/stats?range=90');
check('D-01 window echoed', echo.body?.range?.days === 90, JSON.stringify(echo.body?.range));

// D-03 — double submit
const domain = `apiverify-${Date.now()}.example.sa`;
const payload = { leads: [{ company: `API Verify Co ${Date.now()}`, website: `https://${domain}`, name: 'Repeat Person', email: 'repeat@example.sa' }] };
const s1 = await call('/api/leads/sync', { method: 'POST', body: JSON.stringify(payload) });
const s2 = await call('/api/leads/sync', { method: 'POST', body: JSON.stringify(payload) });
check('D-03 second identical sync is a duplicate', s2.body?.skipped_duplicates === 1 && s2.body?.synced === 0, `first=${s1.body?.synced} second synced=${s2.body?.synced} dup=${s2.body?.skipped_duplicates}`);
const rows = db.prepare('SELECT COUNT(*) c FROM leads WHERE website = ?').get(`https://${domain}`).c;
check('D-03 only one row exists for the identity', rows === 1, `${rows} row(s)`);

// D-06 — industry provenance
const lead = db.prepare('SELECT industry, industry_source FROM leads WHERE website = ?').get(`https://${domain}`);
check('D-06 sync does not invent an industry', lead?.industry === null && (lead?.industry_source === null || lead?.industry_source === undefined), `industry=${lead?.industry} source=${lead?.industry_source}`);

// D-07 — null vs zero
db.prepare('UPDATE users SET enrichment_credits_used = NULL WHERE id = ?').run(user.id);
const nullCpl = (await call('/api/jin/board')).body?.costPerLead;
db.prepare('UPDATE users SET enrichment_credits_used = 0 WHERE id = ?').run(user.id);
const zeroCpl = (await call('/api/jin/board')).body?.costPerLead;
check('D-07 cost per lead is null when unknown, 0 when zero', nullCpl === null && zeroCpl === 0, `null case=${nullCpl} zero case=${zeroCpl}`);

// CSV guards
const fd = new FormData();
fd.append('file', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'x.pdf');
const wrong = await fetch(`${BASE}/api/leads/upload-csv`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
check('CSV wrong MIME rejected with 415', wrong.status === 415, `status=${wrong.status}`);

const ok = new FormData();
ok.append('file', new Blob(['name,company,email\nA,Dup CSV Co,a@example.sa'], { type: 'text/csv' }), 'a.csv');
const up = await (await fetch(`${BASE}/api/leads/upload-csv`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: ok })).json();
const c1 = (await call('/api/leads/upload-csv/confirm', { method: 'POST', body: JSON.stringify({ uploadId: up.uploadId }) })).body;
const c2 = (await call('/api/leads/upload-csv/confirm', { method: 'POST', body: JSON.stringify({ uploadId: up.uploadId }) })).body;
check('CSV confirm replays instead of importing twice', c2?.replayed === true, `first=${c1?.imported} second=${c2?.imported} replayed=${c2?.replayed}`);

// Cleanup the seeded window rows
db.prepare('DELETE FROM leads WHERE lead_id LIKE ?').run(`${marker}-%`);
db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
db.close();

fs.writeFileSync(path.join(OUT, 'api-verify.json'), JSON.stringify(out, null, 2));
const fails = out.checks.filter((c) => !c.pass).length;
console.log(JSON.stringify({ checks: out.checks.length, failed: fails }, null, 2));
process.exit(fails ? 1 : 0);

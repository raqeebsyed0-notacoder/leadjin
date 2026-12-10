/** Acceptance check for src/services/crmSync.ts (F19). No network. */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { crmStatus, buildDealPayload, pushDeal, crmHistory, ensureCrmSyncTable } from '../../src/services/crmSync';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { passed += 1; console.log(`PASS ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

async function main() {
  check('attio has no key so it reads unconfigured', crmStatus({}).find((s) => s.adapter === 'attio')?.status === 'unconfigured');
  check('a key makes attio ready and a url makes the webhook ready', crmStatus({ ATTIO_API_KEY: 'k', CRM_WEBHOOK_URL: 'https://crm.example/hook' }).every((s) => s.status === 'ready'));

  const payload = buildDealPayload(
    { lead_id: 'l-1', company: 'Acme', name: 'Sara', email: 'sara@acme.sa', phone: '+9665', status: 'MEETING', website: 'https://acme.sa', provenance_url: 'https://p/1', lead_score: 82 },
    'MEETING',
  );
  check('the deal payload carries only held fields', payload.stage === 'MEETING' && payload.company === 'Acme' && payload.score === 82);

  const dir = mkdtempSync(join(tmpdir(), 'lj-crm-'));
  const db = new Database(join(dir, 'check.db'));
  try {
    db.exec(`CREATE TABLE leads (lead_id TEXT PRIMARY KEY, company TEXT, name TEXT, email TEXT, phone TEXT, status TEXT,
      website TEXT, provenance_url TEXT, lead_score INTEGER, user_id INTEGER, outreach_status TEXT,
      interaction_history TEXT DEFAULT '[]', last_interaction_at DATETIME);
      CREATE TABLE activity_log (id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id TEXT, user_id INTEGER, type TEXT, description TEXT);`);
    db.prepare('INSERT INTO leads (lead_id, company, name, email, status) VALUES (?, ?, ?, ?, ?)').run('l-1', 'Acme', 'Sara', 'sara@acme.sa', 'MEETING');
    db.prepare('UPDATE leads SET user_id = 1 WHERE lead_id = ?').run('l-1');
    ensureCrmSyncTable(db);

    const internal = await pushDeal(db, { leadId: 'l-1', stage: 'MEETING', env: {}, fetchImpl: (async () => { throw new Error('must not be called'); }) as any });
    const moved = db.prepare('SELECT status, interaction_history FROM leads WHERE lead_id = ?').get('l-1') as any;
    check(
      'the default CRM is our own pipeline and it needs no outside account',
      internal.ok === true && internal.adapter === 'internal' && internal.status === 'pushed',
    );
    check('our own CRM moves the deal stage and logs it on the lead', moved?.status === 'MEETING' && String(moved?.interaction_history).includes('crm_stage'));
    const badStage = await pushDeal(db, { leadId: 'l-1', stage: 'NOT A STAGE', adapter: 'internal', validStages: ['NEW', 'MEETING', 'WON'] });
    check('a push against the pipeline stage list refuses an invented stage', badStage.status === 'failed' && badStage.reason?.startsWith('unknown_stage') === true);
    const noAdapter = await pushDeal(db, { leadId: 'l-1', stage: 'WON', adapter: 'webhook', env: {}, fetchImpl: (async () => { throw new Error('must not be called'); }) as any });
    check('an optional outer CRM with no url is typed unconfigured', noAdapter.status === 'unconfigured' && noAdapter.ok === false);

    let sawSignature = '';
    const fakeFetch = (async (_url: string, init: any) => {
      sawSignature = init?.headers?.['x-leadjin-signature'] ?? '';
      return { ok: true, text: async () => 'record_123' };
    }) as any;
    const pushed = await pushDeal(db, {
      leadId: 'l-1',
      adapter: 'webhook',
      env: { CRM_WEBHOOK_URL: 'https://crm.example/hook', CRM_WEBHOOK_SECRET: 'shh' },
      fetchImpl: fakeFetch,
    });
    check('the webhook adapter pushes and keeps the returned id', pushed.ok === true && pushed.status === 'pushed' && pushed.externalId === 'record_123');
    check('the webhook payload is signed with the secret', sawSignature.length === 64);

    const again = await pushDeal(db, {
      leadId: 'l-1',
      adapter: 'webhook',
      env: { CRM_WEBHOOK_URL: 'https://crm.example/hook' },
      fetchImpl: fakeFetch,
    });
    check('a second push of the same deal is idempotent', again.status === 'already_pushed');

    const failing = await pushDeal(db, {
      leadId: 'l-1',
      stage: 'WON',
      adapter: 'webhook',
      env: { CRM_WEBHOOK_URL: 'https://crm.example/hook' },
      fetchImpl: (async () => ({ ok: false, status: 500, text: async () => '' })) as any,
    });
    check('a failing CRM is recorded as failed, not pushed', failing.status === 'failed' && failing.reason === 'webhook_http_500');
    check('the history shows the internal move, the webhook push and the failure', (crmHistory(db, 'l-1', 1) as any[]).length === 3);

    const noAttioId = await pushDeal(db, {
      leadId: 'l-1',
      stage: 'NEW',
      adapter: 'attio',
      env: { ATTIO_API_KEY: 'k' },
      fetchImpl: (async () => ({ ok: true, json: async () => ({ data: {} }) })) as any,
    });
    check('an attio answer without a record id is a failure, never a publish', noAttioId.status === 'failed' && noAttioId.reason === 'attio_no_record_id');
  } finally {
    db.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => { console.log(`FAIL unexpected error — ${(error as Error).message}`); process.exit(1); });

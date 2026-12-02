/** Acceptance check for src/services/verificationProviders.ts (F5). No network. */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  providerStatus,
  allProviderStatus,
  buildVerifyUrl,
  normaliseVerdict,
  verifyEmail,
  recordVerification,
  latestVerification,
} from '../../src/services/verificationProviders';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { passed += 1; console.log(`PASS ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

async function main() {
  const emptyEnv: NodeJS.ProcessEnv = {};
  check('a provider with no key is unconfigured', providerStatus('reoon', emptyEnv) === 'unconfigured');
  check('a provider with a key is ready', providerStatus('reoon', { REOON_API_KEY: 'k' }) === 'ready');
  check('allProviderStatus lists the three adapters', allProviderStatus(emptyEnv).length === 3);

  const url = buildVerifyUrl('zerobounce', 'buyer@example.sa', 'secret-key');
  check('the verify url carries the address and the key', url.includes('buyer%40example.sa') && url.includes('api_key=secret-key'));

  const valid = normaliseVerdict('zerobounce', { status: 'valid', score: 9 });
  check('a valid address is deliverable', valid.status === 'deliverable');
  const guess = normaliseVerdict('reoon', { status: 'valid', pattern_match: true });
  check('a pattern match is never deliverable', guess.status === 'risky' && guess.reason === 'pattern_match_never_deliverable');
  const risky = normaliseVerdict('reoon', { status: 'catch_all' });
  check('a catch-all address is risky', risky.status === 'risky');
  const dead = normaliseVerdict('hunter', { data: { result: 'undeliverable' } });
  check('an undeliverable address is refused', dead.status === 'undeliverable');
  const unknown = normaliseVerdict('hunter', { data: {} });
  check('an unknown payload reads unknown, never deliverable', unknown.status === 'unknown');

  const noKey = await verifyEmail('buyer@example.sa', 'hunter', { env: {}, fetchImpl: (async () => { throw new Error('must not be called'); }) as any });
  check('verifyEmail without a key is typed unconfigured and calls nothing', noKey.status === 'unconfigured' && noKey.canSend === false);

  const fakeFetch = (async () => ({ ok: true, json: async () => ({ status: 'valid', score: 8 }) })) as any;
  const live = await verifyEmail('buyer@example.sa', 'zerobounce', { env: { ZEROBOUNCE_API_KEY: 'k' }, fetchImpl: fakeFetch });
  check('verifyEmail returns a deliverable verdict from a provider payload', live.status === 'deliverable' && live.canSend === true);

  const dir = mkdtempSync(join(tmpdir(), 'lj-verify-'));
  const db = new Database(join(dir, 'check.db'));
  try {
    const wrote = recordVerification(db, 'Buyer@Example.sa', live);
    const row = latestVerification(db, 'buyer@example.sa');
    check('a verdict is recorded once per address and provider', wrote === true && row?.status === 'deliverable' && row.provider === 'zerobounce');
    check('an unconfigured result is not recorded', recordVerification(db, 'x@y.sa', noKey) === false);
  } finally {
    db.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => { console.log(`FAIL unexpected error — ${(error as Error).message}`); process.exit(1); });

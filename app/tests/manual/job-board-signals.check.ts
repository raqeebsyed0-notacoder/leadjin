/**
 * Acceptance check for src/services/jobBoardSignals.ts (F10).
 * Run: cd app && npx tsx tests/manual/job-board-signals.check.ts
 * Parsers run on fixtures: this check never touches the network.
 */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  parseGreenhouse,
  parseLever,
  parseAshby,
  parseWorkable,
  detectHiringSignal,
  persistHiringSignals,
  REGIONAL_PORTALS,
  regionalPortalSearch,
  portalsForRegion,
  parsePortalListings,
  detectPortalHiringSignal,
} from '../../src/services/jobBoardSignals';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const greenhouse = parseGreenhouse(
  {
    jobs: [
      { title: 'Head of Sales', location: { name: 'Riyadh' }, absolute_url: 'https://bo.greenhouse.io/j/1', updated_at: '2026-12-01', departments: [{ name: 'Revenue' }] },
      { title: 'Backend Engineer', location: { name: 'Remote' }, absolute_url: 'https://bo.greenhouse.io/j/2' },
    ],
  },
  'acme',
);
check('greenhouse parser returns the company and its roles', greenhouse.ok && greenhouse.posting?.roles.length === 2 && greenhouse.posting?.company === 'acme');
check('greenhouse carries the feed URL as evidence', greenhouse.posting?.sourceUrl.includes('boards-api.greenhouse.io/v1/boards/acme/jobs') === true);

const lever = parseLever(
  [{ text: 'Business Development Manager', categories: { location: 'Jeddah', team: 'Growth' }, hostedUrl: 'https://jobs.lever.co/acme/1', createdAt: 1764547200000 }],
  'acme',
);
check('lever parser reads text/categories/hostedUrl', lever.ok && lever.posting?.roles[0].title === 'Business Development Manager' && lever.posting?.roles[0].department === 'Growth');

const ashby = parseAshby({ jobs: [{ title: 'Marketing Lead', location: 'Riyadh', department: 'Marketing', jobUrl: 'https://jobs.ashbyhq.com/acme/1', publishedAt: '2026-12-01' }] }, 'acme');
check('ashby parser reads jobs/title/department', ashby.ok && ashby.posting?.roles[0].department === 'Marketing');

const workable = parseWorkable({ jobs: [{ title: 'Operations Associate', shortcode: 'AB12', url: 'https://apply.workable.com/acme/j/AB12', city: 'Dammam', department: 'Ops' }] }, 'acme');
check('workable parser reads jobs/title/city', workable.ok && workable.posting?.roles[0].location === 'Dammam');

check(
  'a malformed payload is a named reason, not an empty success',
  parseGreenhouse({}, 'acme').ok === false && parseLever({ not: 'an array' }, 'acme').ok === false,
);

const signal = detectHiringSignal(greenhouse.posting!, {});
check('a matching role produces a hiring signal', !!signal && signal.signalType === 'hiring' && signal.matchingRoles.includes('Head of Sales'));
check('the signal carries the role count and the source URL', signal?.roleCount === 2 && signal?.sourceUrl === greenhouse.posting?.sourceUrl);
check(
  'a board with no matching role produces no signal',
  detectHiringSignal({ company: 'x', kind: 'ashby', sourceUrl: 's', roles: [{ title: 'Kubernetes Engineer', location: null, url: null, department: 'Platform', postedAt: null }] }, {}) === null,
);

const dir = mkdtempSync(join(tmpdir(), 'lj-jobs-'));
const db = new Database(join(dir, 'check.db'));
try {
  db.exec(`CREATE TABLE intent_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id TEXT, company TEXT NOT NULL, signal_type TEXT NOT NULL,
    title TEXT NOT NULL, description TEXT, source TEXT, url TEXT, confidence INTEGER DEFAULT 50,
    detected_at DATETIME DEFAULT CURRENT_TIMESTAMP, dismissed INTEGER DEFAULT 0, user_id INTEGER
  )`);
  const first = persistHiringSignals(db, [signal!]);
  const second = persistHiringSignals(db, [signal!]);
  const row = db.prepare("SELECT signal_type, url, confidence FROM intent_signals WHERE company = 'acme'").get() as
    | { signal_type: string; url: string; confidence: number }
    | undefined;
  check('persistHiringSignals writes one intent_signals row of type hiring', first.written === 1 && row?.signal_type === 'hiring');
  check('the stored row keeps its evidence URL and confidence', row?.url === signal?.sourceUrl && (row?.confidence ?? 0) > 50);
  check('a second scan of the same board does not duplicate the signal', second.written === 0 && second.skipped === 1);
} finally {
  db.close();
}

// --- Regional and GCC portals (Founder request, 2026-12-03) -----------------

check('the portal registry covers the six GCC boards, Saudi locals, Egypt and the global aggregators', REGIONAL_PORTALS.length >= 18);
check(
  'each named portal from the Founder list is present',
  ['bayt', 'gulftalent', 'naukrigulf', 'linkedin', 'tanqeeb', 'michaelpage', 'mihnati', 'akhtaboot', 'fursa', 'careerjet-sa', 'wuzzuf', 'forasna', 'qatarliving', 'haraj', 'expatriates', 'mourjan', 'indeed-mena', 'glassdoor-mena'].every((k) =>
    REGIONAL_PORTALS.some((p: { key: string }) => p.key === k),
  ),
);
check(
  'a portal search returns a real URL for a role query',
  regionalPortalSearch('bayt', 'sales manager').ok === true && regionalPortalSearch('bayt', 'sales manager').url.includes('bayt.com'),
);
check('an unknown portal is a named reason', regionalPortalSearch('nope', 'x').reason === 'unknown_portal');
check(
  'LinkedIn stays a link-out (indexed search only, never a signed-in scrape)',
  REGIONAL_PORTALS.find((p: { key: string }) => p.key === 'linkedin').kind === 'link-out' &&
    parsePortalListings('<a href="/jobs/1">Sales Manager</a>', 'linkedin').ok === false,
);
check('the Saudi region lists its own portals', portalsForRegion('saudi').length >= 5);
const baytPage = '<html><body><a href="/en/saudi-arabia/jobs/sales-manager-123/">Sales Manager - Riyadh</a><a href="/about">About us</a></body></html>';
const baytParse = parsePortalListings(baytPage, 'bayt');
check(
  'a portal listing page parses into roles with absolute URLs',
  baytParse.ok === true && baytParse.posting.roles.length === 1 && baytParse.posting.roles[0].url.startsWith('https://www.bayt.com/'),
);
const portalSignal = detectPortalHiringSignal(baytPage, 'careerjet-sa', 'Acme Trading');
check('a portal page becomes a hiring signal for the company it belongs to', portalSignal.signal?.signalType === 'hiring' && portalSignal.signal?.company === 'Acme Trading');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

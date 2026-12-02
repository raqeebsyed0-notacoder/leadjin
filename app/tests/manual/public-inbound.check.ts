/**
 * Acceptance check for src/services/publicInbound.ts.
 * Run: cd app && npx tsx tests/manual/public-inbound.check.ts
 */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  ensurePublicInboundTables,
  createForm,
  getPublicForm,
  submitForm,
  offerBookingSlots,
  createBookingToken,
  consumeBookingToken,
  getBooking,
} from '../../src/services/publicInbound';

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

const dir = mkdtempSync(join(tmpdir(), 'lj-public-'));
const db = new Database(join(dir, 'check.db'));
try {
  ensurePublicInboundTables(db);
  db.exec(`CREATE TABLE IF NOT EXISTS leads (
    lead_id TEXT PRIMARY KEY, user_id INTEGER, name TEXT, company TEXT, email TEXT,
    status TEXT DEFAULT 'NEW', email_source TEXT, provenance_url TEXT
  )`);

  const form = createForm(db, {
    slug: 'demo-kit',
    title: 'Request the service kit',
    fields: [
      { name: 'email', label: 'Email', required: true, type: 'email' },
      { name: 'company', label: 'Company', type: 'text' },
    ],
  });
  check('createForm stores a public form', form.slug === 'demo-kit' && typeof form.id === 'number');

  const fetched = getPublicForm(db, 'demo-kit');
  check('getPublicForm returns title and fields', !!fetched && fetched.fields.length === 2);
  check('getPublicForm returns null for an unknown slug', getPublicForm(db, 'nope') === null);

  const noBasis = submitForm(db, 'demo-kit', { email: 'a@b.sa' }, '');
  check('a submission without a consent basis is refused', noBasis.ok === false && noBasis.reason === 'consent_basis_required');

  const submitted = submitForm(db, 'demo-kit', { email: 'buyer@example.sa', company: 'شركة' }, 'form_submit_optin');
  const subRow = db
    .prepare('SELECT consent_basis, payload FROM public_form_submissions WHERE id = ?')
    .get(submitted.submissionId) as { consent_basis: string; payload: string } | undefined;
  check(
    'submitForm stores the consent basis with the payload',
    submitted.ok === true && subRow?.consent_basis === 'form_submit_optin' && subRow.payload.includes('buyer@example.sa'),
  );
  const leadRow = db.prepare('SELECT email, provenance_url FROM leads WHERE lead_id = ?').get(submitted.leadId) as
    | { email: string; provenance_url: string }
    | undefined;
  check('submitForm creates the lead it earns', leadRow?.email === 'buyer@example.sa' && leadRow.provenance_url === 'form:demo-kit');

  const slots = offerBookingSlots(db, { days: 7, from: new Date('2026-12-03T00:00:00Z') });
  check('offerBookingSlots returns weekday office-hour slots', slots.length > 0 && slots.every((s) => /T(09|1[0-6]):00:00\+03:00$/.test(s.slot)));

  const booking = createBookingToken(db, { leadId: submitted.leadId, slot: slots[0].slot });
  check('createBookingToken issues a token', booking.token.length === 32);

  const first = consumeBookingToken(db, booking.token);
  const second = consumeBookingToken(db, booking.token);
  check(
    'consumeBookingToken succeeds once and refuses the second time',
    first.ok === true && second.ok === false && second.reason === 'already_used',
  );
  check('getBooking reports the consumed state', getBooking(db, booking.token)?.used === true);
  check('consumeBookingToken refuses an unknown token', consumeBookingToken(db, 'deadbeef').reason === 'unknown_token');
} finally {
  db.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

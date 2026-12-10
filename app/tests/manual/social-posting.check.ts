/** Acceptance check for src/services/socialPosting.ts (F18). No network. */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { publisherStatus, lintCopy, createPost, listPosts, publishPost, ensureSocialTables } from '../../src/services/socialPosting';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { passed += 1; console.log(`PASS ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

async function main() {
  check('without a publisher key the module reads unconfigured', publisherStatus({}).status === 'unconfigured');
  check('with a key the publisher reads ready', publisherStatus({ POSTIZ_API_KEY: 'k' }).status === 'ready');

  check('clean copy passes the lint', lintCopy('Your team sells more when the follow up is automatic.').ok === true);
  check('an em dash is refused', lintCopy('Less work — more progress').problems.includes('em_or_en_dash'));
  check('a hyphen used as punctuation is refused', lintCopy('Less work - more progress').problems.includes('hyphen_as_punctuation'));
  check('an Arabic line without dashes passes', lintCopy('فريقك يبيع أكثر عندما تكون المتابعة تلقائية.').ok === true);

  const dir = mkdtempSync(join(tmpdir(), 'lj-social-'));
  const db = new Database(join(dir, 'check.db'));
  try {
    ensureSocialTables(db);
    const bad = createPost(db, { userId: 1, platform: 'linkedin', body: 'Less work — more progress' });
    check('a post with a dash is refused at creation', bad.ok === false && bad.reason?.startsWith('copy:') === true);

    const draft = createPost(db, { userId: 1, platform: 'linkedin', body: 'Your team sells more when the follow up is automatic.', queue: true });
    check('a queued post is stored with its platform', draft.ok === true && draft.post?.status === 'queued' && draft.post?.platform === 'linkedin');

    const unconfigured = await publishPost(db, draft.post!.id, { userId: 1, env: {}, fetchImpl: (async () => { throw new Error('must not be called'); }) as any });
    const stillQueued = listPosts(db, 1, 'queued');
    check('publishing without a key is typed unconfigured and the post stays queued', unconfigured.status === 'unconfigured' && stillQueued.length === 1);

    const noId = await publishPost(db, draft.post!.id, { userId: 1,
      env: { POSTIZ_API_KEY: 'k' },
      fetchImpl: (async () => ({ ok: true, json: async () => ({}) })) as any,
    });
    check('a publisher answer without an id is a failure, never published', noId.status === 'failed' && noId.reason === 'publisher_returned_no_id');

    const d2 = createPost(db, { userId: 1, platform: 'x', body: 'The follow up runs itself.', queue: true });
    const published = await publishPost(db, d2.post!.id, { userId: 1,
      env: { POSTIZ_API_KEY: 'k' },
      fetchImpl: (async () => ({ ok: true, json: async () => ({ id: 'post_9' }) })) as any,
    });
    const row = listPosts(db, 1, 'published')[0] as any;
    check('a real publish stores the publisher id and the published state', published.ok === true && published.externalId === 'post_9' && row?.external_id === 'post_9');
  } finally {
    db.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => { console.log(`FAIL unexpected error — ${(error as Error).message}`); process.exit(1); });

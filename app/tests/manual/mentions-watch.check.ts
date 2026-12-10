/** Acceptance check for src/services/mentionsWatch.ts (F17). No network. */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { feedUrl, parseFeed, matchMentions, saveMentions, listMentions, scanMentions } from '../../src/services/mentionsWatch';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { passed += 1; console.log(`PASS ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

const RSS = `<?xml version="1.0"?><rss><channel>
<item><title>Acme Trading raises a round</title><link>https://news.example/a1</link><pubDate>Tue, 02 Dec 2026 08:00:00 GMT</pubDate><description>Acme Trading announced funding in Riyadh.</description></item>
<item><title>Unrelated headline</title><link>https://news.example/a2</link><pubDate>Tue, 02 Dec 2026 09:00:00 GMT</pubDate><description>Nothing to do with the brand.</description></item>
<item><title>Acmeology is a different company</title><link>https://news.example/a3</link><pubDate>Tue, 02 Dec 2026 10:00:00 GMT</pubDate><description>Not a mention of Acme.</description></item>
</channel></rss>`;

async function main() {
  check('the feed url is keyless and quotes the brand', feedUrl('google-news', 'Acme Trading').includes('news.google.com') && feedUrl('google-news', 'Acme Trading').includes('%22Acme%20Trading%22'));

  const parsed = parseFeed(RSS, 'google-news');
  check('the rss parser reads three items', parsed.ok && parsed.items.length === 3);
  check('an item carries title, url and date', parsed.items[0].title.includes('Acme Trading') && parsed.items[0].url === 'https://news.example/a1' && !!parsed.items[0].publishedAt);
  check('an empty feed is a named reason', parseFeed('', 'google-news').reason === 'empty_feed');
  check('a feed without items is a named reason', parseFeed('<rss><channel></channel></rss>', 'google-news').reason === 'no_feed_items');

  const matched = matchMentions(parsed.items, 'Acme Trading');
  check('only real mentions match, and a lookalike company does not', matched.length === 1 && matched[0].url === 'https://news.example/a1');

  const dir = mkdtempSync(join(tmpdir(), 'lj-mentions-'));
  const db = new Database(join(dir, 'check.db'));
  try {
    const first = saveMentions(db, 'Acme Trading', matched, 1);
    const second = saveMentions(db, 'Acme Trading', matched, 1);
    check('a mention is stored once and deduped by url', first.written === 1 && second.written === 0 && second.skipped === 1);
    check('listMentions returns the stored mention', (listMentions(db, 1) as any[]).length === 1);

    const fakeFetch = (async () => ({ ok: true, text: async () => RSS })) as any;
    const scan = await scanMentions(db, { brand: 'Acme Trading', userId: 1, fetchImpl: fakeFetch });
    check('a scan fetches, matches and stores in one call', scan.fetched === 3 && scan.matched === 1 && scan.written === 0);
    const deadFetch = (async () => ({ ok: false, status: 503, text: async () => '' })) as any;
    const dead = await scanMentions(db, { brand: 'Acme Trading', userId: 1, fetchImpl: deadFetch });
    check('a dead feed is a named reason, not an empty success', dead.reason?.includes('http_503') === true);
    const noBrand = await scanMentions(db, { brand: '', userId: 1, fetchImpl: fakeFetch });
    check('a scan without a brand is refused', noBrand.reason === 'brand_required');
  } finally {
    db.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => { console.log(`FAIL unexpected error — ${(error as Error).message}`); process.exit(1); });

/**
 * mentionsWatch.ts — watching the web for brand mentions (F17).
 *
 * Free and keyless: a news RSS search per brand. The parser is deterministic
 * and fixture tested, dedupe is by URL, and a feed that answers non-200 returns
 * a named reason instead of an empty success.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';

type Db = Database.Database;

export type MentionSource = 'google-news' | 'bing-news';

export interface MentionItem {
  title: string;
  url: string;
  source: MentionSource;
  publishedAt: string | null;
  snippet: string;
}

export function feedUrl(source: MentionSource, brand: string, locale = 'en-US'): string {
  const q = encodeURIComponent(`"${String(brand || '').trim()}"`);
  if (source === 'bing-news') return `https://www.bing.com/news/search?q=${q}&format=rss&setlang=en`;
  const [lang, country] = locale.split('-');
  return `https://news.google.com/rss/search?q=${q}&hl=${locale}&gl=${country ?? 'US'}&ceid=${country ?? 'US'}:${lang ?? 'en'}`;
}

function tag(block: string, name: string): string | null {
  const match = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(block);
  if (!match) return null;
  return match[1]
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Minimal RSS/Atom reader: item/link/title/pubDate (or entry/updated). */
export function parseFeed(xml: string, source: MentionSource): { ok: boolean; items: MentionItem[]; reason?: string } {
  const text = String(xml || '');
  if (!text.trim()) return { ok: false, items: [], reason: 'empty_feed' };
  const blocks = text.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) ?? [];
  if (!blocks.length) return { ok: false, items: [], reason: 'no_feed_items' };
  const items: MentionItem[] = [];
  for (const block of blocks) {
    const title = tag(block, 'title');
    let url = tag(block, 'link');
    if (!url) {
      const href = /<link[^>]*href=["']([^"']+)["']/i.exec(block);
      url = href ? href[1] : null;
    }
    if (!title || !url) continue;
    items.push({
      title,
      url,
      source,
      publishedAt: tag(block, 'pubDate') ?? tag(block, 'published') ?? tag(block, 'updated'),
      snippet: tag(block, 'description') ?? tag(block, 'summary') ?? '',
    });
  }
  if (!items.length) return { ok: false, items: [], reason: 'unparseable_items' };
  return { ok: true, items };
}

/** Keep only the items that actually mention the brand (whole-word, case-insensitive). */
export function matchMentions(items: MentionItem[], brand: string): MentionItem[] {
  const needle = String(brand || '').trim().toLowerCase();
  if (!needle) return [];
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}([^\\p{L}\\p{N}]|$)`, 'iu');
  return items.filter((item) => pattern.test(item.title) || pattern.test(item.snippet));
}

export function ensureMentionTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS brand_mentions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      brand TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      snippet TEXT,
      published_at TEXT,
      seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Legacy tables created before mentions were tenant-owned gain the column
  // in place; old rows stay NULL and are therefore never returned.
  const columns = db.prepare('PRAGMA table_info(brand_mentions)').all() as Array<{ name: string }>;
  if (columns.length && !columns.some((column) => column.name === 'user_id')) {
    db.exec('ALTER TABLE brand_mentions ADD COLUMN user_id INTEGER');
  }
}

export function saveMentions(
  db: Db,
  brand: string,
  items: MentionItem[],
  userId: number,
): { written: number; skipped: number } {
  ensureMentionTable(db);
  let written = 0;
  let skipped = 0;
  const stmt = db.prepare(
    `INSERT INTO brand_mentions (user_id, brand, title, url, source, snippet, published_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(url) DO NOTHING`,
  );
  for (const item of items) {
    const info = stmt.run(userId, brand, item.title, item.url, item.source, item.snippet, item.publishedAt);
    if (info.changes > 0) written += 1;
    else skipped += 1;
  }
  return { written, skipped };
}

export function listMentions(db: Db, userId: number, limit = 50): unknown[] {
  ensureMentionTable(db);
  return db
    .prepare('SELECT brand, title, url, source, published_at, seen_at FROM brand_mentions WHERE user_id = ? ORDER BY id DESC LIMIT ?')
    .all(userId, Math.min(Math.max(limit, 1), 200));
}

export interface ScanResult {
  brand: string;
  fetched: number;
  matched: number;
  written: number;
  skipped: number;
  reason?: string;
}

/** Fetch + parse + match + store for one brand across the given sources. */
export async function scanMentions(
  db: Db,
  options: { brand: string; sources?: MentionSource[]; locale?: string; userId: number; fetchImpl?: typeof fetch },
): Promise<ScanResult> {
  const brand = String(options.brand || '').trim();
  const base: ScanResult = { brand, fetched: 0, matched: 0, written: 0, skipped: 0 };
  if (!brand) return { ...base, reason: 'brand_required' };
  const fetchImpl = options.fetchImpl ?? fetch;
  const sources = options.sources?.length ? options.sources : (['google-news'] as MentionSource[]);
  const reasons: string[] = [];

  for (const source of sources) {
    let xml = '';
    try {
      const res = await fetchImpl(feedUrl(source, brand, options.locale));
      if (!res.ok) {
        reasons.push(`${source}_http_${res.status}`);
        continue;
      }
      xml = await res.text();
    } catch (error) {
      reasons.push(`${source}_fetch_failed:${(error as Error).message.slice(0, 60)}`);
      continue;
    }
    const parsed = parseFeed(xml, source);
    if (!parsed.ok) {
      reasons.push(`${source}_${parsed.reason}`);
      continue;
    }
    base.fetched += parsed.items.length;
    const matched = matchMentions(parsed.items, brand);
    base.matched += matched.length;
    const saved = saveMentions(db, brand, matched, options.userId);
    base.written += saved.written;
    base.skipped += saved.skipped;
  }
  return reasons.length ? { ...base, reason: reasons.join(',') } : base;
}

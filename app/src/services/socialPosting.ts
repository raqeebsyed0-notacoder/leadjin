/**
 * socialPosting.ts — posting to LinkedIn, Instagram and X through the agent (F18).
 *
 * Postiz is the publisher we already run; the module never invents a publish.
 * A post is a row that moves draft → queued → published, and `published` is only
 * written when the publisher returns an id. Copy is linted against the house
 * rule: no dashes as punctuation, in English or Arabic.
 *
 * Note: `db.exec` in this project is SQLite DDL execution, not child_process.
 */

import type Database from 'better-sqlite3';

type Db = Database.Database;

export type SocialPlatform = 'linkedin' | 'instagram' | 'x';
export type PostStatus = 'draft' | 'queued' | 'published' | 'failed';

export interface SocialPostRow {
  id: number;
  platform: SocialPlatform;
  body: string;
  media_url: string | null;
  status: PostStatus;
  scheduled_at: string | null;
  external_id: string | null;
  error: string | null;
  created_at: string;
}

export function publisherStatus(env: NodeJS.ProcessEnv = process.env): { publisher: 'postiz'; status: 'ready' | 'unconfigured'; reason: string } {
  if (env.POSTIZ_API_KEY && env.POSTIZ_API_URL) return { publisher: 'postiz', status: 'ready', reason: 'key_and_url_present' };
  if (env.POSTIZ_API_KEY) return { publisher: 'postiz', status: 'ready', reason: 'key_present_default_url' };
  return { publisher: 'postiz', status: 'unconfigured', reason: 'missing:POSTIZ_API_KEY' };
}

/**
 * House copy rule: no em dash, en dash, or a hyphen used as punctuation. A
 * hyphen inside a word (e-mail, co-op) is allowed only when it joins two
 * letters, so the check looks at hyphens surrounded by spaces.
 */
export function lintCopy(body: string): { ok: boolean; problems: string[] } {
  const text = String(body ?? '');
  const problems: string[] = [];
  if (/[\u2014\u2013]/.test(text)) problems.push('em_or_en_dash');
  if (/\s-\s|^-|-\s*$/.test(text)) problems.push('hyphen_as_punctuation');
  if (!text.trim()) problems.push('empty_copy');
  if (text.length > 3000) problems.push('too_long');
  return { ok: problems.length === 0, problems };
}

export function ensureSocialTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS social_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL DEFAULT 0,
      platform TEXT NOT NULL,
      body TEXT NOT NULL,
      media_url TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      scheduled_at TEXT,
      external_id TEXT,
      error TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_social_posts_status ON social_posts (status, scheduled_at);
  `);
  // Pre-existing databases: older rows have no owner. 0 means "unowned" and is
  // never returned to a user, so the leak closes instead of being backfilled
  // onto whoever asks next.
  const columns = db.prepare('PRAGMA table_info(social_posts)').all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === 'user_id')) {
    db.exec('ALTER TABLE social_posts ADD COLUMN user_id INTEGER NOT NULL DEFAULT 0');
  }
}

export function createPost(
  db: Db,
  input: { userId: number; platform: SocialPlatform; body: string; mediaUrl?: string | null; scheduledAt?: string | null; queue?: boolean },
): { ok: boolean; post?: SocialPostRow; reason?: string } {
  ensureSocialTables(db);
  const lint = lintCopy(input.body);
  if (!lint.ok) return { ok: false, reason: `copy:${lint.problems.join(',')}` };
  if (!['linkedin', 'instagram', 'x'].includes(input.platform)) return { ok: false, reason: 'unknown_platform' };
  const info = db
    .prepare(
      `INSERT INTO social_posts (user_id, platform, body, media_url, status, scheduled_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.userId,
      input.platform,
      input.body,
      input.mediaUrl ?? null,
      input.queue ? 'queued' : 'draft',
      input.scheduledAt ?? null,
    );
  const post = db.prepare('SELECT * FROM social_posts WHERE id = ?').get(Number(info.lastInsertRowid)) as SocialPostRow;
  return { ok: true, post };
}

export function listPosts(db: Db, userId: number, status?: PostStatus): SocialPostRow[] {
  ensureSocialTables(db);
  if (status) {
    return db
      .prepare('SELECT * FROM social_posts WHERE user_id = ? AND status = ? ORDER BY id DESC LIMIT 100')
      .all(userId, status) as SocialPostRow[];
  }
  return db.prepare('SELECT * FROM social_posts WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(userId) as SocialPostRow[];
}

export interface PublishResult {
  ok: boolean;
  status: 'published' | 'unconfigured' | 'failed';
  externalId?: string;
  reason: string;
}

/** Publish one queued post through Postiz. No id back means not published. */
export async function publishPost(
  db: Db,
  postId: number,
  options: { userId: number; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch },
): Promise<PublishResult> {
  ensureSocialTables(db);
  const env = options.env ?? process.env;
  const post = db
    .prepare('SELECT * FROM social_posts WHERE id = ? AND user_id = ?')
    .get(postId, options.userId) as SocialPostRow | undefined;
  if (!post) return { ok: false, status: 'failed', reason: 'post_not_found' };

  const status = publisherStatus(env);
  if (status.status === 'unconfigured') {
    db.prepare("UPDATE social_posts SET status = 'queued', error = ? WHERE id = ?").run(`unconfigured:${status.reason}`, postId);
    return { ok: false, status: 'unconfigured', reason: status.reason };
  }

  const base = (env.POSTIZ_API_URL || 'https://api.postiz.com').replace(/\/$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${base}/public/v1/posts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: env.POSTIZ_API_KEY as string },
      body: JSON.stringify({
        type: 'now',
        posts: [
          {
            platform: post.platform,
            content: post.body,
            media: post.media_url ? [{ url: post.media_url }] : [],
          },
        ],
      }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      db.prepare("UPDATE social_posts SET status = 'failed', error = ? WHERE id = ?").run(`http_${res.status}`, postId);
      return { ok: false, status: 'failed', reason: `publisher_http_${res.status}` };
    }
    const externalId = String(
      (Array.isArray(body) ? body[0]?.id : body?.id ?? body?.postId ?? body?.data?.[0]?.id) ?? '',
    ) || undefined;
    if (!externalId) {
      db.prepare("UPDATE social_posts SET status = 'failed', error = ? WHERE id = ?").run('no_publisher_id', postId);
      return { ok: false, status: 'failed', reason: 'publisher_returned_no_id' };
    }
    db.prepare("UPDATE social_posts SET status = 'published', external_id = ?, error = NULL WHERE id = ?").run(externalId, postId);
    return { ok: true, status: 'published', externalId, reason: 'published' };
  } catch (error) {
    const reason = `fetch_failed:${(error as Error).message.slice(0, 90)}`;
    db.prepare("UPDATE social_posts SET status = 'failed', error = ? WHERE id = ?").run(reason, postId);
    return { ok: false, status: 'failed', reason };
  }
}

/**
 * Jin KPI / status aggregates must be scoped to the session tenant.
 *
 * Regression for the aggregate read path: the Jin dashboard used to sum
 * jin_daily_metrics, count verified stakeholders and roll up the work log
 * across every tenant. These tests drive the real service functions against an
 * in-memory SQLite database so no server or live database is involved.
 *
 * NOTE: jin_daily_metrics still has UNIQUE(date), so two tenants cannot share a
 * date row; the two-tenant cases therefore use distinct dates per user. The
 * unowned (NULL user_id) rows are inserted on a date the tenant does own so
 * they would be visible to a missing WHERE clause.
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  generatePerformanceReport,
  getEnhancedJinStatus,
  getKPIMetrics,
  initEnhancedJinTables,
  recordDailyMetrics,
} from '../src/services/jinLedgerEnhanced';
import { initJinTables } from '../src/services/jinLedger';

const today = (): string => new Date().toISOString().split('T')[0];
const daysAgo = (days: number): string =>
  new Date(Date.now() - days * 86_400_000).toISOString().split('T')[0];

function openDb(): Database.Database {
  const db = new Database(':memory:');
  initJinTables(db);
  initEnhancedJinTables(db);
  return db;
}

function insertMetric(
  db: Database.Database,
  userId: number | null,
  date: string,
  stakeholderCount: number,
  outreachSent = 0,
  meetingsScheduled = 0,
  vision2030 = 0
): void {
  db.prepare(`
    INSERT INTO jin_daily_metrics
      (date, user_id, stakeholder_count, outreach_sent, meetings_scheduled, vision_2030_alignment_avg)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(date, userId, stakeholderCount, outreachSent, meetingsScheduled, vision2030);
}

function insertStakeholder(
  db: Database.Database,
  userId: number | null,
  domain: string,
  verified: number,
  createdAt = `${today()} 09:00:00`
): void {
  db.prepare(`
    INSERT INTO jin_stakeholder_cache
      (stakeholder_id, name, company, domain, verified, user_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(`stake-${domain}`, domain, `${domain} Co`, domain, verified, userId, createdAt, createdAt);
}

function insertStakeholders(
  db: Database.Database,
  userId: number | null,
  prefix: string,
  verifiedCount: number,
  unverifiedCount = 0,
  createdAt = `${today()} 09:00:00`
): void {
  for (let i = 0; i < verifiedCount; i += 1) {
    insertStakeholder(db, userId, `${prefix}-v${i}`, 1, createdAt);
  }
  for (let i = 0; i < unverifiedCount; i += 1) {
    insertStakeholder(db, userId, `${prefix}-u${i}`, 0, createdAt);
  }
}

function insertWorkLog(
  db: Database.Database,
  userId: number | null,
  jobId: string,
  status: string,
  createdAt: string
): void {
  db.prepare(`
    INSERT INTO employee_work_log
      (job_id, action_type, entity_domain, description, status, user_id, created_at)
    VALUES (?, 'extraction', ?, ?, ?, ?, ?)
  `).run(jobId, `${jobId}.invalid`, `work for ${jobId}`, status, userId, createdAt);
}

describe('Jin KPI aggregates are tenant-scoped', () => {
  it('status shows each user only their own stakeholder, verification and work-log totals', () => {
    const db = openDb();
    const d1 = today();
    const d2 = daysAgo(1);

    insertMetric(db, 1, d1, 10, 4, 2, 80);
    insertMetric(db, 2, d2, 2, 1, 0, 40);
    // Unowned rows: a missing user_id predicate would fold these into both.
    insertMetric(db, null, daysAgo(5), 999, 0, 0, 0);

    insertStakeholders(db, 1, 'a', 3, 1); // 3 verified, 1 not
    insertStakeholders(db, 2, 'b', 5);
    insertStakeholders(db, null, 'null', 7);

    insertWorkLog(db, 1, 'job-a', 'completed', `${d1} 08:00:00`);
    insertWorkLog(db, 2, 'job-b', 'failed', `${d2} 08:00:00`);

    const a = getEnhancedJinStatus(db, 1);
    expect(a.allTime).toEqual({
      totalStakeholders: 10,
      totalVerified: 3,
      totalOutreachSent: 4,
      totalMeetingsScheduled: 2,
      avgVision2030Alignment: 80,
    });
    expect(a.today?.stakeholderCount).toBe(10);
    expect(a.recentWorkLog.map((r: any) => r.job_id)).toEqual(['job-a']);

    const b = getEnhancedJinStatus(db, 2);
    expect(b.allTime.totalStakeholders).toBe(2);
    expect(b.allTime.totalVerified).toBe(5);
    expect(b.allTime.totalOutreachSent).toBe(1);
    expect(b.allTime.totalMeetingsScheduled).toBe(0);
    expect(b.today).toBeNull();
    expect(b.recentWorkLog.map((r: any) => r.job_id)).toEqual(['job-b']);

    // Neither tenant ever sees the unowned row.
    expect(a.allTime.totalStakeholders).not.toBe(1009);
    expect(b.allTime.totalStakeholders).not.toBe(1001);
  });

  it('the KPI metrics query returns only the caller rows and never an unowned row', () => {
    const db = openDb();
    const d1 = today();
    insertMetric(db, 1, d1, 10);
    insertMetric(db, 2, daysAgo(1), 2);
    insertMetric(db, null, daysAgo(5), 999);

    const rowsA = getKPIMetrics(db, '2000-01-01', '2100-12-31', 1);
    expect(rowsA.map((r) => r.date)).toEqual([d1]);
    expect(rowsA[0].stakeholderCount).toBe(10);

    const rowsB = getKPIMetrics(db, '2000-01-01', '2100-12-31', 2);
    expect(rowsB.map((r) => r.date)).toEqual([daysAgo(1)]);
    expect(rowsB[0].stakeholderCount).toBe(2);

    // The unowned row is invisible to a scoped query on its own date...
    expect(getKPIMetrics(db, daysAgo(5), daysAgo(5), 1)).toEqual([]);
    // ...and to an unscoped query: 12 owned rows, not 1011.
    const unscoped = getKPIMetrics(db, '2000-01-01', '2100-12-31');
    expect(unscoped.reduce((n, r) => n + r.stakeholderCount, 0)).toBe(12);
  });

  it('migrates a legacy table without user_id and keeps unowned rows excluded', () => {
    const db = new Database(':memory:');
    // Schema as it existed before the ownership column: no user_id at all.
    db.exec(`
      CREATE TABLE jin_daily_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT UNIQUE NOT NULL,
        extraction_count INTEGER DEFAULT 0,
        stakeholder_count INTEGER DEFAULT 0,
        verification_success_rate REAL DEFAULT 0,
        outreach_sent INTEGER DEFAULT 0,
        outreach_opened INTEGER DEFAULT 0,
        outreach_replied INTEGER DEFAULT 0,
        meetings_scheduled INTEGER DEFAULT 0,
        deals_closed INTEGER DEFAULT 0,
        vision_2030_alignment_avg REAL DEFAULT 0,
        avg_verification_score REAL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    db.prepare('INSERT INTO jin_daily_metrics (date, stakeholder_count) VALUES (?, 555)').run(today());

    initJinTables(db);
    initEnhancedJinTables(db);
    initEnhancedJinTables(db); // idempotent: must not fail or duplicate the column

    const columns = db.prepare('PRAGMA table_info(jin_daily_metrics)').all() as Array<{ name: string }>;
    expect(columns.some((c) => c.name === 'user_id')).toBe(true);

    const legacy = getEnhancedJinStatus(db, 1);
    expect(legacy.allTime.totalStakeholders).toBe(0); // unowned row is not counted
    expect(legacy.today).toBeNull();

    insertMetric(db, 1, daysAgo(2), 4, 1, 0, 50);
    expect(getEnhancedJinStatus(db, 1).allTime.totalStakeholders).toBe(4);
  });

  it('the performance report scopes industries and work-log totals to the caller', () => {
    const db = openDb();
    db.exec(`
      CREATE TABLE IF NOT EXISTS company_cache (
        domain TEXT PRIMARY KEY,
        company_name TEXT NOT NULL,
        industry TEXT
      )
    `);
    const d1 = today();
    const d2 = daysAgo(1);

    // The report compares date strings with created_at timestamps, so the
    // fixture dates carry a time component to keep one range valid for all.
    insertMetric(db, 1, `${d1} 00:00:00`, 10, 4, 1, 80);
    insertMetric(db, 2, `${d2} 00:00:00`, 2, 1, 0, 40);
    insertStakeholder(db, 1, 'a.test', 1, `${d1} 09:00:00`);
    insertStakeholder(db, 2, 'b.test', 1, `${d2} 09:00:00`);
    insertStakeholder(db, null, 'null.test', 1, `${d1} 09:00:00`);
    db.prepare('INSERT INTO company_cache (domain, company_name, industry) VALUES (?, ?, ?)').run('a.test', 'A Co', 'Mining');
    db.prepare('INSERT INTO company_cache (domain, company_name, industry) VALUES (?, ?, ?)').run('b.test', 'B Co', 'Fintech');

    insertWorkLog(db, 1, 'job-a', 'completed', `${d1} 10:00:00`);
    insertWorkLog(db, 2, 'job-b', 'failed', `${d2} 10:00:00`);

    const reportA = generatePerformanceReport(db, 'daily', `${d1} 00:00:00`, `${d1} 23:59:59`, 1);
    expect(reportA.metrics.totalStakeholdersDiscovered).toBe(10);
    expect(reportA.topPerformingIndustries.map((i) => i.industry)).toEqual(['Mining']);
    expect(reportA.workLogSummary.totalActions).toBe(1);

    // Explicit end-of-day bounds: the report compares created_at as text, so a
    // bare date would exclude same-day rows.
    const reportB = generatePerformanceReport(db, 'daily', `${d2} 00:00:00`, `${d2} 23:59:59`, 2);
    expect(reportB.metrics.totalStakeholdersDiscovered).toBe(2);
    expect(reportB.topPerformingIndustries.map((i) => i.industry)).toEqual(['Fintech']);
    expect(reportB.workLogSummary.totalActions).toBe(1);

    // Unowned stakeholder is not reported for either tenant.
    expect(reportA.topPerformingIndustries.map((i) => i.industry)).not.toContain('Unknown');
    expect(reportB.topPerformingIndustries.map((i) => i.industry)).not.toContain('Unknown');
  });

  it('recordDailyMetrics persists the owner and keeps the two users separate', () => {
    const db = openDb();
    const dA = daysAgo(3);
    const dB = daysAgo(2);

    recordDailyMetrics(db, dA, { stakeholderCount: 6, outreachSent: 2 }, 1);
    recordDailyMetrics(db, dB, { stakeholderCount: 8 }, 2);

    const ownerA = db.prepare('SELECT user_id FROM jin_daily_metrics WHERE date = ?').get(dA) as any;
    expect(ownerA.user_id).toBe(1);

    expect(getKPIMetrics(db, dA, dA, 1)[0].stakeholderCount).toBe(6);
    expect(getKPIMetrics(db, dB, dB, 2)[0].stakeholderCount).toBe(8);
    expect(getKPIMetrics(db, dA, dA, 2)).toEqual([]);
    expect(getKPIMetrics(db, dB, dB, 1)).toEqual([]);
  });
});
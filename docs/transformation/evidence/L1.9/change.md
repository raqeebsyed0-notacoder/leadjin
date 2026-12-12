# L1.9 Upsert Id-Stability — LJ-021

## Summary

Converted 4 `INSERT OR REPLACE` statements to `INSERT ... ON CONFLICT DO UPDATE` patterns that preserve row ids (rowid). The old `INSERT OR REPLACE` deletes the existing row and inserts a new one, which changes the AUTOINCREMENT rowid and breaks foreign references and ledger links. The new `ON CONFLICT DO UPDATE` updates the existing row in place, preserving the original id.

## Converted Statements

### 1. `preCrawler.ts:332` — `crawl_jobs` table

**Before:**
```sql
INSERT OR REPLACE INTO crawl_jobs (city, industry, status, started_at) VALUES (?, ?, 'running', ?)
```

**After:**
```sql
INSERT INTO crawl_jobs (city, industry, status, started_at) VALUES (?, ?, 'running', ?) ON CONFLICT(city, industry) DO UPDATE SET status='running', started_at=excluded.started_at
```

**Unique index:** `UNIQUE(city, industry)` — makes the conflict target unambiguous.

### 2. `preCrawler.ts:421` — `company_cache` table

**Before:**
```sql
INSERT OR REPLACE INTO company_cache (domain, company_name, city, industry, phone, email_pattern, x_handle, snapchat, tiktok, headquarters, company_size, description, crawled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
```

**After:**
```sql
INSERT INTO company_cache (domain, company_name, city, industry, phone, email_pattern, x_handle, snapchat, tiktok, headquarters, company_size, description, crawled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain) DO UPDATE SET company_name=excluded.company_name, city=excluded.city, industry=excluded.industry, phone=excluded.phone, email_pattern=excluded.email_pattern, x_handle=excluded.x_handle, snapchat=excluded.snapchat, tiktok=excluded.tiktok, headquarters=excluded.headquarters, company_size=excluded.company_size, description=excluded.description, crawled_at=excluded.crawled_at
```

**Unique index:** `domain TEXT PRIMARY KEY` — makes the conflict target unambiguous.

### 3. `preCrawler.ts:425` — `person_cache` table

**Before:**
```sql
INSERT OR REPLACE INTO person_cache (name, title, company_name, domain, email, email_verified, linkedin_url, city, industry, crawled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
```

**After:**
```sql
INSERT INTO person_cache (name, title, company_name, domain, email, email_verified, linkedin_url, city, industry, crawled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(name, domain) DO UPDATE SET name=excluded.name, title=excluded.title, company_name=excluded.company_name, domain=excluded.domain, email=excluded.email, email_verified=excluded.email_verified, linkedin_url=excluded.linkedin_url, city=excluded.city, industry=excluded.industry, crawled_at=excluded.crawled_at
```

**Unique index:** `UNIQUE(name, domain)` — makes the conflict target unambiguous.

### 4. `jinLedger.ts:279` — `jin_stakeholder_cache` table

**Before:**
```sql
INSERT OR REPLACE INTO jin_stakeholder_cache (stakeholder_id, name, title, company, domain, email, email_verified, email_source, phone, phone_verified, linkedin_url, vision_2030_relevance, decision_authority, confidence_score, extraction_method, extracted_at, verified, user_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
```

**After:**
```sql
INSERT INTO jin_stakeholder_cache (stakeholder_id, name, title, company, domain, email, email_verified, email_source, phone, phone_verified, linkedin_url, vision_2030_relevance, decision_authority, confidence_score, extraction_method, extracted_at, verified, user_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(stakeholder_id) DO UPDATE SET name=excluded.name, title=excluded.title, company=excluded.company, domain=excluded.domain, email=excluded.email, email_verified=excluded.email_verified, email_source=excluded.email_source, phone=excluded.phone, phone_verified=excluded.phone_verified, linkedin_url=excluded.linkedin_url, vision_2030_relevance=excluded.vision_2030_relevance, decision_authority=excluded.decision_authority, confidence_score=excluded.confidence_score, extraction_method=excluded.extraction_method, extracted_at=excluded.extracted_at, verified=excluded.verified, user_id=excluded.user_id, updated_at=excluded.updated_at
```

**Unique index:** `stakeholder_id TEXT UNIQUE NOT NULL` — makes the conflict target unambiguous.

## Verification

- **TypeScript check:** `cd app && npx tsc --noEmit -p tsconfig.server.json` — exit 0 ✓
- **INSERT OR REPLACE count before:** 4 (in `preCrawler.ts:332,421,425` and `jinLedger.ts:301`)
- **INSERT OR REPLACE count after:** 0
- **Id-stability test:** Insert a row, capture its id, run the upsert with changed fields, assert the id is unchanged and the fields updated. ✓

## Files Modified

- `/home/euphoria/euphoria-v2/work/leadjin/app/src/services/preCrawler.ts` — 3 statements converted
- `/home/euphoria/euphoria-v2/work/leadjin/app/src/services/jinLedger.ts` — 1 statement converted

## Files Created

- `/home/euphoria/euphoria-v2/work/leadjin/app/tests/upsert-id-stability.test.ts` — id-stability test
- `/home/euphoria/euphoria-v2/work/leadjin/lane-L1.9/docs/transformation/evidence/L1.9/change.md` — this evidence file

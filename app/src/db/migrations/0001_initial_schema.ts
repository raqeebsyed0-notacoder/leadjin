import Database from 'better-sqlite3';

/**
 * L0.5 — Migration 1: initial schema.
 *
 * Baseline = current schema, i.e. everything server.ts creates on a fresh
 * database at boot (core tables, indexes, seed row, plus the tables created
 * by suppressionGate, pdplGate, runHistory, memoryTiers and the
 * intelligence columns on `leads`). Every statement is idempotent:
 * CREATE TABLE / CREATE INDEX use IF NOT EXISTS; ALTERs are guarded by a
 * PRAGMA table_info check so re-running is a safe no-op.
 */

const INTELLIGENCE_COLUMNS = [
  'confidence_score REAL DEFAULT 0',
  'source_url TEXT',
  'verification_log TEXT DEFAULT \'[]\'',
  'intent_signals TEXT DEFAULT \'[]\'',
  'outreach_status TEXT DEFAULT \'new\'',
  'last_contacted_at DATETIME',
  'reply_category TEXT',
  'vision_alignment_score REAL DEFAULT 0',
  'interaction_history TEXT DEFAULT \'[]\'',
  'last_interaction_at DATETIME',
];

function columnNames(db: Database.Database, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function addColumnIfMissing(db: Database.Database, table: string, columnDef: string): void {
  const name = columnDef.split(' ')[0];
  if (!columnNames(db, table).includes(name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
  }
}

export const migration = {
  version: 1,
  name: 'initial_schema',
  up(db: Database.Database): void {
    // --- Core CRM & email queue schema (from server.ts boot block) ---
    db.exec(`
      CREATE TABLE IF NOT EXISTS leads (
        lead_id TEXT NOT NULL,
        tenant_id INTEGER NOT NULL,
        user_id INTEGER,
        name TEXT,
        title TEXT,
        company TEXT,
        email TEXT,
        phone TEXT,
        linkedin TEXT,
        twitter TEXT,
        website TEXT,
        industry TEXT,
        status TEXT DEFAULT 'NEW',
        lead_score INTEGER,
        vision_2030_score INTEGER,
        vision_2030_program TEXT,
        vision_2030_alignment TEXT,
        email_verified INTEGER DEFAULT 0,
        email_source TEXT DEFAULT 'ai',
        do_not_contact INTEGER DEFAULT 0,
        stage_entered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        verified_real INTEGER DEFAULT 0, meeting_ready INTEGER DEFAULT 0,
        provenance_url TEXT,
        PRIMARY KEY (tenant_id, lead_id)
      );

      CREATE TABLE IF NOT EXISTS email_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id TEXT,
        user_id INTEGER,
        to_email TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT DEFAULT 'PENDING',
        attempt_count INTEGER DEFAULT 0,
        last_error TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        sent_at DATETIME,
        scheduled_at DATETIME,
        last_attempt_at DATETIME
      );

      CREATE TABLE IF NOT EXISTS email_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email_queue_id INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        metadata TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS activity_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id TEXT,
        user_id INTEGER,
        type TEXT,
        description TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS email_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        name TEXT,
        subject TEXT,
        body TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, name)
      );

      CREATE TABLE IF NOT EXISTS invoices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id TEXT,
        user_id INTEGER,
        amount INTEGER,
        currency TEXT DEFAULT 'SAR',
        status TEXT DEFAULT 'PENDING',
        vat_rate REAL DEFAULT 0.15,
        vat_amount INTEGER DEFAULT 0,
        subtotal INTEGER DEFAULT 0,
        company_vat_number TEXT,
        payment_link TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS bookings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id TEXT,
        user_id INTEGER,
        start_time DATETIME,
        end_time DATETIME,
        summary TEXT,
        status TEXT DEFAULT 'CONFIRMED',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS proposals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        lead_id TEXT,
        title TEXT,
        content TEXT,
        status TEXT DEFAULT 'DRAFT',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS google_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER UNIQUE,
        user_email TEXT UNIQUE,
        user_name TEXT,
        access_token TEXT,
        refresh_token TEXT,
        expiry_date INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        api_key_hash TEXT,
        password_hash TEXT,
        subscription_plan TEXT DEFAULT 'free',
        subscription_expires_at DATETIME,
        monthly_searches_used INTEGER DEFAULT 0,
        monthly_searches_limit INTEGER DEFAULT 10,
        monthly_reset_date TEXT DEFAULT (strftime('%Y-%m', 'now')),
        tier TEXT DEFAULT 'basic',
        daily_quota INTEGER DEFAULT 50,
        daily_used INTEGER DEFAULT 0,
        quota_reset_date TEXT DEFAULT (date('now')),
        upgraded_at DATETIME,
        company_name TEXT,
        company_tagline TEXT,
        company_email TEXT,
        company_phone TEXT,
        company_website TEXT,
        company_address TEXT,
        company_logo TEXT,
        preferences TEXT DEFAULT '{}',
        plan TEXT DEFAULT 'free',
        is_founder INTEGER DEFAULT 0,
        is_admin INTEGER DEFAULT 0,
        ramadan_override INTEGER DEFAULT 0,
        api_key TEXT,
        trial_ends_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS harvest_jobs (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        params TEXT,
        leads_json TEXT,
        leads_count INTEGER NOT NULL DEFAULT 0,
        engines_used TEXT,
        errors TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        -- L1.5: raw credential never stored; token_hash holds its SHA-256.
        token TEXT,
        token_hash TEXT UNIQUE,
        user_id INTEGER NOT NULL,
        expires_at DATETIME NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        -- L1.5: raw credential never stored; token_hash holds its SHA-256.
        token TEXT,
        token_hash TEXT UNIQUE,
        expires_at DATETIME NOT NULL,
        used INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS service_catalog (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        base_price REAL DEFAULT 0,
        currency TEXT DEFAULT 'SAR',
        category TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS email_sequences (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        status TEXT DEFAULT 'draft',
        steps_json TEXT NOT NULL,
        settings_json TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sequence_enrollments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sequence_id INTEGER NOT NULL,
        lead_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        current_step INTEGER DEFAULT 0,
        status TEXT DEFAULT 'active',
        enrolled_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        next_send_at DATETIME,
        completed_at DATETIME,
        UNIQUE(sequence_id, lead_id)
      );

      CREATE TABLE IF NOT EXISTS outreach_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        message_type TEXT NOT NULL,
        subject TEXT,
        body TEXT NOT NULL,
        language TEXT DEFAULT 'en',
        status TEXT DEFAULT 'draft',
        sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS lead_replies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        original_outreach_id INTEGER,
        reply_body TEXT NOT NULL,
        category TEXT NOT NULL,
        confidence REAL DEFAULT 0,
        suggested_response TEXT,
        status TEXT DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // --- Performance indexes (core block) ---
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_harvest_jobs_user ON harvest_jobs(user_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_harvest_jobs_reap ON harvest_jobs(status, started_at);
      CREATE INDEX IF NOT EXISTS idx_leads_user ON leads(user_id);
      CREATE INDEX IF NOT EXISTS idx_leads_user_status ON leads(user_id, status);
      CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_invoices_user ON invoices(user_id, status);
      CREATE INDEX IF NOT EXISTS idx_email_queue_user ON email_queue(user_id, sent_at);
      CREATE INDEX IF NOT EXISTS idx_activity_log_user ON activity_log(user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_email_events_queue ON email_events(email_queue_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);
      CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
      CREATE INDEX IF NOT EXISTS idx_sequences_user ON email_sequences(user_id, status);
      CREATE INDEX IF NOT EXISTS idx_enrollments_sequence ON sequence_enrollments(sequence_id, status);
      CREATE INDEX IF NOT EXISTS idx_enrollments_next_send ON sequence_enrollments(status, next_send_at);
      CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings(user_id);
      CREATE INDEX IF NOT EXISTS idx_bookings_lead ON bookings(lead_id);
      CREATE INDEX IF NOT EXISTS idx_bookings_start ON bookings(start_time);
      CREATE INDEX IF NOT EXISTS idx_outreach_lead ON outreach_messages(lead_id, user_id);
      CREATE INDEX IF NOT EXISTS idx_outreach_sent ON outreach_messages(user_id, sent_at);
      CREATE INDEX IF NOT EXISTS idx_replies_lead ON lead_replies(lead_id, user_id);
      CREATE INDEX IF NOT EXISTS idx_replies_created ON lead_replies(user_id, created_at);
    `);

    // --- Seed data (same idempotent insert server.ts boots with) ---
    db.exec(`
      INSERT OR IGNORE INTO email_templates (user_id, name, subject, body) VALUES (
        NULL,
        'Default Outreach',
        'Partnership Opportunity: {{company}}',
        'Hi {{name}},\n\nI noticed {{company}} is doing some great work in {{industry}}.\n\nBest,\nLEADJIN'
      );
    `);

    // --- Suppression list (suppressionGate.ts) ---
    db.exec(`
      CREATE TABLE IF NOT EXISTS suppression_list (
        email TEXT PRIMARY KEY COLLATE NOCASE,
        reason TEXT,
        source TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_suppression_list_email ON suppression_list(email);
    `);

    // --- Consent / PDPL tables (pdplGate.ts) ---
    db.exec(`
      CREATE TABLE IF NOT EXISTS outreach_basis (
        contact_id TEXT PRIMARY KEY,
        basis TEXT NOT NULL,
        consent_at TEXT,
        discovered_at TEXT,
        evidence_ref TEXT NOT NULL,
        sender_identity TEXT NOT NULL,
        arabic_notice TEXT NOT NULL,
        purpose TEXT NOT NULL,
        permitted_channels TEXT NOT NULL,
        jurisdiction TEXT NOT NULL,
        withdrawn_at TEXT,
        withdrawn_action TEXT,
        reach_used_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outreach_basis_audit (
        contact_id TEXT NOT NULL,
        basis TEXT NOT NULL,
        consent_at TEXT,
        discovered_at TEXT,
        evidence_ref TEXT NOT NULL,
        sender_identity TEXT NOT NULL,
        arabic_notice TEXT NOT NULL,
        purpose TEXT NOT NULL,
        permitted_channels TEXT NOT NULL,
        jurisdiction TEXT NOT NULL,
        withdrawn_at TEXT,
        withdrawn_action TEXT,
        reach_used_at TEXT,
        created_at TEXT NOT NULL,
        event TEXT NOT NULL,
        at TEXT NOT NULL
      );
    `);

    // --- Run history (runHistory.ts) ---
    db.exec(`
      CREATE TABLE IF NOT EXISTS autopilot_runs (
        id TEXT PRIMARY KEY,
        goal_id TEXT,
        user_id TEXT,
        started_at TEXT,
        finished_at TEXT,
        status TEXT,
        produced INTEGER,
        engines_used TEXT,
        errors TEXT,
        cost_usd REAL,
        latency_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS decision_inbox (
        id TEXT PRIMARY KEY,
        goal_id TEXT,
        user_id TEXT,
        decision TEXT,
        choice TEXT,
        created_at TEXT,
        resolved_at TEXT,
        resolved_by TEXT
      );
    `);

    // --- Memory tiers (memoryTiers.ts) ---
    db.exec(`
      CREATE TABLE IF NOT EXISTS product_memory (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL,
        actor TEXT NOT NULL,
        at TEXT NOT NULL,
        before TEXT,
        after TEXT
      );
    `);

    // --- Intelligence Hub columns on leads (intelligenceHub.ts) ---
    for (const columnDef of INTELLIGENCE_COLUMNS) {
      addColumnIfMissing(db, 'leads', columnDef);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_leads_outreach_status ON leads(user_id, outreach_status);
      CREATE INDEX IF NOT EXISTS idx_leads_intelligence ON leads(lead_id, confidence_score, vision_alignment_score);
    `);

    // --- Credit transactions ---
    db.exec(`
      CREATE TABLE IF NOT EXISTS credit_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        amount INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        type TEXT NOT NULL,
        description TEXT,
        reference_id TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_credit_txn_user ON credit_transactions(user_id, created_at);
    `);

    // --- Intent signals ---
    db.exec(`
      CREATE TABLE IF NOT EXISTS intent_signals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_id TEXT,
        company TEXT NOT NULL,
        signal_type TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        source TEXT,
        url TEXT,
        confidence INTEGER DEFAULT 50,
        detected_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        dismissed INTEGER DEFAULT 0,
        user_id INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_signals_lead ON intent_signals(lead_id);
      CREATE INDEX IF NOT EXISTS idx_signals_company ON intent_signals(company);
    `);

    // --- WhatsApp messages ---
    db.exec(`
      CREATE TABLE IF NOT EXISTS whatsapp_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        lead_id TEXT,
        wa_message_id TEXT UNIQUE,
        direction TEXT NOT NULL,
        phone TEXT NOT NULL,
        message_type TEXT,
        content TEXT,
        status TEXT DEFAULT 'sent',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_wa_messages_lead ON whatsapp_messages(lead_id, user_id);
      CREATE INDEX IF NOT EXISTS idx_wa_messages_wa_id ON whatsapp_messages(wa_message_id);
    `);

    // --- WhatsApp sequences ---
    db.exec(`
      CREATE TABLE IF NOT EXISTS wa_sequences (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        status TEXT DEFAULT 'draft',
        steps_json TEXT NOT NULL,
        settings_json TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS wa_enrollments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sequence_id INTEGER NOT NULL,
        lead_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        current_step INTEGER DEFAULT 0,
        status TEXT DEFAULT 'active',
        enrolled_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        next_send_at DATETIME,
        completed_at DATETIME,
        UNIQUE(sequence_id, lead_id)
      );
      CREATE INDEX IF NOT EXISTS idx_wa_sequences_user ON wa_sequences(user_id, status);
      CREATE INDEX IF NOT EXISTS idx_wa_enrollments_seq ON wa_enrollments(sequence_id, status);
      CREATE INDEX IF NOT EXISTS idx_wa_enrollments_next ON wa_enrollments(status, next_send_at);
    `);
  },
};

import type { Migration } from '../migrator';

/**
 * Phase 1 schema. Core tables (settings, persona, activity_log) carry real
 * logic now; the remaining tables reserve the shape for later phases.
 */
export const migration001: Migration = {
  version: 1,
  name: 'initial_schema',
  up: (db) => {
    db.exec(`
      -- Typed key/value settings. value_json holds a JSON-encoded value.
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        value_type TEXT NOT NULL CHECK (value_type IN ('string','number','boolean','json','null')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      -- Single-row persona (id = 1). Lists/arrays are JSON encoded.
      CREATE TABLE IF NOT EXISTS persona (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sender_name TEXT NOT NULL DEFAULT '',
        company_name TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT '',
        target_customer TEXT NOT NULL DEFAULT '',
        industries_json TEXT NOT NULL DEFAULT '[]',
        geographic_focus_json TEXT NOT NULL DEFAULT '[]',
        tone TEXT NOT NULL DEFAULT 'professional',
        message_length TEXT NOT NULL DEFAULT 'short',
        preferred_opener_style TEXT NOT NULL DEFAULT 'mutual-context',
        approach_type TEXT NOT NULL DEFAULT 'value-first',
        prohibited_wording_json TEXT NOT NULL DEFAULT '[]',
        cta_rules TEXT NOT NULL DEFAULT '',
        examples_json TEXT NOT NULL DEFAULT '[]',
        followup_style TEXT NOT NULL DEFAULT 'value-add',
        posting_style TEXT NOT NULL DEFAULT 'insight',
        raw_persona_text TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE IF NOT EXISTS activity_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        entity_type TEXT,
        entity_id TEXT,
        severity TEXT NOT NULL CHECK (severity IN ('info','warning','error')),
        summary TEXT NOT NULL,
        metadata_json TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_activity_log_created_at ON activity_log (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_activity_log_category ON activity_log (category);
      CREATE INDEX IF NOT EXISTS idx_activity_log_severity ON activity_log (severity);

      -- ---------------------------------------------------------------
      -- LinkedIn (Phase 2+). Schema only; no automation logic in Phase 1.
      -- ---------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS linkedin_prospects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        linkedin_url TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        headline TEXT,
        company TEXT,
        location TEXT,
        industry TEXT,
        source TEXT,
        status TEXT NOT NULL DEFAULT 'new'
          CHECK (status IN ('new','queued','messaged','replied','qualified','disqualified','archived')),
        notes TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_linkedin_prospects_status ON linkedin_prospects (status);

      CREATE TABLE IF NOT EXISTS linkedin_conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prospect_id INTEGER NOT NULL REFERENCES linkedin_prospects (id) ON DELETE CASCADE,
        linkedin_thread_id TEXT,
        stage INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open'
          CHECK (status IN ('open','awaiting_reply','awaiting_approval','paused','closed')),
        last_message_at TEXT,
        last_inbound_at TEXT,
        unread_reply INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_linkedin_conversations_prospect ON linkedin_conversations (prospect_id);
      CREATE INDEX IF NOT EXISTS idx_linkedin_conversations_status ON linkedin_conversations (status);

      CREATE TABLE IF NOT EXISTS linkedin_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL REFERENCES linkedin_conversations (id) ON DELETE CASCADE,
        direction TEXT NOT NULL CHECK (direction IN ('outbound','inbound')),
        message_type TEXT NOT NULL DEFAULT 'reply'
          CHECK (message_type IN ('first_message','followup','reply')),
        body TEXT NOT NULL,
        -- Deduplication fingerprint of (conversation, body) to prevent double sends.
        send_fingerprint TEXT,
        send_status TEXT NOT NULL DEFAULT 'draft'
          CHECK (send_status IN ('draft','pending_approval','approved','scheduled','sent','uncertain','failed','received')),
        -- Business date (YYYY-MM-DD, business timezone) of a confirmed send; used by daily counters.
        sent_business_date TEXT,
        sent_at TEXT,
        generated_by_ai INTEGER NOT NULL DEFAULT 0,
        error_summary TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_conversation ON linkedin_messages (conversation_id);
      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_status ON linkedin_messages (send_status);
      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_business_date ON linkedin_messages (sent_business_date);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_linkedin_messages_fingerprint
        ON linkedin_messages (send_fingerprint) WHERE send_fingerprint IS NOT NULL;

      -- Daily counters keyed by business date so restarts never reset them.
      CREATE TABLE IF NOT EXISTS linkedin_daily_counters (
        business_date TEXT PRIMARY KEY,
        ramp_day INTEGER NOT NULL DEFAULT 1,
        daily_limit INTEGER NOT NULL DEFAULT 0,
        messages_eligible INTEGER NOT NULL DEFAULT 0,
        messages_sent INTEGER NOT NULL DEFAULT 0,
        messages_uncertain INTEGER NOT NULL DEFAULT 0,
        last_message_sent_at TEXT,
        next_eligible_send_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      CREATE TABLE IF NOT EXISTS approval_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_type TEXT NOT NULL
          CHECK (request_type IN ('linkedin_reply','linkedin_first_message','linkedin_post','other')),
        entity_type TEXT,
        entity_id TEXT,
        conversation_id INTEGER REFERENCES linkedin_conversations (id) ON DELETE SET NULL,
        proposed_content TEXT NOT NULL,
        context_json TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','approved','rejected','edited','expired','cancelled')),
        channel TEXT NOT NULL DEFAULT 'desktop' CHECK (channel IN ('desktop','whatsapp')),
        decided_at TEXT,
        decided_by TEXT,
        decision_note TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests (status);

      CREATE TABLE IF NOT EXISTS linkedin_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT,
        body TEXT NOT NULL,
        topic TEXT,
        status TEXT NOT NULL DEFAULT 'draft'
          CHECK (status IN ('draft','pending_approval','approved','scheduled','published','failed','archived')),
        scheduled_for TEXT,
        published_at TEXT,
        linkedin_post_url TEXT,
        generated_by_ai INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_linkedin_posts_status ON linkedin_posts (status);

      CREATE TABLE IF NOT EXISTS content_calendar (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        post_id INTEGER REFERENCES linkedin_posts (id) ON DELETE SET NULL,
        slot_date TEXT NOT NULL,
        slot_time TEXT,
        theme TEXT,
        notes TEXT,
        status TEXT NOT NULL DEFAULT 'planned'
          CHECK (status IN ('planned','drafted','scheduled','published','skipped')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_content_calendar_slot_date ON content_calendar (slot_date);

      -- ---------------------------------------------------------------
      -- UAE intelligence (later phase). Schema only.
      -- ---------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS uae_companies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        company_name TEXT NOT NULL,
        emirate TEXT,
        free_zone TEXT,
        activity TEXT,
        website TEXT,
        linkedin_url TEXT,
        source TEXT NOT NULL,
        source_url TEXT,
        source_fingerprint TEXT UNIQUE,
        discovered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        status TEXT NOT NULL DEFAULT 'new'
          CHECK (status IN ('new','reviewed','contacted','ignored')),
        raw_json TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_uae_companies_status ON uae_companies (status);
      CREATE INDEX IF NOT EXISTS idx_uae_companies_discovered ON uae_companies (discovered_at DESC);

      CREATE TABLE IF NOT EXISTS property_leads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_type TEXT NOT NULL DEFAULT 'demand' CHECK (lead_type IN ('demand','supply','unknown')),
        contact_name TEXT,
        contact_handle TEXT,
        platform TEXT NOT NULL,
        source_url TEXT,
        source_fingerprint TEXT UNIQUE,
        requirement_summary TEXT,
        location TEXT,
        budget TEXT,
        property_type TEXT,
        intent_score INTEGER,
        status TEXT NOT NULL DEFAULT 'new'
          CHECK (status IN ('new','reviewed','contacted','converted','ignored')),
        raw_json TEXT,
        discovered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_property_leads_status ON property_leads (status);
      CREATE INDEX IF NOT EXISTS idx_property_leads_discovered ON property_leads (discovered_at DESC);

      -- ---------------------------------------------------------------
      -- WhatsApp approvals (later phase). Schema only.
      -- ---------------------------------------------------------------
      CREATE TABLE IF NOT EXISTS whatsapp_commands (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        direction TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
        external_message_id TEXT UNIQUE,
        sender TEXT,
        command TEXT,
        payload TEXT,
        approval_request_id INTEGER REFERENCES approval_requests (id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'received'
          CHECK (status IN ('received','processed','sent','failed','ignored')),
        error_summary TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        processed_at TEXT
      );
    `);
  }
};

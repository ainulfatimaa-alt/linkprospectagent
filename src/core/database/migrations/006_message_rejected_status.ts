import type { Migration } from '../migrator';

/**
 * Conversation-first outreach: a draft can be withdrawn ("rejected") before
 * it ever enters the send path - by validation or by an operator - and must
 * be kept for audit while never becoming sendable. SQLite cannot alter a
 * CHECK constraint, so linkedin_messages is rebuilt with the new status
 * (all columns from migrations 002/003/005 preserved, ids kept, indexes
 * recreated). Runs with foreign keys off so referencing rows
 * (linkedin_followup_candidates.draft_message_id) are untouched.
 */
export const migration006: Migration = {
  version: 6,
  name: 'message_rejected_status',
  rebuildsTable: true,
  up: (db) => {
    db.exec(`
      CREATE TABLE linkedin_messages_v3 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prospect_id INTEGER REFERENCES linkedin_prospects (id) ON DELETE CASCADE,
        conversation_id INTEGER REFERENCES linkedin_conversations (id) ON DELETE CASCADE,
        direction TEXT NOT NULL CHECK (direction IN ('outbound','inbound')),
        message_type TEXT NOT NULL DEFAULT 'reply'
          CHECK (message_type IN ('first_message','followup','reply')),
        stage INTEGER NOT NULL DEFAULT 0,
        body TEXT NOT NULL,
        opener_style TEXT,
        approach TEXT CHECK (approach IS NULL OR approach IN ('DIRECT','INDIRECT')),
        reasoning_summary TEXT,
        generation_json TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        send_fingerprint TEXT,
        send_status TEXT NOT NULL DEFAULT 'draft'
          CHECK (send_status IN ('draft','rejected','superseded','sending','sent','failed','uncertain','received','pending_approval','approved','scheduled')),
        sent_business_date TEXT,
        submitted_at TEXT,
        sent_at TEXT,
        confirmed_at TEXT,
        generated_by_ai INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_summary TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        followup_style TEXT,
        candidate_id INTEGER,
        imported INTEGER NOT NULL DEFAULT 0,
        history_fingerprint TEXT,
        timing_json TEXT
      );

      INSERT INTO linkedin_messages_v3 (
        id, prospect_id, conversation_id, direction, message_type, stage, body, opener_style, approach, reasoning_summary,
        generation_json, version, send_fingerprint, send_status, sent_business_date, submitted_at, sent_at, confirmed_at,
        generated_by_ai, error_code, error_summary, created_at, updated_at, followup_style, candidate_id, imported,
        history_fingerprint, timing_json
      )
      SELECT
        id, prospect_id, conversation_id, direction, message_type, stage, body, opener_style, approach, reasoning_summary,
        generation_json, version, send_fingerprint, send_status, sent_business_date, submitted_at, sent_at, confirmed_at,
        generated_by_ai, error_code, error_summary, created_at, updated_at, followup_style, candidate_id, imported,
        history_fingerprint, timing_json
      FROM linkedin_messages;

      DROP TABLE linkedin_messages;
      ALTER TABLE linkedin_messages_v3 RENAME TO linkedin_messages;

      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_conversation ON linkedin_messages (conversation_id);
      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_prospect ON linkedin_messages (prospect_id, version DESC);
      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_status ON linkedin_messages (send_status);
      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_business_date ON linkedin_messages (sent_business_date);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_linkedin_messages_fingerprint_sent
        ON linkedin_messages (send_fingerprint)
        WHERE send_fingerprint IS NOT NULL AND send_status IN ('sending','sent','uncertain');
      CREATE UNIQUE INDEX IF NOT EXISTS idx_linkedin_messages_history
        ON linkedin_messages (history_fingerprint) WHERE history_fingerprint IS NOT NULL;
    `);
  }
};

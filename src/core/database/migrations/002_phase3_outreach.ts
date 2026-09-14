import type { Migration } from '../migrator';

/**
 * Phase 3: guarded first-message outreach.
 *
 * - linkedin_prospects gains split names, job title, conversation stage and
 *   a "last action" pointer (additive ALTERs; the URL uniqueness stays).
 * - linkedin_messages is rebuilt: it now hangs off the prospect directly,
 *   carries draft versioning (version / superseded), the model metadata,
 *   the send fingerprint and the full CONFIRMED/FAILED/UNCERTAIN bookkeeping.
 *   The send-fingerprint uniqueness applies only to rows that entered the
 *   send path (sending / sent / uncertain), so regenerating an identical
 *   draft never collides while double-sending is impossible at the DB level.
 * - linkedin_daily_counters records the last send *attempt* so the minimum
 *   delay also covers UNCERTAIN submissions.
 */
export const migration002: Migration = {
  version: 2,
  name: 'phase3_outreach',
  up: (db) => {
    db.exec(`
      ALTER TABLE linkedin_prospects ADD COLUMN first_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE linkedin_prospects ADD COLUMN last_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE linkedin_prospects ADD COLUMN job_title TEXT NOT NULL DEFAULT '';
      ALTER TABLE linkedin_prospects ADD COLUMN conversation_stage INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE linkedin_prospects ADD COLUMN last_action TEXT;
      ALTER TABLE linkedin_prospects ADD COLUMN last_action_at TEXT;
      CREATE INDEX IF NOT EXISTS idx_linkedin_prospects_stage ON linkedin_prospects (conversation_stage);
      CREATE INDEX IF NOT EXISTS idx_linkedin_prospects_created ON linkedin_prospects (created_at DESC);

      ALTER TABLE linkedin_daily_counters ADD COLUMN last_send_attempt_at TEXT;

      CREATE TABLE linkedin_messages_v2 (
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
          CHECK (send_status IN ('draft','superseded','sending','sent','failed','uncertain','received','pending_approval','approved','scheduled')),
        sent_business_date TEXT,
        submitted_at TEXT,
        sent_at TEXT,
        confirmed_at TEXT,
        generated_by_ai INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_summary TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      INSERT INTO linkedin_messages_v2 (
        id, prospect_id, conversation_id, direction, message_type, body, send_fingerprint, send_status,
        sent_business_date, sent_at, generated_by_ai, error_summary, created_at, updated_at
      )
      SELECT
        m.id, c.prospect_id, m.conversation_id, m.direction, m.message_type, m.body, m.send_fingerprint, m.send_status,
        m.sent_business_date, m.sent_at, m.generated_by_ai, m.error_summary, m.created_at, m.updated_at
      FROM linkedin_messages m
      LEFT JOIN linkedin_conversations c ON c.id = m.conversation_id;

      DROP TABLE linkedin_messages;
      ALTER TABLE linkedin_messages_v2 RENAME TO linkedin_messages;

      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_conversation ON linkedin_messages (conversation_id);
      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_prospect ON linkedin_messages (prospect_id, version DESC);
      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_status ON linkedin_messages (send_status);
      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_business_date ON linkedin_messages (sent_business_date);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_linkedin_messages_fingerprint_sent
        ON linkedin_messages (send_fingerprint)
        WHERE send_fingerprint IS NOT NULL AND send_status IN ('sending','sent','uncertain');
    `);
  }
};

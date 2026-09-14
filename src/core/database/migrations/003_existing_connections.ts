import type { Migration } from '../migrator';

/**
 * Phase 3.5: existing connections, conversation classification, follow-ups.
 *
 * - linkedin_connections: one row per discovered 1st-degree connection
 *   (deduped by canonical profile URL), its classified conversation state
 *   and the sync bookkeeping needed to resume after a restart.
 * - linkedin_sync_state: single-row resumable cursor for the sync loop.
 * - linkedin_followup_candidates: follow-up work items with their own
 *   lifecycle; a candidate never sends anything by itself.
 * - linkedin_messages gains follow-up / imported-history columns. History
 *   discovered on LinkedIn is stored as ordinary message rows (imported = 1)
 *   with a dedupe fingerprint, so stage, counters and the UI thread all read
 *   from one place.
 * - linkedin_prospects gains do-not-contact and requires-review gates that
 *   every automatic path must respect.
 */
export const migration003: Migration = {
  version: 3,
  name: 'existing_connections',
  up: (db) => {
    db.exec(`
      ALTER TABLE linkedin_prospects ADD COLUMN do_not_contact INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE linkedin_prospects ADD COLUMN do_not_contact_reason TEXT;
      ALTER TABLE linkedin_prospects ADD COLUMN requires_review INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE linkedin_prospects ADD COLUMN review_reason TEXT;
      ALTER TABLE linkedin_prospects ADD COLUMN connection_id INTEGER;

      ALTER TABLE linkedin_messages ADD COLUMN followup_style TEXT;
      ALTER TABLE linkedin_messages ADD COLUMN candidate_id INTEGER;
      ALTER TABLE linkedin_messages ADD COLUMN imported INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE linkedin_messages ADD COLUMN history_fingerprint TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_linkedin_messages_history
        ON linkedin_messages (history_fingerprint) WHERE history_fingerprint IS NOT NULL;

      CREATE TABLE IF NOT EXISTS linkedin_connections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        linkedin_url TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL DEFAULT '',
        first_name TEXT NOT NULL DEFAULT '',
        last_name TEXT NOT NULL DEFAULT '',
        headline TEXT NOT NULL DEFAULT '',
        company TEXT NOT NULL DEFAULT '',
        connection_status TEXT NOT NULL DEFAULT 'connected',
        prospect_id INTEGER REFERENCES linkedin_prospects (id) ON DELETE SET NULL,
        conversation_discovered INTEGER NOT NULL DEFAULT 0,
        conversation_state TEXT NOT NULL DEFAULT 'UNKNOWN'
          CHECK (conversation_state IN ('NEVER_CONTACTED','OUTBOUND_NO_REPLY','INBOUND_REPLY','OPTED_OUT','ACTIVE_CONVERSATION','UNCLEAR','UNKNOWN')),
        classification_reason TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_message_at TEXT,
        last_inbound_at TEXT,
        last_outbound_at TEXT,
        next_action TEXT NOT NULL DEFAULT 'pending_sync',
        do_not_contact INTEGER NOT NULL DEFAULT 0,
        do_not_contact_reason TEXT,
        last_synced_at TEXT,
        history_synced_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_linkedin_connections_state ON linkedin_connections (conversation_state);
      CREATE INDEX IF NOT EXISTS idx_linkedin_connections_discovered ON linkedin_connections (conversation_discovered, id);

      CREATE TABLE IF NOT EXISTS linkedin_sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','running','paused','completed','error')),
        phase TEXT NOT NULL DEFAULT 'connections' CHECK (phase IN ('connections','conversations')),
        cursor_offset INTEGER NOT NULL DEFAULT 0,
        cursor_last_slug TEXT,
        connections_discovered INTEGER NOT NULL DEFAULT 0,
        conversations_inspected INTEGER NOT NULL DEFAULT 0,
        batches_run INTEGER NOT NULL DEFAULT 0,
        last_batch_at TEXT,
        last_error TEXT,
        paused_reason TEXT,
        started_at TEXT,
        completed_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      INSERT OR IGNORE INTO linkedin_sync_state (id) VALUES (1);

      CREATE TABLE IF NOT EXISTS linkedin_followup_candidates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prospect_id INTEGER NOT NULL REFERENCES linkedin_prospects (id) ON DELETE CASCADE,
        connection_id INTEGER REFERENCES linkedin_connections (id) ON DELETE SET NULL,
        conversation_id INTEGER REFERENCES linkedin_conversations (id) ON DELETE SET NULL,
        stage INTEGER NOT NULL DEFAULT 1,
        prior_message_summary TEXT NOT NULL DEFAULT '',
        last_outbound_text TEXT,
        last_outbound_at TEXT,
        last_inbound_text TEXT,
        last_inbound_at TEXT,
        followup_type TEXT NOT NULL DEFAULT 'no_reply' CHECK (followup_type IN ('no_reply','manual')),
        status TEXT NOT NULL DEFAULT 'CANDIDATE'
          CHECK (status IN ('CANDIDATE','NOT_YET_ELIGIBLE','DRAFTED','REQUIRES_REVIEW','OPTED_OUT','SKIPPED','SENT','FAILED','UNCERTAIN')),
        eligible_at TEXT,
        draft_message_id INTEGER REFERENCES linkedin_messages (id) ON DELETE SET NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        status_reason TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE INDEX IF NOT EXISTS idx_followup_candidates_prospect ON linkedin_followup_candidates (prospect_id, stage);
      CREATE INDEX IF NOT EXISTS idx_followup_candidates_status ON linkedin_followup_candidates (status);
      -- At most one live (not finished) candidate per prospect and stage.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_followup_candidates_live
        ON linkedin_followup_candidates (prospect_id, stage)
        WHERE status IN ('CANDIDATE','NOT_YET_ELIGIBLE','DRAFTED','REQUIRES_REVIEW');
    `);
  }
};

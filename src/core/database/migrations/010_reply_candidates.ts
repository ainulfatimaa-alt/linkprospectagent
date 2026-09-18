import type { Migration } from '../migrator';

/**
 * Durable linkage for automatic replies: inbound message -> reply draft ->
 * outbound result. One row per inbound message, and the UNIQUE constraint on
 * (prospect_id, inbound_fingerprint) is what makes "the same inbound is never
 * replied to twice" a database guarantee rather than an in-memory hope - it
 * holds across restarts, re-reads and re-classifications of the same thread.
 *
 * The fingerprint is the canonical text of the inbound message plus the
 * prospect (see reply-thread-check.ts): LinkedIn exposes no stable inbound id
 * through the DOM, so the message itself is its identity.
 *
 * Statuses mirror the follow-up candidate lifecycle so the operator sees one
 * vocabulary: CANDIDATE (detected, not drafted) -> DRAFTED -> SENT, with
 * SKIPPED (the conversation moved on, including "the operator already replied
 * by hand"), REQUIRES_REVIEW (never safe to answer automatically),
 * OPTED_OUT (a do-not-contact request), FAILED and UNCERTAIN as terminal
 * states. Nothing here sends anything; it only records what was decided.
 */
export const migration010: Migration = {
  version: 10,
  name: 'reply_candidates',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS linkedin_reply_candidates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prospect_id INTEGER NOT NULL REFERENCES linkedin_prospects(id) ON DELETE CASCADE,
        conversation_id INTEGER REFERENCES linkedin_conversations(id) ON DELETE SET NULL,
        connection_id INTEGER REFERENCES linkedin_connections(id) ON DELETE SET NULL,
        /** Canonical identity of the inbound message this row answers. */
        inbound_fingerprint TEXT NOT NULL,
        inbound_text TEXT NOT NULL,
        inbound_at TEXT,
        status TEXT NOT NULL DEFAULT 'CANDIDATE'
          CHECK (status IN ('CANDIDATE','DRAFTED','SENT','SKIPPED','REQUIRES_REVIEW','OPTED_OUT','FAILED','UNCERTAIN')),
        intent TEXT,
        decision_mode TEXT CHECK (decision_mode IN ('AUTO_REPLY','REQUIRE_APPROVAL')),
        draft_message_id INTEGER REFERENCES linkedin_messages(id) ON DELETE SET NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        draft_attempts INTEGER NOT NULL DEFAULT 0,
        status_reason TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE (prospect_id, inbound_fingerprint)
      );

      CREATE INDEX IF NOT EXISTS idx_reply_candidates_status ON linkedin_reply_candidates(status);
      CREATE INDEX IF NOT EXISTS idx_reply_candidates_prospect ON linkedin_reply_candidates(prospect_id);
    `);
  }
};

import type { Migration } from '../migrator';

/**
 * Reply approvals (desktop + WhatsApp) on the existing `approval_requests`
 * table, plus the compose-evidence flag for NEVER_CONTACTED connections.
 * Additive only: columns are added, nothing is rebuilt, rewritten or deleted.
 *
 * approval_requests keeps its original decision `status`
 * (pending / approved / rejected / edited / expired / cancelled); what
 * happened to an approved reply on LinkedIn lives in the new
 * `delivery_status` (sending / sent / failed / uncertain), so the existing
 * CHECK constraint stays valid. One approval row = one reply candidate at
 * one draft version; its human code `LP-<1000 + id>` is derived from the
 * AUTOINCREMENT id, so codes are never reused.
 *
 * linkedin_connections.empty_evidence_verified: 1 only when a
 * NEVER_CONTACTED classification came from a POSITIVELY verified empty
 * thread (compose evidence, Batch 1b). Every existing row starts at 0 - the
 * historical NEVER_CONTACTED rows were classified by the old settle rule and
 * become re-verification candidates instead of being trusted.
 */
export const migration011: Migration = {
  version: 11,
  name: 'reply_approvals',
  up: (db) => {
    db.exec(`
      ALTER TABLE approval_requests ADD COLUMN approval_code TEXT;
      ALTER TABLE approval_requests ADD COLUMN prospect_id INTEGER REFERENCES linkedin_prospects(id) ON DELETE SET NULL;
      ALTER TABLE approval_requests ADD COLUMN reply_candidate_id INTEGER REFERENCES linkedin_reply_candidates(id) ON DELETE SET NULL;
      ALTER TABLE approval_requests ADD COLUMN draft_message_id INTEGER REFERENCES linkedin_messages(id) ON DELETE SET NULL;
      ALTER TABLE approval_requests ADD COLUMN inbound_fingerprint TEXT;
      ALTER TABLE approval_requests ADD COLUMN final_content TEXT;
      ALTER TABLE approval_requests ADD COLUMN sent_message_id INTEGER REFERENCES linkedin_messages(id) ON DELETE SET NULL;
      ALTER TABLE approval_requests ADD COLUMN expires_at TEXT;
      ALTER TABLE approval_requests ADD COLUMN delivery_status TEXT CHECK (delivery_status IN ('sending','sent','failed','uncertain'));
      ALTER TABLE approval_requests ADD COLUMN delivery_code TEXT;
      ALTER TABLE approval_requests ADD COLUMN delivery_message TEXT;
      ALTER TABLE approval_requests ADD COLUMN delivered_at TEXT;
      ALTER TABLE approval_requests ADD COLUMN last_attempt_at TEXT;
      ALTER TABLE approval_requests ADD COLUMN whatsapp_notified_at TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_requests_code ON approval_requests (approval_code);
      CREATE INDEX IF NOT EXISTS idx_approval_requests_candidate ON approval_requests (reply_candidate_id, status);

      ALTER TABLE whatsapp_commands ADD COLUMN approval_code TEXT;
      ALTER TABLE whatsapp_commands ADD COLUMN outcome TEXT;
      CREATE INDEX IF NOT EXISTS idx_whatsapp_commands_created ON whatsapp_commands (created_at DESC);

      ALTER TABLE linkedin_connections ADD COLUMN empty_evidence_verified INTEGER NOT NULL DEFAULT 0;
    `);
  }
};

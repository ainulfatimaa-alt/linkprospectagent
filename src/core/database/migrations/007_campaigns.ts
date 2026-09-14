import type { Migration } from '../migrator';

/**
 * Campaigns: the client-facing unit of outreach. Additive only - existing
 * prospects, messages and connections are untouched; membership lives in a
 * separate join table so a prospect's own record is never rewritten by
 * campaign state.
 */
export const migration007: Migration = {
  version: 7,
  name: 'campaigns',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS linkedin_campaigns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'DRAFT'
          CHECK (status IN ('DRAFT','RUNNING','PAUSED','COMPLETED','STOPPED','SAFETY_STOPPED')),
        audience_type TEXT NOT NULL DEFAULT 'EXISTING_CONNECTIONS' CHECK (audience_type IN ('EXISTING_CONNECTIONS')),
        business_timezone TEXT NOT NULL,
        active_hours_start TEXT NOT NULL,
        active_hours_end TEXT NOT NULL,
        ramp_enabled INTEGER NOT NULL DEFAULT 1,
        ramp_start_limit INTEGER NOT NULL DEFAULT 50,
        ramp_daily_increment INTEGER NOT NULL DEFAULT 10,
        ramp_maximum INTEGER NOT NULL DEFAULT 100,
        ramp_start_date TEXT,
        auto_send_first_message INTEGER NOT NULL DEFAULT 0,
        require_approval_after_first_message INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        started_at TEXT,
        paused_at TEXT,
        completed_at TEXT,
        safety_stop_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_linkedin_campaigns_status ON linkedin_campaigns (status);

      CREATE TABLE IF NOT EXISTS linkedin_campaign_prospects (
        campaign_id INTEGER NOT NULL REFERENCES linkedin_campaigns (id) ON DELETE CASCADE,
        prospect_id INTEGER NOT NULL REFERENCES linkedin_prospects (id) ON DELETE CASCADE,
        state TEXT NOT NULL DEFAULT 'ELIGIBLE'
          CHECK (state IN ('ELIGIBLE','QUEUED','ACTIVE','WAITING_FOR_REPLY','WAITING_FOR_APPROVAL','OPTED_OUT','NEEDS_REVIEW','COMPLETED','SKIPPED')),
        state_reason TEXT,
        added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY (campaign_id, prospect_id)
      );
      CREATE INDEX IF NOT EXISTS idx_linkedin_campaign_prospects_state ON linkedin_campaign_prospects (campaign_id, state);
      CREATE INDEX IF NOT EXISTS idx_linkedin_campaign_prospects_prospect ON linkedin_campaign_prospects (prospect_id);

      -- Which campaign a send was made for (nullable: manual sends outside any campaign).
      ALTER TABLE linkedin_messages ADD COLUMN campaign_id INTEGER;
      CREATE INDEX IF NOT EXISTS idx_linkedin_messages_campaign ON linkedin_messages (campaign_id, send_status);
    `);
  }
};

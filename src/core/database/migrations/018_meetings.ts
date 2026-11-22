import type { Migration } from '../migrator';

/**
 * Meeting automation (Google Calendar).
 *
 *  - meetings: one row per meeting with a prospect. A partial UNIQUE index
 *    allows at most ONE active meeting per prospect, so a repeated or
 *    concurrent proposal can never create a second meeting.
 *  - meeting_proposals: every set of times offered (initial proposal,
 *    clarification, alternatives, reschedule), bound to the reply draft that
 *    carries it.
 *  - meeting_booking_attempts: every Google Calendar write. The event id is
 *    chosen by the app and written here BEFORE the request is sent, so after a
 *    crash the outcome is verified by id instead of booking twice. A partial
 *    UNIQUE index allows one in-flight write per meeting.
 *  - google_calendar_connection: the connected account and granted scopes
 *    (never a token; the refresh token is DPAPI-encrypted in `secrets`).
 *  - meeting_install: a random per-database salt that makes event ids unique
 *    across installations.
 *
 * Purely additive: new tables only, no existing table or row is changed.
 */
export const migration018: Migration = {
  version: 18,
  name: 'meetings',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meetings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prospect_id INTEGER NOT NULL REFERENCES linkedin_prospects(id) ON DELETE CASCADE,
        conversation_id INTEGER REFERENCES linkedin_conversations(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK (status IN ('INTEREST_DETECTED','PROPOSAL_DRAFTED','PROPOSED','SLOT_SELECTED','BOOKING','BOOKED','RESCHEDULE_PROPOSED','CANCEL_REQUESTED','BOOKING_FAILED','CANCELLED','DECLINED','COMPLETED')),
        source TEXT NOT NULL DEFAULT 'auto' CHECK (source IN ('auto','operator')),
        interest_reason TEXT,
        selected_start TEXT,
        selected_end TEXT,
        timezone TEXT NOT NULL,
        duration_minutes INTEGER NOT NULL,
        prospect_timezone TEXT,
        attendee_email TEXT,
        attendee_email_source TEXT CHECK (attendee_email_source IS NULL OR attendee_email_source IN ('operator','prospect_message')),
        calendar_id TEXT,
        calendar_event_id TEXT,
        calendar_event_link TEXT,
        invitation_status TEXT NOT NULL DEFAULT 'NONE' CHECK (invitation_status IN ('NONE','NOT_SENT_NO_EMAIL','SENT','FAILED')),
        meeting_link TEXT,
        confirmation_status TEXT NOT NULL DEFAULT 'NONE' CHECK (confirmation_status IN ('NONE','DRAFTED','SENT','SENT_EDITED','WITHDRAWN','MANUAL')),
        confirmation_message_id INTEGER REFERENCES linkedin_messages(id) ON DELETE SET NULL,
        manual_message TEXT,
        pending_reply_candidate_id INTEGER REFERENCES linkedin_reply_candidates(id) ON DELETE SET NULL,
        clarification_count INTEGER NOT NULL DEFAULT 0,
        reschedule_count INTEGER NOT NULL DEFAULT 0,
        auto_blocked INTEGER NOT NULL DEFAULT 0 CHECK (auto_blocked IN (0,1)),
        next_action TEXT,
        failure_reason TEXT,
        cancel_reason TEXT,
        last_activity_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        booked_at TEXT,
        cancelled_at TEXT,
        completed_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_meetings_one_active_per_prospect ON meetings (prospect_id)
        WHERE status NOT IN ('CANCELLED','DECLINED','COMPLETED');
      CREATE UNIQUE INDEX IF NOT EXISTS idx_meetings_event ON meetings (calendar_id, calendar_event_id) WHERE calendar_event_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_meetings_status ON meetings (status);
      CREATE INDEX IF NOT EXISTS idx_meetings_selected_start ON meetings (selected_start);

      CREATE TABLE IF NOT EXISTS meeting_proposals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('proposal','clarification','alternative','single_confirm','confirmation','cancel_ack','invite_ack','unavailable')),
        slots_json TEXT NOT NULL DEFAULT '[]',
        message_id INTEGER REFERENCES linkedin_messages(id) ON DELETE SET NULL,
        reply_candidate_id INTEGER REFERENCES linkedin_reply_candidates(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK (status IN ('drafted','sent','superseded','answered')),
        expires_at TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_meeting_proposals_meeting ON meeting_proposals (meeting_id, id);
      CREATE INDEX IF NOT EXISTS idx_meeting_proposals_message ON meeting_proposals (message_id);

      CREATE TABLE IF NOT EXISTS meeting_booking_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL,
        operation TEXT NOT NULL CHECK (operation IN ('create','update','cancel','attendee')),
        event_id TEXT NOT NULL,
        calendar_id TEXT NOT NULL,
        start_at TEXT,
        end_at TEXT,
        status TEXT NOT NULL CHECK (status IN ('in_progress','succeeded','failed','conflict','unknown')),
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE (meeting_id, attempt)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_one_in_flight ON meeting_booking_attempts (meeting_id) WHERE status IN ('in_progress','unknown');

      CREATE TABLE IF NOT EXISTS google_calendar_connection (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_email TEXT,
        granted_scopes TEXT,
        connected_at TEXT,
        needs_reconnect INTEGER NOT NULL DEFAULT 0 CHECK (needs_reconnect IN (0,1)),
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meeting_install (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        salt TEXT NOT NULL
      );
      INSERT OR IGNORE INTO meeting_install (id, salt) VALUES (1, lower(hex(randomblob(6))));
    `);
  }
};

import type { Migration } from '../migrator';

/**
 * Meeting reminders, persisted so they survive a restart and can never be
 * produced twice.
 *
 *  - One row per (meeting, offset, meeting start). UNIQUE on that triple: a
 *    repeated scheduling pass (restart, duplicate event, retry) is a no-op.
 *  - Bound to the meeting START it was scheduled for. When a meeting is moved,
 *    rows for the old start are SKIPPED (reason "rescheduled") and new rows are
 *    created for the new start, so a reminder never quotes the old time.
 *  - Status: PENDING (waiting for due_at) -> DUE (text prepared, shown to the
 *    operator) -> SENT (operator confirmed delivery) | SKIPPED (meeting
 *    cancelled / moved / completed / already started, or operator skipped).
 *
 * Purely additive: one new table, nothing existing is changed.
 */
export const migration019: Migration = {
  version: 19,
  name: 'meeting_reminders',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meeting_reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        offset_minutes INTEGER NOT NULL CHECK (offset_minutes > 0),
        meeting_start TEXT NOT NULL,
        due_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DUE','SENT','SKIPPED')),
        message_text TEXT,
        reason TEXT,
        due_noticed_at TEXT,
        sent_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (meeting_id, offset_minutes, meeting_start)
      );
      CREATE INDEX IF NOT EXISTS idx_meeting_reminders_due ON meeting_reminders(status, due_at);
    `);
  }
};

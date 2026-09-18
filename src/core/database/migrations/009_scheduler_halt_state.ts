import type { Migration } from '../migrator';

/**
 * Closes a proven safety gap found after an unexpected shutdown on
 * 2026-09-18: the scheduler's halt lived only in
 * `OutreachSchedulerService.haltedReason`, so the brake it applies after an
 * UNCERTAIN send or two consecutive failed sends was silently erased by any
 * restart or crash. With automatic follow-ups enabled and a queue of drafted
 * follow-ups, restarting the app could therefore resume auto-sending over
 * exactly the situation an operator had been asked to review.
 *
 * `scheduler_halt_state` is a deliberate single-row structure rather than
 * another settings key: it carries the reason and the moment of the halt as
 * first-class audit data, and is read once when the scheduler is constructed.
 * It is independent of the campaign lifecycle (PAUSED / RUNNING) and of
 * `schedulerEnabled`; clearing it is an explicit operator action and never
 * resumes a campaign or enables anything by itself.
 *
 * Existing installations start NOT halted: a halt that was only ever in
 * memory cannot be recovered from the past, and inventing one would block
 * sending for reasons nobody could inspect. The live halt of 2026-09-17
 * (2 consecutive failed sends) is documented in the activity log and is
 * covered instead by the campaign being PAUSED.
 */
export const migration009: Migration = {
  version: 9,
  name: 'scheduler_halt_state',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS scheduler_halt_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        halted INTEGER NOT NULL DEFAULT 0 CHECK (halted IN (0, 1)),
        halt_reason TEXT,
        halted_at TEXT,
        cleared_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );

      INSERT OR IGNORE INTO scheduler_halt_state (id, halted, halt_reason, halted_at, cleared_at)
        VALUES (1, 0, NULL, NULL, NULL);
    `);
  }
};

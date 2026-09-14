import type { Migration } from '../migrator';

/**
 * Thread timestamps read from LinkedIn are wall-clock text in the browser's
 * timezone. Keep the raw text, the display timezone and how `sent_at` was
 * derived next to the row so timing questions can be traced back.
 */
export const migration005: Migration = {
  version: 5,
  name: 'message_timing',
  up: (db) => {
    db.exec(`ALTER TABLE linkedin_messages ADD COLUMN timing_json TEXT;`);
  }
};

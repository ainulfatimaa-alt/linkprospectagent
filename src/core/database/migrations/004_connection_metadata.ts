import type { Migration } from '../migrator';

/** Phase 3.5 live-test follow-up: keep LinkedIn's "Connected on" date as metadata (nullable; parsing may fail). */
export const migration004: Migration = {
  version: 4,
  name: 'connection_metadata',
  up: (db) => {
    db.exec(`ALTER TABLE linkedin_connections ADD COLUMN connected_on TEXT;`);
  }
};

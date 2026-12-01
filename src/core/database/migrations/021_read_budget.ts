import type { Migration } from '../migrator';

/**
 * Read budget for just-in-time campaign top-up. Purely additive:
 *  - linkedin_connections.prior_contact_source: set (by the operator's import of
 *    an earlier database) for connections already known to have been contacted.
 *    Such rows are never opened for a conversation check: they are excluded from
 *    pending history, so they are never classified NEVER_CONTACTED either.
 *  - linkedin_read_budget: conversation checks made by the campaign top-up per
 *    business day, so the daily cap survives restarts.
 */
export const migration021: Migration = {
  version: 21,
  name: 'read_budget',
  up: (db) => {
    const cols = (db.prepare(`PRAGMA table_info(linkedin_connections)`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('prior_contact_source')) db.exec(`ALTER TABLE linkedin_connections ADD COLUMN prior_contact_source TEXT`);
    db.exec(`CREATE TABLE IF NOT EXISTS linkedin_read_budget (day TEXT PRIMARY KEY, reads INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`);
  }
};

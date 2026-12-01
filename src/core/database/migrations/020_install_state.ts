import type { Migration } from '../migrator';

/**
 * app_install_state: which app version last opened this database (audit only;
 * the startup safety hold runs on every start). Purely additive: one new table.
 */
export const migration020: Migration = {
  version: 20,
  name: 'install_state',
  up: (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS app_install_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  }
};

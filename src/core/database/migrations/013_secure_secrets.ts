import type { Migration } from '../migrator';

/**
 * Encrypted credentials (Groq key, Reddit app credentials, Meta access
 * token). Only ciphertext produced by the operating system's protected
 * storage (Electron safeStorage: DPAPI on Windows) is written here - never a
 * plaintext value. A database copy without the Windows user profile cannot
 * decrypt it.
 */
export const migration013: Migration = {
  version: 13,
  name: 'secure_secrets',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS secrets (
        name TEXT PRIMARY KEY,
        ciphertext TEXT NOT NULL,
        hint TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
    `);
  }
};

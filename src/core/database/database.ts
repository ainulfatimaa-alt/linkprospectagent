import Database from 'better-sqlite3';
import type BetterSqlite3 from 'better-sqlite3';
import { DatabaseError } from '../errors';
import { ensureDirectoryFor } from './paths';
import { runMigrations, type MigrationResult } from './migrator';
import { migrations } from './migrations';

export type AppDatabase = BetterSqlite3.Database;

export interface OpenDatabaseResult {
  db: AppDatabase;
  path: string;
  migrations: MigrationResult;
}

/**
 * Open (or create) the SQLite database, apply pragmas and run migrations.
 * All failures are wrapped in DatabaseError with a user-readable message.
 */
export function openDatabase(path: string): OpenDatabaseResult {
  let db: AppDatabase;
  try {
    ensureDirectoryFor(path);
    db = new Database(path);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
  } catch (err) {
    throw new DatabaseError(`Could not open the database at ${path}. Check that the folder is writable.`, err);
  }

  try {
    const result = runMigrations(db, migrations);
    return { db, path, migrations: result };
  } catch (err) {
    db.close();
    throw new DatabaseError('Database migrations failed. The database file may be corrupted or from a newer version.', err);
  }
}

export function closeDatabase(db: AppDatabase): void {
  try {
    db.close();
  } catch {
    // Ignore close failures during shutdown.
  }
}

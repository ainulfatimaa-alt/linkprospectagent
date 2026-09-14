import type BetterSqlite3 from 'better-sqlite3';

export interface Migration {
  /** Monotonic version number; must be unique. */
  version: number;
  name: string;
  up: (db: BetterSqlite3.Database) => void;
}

export interface MigrationResult {
  applied: Migration[];
  currentVersion: number;
}

/**
 * Minimal forward-only migration runner. Each migration runs inside a
 * transaction and is recorded in `schema_migrations`.
 */
export function runMigrations(db: BetterSqlite3.Database, migrations: Migration[]): MigrationResult {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);

  const appliedVersions = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map((r) => r.version)
  );

  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  const seen = new Set<number>();
  for (const m of sorted) {
    if (seen.has(m.version)) throw new Error(`Duplicate migration version ${m.version}`);
    seen.add(m.version);
  }

  const applied: Migration[] = [];
  const insert = db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)');

  for (const migration of sorted) {
    if (appliedVersions.has(migration.version)) continue;
    const tx = db.transaction(() => {
      migration.up(db);
      insert.run(migration.version, migration.name);
    });
    tx();
    applied.push(migration);
  }

  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null };
  return { applied, currentVersion: row.v ?? 0 };
}

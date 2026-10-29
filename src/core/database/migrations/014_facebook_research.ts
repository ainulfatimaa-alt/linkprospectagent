import type { Migration } from '../migrator';

/**
 * Supervised Facebook group research tasks. The daily scheduler only QUEUES
 * a task; the operator starts it and watches it run in the visible Facebook
 * window. Each run records its own discovery job (posts, leads, search
 * history) and the per-group outcome, so a restricted or incomplete run can
 * never read as a success.
 *
 *  - one scheduled task per business date (partial UNIQUE index),
 *  - at most one running task (partial UNIQUE index), across restarts.
 */
export const migration014: Migration = {
  version: 14,
  name: 'facebook_research',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS facebook_research_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trigger TEXT NOT NULL CHECK (trigger IN ('scheduled','manual')),
        business_date TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','completed','partial','failed','cancelled','interrupted','superseded')),
        source_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        job_id INTEGER REFERENCES discovery_jobs(id) ON DELETE SET NULL,
        results_json TEXT,
        property_leads INTEGER NOT NULL DEFAULT 0,
        business_leads INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_facebook_tasks_scheduled_day ON facebook_research_tasks (business_date) WHERE trigger = 'scheduled';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_facebook_tasks_single_running ON facebook_research_tasks (status) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS idx_facebook_tasks_status ON facebook_research_tasks (status, created_at);
    `);
  }
};

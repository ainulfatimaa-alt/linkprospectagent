import type { Migration } from '../migrator';

/**
 * Supervised research tasks for every browser-session platform (Facebook,
 * Instagram, Reddit) in one table, with two explicit end states the operator
 * must be able to tell apart: 'disconnected' (the account was signed out or
 * the window closed) and 'restricted' (security check, restriction, rate
 * limit).
 *
 * Additive: existing Facebook tasks are COPIED (same ids, so FB-<id> codes
 * keep their meaning); the old facebook_research_tasks table is left in place
 * untouched and is no longer written.
 *
 *  - one scheduled task per platform and business date (partial UNIQUE index),
 *  - at most one running task per platform (partial UNIQUE index); the
 *    discovery_jobs single-running index keeps runs from overlapping at all.
 */
export const migration015: Migration = {
  version: 15,
  name: 'social_research_tasks',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS social_research_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL CHECK (platform IN ('facebook','instagram','reddit')),
        trigger TEXT NOT NULL CHECK (trigger IN ('scheduled','manual')),
        business_date TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','completed','partial','failed','disconnected','restricted','cancelled','interrupted','superseded')),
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
      INSERT OR IGNORE INTO social_research_tasks (id, platform, trigger, business_date, status, source_ids_json, created_at, started_at, finished_at, job_id, results_json, property_leads, business_leads, error)
        SELECT id, 'facebook', trigger, business_date, status, source_ids_json, created_at, started_at, finished_at, job_id, results_json, property_leads, business_leads, error FROM facebook_research_tasks;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_social_tasks_scheduled_day ON social_research_tasks (platform, business_date) WHERE trigger = 'scheduled';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_social_tasks_single_running ON social_research_tasks (platform) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS idx_social_tasks_status ON social_research_tasks (platform, status, created_at);
    `);
  }
};

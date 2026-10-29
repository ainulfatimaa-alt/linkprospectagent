import type { Migration } from '../migrator';

/**
 * One-prompt AI lead research.
 *
 *  - research_runs: one research request (the operator's prompt, the editable
 *    plan, the per-platform outcome). A daily saved research creates one run
 *    per business date (partial UNIQUE index) that waits for the operator.
 *  - research_run_sources: the sources a run found or suggested, with what the
 *    platform said about access, the relevance score, and whether the operator
 *    kept it selected. The run reads them through ordinary discovery_sources
 *    rows (discovery_source_id), so leads, de-duplication and Excel work as
 *    before.
 *  - research_saved_searches: prompts saved as daily research.
 *
 * Purely additive: new tables only, no existing table or row is changed.
 */
export const migration016: Migration = {
  version: 16,
  name: 'ai_research',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS research_saved_searches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        daily INTEGER NOT NULL DEFAULT 1 CHECK (daily IN (0,1)),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_queued_date TEXT
      );

      CREATE TABLE IF NOT EXISTS research_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prompt TEXT NOT NULL,
        plan_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft','awaiting_review','running','completed','partial','restricted','failed','cancelled','interrupted')),
        trigger TEXT NOT NULL CHECK (trigger IN ('manual','daily')),
        saved_search_id INTEGER REFERENCES research_saved_searches(id) ON DELETE SET NULL,
        business_date TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        platform_results_json TEXT NOT NULL DEFAULT '[]',
        property_leads INTEGER NOT NULL DEFAULT 0,
        business_leads INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_research_runs_daily ON research_runs (saved_search_id, business_date) WHERE trigger = 'daily';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_research_runs_single_running ON research_runs (status) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS idx_research_runs_created ON research_runs (created_at);

      CREATE TABLE IF NOT EXISTS research_run_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,
        platform TEXT NOT NULL CHECK (platform IN ('facebook','instagram','reddit')),
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        query TEXT NOT NULL DEFAULT '',
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        description TEXT,
        access TEXT NOT NULL CHECK (access IN ('PUBLIC','MEMBER','PRIVATE','NOT_ACCESSIBLE','UNKNOWN')),
        audience TEXT,
        relevance INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL CHECK (origin IN ('discovered','suggested')),
        selected INTEGER NOT NULL DEFAULT 0 CHECK (selected IN (0,1)),
        discovery_source_id INTEGER REFERENCES discovery_sources(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        UNIQUE (run_id, kind, target, query)
      );
      CREATE INDEX IF NOT EXISTS idx_research_run_sources_run ON research_run_sources (run_id, platform);
    `);
  }
};

import type { Migration } from '../migrator';

/**
 * Social lead discovery (Reddit / Facebook / Instagram / manual import) and
 * the daily discovery job history. Additive: three new tables, new nullable
 * columns on the existing (empty-until-now) property_leads and uae_companies
 * tables; nothing is rewritten.
 *
 *  - discovery_sources: what to search (a subreddit, a keyword search, a
 *    Facebook group read in the operator's browser, an Instagram hashtag /
 *    business account, manual import),
 *    with its last health check.
 *  - discovery_jobs: one row per run. The partial UNIQUE index on
 *    status = 'running' makes overlapping jobs impossible at the database
 *    level, across processes and restarts.
 *  - social_posts: every retrieved/imported post exactly once
 *    (UNIQUE platform + external id), with its classification. Leads point
 *    back to the post they came from (evidence + source URL).
 */
export const migration012: Migration = {
  version: 12,
  name: 'social_discovery',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS discovery_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL CHECK (platform IN ('reddit','facebook','instagram','manual')),
        kind TEXT NOT NULL CHECK (kind IN ('reddit_subreddit','reddit_search','facebook_group','instagram_hashtag','instagram_account','manual_import')),
        name TEXT NOT NULL,
        target TEXT NOT NULL,
        query TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        health TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (health IN ('UNKNOWN','OK','NOT_CONFIGURED','ERROR','RATE_LIMITED','LOGIN_REQUIRED','BLOCKED','NOT_ACCESSIBLE')),
        health_detail TEXT,
        last_checked_at TEXT,
        last_success_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_sources_identity ON discovery_sources (platform, kind, lower(target), ifnull(lower(query), ''));

      CREATE TABLE IF NOT EXISTS discovery_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trigger TEXT NOT NULL CHECK (trigger IN ('scheduled','manual','import')),
        business_date TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running','completed','partial','failed','cancelled','interrupted')),
        params_json TEXT NOT NULL DEFAULT '{}',
        started_at TEXT NOT NULL,
        finished_at TEXT,
        retrieved INTEGER NOT NULL DEFAULT 0,
        new_posts INTEGER NOT NULL DEFAULT 0,
        duplicates INTEGER NOT NULL DEFAULT 0,
        classified INTEGER NOT NULL DEFAULT 0,
        qualified INTEGER NOT NULL DEFAULT 0,
        property_leads INTEGER NOT NULL DEFAULT 0,
        business_leads INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        source_results_json TEXT,
        errors_json TEXT,
        report_path TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_jobs_single_running ON discovery_jobs (status) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS idx_discovery_jobs_date ON discovery_jobs (business_date, trigger);

      CREATE TABLE IF NOT EXISTS social_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL CHECK (platform IN ('reddit','facebook','instagram','manual')),
        source_id INTEGER REFERENCES discovery_sources(id) ON DELETE SET NULL,
        job_id INTEGER REFERENCES discovery_jobs(id) ON DELETE SET NULL,
        external_id TEXT NOT NULL,
        canonical_url TEXT,
        author TEXT,
        title TEXT,
        body TEXT NOT NULL,
        posted_at TEXT,
        discovered_at TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        duplicate_of INTEGER REFERENCES social_posts(id) ON DELETE SET NULL,
        classification TEXT,
        classification_json TEXT,
        classified_at TEXT,
        UNIQUE (platform, external_id)
      );
      CREATE INDEX IF NOT EXISTS idx_social_posts_hash ON social_posts (content_hash);
      CREATE INDEX IF NOT EXISTS idx_social_posts_unclassified ON social_posts (classified_at) WHERE classified_at IS NULL;

      ALTER TABLE property_leads ADD COLUMN post_id INTEGER REFERENCES social_posts(id) ON DELETE SET NULL;
      ALTER TABLE property_leads ADD COLUMN job_id INTEGER REFERENCES discovery_jobs(id) ON DELETE SET NULL;
      ALTER TABLE property_leads ADD COLUMN intent_category TEXT;
      ALTER TABLE property_leads ADD COLUMN intent TEXT;
      ALTER TABLE property_leads ADD COLUMN city TEXT;
      ALTER TABLE property_leads ADD COLUMN area TEXT;
      ALTER TABLE property_leads ADD COLUMN bedrooms TEXT;
      ALTER TABLE property_leads ADD COLUMN move_in TEXT;
      ALTER TABLE property_leads ADD COLUMN posted_at TEXT;
      ALTER TABLE property_leads ADD COLUMN evidence TEXT;
      ALTER TABLE property_leads ADD COLUMN confidence REAL;
      ALTER TABLE property_leads ADD COLUMN verification_status TEXT;
      ALTER TABLE property_leads ADD COLUMN mentions INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE property_leads ADD COLUMN updated_at TEXT;
      CREATE INDEX IF NOT EXISTS idx_property_leads_city ON property_leads (city);

      ALTER TABLE uae_companies ADD COLUMN post_id INTEGER REFERENCES social_posts(id) ON DELETE SET NULL;
      ALTER TABLE uae_companies ADD COLUMN job_id INTEGER REFERENCES discovery_jobs(id) ON DELETE SET NULL;
      ALTER TABLE uae_companies ADD COLUMN platform TEXT;
      ALTER TABLE uae_companies ADD COLUMN business_category TEXT;
      ALTER TABLE uae_companies ADD COLUMN city TEXT;
      ALTER TABLE uae_companies ADD COLUMN area TEXT;
      ALTER TABLE uae_companies ADD COLUMN opening_status TEXT;
      ALTER TABLE uae_companies ADD COLUMN opening_date TEXT;
      ALTER TABLE uae_companies ADD COLUMN social_profile TEXT;
      ALTER TABLE uae_companies ADD COLUMN evidence TEXT;
      ALTER TABLE uae_companies ADD COLUMN confidence REAL;
      ALTER TABLE uae_companies ADD COLUMN relevance_score INTEGER;
      ALTER TABLE uae_companies ADD COLUMN verification_status TEXT;
      ALTER TABLE uae_companies ADD COLUMN posted_at TEXT;
      ALTER TABLE uae_companies ADD COLUMN name_key TEXT;
      ALTER TABLE uae_companies ADD COLUMN mentions INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE uae_companies ADD COLUMN updated_at TEXT;
      CREATE INDEX IF NOT EXISTS idx_uae_companies_name_key ON uae_companies (name_key, city);
    `);
  }
};

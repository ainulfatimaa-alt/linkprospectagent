import type { Migration } from '../migrator';

/**
 * Daily research schedule per saved research.
 *
 *  - daily_time: HH:MM (business time zone) when the day's run is PREPARED for
 *    review. NULL keeps the app-wide daily time from Settings.
 *  - export_folder: where the day's Excel workbook is saved once that day's
 *    run has been completed by the operator. NULL saves nothing automatically.
 *
 * Purely additive: two nullable columns, no existing row changes meaning.
 */
export const migration017: Migration = {
  version: 17,
  name: 'daily_research_schedule',
  up: (db) => {
    const cols = (db.prepare(`PRAGMA table_info(research_saved_searches)`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('daily_time')) db.exec(`ALTER TABLE research_saved_searches ADD COLUMN daily_time TEXT CHECK (daily_time IS NULL OR daily_time GLOB '[0-2][0-9]:[0-5][0-9]')`);
    if (!cols.includes('export_folder')) db.exec(`ALTER TABLE research_saved_searches ADD COLUMN export_folder TEXT`);
  }
};

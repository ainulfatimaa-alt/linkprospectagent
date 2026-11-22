/**
 * Prepares a COPY of the test database for the meetings trial build.
 *
 * Run before EVERY start of the trial build (start-test-rc3-meetings.cmd does it):
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/prepare-meetings-trial.ts <copy.sqlite>
 *
 * It only makes the copy safe to open (idempotent): every RUNNING campaign becomes PAUSED and
 * the emergency stop (pauseAutomation) is switched on, so the trial build can
 * never resume a live campaign by itself. Nothing is deleted; message history,
 * connections and campaign membership are untouched. Migrations are applied by
 * the app itself on first start.
 *
 * Refuses the active test database (linkprospect-testing\linkprospect.sqlite)
 * and any file that is not an existing SQLite database.
 */
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

const target = process.argv[2] ? resolve(process.argv[2]) : '';
if (!target || !existsSync(target)) {
  console.error('Usage: prepare-meetings-trial.ts <path to the COPY of the database>');
  process.exit(2);
}
const ACTIVE_TEST_DB = resolve('C:/Users/dell/Desktop/linkprospect-testing/linkprospect.sqlite');
if (target.toLowerCase() === ACTIVE_TEST_DB.toLowerCase() || basename(dirname(target)).toLowerCase() === 'linkprospect-testing') {
  console.error(`Refusing: ${target} is the active test database, not a copy.`);
  process.exit(2);
}

const db = new Database(target, { fileMustExist: true });
const now = new Date().toISOString();
const result = db.transaction(() => {
  const paused = db.prepare(`UPDATE linkedin_campaigns SET status = 'PAUSED' WHERE status = 'RUNNING'`).run().changes;
  db.prepare(
    `INSERT INTO settings (key, value_json, value_type, updated_at) VALUES ('pauseAutomation', 'true', 'boolean', ?)
     ON CONFLICT(key) DO UPDATE SET value_json = 'true', value_type = 'boolean', updated_at = excluded.updated_at`
  ).run(now);
  db.prepare(
    `INSERT INTO activity_log (category, action, severity, summary, created_at)
     VALUES ('system', 'MEETINGS_TRIAL_PREPARED', 'info', ?, ?)`
  ).run(`Meetings trial copy prepared: ${paused} running campaign(s) paused; emergency stop switched on. Nothing was sent or deleted.`, now);
  return paused;
})();
db.close();
console.log(`Prepared ${target}: ${result} running campaign(s) paused, emergency stop on.`);

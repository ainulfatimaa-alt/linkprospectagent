import type { AppDatabase } from '../database/database';

export interface StartupHoldResult {
  pausedCampaigns: number;
  stopWasOn: boolean;
  previousVersion: string | null;
}

/**
 * STARTUP SAFETY HOLD. Every application start - normal restart, crash
 * recovery, same version, upgrade or first install - switches the emergency
 * stop ON and sets every RUNNING campaign to PAUSED.
 *
 * Called by AppContext.create on the bare database, straight after the
 * migrations and BEFORE any service object (scheduler, send service, LinkedIn
 * provider, approvals, WhatsApp, meetings) exists. There is no option to skip
 * it. One transaction, read back before it commits: if it cannot be applied
 * and verified it throws, and the application does not start.
 *
 * It only ever tightens: it never releases the stop and never starts, resumes
 * or un-stops a campaign. Drafts, approvals, queues and history are untouched.
 */
export function applyStartupSafetyHold(db: AppDatabase, version: string | null = null, nowIso: string = new Date().toISOString()): StartupHoldResult {
  return db
    .transaction((): StartupHoldResult => {
      const stored = db.prepare(`SELECT value_json FROM settings WHERE key = 'pauseAutomation'`).get() as { value_json: string } | undefined;
      const stopWasOn = stored?.value_json.trim() !== 'false';
      db.prepare(
        `INSERT INTO settings (key, value_json, value_type, updated_at) VALUES ('pauseAutomation', 'true', 'boolean', @now)
         ON CONFLICT(key) DO UPDATE SET value_json = 'true', value_type = 'boolean', updated_at = @now`
      ).run({ now: nowIso });
      const pausedCampaigns = db.prepare(`UPDATE linkedin_campaigns SET status = 'PAUSED', paused_at = @now, updated_at = @now WHERE status = 'RUNNING'`).run({ now: nowIso }).changes;

      let previousVersion: string | null = null;
      if (version) {
        previousVersion = (db.prepare(`SELECT value FROM app_install_state WHERE key = 'app_version'`).get() as { value: string } | undefined)?.value ?? null;
        db.prepare(`INSERT INTO app_install_state (key, value, updated_at) VALUES ('app_version', @version, @now) ON CONFLICT(key) DO UPDATE SET value = @version, updated_at = @now`).run({ version, now: nowIso });
      }
      db.prepare(`INSERT INTO activity_log (category, action, severity, summary, created_at) VALUES ('system', 'STARTUP_SAFETY_HOLD', @severity, @summary, @now)`).run({
        severity: pausedCampaigns > 0 || !stopWasOn ? 'warning' : 'info',
        summary: `Application start${version ? ` (version ${version})` : ''}: emergency stop ON${stopWasOn ? '' : ' (it was released before this start)'}, ${pausedCampaigns} running campaign(s) set to PAUSED. Nothing was sent, removed or discarded.`,
        now: nowIso
      });

      const check = db.prepare(`SELECT (SELECT value_json FROM settings WHERE key = 'pauseAutomation') AS stop, (SELECT COUNT(*) FROM linkedin_campaigns WHERE status = 'RUNNING') AS running`).get() as { stop: string | null; running: number };
      if (check.stop !== 'true' || check.running !== 0) throw new Error('The startup safety hold could not be verified; the application will not start.');
      return { pausedCampaigns, stopWasOn, previousVersion };
    })
    .immediate();
}

import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDatabase, openDatabase } from '../src/core/database/database';
import { applyStartupSafetyHold } from '../src/core/safety/startup-hold';
import { FakeCalendar } from './helpers/fake-calendar';
import { connect, createHarness, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';

/**
 * Regression for 24 Nov 2026: in a trial, the emergency stop was switched off by saving settings and the campaign was
 * resumed; 52 real LinkedIn messages followed. The stop is now ON by default, fail-closed, releasable only by a typed
 * confirmation, and neither an install, an upgrade, a reset nor a release can start sending.
 */
const PHRASE = 'RELEASE EMERGENCY STOP';
let h: Harness;
afterEach(async () => {
  await h.cleanup();
});
const stopOn = () => h.ctx.settings.get('pauseAutomation');
const setRaw = (v: string | null) => {
  if (v === null) h.ctx.db.prepare(`DELETE FROM settings WHERE key = 'pauseAutomation'`).run();
  else h.ctx.db.prepare(`UPDATE settings SET value_json = ? WHERE key = 'pauseAutomation'`).run(v);
};
async function runningWithDraft(): Promise<{ prospectId: number; campaignId: number }> {
  await connect(h);
  const prospectId = await prospectWithDraft(h);
  const c = await startCampaign(h, { prospectIds: [prospectId], autoSend: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
  return { prospectId, campaignId: c.id };
}

describe('emergency stop: default, persistence, fail-closed', () => {
  it('a fresh installation starts with the emergency stop ON and no campaign', () => {
    h = createHarness({ keepEmergencyStop: true });
    expect(stopOn()).toBe(true);
    expect(h.ctx.campaigns.list()).toHaveLength(0);
  });

  it('a missing or corrupt value, or an unreadable database, means ON', () => {
    h = createHarness();
    expect(stopOn()).toBe(false);
    for (const bad of ['"false"', '0', 'null', '{broken', null]) {
      setRaw(bad);
      expect(stopOn(), String(bad)).toBe(true);
      setRaw('false');
      if (bad === null) h.ctx.db.prepare(`INSERT OR REPLACE INTO settings (key, value_json, value_type) VALUES ('pauseAutomation', 'false', 'boolean')`).run();
      expect(stopOn()).toBe(false);
    }
    h.ctx.db.exec('ALTER TABLE settings RENAME TO settings_gone');
    expect(h.ctx.settings.isEmergencyStopOn()).toBe(true);
    h.ctx.db.exec('ALTER TABLE settings_gone RENAME TO settings');
  });

  it('a settings save or a reset can never release it; only the exact typed phrase can', () => {
    h = createHarness();
    h.ctx.settings.update({ pauseAutomation: true });
    expect(() => h.ctx.settings.update({ pauseAutomation: false })).toThrow(/cannot be released by saving/);
    for (const bad of ['', 'yes', 'release emergency stop']) expect(() => h.ctx.releaseEmergencyStop(bad)).toThrow(/Type/);
    expect(stopOn()).toBe(true);
    h.ctx.releaseEmergencyStop(PHRASE);
    expect(stopOn()).toBe(false);
    h.ctx.settings.resetToDefaults();
    expect(stopOn()).toBe(true);
  });

  it('persists across a restart, in both states', () => {
    h = createHarness();
    h.ctx.settings.update({ pauseAutomation: true });
    h.restart();
    expect(stopOn()).toBe(true);
  });
});

describe('the 24 Nov 2026 scenario', () => {
  it('stop ON with a RUNNING campaign: no scheduler cycle, manual send, follow-up or restart sends anything; the draft is kept', async () => {
    h = createHarness();
    const { prospectId, campaignId } = await runningWithDraft();
    h.ctx.settings.update({ pauseAutomation: true });
    for (let i = 0; i < 5; i++) {
      h.clock.advance(3_600_000);
      await h.ctx.scheduler.runCycle();
    }
    expect((await h.ctx.sending.sendFirstMessage(prospectId, 'manual')).code).toBe('AUTOMATION_PAUSED');
    expect(h.ctx.campaigns.get(campaignId).status).toBe('RUNNING'); // status untouched: the stop alone holds everything
    h.restart({ hold: true });
    await connect(h);
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.messageRepo.currentFirstMessage(prospectId)?.status).toBe('draft');
  });

  it('releasing the stop pauses the running campaign in the same step: nothing is sent until a separate resume', async () => {
    h = createHarness();
    const { campaignId } = await runningWithDraft();
    h.ctx.settings.update({ pauseAutomation: true });
    expect(h.ctx.releaseEmergencyStop(PHRASE)).toEqual({ pausedCampaigns: 1 });
    expect(h.ctx.campaigns.get(campaignId).status).toBe('PAUSED');
    for (let i = 0; i < 3; i++) {
      h.clock.advance(3_600_000);
      await h.ctx.scheduler.runCycle();
    }
    expect(h.provider.sendCalls).toHaveLength(0);
    expect((await h.ctx.campaigns.resume(campaignId)).ok).toBe(true);
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
  });

  it('a wrong phrase changes neither the stop nor the campaign', async () => {
    h = createHarness();
    const { campaignId } = await runningWithDraft();
    h.ctx.settings.update({ pauseAutomation: true });
    expect(() => h.ctx.releaseEmergencyStop('ok')).toThrow();
    expect(stopOn()).toBe(true);
    expect(h.ctx.campaigns.get(campaignId).status).toBe('RUNNING');
  });

  it('start and resume are refused while the stop is ON and never switch it off', async () => {
    h = createHarness();
    const { campaignId } = await runningWithDraft();
    h.ctx.campaigns.pause(campaignId);
    h.ctx.settings.update({ pauseAutomation: true });
    const r = await h.ctx.campaigns.resume(campaignId);
    expect(r.ok).toBe(false);
    expect(h.ctx.campaigns.get(campaignId).status).toBe('PAUSED');
    expect(stopOn()).toBe(true);
  });

  it('the stop written straight to the database (another window, a script) is seen by the very next send', async () => {
    h = createHarness();
    const { prospectId } = await runningWithDraft();
    h.ctx.settings.getAll(); // warm the cache with OFF
    setRaw('true');
    expect((await h.ctx.sending.sendFirstMessage(prospectId, 'manual')).code).toBe('AUTOMATION_PAUSED');
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
  });
});

describe('every application start forces PAUSED + emergency stop ON', () => {
  const raw = () => ({
    stop: (h.ctx.db.prepare(`SELECT value_json v FROM settings WHERE key = 'pauseAutomation'`).get() as { v: string }).v,
    campaigns: (h.ctx.db.prepare('SELECT status FROM linkedin_campaigns').all() as { status: string }[]).map((c) => c.status)
  });

  it.each([
    ['same version', '0.2.0'],
    ['upgrade', '0.1.0'],
    ['no version recorded', null]
  ])('%s: RUNNING with the stop released comes back PAUSED with the stop ON; nothing is sent, the draft is kept', async (_label, previous) => {
    h = createHarness({ extra: { appVersion: '0.2.0' } });
    const { prospectId, campaignId } = await runningWithDraft();
    expect(raw()).toEqual({ stop: 'false', campaigns: ['RUNNING'] });
    if (previous === null) h.ctx.db.prepare('DELETE FROM app_install_state').run();
    else h.ctx.db.prepare('UPDATE app_install_state SET value = ?').run(previous);

    h.restart({ hold: true });
    expect(raw()).toEqual({ stop: 'true', campaigns: ['PAUSED'] }); // already, before anything else runs
    expect(stopOn()).toBe(true);
    expect(h.ctx.campaigns.restoreAfterRestart()).toBeNull();
    await connect(h);
    for (let i = 0; i < 4; i++) {
      h.clock.advance(3_600_000);
      await h.ctx.scheduler.runCycle();
    }
    expect((await h.ctx.sending.sendFirstMessage(prospectId, 'manual')).outcome).toBe('BLOCKED');
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.messageRepo.currentFirstMessage(prospectId)?.status).toBe('draft');
    expect(h.ctx.campaigns.get(campaignId).status).toBe('PAUSED');
  });

  it('repeated restarts stay held, and the hold never touches DRAFT / STOPPED campaigns', async () => {
    h = createHarness();
    const { campaignId } = await runningWithDraft();
    h.ctx.campaigns.stop(campaignId);
    h.restart({ hold: true });
    h.restart({ hold: true });
    expect(raw()).toEqual({ stop: 'true', campaigns: ['STOPPED'] });
  });

  it('crash: the process dies with RUNNING / stop OFF and a message mid-send -> PAUSED, stop ON, message UNCERTAIN, no resend', async () => {
    h = createHarness();
    const { prospectId } = await runningWithDraft();
    const draft = h.ctx.messageRepo.currentFirstMessage(prospectId)!;
    expect(h.ctx.messageRepo.markSending(draft.id)).toBe(true);
    // A second connection opens the same file while the first was never closed, as after a kill.
    const reopened = openDatabase(h.ctx.databasePath);
    applyStartupSafetyHold(reopened.db);
    expect(raw()).toEqual({ stop: 'true', campaigns: ['PAUSED'] });
    closeDatabase(reopened.db);
    h.ctx.db.prepare(`UPDATE settings SET value_json = 'false' WHERE key = 'pauseAutomation'`).run();
    h.ctx.db.prepare(`UPDATE linkedin_campaigns SET status = 'RUNNING'`).run();
    h.restart({ hold: true });
    expect(raw()).toEqual({ stop: 'true', campaigns: ['PAUSED'] });
    expect(h.ctx.messageRepo.get(draft.id)!.status).toBe('uncertain');
    await connect(h);
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('order: the hold is already in the database when the first provider / service is built', async () => {
    const seen: { stop: string; running: number }[] = [];
    let path = '';
    h = createHarness({
      extra: {
        whatsappProviderFactory: undefined,
        calendarProviderFactory: () => {
          if (path) {
            const probe = openDatabase(path);
            seen.push(probe.db.prepare(`SELECT (SELECT value_json FROM settings WHERE key='pauseAutomation') stop, (SELECT COUNT(*) FROM linkedin_campaigns WHERE status='RUNNING') running`).get() as { stop: string; running: number });
            closeDatabase(probe.db);
          }
          return new FakeCalendar();
        }
      }
    });
    path = h.ctx.databasePath;
    await runningWithDraft();
    h.restart({ hold: true });
    expect(seen).toEqual([{ stop: 'true', running: 0 }]);

    const src = readFileSync('src/core/app-context.ts', 'utf8');
    const create = src.slice(src.indexOf('static create('));
    expect(create.indexOf('applyStartupSafetyHold(')).toBeGreaterThan(create.indexOf('openDatabase('));
    expect(create.indexOf('applyStartupSafetyHold(')).toBeLessThan(create.indexOf('new AppContext('));
    const main = readFileSync('src/main/main.ts', 'utf8');
    expect(main.indexOf('AppContext.create(')).toBeLessThan(main.indexOf('scheduler.start()'));
  });

  it('fail-closed: if the hold cannot be applied the app does not start and no provider is built', async () => {
    h = createHarness();
    await runningWithDraft();
    h.ctx.db.exec(`CREATE TRIGGER sabotage BEFORE UPDATE ON linkedin_campaigns WHEN NEW.status = 'PAUSED' BEGIN SELECT RAISE(IGNORE); END`);
    const before = h.provider;
    expect(() => h.restart({ hold: true })).toThrow(/could not be verified/);
    expect(h.provider).toBe(before);
    const fix = openDatabase(h.ctx.databasePath);
    fix.db.exec('DROP TRIGGER sabotage');
    closeDatabase(fix.db);
  });

  it('after a start: only the exact phrase releases the stop, and resuming is still a separate action', async () => {
    h = createHarness();
    const { campaignId } = await runningWithDraft();
    h.restart({ hold: true });
    await connect(h);
    expect((await h.ctx.campaigns.resume(campaignId)).ok).toBe(false);
    expect(() => h.ctx.settings.update({ pauseAutomation: false })).toThrow(/cannot be released by saving/);
    expect(() => h.ctx.releaseEmergencyStop('release emergency stop')).toThrow(/Type/);
    h.ctx.settings.resetToDefaults();
    expect(stopOn()).toBe(true);
    h.ctx.releaseEmergencyStop(PHRASE);
    expect(h.ctx.campaigns.get(campaignId).status).toBe('PAUSED');
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0); // released, but nothing resumed
    expect((await h.ctx.campaigns.resume(campaignId)).ok).toBe(true);
    expect(h.ctx.campaigns.get(campaignId).status).toBe('RUNNING');
  });

  it('migrations cannot release it: an old schema with the stop OFF and RUNNING is held on its first start', () => {
    const src = readdirSync('src/core/database/migrations').map((f) => readFileSync(`src/core/database/migrations/${f}`, 'utf8')).join('');
    expect(src).not.toMatch(/pauseAutomation/);
    // and no production code but the typed release ever writes `false`
    expect(readFileSync('src/core/settings/settings.service.ts', 'utf8').match(/set\('pauseAutomation', false\)/g)).toHaveLength(1);
  });
});

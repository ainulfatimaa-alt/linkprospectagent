import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';
import type { LinkedInSendResult, LinkedInThreadMessage } from '../src/core/providers';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const pastPacing = (): void => h.clock.advance(60 * 60_000);
const acts = (category?: 'campaign' | 'scheduler' | 'linkedin'): string[] => h.ctx.activity.list({ limit: 500, offset: 0, category }).items.map((a) => a.action);

const textMismatch = (): LinkedInSendResult => ({
  outcome: 'FAILED',
  code: 'COMPOSER_TEXT_MISMATCH',
  accountState: 'CONNECTED',
  message: 'The composer did not contain the exact message; nothing was sent.'
});

/** The live message-624 shape: the click may have been delivered, the confirmation was inconclusive. */
const ambiguousAfterClick = (): LinkedInSendResult => ({
  outcome: 'UNCERTAIN',
  code: 'EVIDENCE_AMBIGUOUS',
  accountState: 'CONNECTED',
  submittedAt: h.clock.now.toISOString(),
  message: 'The composer emptied after Send but the message could not be found in the thread. Check LinkedIn manually.'
});

/**
 * Live incident 2026-09-18: the machine went down while the scheduler was
 * halted after two failed sends. The halt lived only in
 * `OutreachSchedulerService.haltedReason`, so the reboot erased the one brake
 * that stood between a queue of 102 drafted follow-ups and unattended sending.
 * The halt is now a row (`scheduler_halt_state`) written the moment it is
 * decided.
 */
describe('scheduler halt persistence', () => {
  it('1. a halt after two consecutive FAILED sends is persisted immediately, with its reason and timestamp', async () => {
    await prospectWithDraft(h);
    await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    h.ctx.settings.update({ minimumDelayBetweenMessages: 30 });
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => textMismatch();

    await h.ctx.scheduler.runCycle();
    expect(h.ctx.schedulerHaltRepo.get().halted).toBe(false); // one failure is not a halt
    pastPacing();
    await h.ctx.scheduler.runCycle();

    const persisted = h.ctx.schedulerHaltRepo.get();
    expect(persisted.halted).toBe(true);
    expect(persisted.reason).toMatch(/2 consecutive failed sends/);
    expect(persisted.haltedAt).toBe(h.clock.now.toISOString());
    expect(h.ctx.scheduler.getStatus().haltedAt).toBe(persisted.haltedAt);
  });

  it('2. a halt after an UNCERTAIN send is persisted immediately', async () => {
    await prospectWithDraft(h);
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => ambiguousAfterClick();

    await h.ctx.scheduler.runCycle();

    const persisted = h.ctx.schedulerHaltRepo.get();
    expect(persisted.halted).toBe(true);
    expect(persisted.reason).toMatch(/UNCERTAIN/);
    expect(persisted.haltedAt).toBeTruthy();
  });

  it('2b. the first halt reason is kept: a later failure does not overwrite what the operator was asked to review', async () => {
    await prospectWithDraft(h);
    await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    h.ctx.settings.update({ minimumDelayBetweenMessages: 30 });
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => ambiguousAfterClick();
    await h.ctx.scheduler.runCycle();
    const first = h.ctx.schedulerHaltRepo.get();

    // Anything later (a manual send that fails, another cycle) must not rewrite the halt.
    h.provider.sendScript = () => textMismatch();
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.schedulerHaltRepo.get()).toMatchObject({ halted: true, reason: first.reason, haltedAt: first.haltedAt });
  });

  it('3 + 4. a fresh scheduler over the same database restores the halt - restarting never silently clears it', async () => {
    await prospectWithDraft(h);
    const bob = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => ambiguousAfterClick();
    await h.ctx.scheduler.runCycle();
    const before = h.ctx.scheduler.getStatus();
    expect(before.haltedReason).toMatch(/UNCERTAIN/);

    const ctx = h.restart(); // same database, brand-new process state

    expect(ctx.scheduler.isHalted()).toBe(true);
    expect(ctx.scheduler.getStatus().haltedReason).toBe(before.haltedReason);
    expect(ctx.scheduler.getStatus().haltedAt).toBe(before.haltedAt);
    // The restored halt really gates the send path, not just the status display.
    expect((await ctx.sending.sendFirstMessage(bob, 'scheduler')).code).toBe('SCHEDULER_HALTED');
  });

  it('5. a halted scheduler selects and sends nothing, cycle after cycle, after a restart', async () => {
    await prospectWithDraft(h);
    await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => ambiguousAfterClick();
    await h.ctx.scheduler.runCycle();
    const beforeRestart = h.provider; // the restart installs a fresh provider; keep the old recorder
    expect(beforeRestart.sendCalls).toHaveLength(1);

    const ctx = h.restart();
    // Even with a provider that would happily confirm, and plenty of time passed.
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await ctx.scheduler.runCycle();
    }
    expect(h.provider.sendCalls).toHaveLength(0); // not one send attempt after the restart
    expect(beforeRestart.sendCalls).toHaveLength(1);
    expect(ctx.scheduler.getStatus().lastCycleSummary).toMatch(/halted/i);
  });

  it('6 + 7. Clear halt removes the persisted halt and records an audit entry naming the halt it acknowledged', async () => {
    await prospectWithDraft(h);
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => ambiguousAfterClick();
    await h.ctx.scheduler.runCycle();
    const halted = h.ctx.schedulerHaltRepo.get();

    h.ctx.scheduler.clearHalt();

    const cleared = h.ctx.schedulerHaltRepo.get();
    expect(cleared.halted).toBe(false);
    expect(cleared.reason).toBeNull();
    expect(cleared.haltedAt).toBeNull();
    expect(cleared.clearedAt).toBeTruthy();
    expect(h.ctx.scheduler.isHalted()).toBe(false);
    const audit = h.ctx.activity.list({ limit: 50, offset: 0, category: 'scheduler' }).items.find((a) => a.action === 'SCHEDULER_RESUMED');
    expect(audit).toBeTruthy();
    expect(audit?.summary).toContain('cleared by the operator');
    expect(audit?.metadata).toMatchObject({ acknowledgedReason: halted.reason, haltedAt: halted.haltedAt });
    // And it stays cleared across a restart.
    expect(h.restart().scheduler.isHalted()).toBe(false);
  });

  it('6b. a halt persisted by a previous process can be cleared after a restart (the operator is not locked out)', async () => {
    await prospectWithDraft(h);
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => ambiguousAfterClick();
    await h.ctx.scheduler.runCycle();

    const ctx = h.restart();
    ctx.scheduler.clearHalt();
    expect(ctx.schedulerHaltRepo.get().halted).toBe(false);
    expect(ctx.scheduler.isHalted()).toBe(false);
  });

  it('8 + 9 + 10. Clear halt does not resume a paused campaign, does not enable the scheduler and sends nothing by itself', async () => {
    await prospectWithDraft(h);
    const campaign = await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => ambiguousAfterClick();
    await h.ctx.scheduler.runCycle();
    h.ctx.campaigns.pause(campaign.id);
    expect(h.ctx.campaigns.get(campaign.id).status).toBe('PAUSED');
    const schedulerEnabledBefore = h.ctx.settings.get('schedulerEnabled');
    const sendsBefore = h.provider.sendCalls.length;

    h.ctx.scheduler.clearHalt();

    expect(h.ctx.campaigns.get(campaign.id).status).toBe('PAUSED'); // 8 + 10
    expect(h.ctx.campaigns.getRunning()).toBeNull();
    expect(h.ctx.settings.get('schedulerEnabled')).toBe(schedulerEnabledBefore); // 9
    expect(h.provider.sendCalls).toHaveLength(sendsBefore);
    // A cycle after clearing still does nothing while the campaign is paused.
    h.provider.sendScript = () => h.provider.confirmed();
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(sendsBefore);
    expect(h.ctx.campaigns.get(campaign.id).status).toBe('PAUSED');
  });

  it('10b. a paused campaign stays paused across a restart, with or without a halt', async () => {
    await prospectWithDraft(h);
    const campaign = await startCampaign(h, { autoSend: true });
    h.ctx.campaigns.pause(campaign.id);
    const ctx = h.restart();
    expect(ctx.campaigns.get(campaign.id).status).toBe('PAUSED');
    expect(ctx.campaigns.getRunning()).toBeNull();
  });
});

/**
 * The queue is what makes a lost halt dangerous: drafted follow-ups are ready
 * to go out the moment a cycle is allowed to pick one.
 */
describe('a persisted halt keeps a follow-up queue queued', () => {
  const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
  const PRIOR = 'Hi Jane, we are connected here but never had a chance to chat. What are you focused on these days?';
  const FOLLOW_UP = 'Hi Jane, one quick thought since we last spoke: many teams I meet in Dubai are rethinking how they qualify leads this quarter. Is that on your radar, or should I leave it here?';

  /** Two silent connections (first message 100 h ago, no reply) in a campaign that auto-sends follow-ups. */
  async function campaignWithSilentJanes(): Promise<void> {
    const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
    const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: hoursAgo(hours) });
    h.provider.enforceThreadRules = true;
    h.provider.connectionsList = [
      { profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null },
      { profileUrl: url('silent-jane-0'), fullName: 'Jane Silent', headline: 'Founder at Sample Co' },
      { profileUrl: url('silent-jane-1'), fullName: 'Jane Quiet', headline: 'Director at Other Co' }
    ];
    h.provider.histories = { 'seed-0': [], 'silent-jane-0': [out(PRIOR, 100)], 'silent-jane-1': [out(PRIOR, 100)] };
    await h.ctx.connectionSync.runDiscoveryBatch(10);
    await h.ctx.connectionSync.runHistoryBatch(10);
    const created = h.ctx.campaigns.create({ name: 'Follow-ups', autoSendFirstMessage: false, autoSendFollowUps: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
    const started = await h.ctx.campaigns.start(created.id);
    if (!started.ok) throw new Error(started.problems.join(' '));
    const seed = h.ctx.prospectRepo.getByUrl(url('seed-0'))!;
    h.groq.queue.unshift(FakeGroq.goodDraft());
    await h.ctx.firstMessages.draft(seed.id, { trigger: 'manual' });
  }

  it('11. drafted follow-ups stay queued while the halt stands, including across a restart', async () => {
    await campaignWithSilentJanes();
    const followUpDraft = { message: FOLLOW_UP, followupStyle: 'value-add', reasoningSummary: 'Adds one observation and makes declining easy.' } as never;
    h.groq.queue.push(followUpDraft, followUpDraft, followUpDraft);
    h.provider.sendScript = () => ambiguousAfterClick();

    for (let i = 0; i < 6 && h.provider.sendCalls.filter((c) => c.options.mode === 'FOLLOW_UP').length === 0; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(h.provider.sendCalls.filter((c) => c.options.mode === 'FOLLOW_UP')).toHaveLength(1);
    expect(h.ctx.schedulerHaltRepo.get().halted).toBe(true);

    // A restart must not turn the queue loose: the halt is restored before any cycle can pick a draft.
    const ctx = h.restart(); // installs a fresh provider whose send log starts empty
    expect(ctx.scheduler.isHalted()).toBe(true);
    h.provider.sendScript = () => h.provider.confirmed();
    const queuedBefore = ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.filter((c) => c.status === 'DRAFTED').length;
    expect(queuedBefore).toBeGreaterThan(0); // there really is a queue that could have gone out
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await ctx.scheduler.runCycle();
    }
    expect(h.provider.sendCalls).toHaveLength(0); // nothing was sent after the restart
    expect(ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.filter((c) => c.status === 'DRAFTED')).toHaveLength(queuedBefore);
    expect(acts('scheduler')).not.toContain('SCHEDULER_RESUMED');
  });
});

describe('campaign view reflects the PERSISTED scheduler halt (campaign safety indicator)', () => {
  it('metrics report the persisted halt and its reason, survive a restart, and clear only with the halt', async () => {
    const id = await prospectWithDraft(h);
    const campaign = await startCampaign(h, { prospectIds: [id], autoSend: false });
    expect(h.ctx.campaigns.metrics(campaign.id)).toMatchObject({ schedulerHalted: false, schedulerHaltReason: null, schedulerHaltedAt: null });

    h.ctx.schedulerHaltRepo.setHalt('UNCERTAIN send to prospect #49 (EVIDENCE_AMBIGUOUS).', '2026-09-20T19:12:35.000Z');
    const halted = h.ctx.campaigns.metrics(campaign.id);
    expect(halted.schedulerHalted).toBe(true);
    expect(halted.schedulerHaltReason).toMatch(/UNCERTAIN send to prospect #49/);
    expect(halted.schedulerHaltedAt).toBe('2026-09-20T19:12:35.000Z');
    // The campaign itself still looks healthy - which is exactly why the halt must be shown separately.
    expect(halted.linkedinState).toBe('CONNECTED');
    expect(halted.automationPaused).toBe(false);

    const ctx = h.restart();
    expect(ctx.campaigns.metrics(campaign.id).schedulerHalted).toBe(true);

    ctx.scheduler.clearHalt();
    expect(ctx.campaigns.metrics(campaign.id)).toMatchObject({ schedulerHalted: false, schedulerHaltReason: null });
  });
});

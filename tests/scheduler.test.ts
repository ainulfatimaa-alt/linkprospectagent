import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, JANE, NOON_DUBAI, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const addBob = (): number =>
  h.ctx.prospects.create({ ...JANE, linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' }).id;

/**
 * The scheduler only works for the RUNNING campaign (campaign lifecycle is
 * the switch). Every test therefore starts one through the real lifecycle.
 */
describe('OutreachSchedulerService', () => {
  it('does nothing at all without a running campaign - no drafting, no sending', async () => {
    h.ctx.prospects.create(JANE);
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toBe('No running campaign.');
    expect(h.ctx.scheduler.getStatus().enabled).toBe(false);
    expect(h.groq.calls).toHaveLength(0);
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('drafts missing messages (max 2 per cycle) and, with the campaign auto-send on, sends ONE per cycle through the guarded path', async () => {
    h.ctx.prospects.create(JANE);
    addBob();
    h.ctx.prospects.create({ ...JANE, linkedinProfileUrl: 'linkedin.com/in/carol-c', firstName: 'Carol', lastName: 'C', fullName: 'Carol C' });
    await startCampaign(h, { autoSend: true });
    // Drafting order is oldest-first: Jane, Bob (cycle 1), Carol (cycle 2).
    h.groq.queue.push(
      FakeGroq.goodDraft(),
      FakeGroq.goodDraft({ message: FakeGroq.goodDraft().message.replace('Hi Jane', 'Hi Bob') }),
      FakeGroq.goodDraft({ message: FakeGroq.goodDraft().message.replace('Hi Jane', 'Hi Carol') })
    );

    await h.ctx.scheduler.runCycle();
    let s = h.ctx.scheduler.getStatus();
    expect(s.enabled).toBe(true);
    expect(s.campaignName).toBe('Test campaign');
    expect(s.draftsThisSession).toBe(2); // capped per cycle
    expect(h.provider.sendCalls).toHaveLength(1); // one send per cycle
    expect(h.provider.sendCalls[0].target.expectedFullName).toBe('Jane Doe'); // oldest draft first
    expect(s.confirmedSendsThisSession).toBe(1);
    expect(s.lastSendOutcome).toBe('CONFIRMED');
    expect(h.ctx.prospects.get(1).conversationStage).toBe(1);
    expect(h.ctx.activity.list({ limit: 100, offset: 0 }).items.map((a) => a.action)).toContain('FIRST_MESSAGE_SEND_STARTED');

    // Same cycle again immediately: pacing / minimum delay blocks - no burst.
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    s = h.ctx.scheduler.getStatus();
    expect(s.lastCycleSummary).toMatch(/Pacing|delay/i);
    expect(s.draftsThisSession).toBe(3); // Carol drafted in the second cycle

    // After the pacing interval, the next one goes.
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2);
    expect(h.provider.sendCalls[1].target.expectedFullName).toBe('Bob B');
  });

  it('with the campaign auto-send off it drafts but never sends; Send Now still works', async () => {
    const id = h.ctx.prospects.create(JANE).id;
    await startCampaign(h, { autoSend: false });
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.messageRepo.currentFirstMessage(id)?.status).toBe('draft');
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/auto-send off/);
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('CONFIRMED');
  });

  it('auto-send still respects every guard: pause, connection, campaign active hours, campaign limit and the global ceiling', async () => {
    const id = await prospectWithDraft(h);
    const campaign = await startCampaign(h, { autoSend: true });

    h.ctx.settings.update({ pauseAutomation: true });
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/paused/i);
    h.ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');

    await h.ctx.linkedinSession.closeBrowser();
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/not ready/i);
    await connect(h);

    // Campaign hours (09:00-18:00 by default) - 19:30 Dubai is outside; the campaign stays RUNNING and waits.
    h.clock.set('2026-09-14T15:30:00.000Z');
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/active hours/i);
    expect(h.ctx.campaigns.get(campaign.id).status).toBe('RUNNING');
    // Editing the campaign's hours (explicit, logged) makes 19:30 eligible; the global settings hours are irrelevant now.
    h.ctx.campaigns.updateSchedule(campaign.id, { activeHoursEnd: '20:00' });
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).withinActiveHours).toBe(true);
    h.clock.set(NOON_DUBAI);

    // Global ceiling wins over any campaign limit: maxFirstMessagesPerDay=0 blocks even though the campaign allows 50.
    h.ctx.settings.update({ maxFirstMessagesPerDay: 0, messageRampMaximum: 0, messageRampStartLimit: 0 });
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/limit/i);
    h.ctx.settings.update({ maxFirstMessagesPerDay: 100, messageRampMaximum: 100, messageRampStartLimit: 50 });

    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.prospects.get(id).conversationStage).toBe(1);
  });

  it('never opens the browser or logs in on its own', async () => {
    await prospectWithDraft(h);
    await startCampaign(h, { autoSend: true });
    await h.ctx.linkedinSession.closeBrowser();
    await h.ctx.scheduler.runCycle();
    expect(h.provider.isBrowserOpen()).toBe(false);
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('halts auto-sending after an UNCERTAIN outcome until the operator clears it; manual sends still work', async () => {
    await prospectWithDraft(h);
    const bob = addBob();
    h.groq.queue.push(FakeGroq.goodDraft({ message: FakeGroq.goodDraft().message.replace('Hi Jane', 'Hi Bob') }));
    await h.ctx.firstMessages.draft(bob);
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => h.provider.uncertain();
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.scheduler.getStatus().haltedReason).toMatch(/UNCERTAIN/);
    expect(h.ctx.scheduler.isHalted()).toBe(true);

    h.provider.sendScript = () => h.provider.confirmed();
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    expect((await h.ctx.sending.sendFirstMessage(bob, 'scheduler')).code).toBe('SCHEDULER_HALTED');
    expect((await h.ctx.sending.sendFirstMessage(bob, 'manual')).outcome).toBe('CONFIRMED');

    h.ctx.scheduler.clearHalt();
    expect(h.ctx.scheduler.isHalted()).toBe(false);
    expect(h.ctx.activity.list({ limit: 50, offset: 0, category: 'scheduler' }).items.map((a) => a.action)).toEqual(expect.arrayContaining(['SCHEDULER_HALTED', 'SCHEDULER_RESUMED']));
  });

  it('halts after two consecutive FAILED sends and does not retry FAILED drafts automatically', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 30 });
    const a = await prospectWithDraft(h);
    const b = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => h.provider.failed('MESSAGE_CONTROL_UNAVAILABLE');
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.messageRepo.currentFirstMessage(a)?.status).toBe('failed');
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.messageRepo.currentFirstMessage(b)?.status).toBe('failed');
    expect(h.provider.sendCalls.map((c) => c.target.expectedFirstName)).toEqual(['Jane', 'Bob']);
    expect(h.ctx.scheduler.getStatus().haltedReason).toMatch(/consecutive failed/);
    h.ctx.scheduler.clearHalt();
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2); // failed drafts are not auto-retried; they need operator action
  });

  it('eligibility: only stage-0 prospects with a sendable draft and no send-path row are candidates', async () => {
    const sent = await prospectWithDraft(h);
    await h.ctx.sending.sendFirstMessage(sent, 'manual');
    const unc = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/u-u', firstName: 'Una', lastName: 'U', fullName: 'Una U' });
    h.provider.sendScript = () => h.provider.uncertain();
    h.clock.advance(600_000);
    await h.ctx.sending.sendFirstMessage(unc, 'manual');
    const noDraft = addBob();
    const ready = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/r-r', firstName: 'Rae', lastName: 'R', fullName: 'Rae R' });
    h.ctx.prospects.update(noDraft, { status: 'archived' });
    expect(h.ctx.prospectRepo.listSendable(10).map((p) => p.id)).toEqual([ready]);
    expect(h.ctx.prospectRepo.listNeedingDraft(10)).toHaveLength(0);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesEligibleToday).toBe(1);
    // Same answer through the campaign view.
    const campaign = await startCampaign(h);
    expect(h.ctx.campaigns.listSendable(campaign.id, 10).map((p) => p.id)).toEqual([ready]);
    expect(h.ctx.campaigns.listNeedingDraft(campaign.id, 10)).toHaveLength(0);
  });

  it('a Groq outage stops drafting for the cycle without crashing and without touching LinkedIn', async () => {
    h.ctx.prospects.create(JANE);
    await startCampaign(h, { autoSend: true });
    h.groq.queue.push({ status: 500, body: '{}' });
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/0 drafted/);
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('start/stop are idempotent and logged; "enabled" reflects the campaign, not a hidden setting', async () => {
    h.ctx.scheduler.start();
    h.ctx.scheduler.start();
    expect(h.ctx.scheduler.isRunning()).toBe(true);
    h.ctx.scheduler.stop();
    h.ctx.scheduler.stop();
    expect(h.ctx.scheduler.isRunning()).toBe(false);
    const acts = h.ctx.activity.list({ limit: 10, offset: 0, category: 'scheduler' }).items.map((a) => a.action);
    expect(acts.filter((a) => a === 'SCHEDULER_STARTED')).toHaveLength(1);
    expect(acts.filter((a) => a === 'SCHEDULER_STOPPED')).toHaveLength(1);
    expect(h.ctx.scheduler.getStatus().pollSeconds).toBe(60);
    h.ctx.settings.update({ schedulerEnabled: true });
    expect(h.ctx.scheduler.getStatus().enabled).toBe(false); // the legacy setting no longer enables anything
    h.ctx.prospects.create(JANE);
    await startCampaign(h);
    expect(h.ctx.scheduler.getStatus().enabled).toBe(true);
  });
});

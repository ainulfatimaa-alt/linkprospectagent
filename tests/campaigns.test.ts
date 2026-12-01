import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { connect, createHarness, FakeGroq, JANE, NOON_DUBAI, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';
import { runMigrations } from '../src/core/database/migrator';
import { migrations } from '../src/core/database/migrations';
import { deriveMemberState } from '../src/core/campaigns/campaign-state';
import { CampaignStateError } from '../src/core/campaigns/campaign.service';
import { ValidationError } from '../src/core/errors';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const person = (slug: string, first: string) => ({ ...JANE, linkedinProfileUrl: `linkedin.com/in/${slug}`, firstName: first, lastName: 'T', fullName: `${first} T` });
const acts = (category: 'campaign' | 'scheduler' | 'linkedin' = 'campaign'): string[] => h.ctx.activity.list({ limit: 100, offset: 0, category }).items.map((a) => a.action);

/** Bring a classified connection (with a prospect) into the harness without LinkedIn: the sync creates the prospect. */
async function syncConnections(list: { slug: string; name: string; history: { direction: 'inbound' | 'outbound'; text: string; sentAt: string }[] }[]): Promise<void> {
  h.provider.connectionsList = list.map((c) => ({ profileUrl: `https://www.linkedin.com/in/${c.slug}`, fullName: c.name, headline: 'Founder at Sample Co' }));
  h.provider.histories = Object.fromEntries(list.map((c) => [c.slug, c.history]));
  h.ctx.settings.update({ connectionSyncBatchSize: 100, conversationSyncBatchSize: 25 });
  h.ctx.connectionSync.start();
  for (let i = 0; i < 4 && h.ctx.connectionSync.getStatus().status === 'running'; i++) await h.ctx.connectionSync.runBatch();
}
const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();

describe('migration 007 - campaigns', () => {
  it('is additive: existing prospects/messages/candidates and their ids survive; new tables exist; unknown statuses are refused', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations.filter((m) => m.version <= 6));
    db.exec(`
      INSERT INTO linkedin_prospects (id, linkedin_url, full_name) VALUES (7, 'https://www.linkedin.com/in/alex-morgan-test-123', 'Alex Morgan');
      INSERT INTO linkedin_messages (id, prospect_id, direction, message_type, body, send_fingerprint, send_status) VALUES (41, 7, 'outbound', 'first_message', 'Hi Alex', 'fp-41', 'rejected');
      INSERT INTO linkedin_followup_candidates (id, prospect_id, stage, status, draft_message_id) VALUES (3, 7, 1, 'DRAFTED', 41);
    `);
    const result = runMigrations(db, migrations.filter((m) => m.version <= 7));
    expect(result.applied.map((m) => m.version)).toEqual([7]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.prepare('SELECT id, send_status, campaign_id FROM linkedin_messages').all()).toEqual([{ id: 41, send_status: 'rejected', campaign_id: null }]);
    expect((db.prepare('SELECT draft_message_id FROM linkedin_followup_candidates WHERE id = 3').get() as { draft_message_id: number }).draft_message_id).toBe(41);
    db.prepare(`INSERT INTO linkedin_campaigns (id, name, business_timezone, active_hours_start, active_hours_end) VALUES (1, 'C', 'Asia/Dubai', '09:00', '18:00')`).run();
    db.prepare(`INSERT INTO linkedin_campaign_prospects (campaign_id, prospect_id) VALUES (1, 7)`).run();
    expect(() => db.prepare(`UPDATE linkedin_campaigns SET status = 'FLYING' WHERE id = 1`).run()).toThrow(/CHECK constraint failed/);
    expect(() => db.prepare(`UPDATE linkedin_campaign_prospects SET state = 'LOST' WHERE prospect_id = 7`).run()).toThrow(/CHECK constraint failed/);
    db.prepare('DELETE FROM linkedin_prospects WHERE id = 7').run(); // membership follows the prospect
    expect((db.prepare('SELECT COUNT(*) AS c FROM linkedin_campaign_prospects').get() as { c: number }).c).toBe(0);
    expect(runMigrations(db, migrations.filter((m) => m.version <= 7)).applied).toEqual([]);
    db.close();
  });
});

describe('campaign creation and audience', () => {
  it('creates a DRAFT campaign from the wizard input with defaults, never starts the scheduler or sends, and validates the schedule', async () => {
    await syncConnections([{ slug: 'never-n', name: 'Nora N', history: [] }]);
    const c = h.ctx.campaigns.create({ name: 'Q4 reconnect' });
    expect(c).toMatchObject({ status: 'DRAFT', audienceType: 'EXISTING_CONNECTIONS', businessTimezone: 'Asia/Dubai', activeHoursStart: '09:00', activeHoursEnd: '18:00', rampEnabled: true, rampStartLimit: 50, rampDailyIncrement: 10, rampMaximum: 100, rampStartDate: null, autoSendFirstMessage: false, requireApprovalAfterFirstMessage: true, startedAt: null });
    expect(h.ctx.campaignRepo.memberCount(c.id)).toBe(1); // the classified connection joined automatically
    expect(h.ctx.scheduler.getStatus().enabled).toBe(false);
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toBe('No running campaign.');
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.groq.calls).toHaveLength(0);
    expect(acts()).toEqual(['CAMPAIGN_CREATED']);

    expect(() => h.ctx.campaigns.create({ name: 'bad', activeHoursStart: '18:00', activeHoursEnd: '18:00' })).toThrow(ValidationError); // zero-length window
    expect(() => h.ctx.campaigns.create({ name: 'night', activeHoursStart: '18:00', activeHoursEnd: '01:00' })).not.toThrow(); // overnight window
    const details = (fn: () => unknown): string[] => {
      try {
        fn();
        return [];
      } catch (err) {
        return err instanceof ValidationError ? err.details : [String(err)];
      }
    };
    expect(details(() => h.ctx.campaigns.create({ name: 'bad', rampStartLimit: 80, rampMaximum: 60 })).join(' ')).toMatch(/Day 1 limit/);
    expect(details(() => h.ctx.campaigns.create({ name: 'bad', businessTimezone: 'Mars/Olympus' })).join(' ')).toMatch(/timezone/);
    expect(h.ctx.campaignRepo.list()).toHaveLength(2); // nothing invalid was stored (the valid overnight campaign was)
  });

  it('audience preview uses local classified data only (no LinkedIn call); refresh audience adds newly classified connections', async () => {
    await syncConnections([
      { slug: 'never-n', name: 'Nora N', history: [] },
      { slug: 'reply-r', name: 'Rita R', history: [{ direction: 'outbound', text: 'Hi Rita', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Sure', sentAt: hoursAgo(100) }] },
      { slug: 'opt-o', name: 'Otto O', history: [{ direction: 'outbound', text: 'Hi Otto', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Not interested, please stop.', sentAt: hoursAgo(200) }] }
    ]);
    const callsBefore = h.provider.historyCalls.length;
    const preview = h.ctx.campaigns.previewAudience();
    expect(preview).toMatchObject({ audienceType: 'EXISTING_CONNECTIONS', totalAvailable: 3, classified: 3, neverContacted: 1, inboundReply: 1, optedOut: 1, needsReview: 0 });
    expect(h.provider.historyCalls).toHaveLength(callsBefore);
    const c = h.ctx.campaigns.create({ name: 'A' });
    expect(h.ctx.campaignRepo.memberCount(c.id)).toBe(3);
    await syncConnections([{ slug: 'new-w', name: 'Wes W', history: [] }]);
    expect(h.ctx.campaigns.refreshAudience(c.id)).toEqual({ added: 1, audienceCount: 4 });
    expect(acts()).toContain('CAMPAIGN_AUDIENCE_REFRESHED');
  });

  it('classification routes members: never contacted -> ELIGIBLE, replied/active -> approval, opted out -> never, unclear -> review', async () => {
    await syncConnections([
      { slug: 'never-n', name: 'Nora N', history: [] },
      { slug: 'reply-r', name: 'Rita R', history: [{ direction: 'outbound', text: 'Hi Rita', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Sure, send details', sentAt: hoursAgo(120) }] },
      { slug: 'active-a', name: 'Ada A', history: [{ direction: 'outbound', text: 'Hi Ada', sentAt: hoursAgo(30) }, { direction: 'inbound', text: 'Yes, tell me more', sentAt: hoursAgo(5) }] },
      { slug: 'opt-o', name: 'Otto O', history: [{ direction: 'outbound', text: 'Hi Otto', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Not interested, please stop.', sentAt: hoursAgo(200) }] },
      { slug: 'unclear-u', name: 'Uma U', history: [{ direction: 'outbound', text: 'Hi Uma', sentAt: hoursAgo(100) }, { direction: null as unknown as 'inbound', text: '???', sentAt: hoursAgo(50) }] },
      { slug: 'noreply-x', name: 'Xan X', history: [{ direction: 'outbound', text: 'Hi Xan, earlier note', sentAt: hoursAgo(200) }] }
    ]);
    const c = h.ctx.campaigns.create({ name: 'Routing' });
    h.ctx.campaigns.refreshMemberStates(c.id);
    const byName = Object.fromEntries(h.ctx.campaigns.members(c.id).map((m) => [m.prospect!.fullName, m.state]));
    expect(byName).toEqual({ 'Nora N': 'ELIGIBLE', 'Rita R': 'WAITING_FOR_APPROVAL', 'Ada A': 'WAITING_FOR_APPROVAL', 'Otto O': 'OPTED_OUT', 'Uma U': 'NEEDS_REVIEW', 'Xan X': 'WAITING_FOR_REPLY' });
    const m = h.ctx.campaigns.metrics(c.id);
    expect(m).toMatchObject({ audienceCount: 6, replies: 2, pendingApprovals: 2, optedOut: 1, needsReview: 1, queued: 0, status: 'DRAFT', dailyLimit: 50, currentRampDay: 1 });

    // Running the campaign: only Nora is ever drafted/sent; the others are never touched by the scheduler.
    const started = await h.ctx.campaigns.start(c.id);
    expect(started.ok).toBe(true);
    h.ctx.campaigns.updateSchedule(c.id, { autoSendFirstMessage: true });
    h.groq.queue.push(FakeGroq.goodDraft({ message: FakeGroq.goodDraft().message.replace('Hi Jane', 'Hi Nora') }));
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls.map((s) => s.target.expectedFirstName)).toEqual(['Nora']);
    expect(h.ctx.campaigns.listSendable(c.id, 10)).toHaveLength(0);
    expect(h.ctx.campaigns.listNeedingDraft(c.id, 10)).toHaveLength(0);
  });
});

describe('deriveMemberState (pure)', () => {
  const base = { prospect: { status: 'new' as const, conversationStage: 0, doNotContact: false, requiresReview: false }, connection: null, firstMessageStatus: null, hasOutboundInSendPath: false, hasUncertainOutbound: false, unansweredInbound: false, followUpCandidateStatus: null, followUpAutoSend: false, conversationStatus: null };
  it('covers every branch', () => {
    expect(deriveMemberState(base).state).toBe('ELIGIBLE');
    expect(deriveMemberState({ ...base, firstMessageStatus: 'draft' }).state).toBe('QUEUED');
    expect(deriveMemberState({ ...base, firstMessageStatus: 'rejected' })).toMatchObject({ state: 'NEEDS_REVIEW', reason: expect.stringMatching(/rejected/) });
    expect(deriveMemberState({ ...base, firstMessageStatus: 'failed' }).state).toBe('NEEDS_REVIEW');
    expect(deriveMemberState({ ...base, firstMessageStatus: 'sending', hasOutboundInSendPath: true }).state).toBe('ACTIVE');
    expect(deriveMemberState({ ...base, hasUncertainOutbound: true }).state).toBe('NEEDS_REVIEW');
    expect(deriveMemberState({ ...base, prospect: { ...base.prospect, doNotContact: true } }).state).toBe('OPTED_OUT');
    expect(deriveMemberState({ ...base, connection: { conversationState: 'OPTED_OUT', doNotContact: false } }).state).toBe('OPTED_OUT');
    expect(deriveMemberState({ ...base, connection: { conversationState: 'UNCLEAR', doNotContact: false } }).state).toBe('NEEDS_REVIEW');
    expect(deriveMemberState({ ...base, connection: { conversationState: 'INBOUND_REPLY', doNotContact: false } }).state).toBe('WAITING_FOR_APPROVAL');
    expect(deriveMemberState({ ...base, connection: { conversationState: 'OUTBOUND_NO_REPLY', doNotContact: false } }).state).toBe('NEEDS_REVIEW');
    expect(deriveMemberState({ ...base, prospect: { ...base.prospect, status: 'archived' } }).state).toBe('SKIPPED');
    const sent = { ...base, prospect: { ...base.prospect, status: 'messaged' as const, conversationStage: 1 }, firstMessageStatus: 'sent' as const };
    expect(deriveMemberState(sent).state).toBe('WAITING_FOR_REPLY');
    expect(deriveMemberState({ ...sent, unansweredInbound: true }).state).toBe('WAITING_FOR_APPROVAL');
    expect(deriveMemberState({ ...sent, followUpCandidateStatus: 'DRAFTED' }).state).toBe('WAITING_FOR_APPROVAL');
    expect(deriveMemberState({ ...sent, followUpCandidateStatus: 'REQUIRES_REVIEW' }).state).toBe('NEEDS_REVIEW');
    expect(deriveMemberState({ ...sent, conversationStatus: 'closed' }).state).toBe('COMPLETED');
  });
});

describe('campaign lifecycle: start / pause / resume / restart / safety stop', () => {
  it('start refuses without eligible prospects or without a healthy LinkedIn; a good start sets RUNNING, startedAt and ramp Day 1 = today (not the global ramp day)', async () => {
    // The global ramp started earlier (Day 2 today); the campaign must still begin at Day 1 = 50.
    h.ctx.settings.update({ messageRampStartDate: '2026-09-13' });
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).currentRampDay).toBe(2);
    const empty = h.ctx.campaigns.create({ name: 'Empty' });
    const refused = await h.ctx.campaigns.start(empty.id);
    expect(refused.ok).toBe(false);
    expect(refused.problems.join(' ')).toMatch(/no eligible prospects/);
    expect(h.ctx.campaigns.get(empty.id).status).toBe('DRAFT');
    expect(acts()).toContain('CAMPAIGN_START_REFUSED');

    const id = await prospectWithDraft(h);
    h.ctx.campaigns.addProspects(empty.id, [id]);
    await h.ctx.linkedinSession.closeBrowser();
    h.provider.state = 'LOGIN_REQUIRED';
    const notConnected = await h.ctx.campaigns.start(empty.id);
    expect(notConnected.ok).toBe(false);
    expect(notConnected.problems.join(' ')).toMatch(/LinkedIn is LOGIN_REQUIRED/);
    await connect(h);

    const ok = await h.ctx.campaigns.start(empty.id);
    expect(ok.ok).toBe(true);
    expect(ok.campaign).toMatchObject({ status: 'RUNNING', rampStartDate: '2026-09-14' });
    expect(ok.campaign.startedAt).toBe(h.clock.now.toISOString());
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp).toMatchObject({ scheduleSource: 'campaign', campaignId: empty.id, currentRampDay: 1, dailyMessageLimit: 50, rampStartDate: '2026-09-14' });
    expect(h.ctx.settings.get('messageRampStartDate')).toBe('2026-09-13'); // global history untouched
    expect(h.provider.sendCalls).toHaveLength(0); // starting never bursts
    expect(h.ctx.scheduler.getStatus()).toMatchObject({ enabled: true, campaignId: empty.id });
    expect(() => h.ctx.campaigns.create({ name: 'Second' })).not.toThrow();
    await expect(h.ctx.campaigns.start(h.ctx.campaigns.create({ name: 'Third' }).id)).rejects.toThrow(/only one campaign can be live/);
  });

  it('ramp: Day 1 = 50, Day 2 = 60, Day 3 = 70, Day 4 = 80, Day 5 = 90, Day 6+ = 100; the campaign maximum and the global ceiling cap it', async () => {
    await prospectWithDraft(h);
    const c = await startCampaign(h);
    const limits: number[] = [];
    for (let day = 0; day < 8; day++) {
      h.clock.set(new Date(Date.parse(NOON_DUBAI) + day * 86_400_000).toISOString());
      limits.push(h.ctx.dailyCounter.getStatus(h.clock.now).dailyMessageLimit);
    }
    expect(limits).toEqual([50, 60, 70, 80, 90, 100, 100, 100]);
    h.ctx.campaigns.updateSchedule(c.id, { rampMaximum: 75 });
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).dailyMessageLimit).toBe(75);
    h.ctx.settings.update({ maxFirstMessagesPerDay: 40, messageRampMaximum: 40, messageRampStartLimit: 40 });
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).dailyMessageLimit).toBe(40); // global ceiling wins
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).hardDailyCeiling).toBe(100);
  });

  it('pause blocks scheduled AND manual sends for members, keeps the queue; resume re-checks LinkedIn and continues at normal pace (no burst)', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 600 });
    const a = await prospectWithDraft(h);
    const b = await prospectWithDraft(h, person('bob-b', 'Bob'));
    const c = await startCampaign(h, { autoSend: true });
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);

    const paused = h.ctx.campaigns.pause(c.id);
    expect(paused.status).toBe('PAUSED');
    expect(paused.pausedAt).not.toBeNull();
    h.clock.advance(3 * 3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toBe('No running campaign.');
    const manual = await h.ctx.sending.sendFirstMessage(b, 'manual');
    expect(manual.outcome).toBe('BLOCKED');
    expect(manual.code).toBe('CAMPAIGN_NOT_RUNNING');
    expect(h.ctx.messageRepo.currentFirstMessage(b)?.status).toBe('draft'); // queue kept
    expect(h.ctx.campaignRepo.member(c.id, b)?.state).toBe('QUEUED');
    expect(() => h.ctx.campaigns.pause(c.id)).toThrow(CampaignStateError);

    // Resume with LinkedIn unhealthy is refused and the campaign stays PAUSED.
    await h.ctx.linkedinSession.closeBrowser();
    h.provider.state = 'LOGIN_REQUIRED';
    const refused = await h.ctx.campaigns.resume(c.id);
    expect(refused.ok).toBe(false);
    expect(h.ctx.campaigns.get(c.id).status).toBe('PAUSED');
    await connect(h);
    const resumed = await h.ctx.campaigns.resume(c.id);
    expect(resumed.ok).toBe(true);
    expect(resumed.campaign.status).toBe('RUNNING');

    // No catch-up: three hours of "missed" sends do not turn into a burst - one send per cycle, paced.
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/No sendable drafts|Pacing/);
    expect(h.ctx.prospects.get(a).conversationStage).toBe(1);
  });

  it('restart: RUNNING survives and waits for the health check before sending; PAUSED stays PAUSED; a stale schedulerEnabled setting cannot send', async () => {
    await prospectWithDraft(h);
    const b = await prospectWithDraft(h, person('bob-b', 'Bob'));
    const c = await startCampaign(h, { autoSend: true });
    h.ctx.settings.update({ schedulerEnabled: true }); // legacy switch left on: must be irrelevant
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);

    // --- restart while RUNNING
    let ctx = h.restart();
    expect(ctx.campaigns.get(c.id).status).toBe('RUNNING');
    expect(ctx.campaigns.restoreAfterRestart()?.id).toBe(c.id);
    expect(ctx.activity.list({ limit: 5, offset: 0, category: 'campaign' }).items[0].action).toBe('CAMPAIGN_RESTORED');
    // Browser not open / not checked yet: the scheduler must not send.
    h.clock.advance(3_600_000);
    await ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0); // fresh fake provider after restart: nothing sent
    expect(ctx.scheduler.getStatus().lastCycleSummary).toMatch(/waiting for the health check/);
    // Health check passes -> sending may continue.
    await connect(h);
    await ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.provider.sendCalls[0].target.expectedFirstName).toBe('Bob');
    expect(ctx.prospects.get(b).conversationStage).toBe(1);

    // --- restart while PAUSED
    ctx.campaigns.pause(c.id);
    ctx = h.restart();
    expect(ctx.campaigns.get(c.id).status).toBe('PAUSED');
    expect(ctx.campaigns.restoreAfterRestart()).toBeNull();
    await connect(h);
    const extra = await prospectWithDraft(h, person('carol-c', 'Carol'));
    ctx.campaigns.addProspects(c.id, [extra]);
    h.clock.advance(3_600_000);
    await ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(ctx.scheduler.getStatus().lastCycleSummary).toBe('No running campaign.');
    expect(ctx.scheduler.getStatus().enabled).toBe(false);
  });

  it('editing the schedule while RUNNING is explicit, logged and affects future sends only; an outside-hours schedule keeps RUNNING and waits', async () => {
    await prospectWithDraft(h);
    const c = await startCampaign(h, { autoSend: true });
    h.ctx.campaigns.updateSchedule(c.id, { activeHoursStart: '13:00', activeHoursEnd: '14:00' }); // 12:00 Dubai is now outside
    expect(acts()).toContain('CAMPAIGN_UPDATED');
    const updated = h.ctx.activity.list({ limit: 5, offset: 0, category: 'campaign' }).items.find((a) => a.action === 'CAMPAIGN_UPDATED')!;
    expect(updated.summary).toMatch(/affects future sends only/);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.campaigns.get(c.id).status).toBe('RUNNING');
    expect(h.ctx.campaigns.metrics(c.id).withinActiveHours).toBe(false);
    expect(h.ctx.campaigns.metrics(c.id).nextEligibleSendAt).toBe('2026-09-14T09:00:00.000Z'); // the next opening: 13:00 Dubai today
    h.clock.set('2026-09-14T09:30:00.000Z'); // 13:30 Dubai
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(() => h.ctx.campaigns.updateSchedule(c.id, { activeHoursStart: '15:00', activeHoursEnd: '15:00' })).toThrow(ValidationError);
    expect(() => h.ctx.campaigns.updateSchedule(c.id, { rampMaximum: 500 })).toThrow(ValidationError);
    h.ctx.campaigns.updateSchedule(c.id, { businessTimezone: 'Asia/Karachi' });
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).businessTimezone).toBe('Asia/Karachi');
  });

  it('a LinkedIn challenge / paused session turns a RUNNING campaign into SAFETY_STOPPED; nothing sends until the operator resumes after a healthy check', async () => {
    await prospectWithDraft(h);
    const b = await prospectWithDraft(h, person('bob-b', 'Bob'));
    const c = await startCampaign(h, { autoSend: true });
    h.provider.state = 'CAPTCHA';
    await h.ctx.linkedinSession.checkConnection();
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    const stopped = h.ctx.campaigns.get(c.id);
    expect(stopped.status).toBe('SAFETY_STOPPED');
    expect(stopped.safetyStopReason).toMatch(/CAPTCHA/);
    expect(acts()).toContain('CAMPAIGN_SAFETY_STOPPED');
    expect((await h.ctx.sending.sendFirstMessage(b, 'manual')).code).toMatch(/LINKEDIN_CAPTCHA|CAMPAIGN_NOT_RUNNING|SESSION_PAUSED/);
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toBe('No running campaign.');

    // Still unhealthy: resume refused. Healthy again (and pauseAutomation cleared by the operator): resume works.
    expect((await h.ctx.campaigns.resume(c.id)).ok).toBe(false);
    h.provider.state = 'CONNECTED';
    h.ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');
    await h.ctx.linkedinSession.checkConnection();
    const resumed = await h.ctx.campaigns.resume(c.id);
    expect(resumed.ok).toBe(true);
    expect(resumed.campaign.safetyStopReason).toBeNull();
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
  });

  it('a challenge reported by the send path itself also safety-stops the campaign', async () => {
    await prospectWithDraft(h);
    const c = await startCampaign(h, { autoSend: true });
    h.provider.stateDuringSend = 'CHECKPOINT';
    h.provider.sendScript = () => h.provider.blocked('LINKEDIN_CHECKPOINT');
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.campaigns.get(c.id).status).toBe('SAFETY_STOPPED');
    expect(h.ctx.campaigns.get(c.id).safetyStopReason).toMatch(/CHECKPOINT/);
  });
});

describe('campaign allowance display (sent / limit / remaining)', () => {
  it('DRAFT campaign on Day 1: 0/50 => 50 remaining; status never zeroes the allowance', async () => {
    h.ctx.settings.update({ messageRampStartDate: '2026-09-13' }); // global ramp is on Day 2 (60): irrelevant to the draft campaign's own Day 1
    await prospectWithDraft(h);
    const c = h.ctx.campaigns.create({ name: 'Draft' });
    expect(h.ctx.campaigns.metrics(c.id)).toMatchObject({ status: 'DRAFT', sentToday: 0, dailyLimit: 50, remainingToday: 50, currentRampDay: 1 });
    expect(h.ctx.campaigns.list()[0]).toMatchObject({ sentToday: 0, dailyLimit: 50 });
  });

  it('RUNNING campaign: 0/50 => 50, 1/50 => 49, 50/50 => 0, never below 0; Day 2 0/60 => 60', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 30 });
    await prospectWithDraft(h);
    const c = await startCampaign(h, { autoSend: false });
    expect(h.ctx.campaigns.metrics(c.id)).toMatchObject({ status: 'RUNNING', sentToday: 0, dailyLimit: 50, remainingToday: 50, currentRampDay: 1 });

    // One real confirmed send through the guarded path -> 1/50, 49 remaining (global count, shared with manual sends).
    const id = h.ctx.prospects.list({ limit: 10, offset: 0 }).items[0].id;
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).outcome).toBe('CONFIRMED');
    expect(h.ctx.campaigns.metrics(c.id)).toMatchObject({ sentToday: 1, dailyLimit: 50, remainingToday: 49 });

    // At the cap (49 more confirmed sends recorded via the counter repository, as the send path does): 50/50 => 0.
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    for (let i = 0; i < 49; i++) {
      h.clock.advance(31_000);
      h.ctx.counterRepo.recordConfirmedSend(ramp.businessDate, h.clock.now.toISOString());
    }
    expect(h.ctx.campaigns.metrics(c.id)).toMatchObject({ sentToday: 50, dailyLimit: 50, remainingToday: 0 });
    // Over the cap can only happen if the counter is pushed past it (it cannot via the send path); remaining still floors at 0.
    h.ctx.counterRepo.recordConfirmedSend(ramp.businessDate, h.clock.now.toISOString());
    expect(h.ctx.campaigns.metrics(c.id).remainingToday).toBe(0);
    expect(h.ctx.campaigns.metrics(c.id).remainingToday).toBeGreaterThanOrEqual(0);

    // Next business day = ramp Day 2: 0/60 => 60 remaining.
    h.clock.set(new Date(Date.parse(NOON_DUBAI) + 86_400_000).toISOString());
    expect(h.ctx.campaigns.metrics(c.id)).toMatchObject({ sentToday: 0, dailyLimit: 60, remainingToday: 60, currentRampDay: 2 });
  });

  it('the global hard ceiling still caps the displayed allowance for draft and running campaigns', async () => {
    await prospectWithDraft(h);
    const draft = h.ctx.campaigns.create({ name: 'Draft', rampStartLimit: 100, rampMaximum: 100 });
    h.ctx.settings.update({ maxFirstMessagesPerDay: 30, messageRampMaximum: 30, messageRampStartLimit: 30 });
    expect(h.ctx.campaigns.metrics(draft.id)).toMatchObject({ dailyLimit: 30, remainingToday: 30 });
    h.ctx.campaigns.addProspects(draft.id, h.ctx.prospects.list({ limit: 10, offset: 0 }).items.map((p) => p.id));
    expect((await h.ctx.campaigns.start(draft.id)).ok).toBe(true);
    expect(h.ctx.campaigns.metrics(draft.id)).toMatchObject({ status: 'RUNNING', dailyLimit: 30, remainingToday: 30, currentRampDay: 1 });
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).hardDailyCeiling).toBe(100);
  });
});

describe('campaign + existing protections', () => {
  it('a rejected draft keeps the prospect (NEEDS_REVIEW), is never auto-regenerated or sent, and a deliberate fresh draft brings it back to QUEUED', async () => {
    const id = await prospectWithDraft(h);
    const c = await startCampaign(h, { autoSend: true });
    h.ctx.firstMessages.rejectCurrentDraft(id, 'OUTREACH_STRATEGY_CHANGED', 'Withdrawn.');
    h.ctx.campaigns.refreshMemberStates(c.id);
    expect(h.ctx.campaignRepo.member(c.id, id)).toMatchObject({ state: 'NEEDS_REVIEW', stateReason: expect.stringMatching(/rejected/) });
    await h.ctx.scheduler.runCycle();
    await h.ctx.scheduler.runCycle();
    expect(h.groq.calls).toHaveLength(1); // only the original draft; no automatic regeneration loop
    expect(h.provider.sendCalls).toHaveLength(0);
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('DRAFT_NOT_SENDABLE');
    expect(h.ctx.messageRepo.listVersions(id).map((v) => v.status)).toEqual(['rejected']);

    // Deliberate operator action: a fresh draft (v2) through the normal path.
    h.groq.queue.push(FakeGroq.goodDraft({ message: 'Hi Jane, we are connected here but have not properly spoken before. Hope all is going well on your side?' }));
    const v2 = await h.ctx.firstMessages.draft(id);
    expect(v2.version).toBe(2);
    h.ctx.campaigns.refreshMemberStates(c.id);
    expect(h.ctx.campaignRepo.member(c.id, id)?.state).toBe('QUEUED');
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.provider.sendCalls[0].body).toBe(v2.messageText); // never the rejected body
    expect(h.ctx.messageRepo.listVersions(id).map((v) => [v.version, v.status])).toEqual([
      [2, 'sent'],
      [1, 'rejected']
    ]);
    expect(h.ctx.messageRepo.get(v2.id)?.id).toBe(v2.id);
    expect(h.ctx.campaignRepo.confirmedSends(c.id)).toBe(1);
  });

  it('stage-0 validator, duplicate/fingerprint protection, UNCERTAIN handling and the global counter all still apply inside a campaign', async () => {
    const id = await prospectWithDraft(h);
    const c = await startCampaign(h, { autoSend: true });
    // Validator: a pitch from the model is rejected inside the campaign flow too.
    const bob = h.ctx.prospects.create(person('bob-b', 'Bob')).id;
    h.ctx.campaigns.addProspects(c.id, [bob]);
    const pitch = FakeGroq.goodDraft({ message: 'Hi Bob, I help founders streamline lead generation. Open to a quick call?' });
    h.groq.queue.push(pitch, pitch);
    await h.ctx.scheduler.runCycle(); // drafting Bob fails (2 attempts), Jane is sent
    expect(h.ctx.messageRepo.currentFirstMessage(bob)).toBeNull();
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.activity.list({ limit: 50, offset: 0 }).items.filter((a) => a.action === 'FIRST_MESSAGE_DRAFT_REJECTED')).toHaveLength(2);

    // Duplicate protection: the sent draft cannot go again, by scheduler or manually.
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).outcome).toBe('BLOCKED');
    expect(h.ctx.prospects.get(id).conversationStage).toBe(1);
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(1);
    expect(ramp.firstMessagesSentToday).toBe(1);
    expect(ramp.followUpsSentToday).toBe(0);
    expect(h.ctx.campaigns.metrics(c.id)).toMatchObject({ sentToday: 1, firstMessagesSentToday: 1, followUpsSentToday: 0, campaignConfirmedSends: 1 });

    // UNCERTAIN: never retried, campaign member becomes NEEDS_REVIEW, scheduler halts.
    const una = await prospectWithDraft(h, person('una-u', 'Una'));
    h.ctx.campaigns.addProspects(c.id, [una]);
    h.provider.sendScript = () => h.provider.uncertain();
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.messageRepo.currentFirstMessage(una)?.status).toBe('uncertain');
    expect(h.ctx.scheduler.isHalted()).toBe(true);
    h.provider.sendScript = () => h.provider.confirmed();
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2); // the uncertain one was never re-sent
    h.ctx.campaigns.refreshMemberStates(c.id);
    expect(h.ctx.campaignRepo.member(c.id, una)?.state).toBe('NEEDS_REVIEW');
  });

  it('message 2+ keeps the approval requirement: the campaign never auto-sends a follow-up and requireApprovalAfterFirstMessage is locked on', async () => {
    const c = h.ctx.campaigns.create({ name: 'Locked' });
    expect(c.requireApprovalAfterFirstMessage).toBe(true);
    expect(h.ctx.campaigns.updateSchedule(c.id, { name: 'Locked 2' }).requireApprovalAfterFirstMessage).toBe(true);
    await syncConnections([{ slug: 'noreply-x', name: 'Xan X', history: [{ direction: 'outbound', text: 'Hi Xan, earlier note', sentAt: hoursAgo(200) }] }, { slug: 'never-n', name: 'Nora N', history: [] }]);
    h.ctx.settings.update({ followUpMinimumHoursAfterOutbound: 1 });
    const cand = h.ctx.followUpRepo.list({ limit: 10, offset: 0 }).items[0];
    expect(cand).toBeDefined();
    h.groq.queue.push({ message: 'Hi Xan, one quick thought: happy to share more or leave it here if it is not a priority.', followupStyle: 'value-add', reasoningSummary: 'x' });
    await h.ctx.followUps.draft(cand.id);
    h.ctx.campaigns.refreshAudience(c.id);
    await h.ctx.campaigns.start(c.id);
    h.ctx.campaigns.updateSchedule(c.id, { autoSendFirstMessage: true });
    h.groq.queue.push(FakeGroq.goodDraft({ message: FakeGroq.goodDraft().message.replace('Hi Jane', 'Hi Nora') }));
    await h.ctx.scheduler.runCycle();
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls.map((s) => s.target.expectedFirstName)).toEqual(['Nora']); // Xan's follow-up waits for approval
    expect(h.ctx.followUpRepo.get(cand.id)?.status).toBe('DRAFTED');
    expect(h.ctx.campaigns.members(c.id).find((m) => m.prospect?.fullName === 'Xan X')?.state).toBe('WAITING_FOR_APPROVAL');
  });

  it('list() summarises each campaign for the client view; stop() ends a campaign; edits are refused afterwards', async () => {
    await prospectWithDraft(h);
    const c = await startCampaign(h, { autoSend: true, name: 'Live' });
    const draft = h.ctx.campaigns.create({ name: 'Later' });
    await h.ctx.scheduler.runCycle();
    const items = h.ctx.campaigns.list();
    expect(items.map((i) => [i.name, i.status, i.sentToday, i.dailyLimit, i.audienceCount])).toEqual([
      ['Later', 'DRAFT', 1, 50, 0], // sent-today is the global count (shared cap); Jane is a manual prospect, so the auto-audience is empty
      ['Live', 'RUNNING', 1, 50, 1]
    ]);
    expect(h.ctx.campaigns.stop(c.id).status).toBe('STOPPED');
    expect(() => h.ctx.campaigns.updateSchedule(c.id, { name: 'x' })).toThrow(CampaignStateError);
    expect(h.ctx.campaigns.getLive()).toBeNull();
    h.ctx.campaigns.addProspects(draft.id, [await prospectWithDraft(h, person('bob-b', 'Bob'))]);
    expect((await h.ctx.campaigns.start(draft.id)).ok).toBe(true); // the slot is free again
  });
});

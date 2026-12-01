import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import type { LinkedInConversationHistory, LinkedInSendTraceEntry, LinkedInThreadMessage } from '../src/core/providers';
import type { CampaignRecord } from '../src/shared/types/campaigns';
import { StaleOutboundRefreshService, type StaleOutboundRefreshDeps } from '../src/core/connections/stale-outbound-refresh.service';
import { OutreachSchedulerService } from '../src/core/scheduler/outreach-scheduler.service';
import { StaleOutboundRefreshRequestSchema } from '../src/shared/schemas/outreach.schema';
import { ValidationError } from '../src/core/errors';

/**
 * Read-only refresh of stale OUTBOUND_NO_REPLY conversations. Before it existed
 * no batch ever re-read such a thread; a reply was only noticed inside the
 * guarded send path, i.e. with a campaign RUNNING. The refresh must work while
 * the campaign is PAUSED, and must have no path to any outbound action.
 */

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
  h.provider.enforceThreadRules = true;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.cleanup();
});

const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: hoursAgo(hours) });
const inb = (text: string, hours: number | null): LinkedInThreadMessage => ({ direction: 'inbound', text, sentAt: hours === null ? null : hoursAgo(hours) });
const prospect = (slug: string) => h.ctx.prospectRepo.getByUrl(url(slug))!;
const conn = (slug: string) => h.ctx.connectionRepo.getByUrl(url(slug))!;
const allCandidates = () => h.ctx.db.prepare('SELECT id, prospect_id, stage, status FROM linkedin_followup_candidates ORDER BY id').all();
const allMessages = () => h.ctx.db.prepare('SELECT id, prospect_id, direction, send_status, body, sent_at, imported FROM linkedin_messages ORDER BY id').all();
const sentRows = () => h.ctx.db.prepare(`SELECT * FROM linkedin_messages WHERE send_status = 'sent' ORDER BY id`).all();
const replyCandidates = () => h.ctx.db.prepare('SELECT * FROM linkedin_reply_candidates').all();
const campaignStatus = (id: number) => h.ctx.campaigns.get(id).status;
const counterRows = () => h.ctx.db.prepare('SELECT business_date, messages_sent, messages_uncertain, last_message_sent_at FROM linkedin_daily_counters ORDER BY business_date').all();

const PRIOR = 'Hi Jane, we are connected here but never had a chance to chat. What are you focused on these days?';
const followUpDraft = { message: 'Hi Jane, one quick thought since we last spoke: many teams I meet in Dubai are rethinking how they qualify leads this quarter. Is that on your radar, or should I leave it here?', followupStyle: 'value-add', reasoningSummary: 'Adds one observation and makes declining easy.' };

/**
 * Sync the given threads (plus one never-contacted seed a campaign needs to start), create + start an
 * auto-follow-up campaign through the real lifecycle, then PAUSE it - the live situation.
 */
async function startedCampaignWith(histories: Record<string, LinkedInThreadMessage[]>): Promise<CampaignRecord> {
  const slugs = Object.keys(histories);
  h.provider.connectionsList = [{ profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null }, ...slugs.map((slug) => ({ profileUrl: url(slug), fullName: `Jane ${slug}`, headline: null }))];
  h.provider.histories = { 'seed-0': [], ...structuredClone(histories) };
  await h.ctx.connectionSync.runDiscoveryBatch(slugs.length + 1);
  await h.ctx.connectionSync.runHistoryBatch(slugs.length + 1);
  for (const slug of slugs) expect(conn(slug).conversationState).toBe('OUTBOUND_NO_REPLY');
  const created = h.ctx.campaigns.create({ name: 'Campaign', autoSendFirstMessage: false, autoSendFollowUps: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  h.groq.queue.unshift(FakeGroq.goodDraft());
  await h.ctx.firstMessages.draft(prospect('seed-0').id, { trigger: 'manual' });
  return started.campaign;
}

async function pausedCampaignWith(histories: Record<string, LinkedInThreadMessage[]>): Promise<CampaignRecord> {
  const created = await startedCampaignWith(histories);
  const paused = h.ctx.campaigns.pause(created.id);
  expect(paused.status).toBe('PAUSED');
  h.provider.historyCalls = [];
  return paused;
}

/** Draft the (due) generic follow-up of a prospect by hand; nothing is sent. */
async function draftFollowUp(slug: string): Promise<{ candidateId: number; draftId: number }> {
  const cand = h.ctx.followUpRepo.liveForProspect(prospect(slug).id)!;
  h.groq.queue.unshift(followUpDraft);
  const draft = await h.ctx.followUps.draft(cand.id, { trigger: 'manual' });
  expect(h.ctx.followUpRepo.get(cand.id)!.status).toBe('DRAFTED');
  return { candidateId: cand.id, draftId: draft.id };
}

/** Every outbound-capable entry point, spied: none may be reached by the refresh. */
function spyOutbound() {
  return {
    sendFirstMessage: vi.spyOn(h.ctx.sending, 'sendFirstMessage'),
    sendFollowUp: vi.spyOn(h.ctx.sending, 'sendFollowUp'),
    sendReply: vi.spyOn(h.ctx.sending, 'sendReply'),
    providerSend: vi.spyOn(h.provider, 'sendMessage'),
    runCycle: vi.spyOn(h.ctx.scheduler, 'runCycle'),
    // private in TypeScript, still a prototype method at runtime
    outboundStep: vi.spyOn(OutreachSchedulerService.prototype as unknown as { outboundStep: () => Promise<unknown> }, 'outboundStep'),
    replyDraft: vi.spyOn(h.ctx.replies, 'draft'),
    replyEnsure: vi.spyOn(h.ctx.replies, 'ensureCandidates'),
    followUpDraft: vi.spyOn(h.ctx.followUps, 'draft'),
    campaignStart: vi.spyOn(h.ctx.campaigns, 'start'),
    campaignResume: vi.spyOn(h.ctx.campaigns, 'resume')
  };
}
function expectNoOutbound(spies: ReturnType<typeof spyOutbound>, groqBefore: number): void {
  for (const [name, spy] of Object.entries(spies)) expect(spy, name).not.toHaveBeenCalled();
  expect(h.provider.sendCalls).toHaveLength(0);
  expect(h.groq.calls.length).toBe(groqBefore);
}

describe('selection: listStaleOutboundConversations', () => {
  it('selects stale OUTBOUND_NO_REPLY rows only (not fresh ones, not other states, not do-not-contact), live follow-up work first', async () => {
    await pausedCampaignWith({ 'a-old': [out(PRIOR, 300)], 'b-fresh': [out(PRIOR, 300)], 'c-dnc': [out(PRIOR, 300)], 'd-noq': [out(PRIOR, 300)] });
    // Other states are never selected.
    h.provider.connectionsList.push({ profileUrl: url('e-replied'), fullName: 'Jane e-replied', headline: null }, { profileUrl: url('f-never'), fullName: 'Jane f-never', headline: null });
    h.provider.histories['e-replied'] = [out(PRIOR, 300), inb('Hi there', 200)];
    h.provider.histories['f-never'] = [];
    await h.ctx.connectionSync.runDiscoveryBatch(10);
    await h.ctx.connectionSync.runHistoryBatch(10);
    expect(conn('e-replied').conversationState).toBe('INBOUND_REPLY');
    expect(conn('f-never').conversationState).toBe('NEVER_CONTACTED');

    h.clock.advance(30 * 3_600_000);
    h.ctx.connectionSync.classifyAndPersist(conn('b-fresh').id, h.provider.histories['b-fresh']); // read just now -> fresh
    h.ctx.connectionSync.setDoNotContact(conn('c-dnc').id, true, 'operator');
    h.ctx.followUps.skip(h.ctx.followUpRepo.liveForProspect(prospect('d-noq').id)!.id, 'operator skipped'); // no live work

    const olderThan = hoursAgo(24);
    const selected = h.ctx.connectionRepo.listStaleOutboundConversations(25, olderThan).map((c) => c.linkedinProfileUrl);
    expect(selected).toEqual([url('a-old'), url('d-noq')]); // live follow-up work first
    expect(h.ctx.connectionRepo.countStaleOutboundConversations(olderThan)).toBe(2);
    // The threshold is configurable: with 48 h nothing read 30 h ago is stale.
    expect(h.ctx.connectionRepo.listStaleOutboundConversations(25, hoursAgo(48))).toHaveLength(0);
  });
});

describe('runStaleOutboundRefresh while the campaign is PAUSED', () => {
  it('no inbound: verifies the thread, keeps the drafted follow-up intact, sends nothing, campaign stays PAUSED, fresh rows are not read', async () => {
    const campaign = await pausedCampaignWith({ 'q-quiet': [out(PRIOR, 300)], 'q-fresh': [out(PRIOR, 300)] });
    const { candidateId, draftId } = await draftFollowUp('q-quiet');
    h.clock.advance(30 * 3_600_000);
    h.ctx.connectionSync.classifyAndPersist(conn('q-fresh').id, h.provider.histories['q-fresh']);
    const messagesBefore = allMessages();
    const candidatesBefore = allCandidates();
    const countersBefore = counterRows();
    const spies = spyOutbound();
    const groqBefore = h.groq.calls.length;

    expect(campaignStatus(campaign.id)).toBe('PAUSED');
    const report = await h.ctx.staleOutboundRefresh.run();
    expect(campaignStatus(campaign.id)).toBe('PAUSED');
    expect(report.campaignsBefore).toEqual([{ id: campaign.id, status: 'PAUSED' }]);
    expect(report.campaignsAfter).toEqual([{ id: campaign.id, status: 'PAUSED' }]);

    expect(report.refused).toBeNull();
    expect(h.provider.historyCalls).toEqual(['q-quiet']); // the fresh one was not selected
    expect(report).toMatchObject({ scanned: 1, verified: 1, failed: 0, skipped: 0, newInboundDiscovered: 0, candidatesSuppressed: 0, remaining: 0 });
    expect(report.results[0]).toMatchObject({ prospectId: prospect('q-quiet').id, outcome: 'verified', reason: 'NO_CHANGE', stateBefore: 'OUTBOUND_NO_REPLY', stateAfter: 'OUTBOUND_NO_REPLY', newInbound: 0, suppressedCandidateIds: [] });

    expect(h.ctx.followUpRepo.get(candidateId)!.status).toBe('DRAFTED');
    expect(h.ctx.messageRepo.get(draftId)!.status).toBe('draft');
    expect(allMessages()).toEqual(messagesBefore);
    expect(allCandidates()).toEqual(candidatesBefore);
    expect(counterRows()).toEqual(countersBefore);
    expect(conn('q-quiet').historySyncedAt).toBe(h.clock.now.toISOString());
    expectNoOutbound(spies, groqBefore);
  });

  it('new inbound: imported, reclassified, DRAFTED generic follow-up superseded (SKIPPED / PROSPECT_HAS_REPLIED), no auto-reply even with autoReplyToInbound ON; repeated refresh is idempotent', async () => {
    const campaign = await pausedCampaignWith({ 'r-reply': [out(PRIOR, 300)], 'r-quiet': [out(PRIOR, 300)] });
    h.ctx.settings.update({ autoReplyToInbound: true });
    const replied = await draftFollowUp('r-reply');
    const quiet = await draftFollowUp('r-quiet');
    h.clock.advance(30 * 3_600_000);
    h.provider.histories['r-reply'].push(inb('Thanks Jane - what exactly do you do?', 150));
    const sentBefore = sentRows();
    const spies = spyOutbound();
    const groqBefore = h.groq.calls.length;
    const p = prospect('r-reply');

    const report = await h.ctx.staleOutboundRefresh.run();
    expect(report).toMatchObject({ scanned: 2, verified: 2, failed: 0, skipped: 0, newInboundDiscovered: 1, candidatesSuppressed: 1 });
    const r = report.results.find((x) => x.prospectId === p.id)!;
    expect(r).toMatchObject({ outcome: 'verified', reason: 'NEW_INBOUND', stateBefore: 'OUTBOUND_NO_REPLY', stateAfter: 'INBOUND_REPLY', newInbound: 1, suppressedCandidateIds: [replied.candidateId] });

    expect(h.ctx.messageRepo.countInbound(p.id)).toBe(1);
    expect(conn('r-reply').conversationState).toBe('INBOUND_REPLY');
    expect(h.ctx.prospects.get(p.id).status).toBe('replied');
    const cand = h.ctx.followUpRepo.get(replied.candidateId)!;
    expect(cand.status).toBe('SKIPPED');
    expect(cand.statusReason).toMatch(/^PROSPECT_HAS_REPLIED/);
    expect(h.ctx.messageRepo.get(replied.draftId)!.status).toBe('superseded');
    expect(h.ctx.followUps.evaluate(cand, h.ctx.prospects.get(p.id), 'manual')).toMatchObject({ eligible: false });
    // The quiet contact's draft is untouched and still the only sendable one.
    expect(h.ctx.followUpRepo.get(quiet.candidateId)!.status).toBe('DRAFTED');
    expect(h.ctx.followUps.listSendableForScheduler(() => true, 10).map((c) => c.id)).toEqual([quiet.candidateId]);

    // Reply workflow untouched: the refresh records the inbound, it does not answer it.
    expect(replyCandidates()).toHaveLength(0);
    expect(sentRows()).toEqual(sentBefore);
    expect(campaignStatus(campaign.id)).toBe('PAUSED');
    expectNoOutbound(spies, groqBefore);
    const acts = h.ctx.activity.list({ limit: 100, offset: 0, category: 'linkedin' }).items.map((a) => a.action);
    expect(acts).toContain('STALE_OUTBOUND_NEW_INBOUND');
    expect(acts).toContain('STALE_OUTBOUND_REFRESHED');

    // Idempotent: re-read the same threads again (threshold 0 = everything still OUTBOUND_NO_REPLY is due).
    const messagesAfter = allMessages();
    const candidatesAfter = allCandidates();
    h.clock.advance(60_000);
    const again = await h.ctx.staleOutboundRefresh.run({ olderThanHours: 0 });
    expect(again).toMatchObject({ scanned: 1, verified: 1, newInboundDiscovered: 0, candidatesSuppressed: 0 }); // r-reply is INBOUND_REPLY now: not selected
    expect(allMessages()).toEqual(messagesAfter);
    expect(allCandidates()).toEqual(candidatesAfter);
    // Even pushing the replied thread through the refresh persistence twice more changes nothing.
    h.ctx.connectionSync.persistRefreshedThread(conn('r-reply').id, h.provider.histories['r-reply'], null, 1);
    h.ctx.connectionSync.persistRefreshedThread(conn('r-reply').id, h.provider.histories['r-reply'], null, 1);
    expect(allMessages()).toEqual(messagesAfter);
    expect(allCandidates()).toEqual(candidatesAfter);
    expect(replyCandidates()).toHaveLength(0);
    expectNoOutbound(spies, groqBefore);
  });

  it('an inbound with a NULL timestamp still counts; a reply found EARLIER in the thread (our message still last) also closes the live follow-up', async () => {
    await pausedCampaignWith({ 'n-untimed': [out(PRIOR, 300)], 'n-earlier': [out(PRIOR, 300)] });
    const untimed = h.ctx.followUpRepo.liveForProspect(prospect('n-untimed').id)!;
    const earlier = await draftFollowUp('n-earlier');
    h.clock.advance(30 * 3_600_000);
    h.provider.histories['n-untimed'].push(inb('Hello Jane', null));
    h.provider.histories['n-earlier'] = [out('Hi Jane, a first hello from months ago.', 2000), inb('Hi! Nice to connect.', 1900), out(PRIOR, 330)];

    const report = await h.ctx.staleOutboundRefresh.run();
    expect(report).toMatchObject({ verified: 2, newInboundDiscovered: 2, candidatesSuppressed: 2 });
    expect(h.ctx.messageRepo.countInbound(prospect('n-untimed').id)).toBe(1);
    expect(h.ctx.messageRepo.lastInbound(prospect('n-untimed').id)!.sentAt).toBeNull();
    expect(h.ctx.followUpRepo.get(untimed.id)!.status).toBe('SKIPPED');
    expect(conn('n-earlier').conversationState).toBe('OUTBOUND_NO_REPLY'); // the classifier still says "our message is last"...
    expect(h.ctx.followUpRepo.get(earlier.candidateId)!.status).toBe('SKIPPED'); // ...but the invariant closes the generic follow-up
    expect(h.ctx.messageRepo.get(earlier.draftId)!.status).toBe('superseded');
    expect(report.results.find((r) => r.prospectId === prospect('n-earlier').id)!.reason).toBe('NEW_INBOUND');

    // Still OUTBOUND_NO_REPLY, so it is selected again later - and nothing more happens (no new row of any kind).
    const messagesAfter = allMessages();
    const candidatesAfter = allCandidates();
    h.clock.advance(30 * 3_600_000);
    const again = await h.ctx.staleOutboundRefresh.run();
    expect(again.results.map((r) => r.prospectId)).toEqual([prospect('n-earlier').id]);
    expect(again).toMatchObject({ verified: 1, newInboundDiscovered: 0, candidatesSuppressed: 0 });
    expect(allMessages()).toEqual(messagesAfter);
    expect(allCandidates()).toEqual(candidatesAfter);
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('never revives or duplicates candidate rows: an operator-skipped follow-up stays SKIPPED and no new row is inserted on repeated refreshes', async () => {
    await pausedCampaignWith({ 's-skip': [out(PRIOR, 300)] });
    const cand = h.ctx.followUpRepo.liveForProspect(prospect('s-skip').id)!;
    h.ctx.followUps.skip(cand.id, 'operator decided');
    const before = allCandidates();
    for (let i = 0; i < 3; i++) {
      h.clock.advance(30 * 3_600_000);
      const report = await h.ctx.staleOutboundRefresh.run();
      expect(report).toMatchObject({ scanned: 1, verified: 1 });
    }
    expect(allCandidates()).toEqual(before);
    expect(h.ctx.followUpRepo.get(cand.id)!.status).toBe('SKIPPED');
  });
});

describe('app-sent history and SENT rows', () => {
  it('re-reading a thread that contains the app\'s own sent follow-up does not import a second copy, the stage does not move, SENT rows are byte-identical', async () => {
    const created = await startedCampaignWith({ 'app-0': [out(PRIOR, 300)] });
    h.groq.queue.push(followUpDraft);
    h.clock.advance(60 * 60_000);
    await h.ctx.scheduler.runCycle();
    const sends = h.provider.sendCalls.filter((c) => c.options.mode === 'FOLLOW_UP');
    expect(sends).toHaveLength(1);
    h.ctx.campaigns.pause(created.id);
    // LinkedIn now shows the follow-up the app sent (typed with the same text, whitespace may differ).
    h.provider.histories['app-0'].push(out(`${sends[0].body}\n`, 0));
    const p = prospect('app-0');
    const stageBefore = h.ctx.prospects.get(p.id).conversationStage;
    expect(stageBefore).toBe(2);
    const sentBefore = sentRows();
    h.provider.sendCalls = [];

    h.clock.advance(30 * 3_600_000);
    const report = await h.ctx.staleOutboundRefresh.run();
    expect(report).toMatchObject({ verified: 1, newInboundDiscovered: 0 });
    expect(sentRows()).toEqual(sentBefore); // nothing added, nothing altered
    expect(h.ctx.messageRepo.countConfirmedOutbound(p.id)).toBe(2);
    expect(h.ctx.prospects.get(p.id).conversationStage).toBe(stageBefore);
    expect(campaignStatus(created.id)).toBe('PAUSED');
    expect(h.provider.sendCalls).toHaveLength(0);
  });
});

describe('failures and untrustworthy reads are handled per prospect, conservatively', () => {
  it('a thread-read failure affects only that prospect; the batch continues; nothing is written for it and it stays due', async () => {
    await pausedCampaignWith({ 'f-1': [out(PRIOR, 300)], 'f-2': [out(PRIOR, 300)], 'f-3': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    h.provider.historyFailures = { 'f-2': 'COMPOSER_NOT_FOUND' };
    h.provider.histories['f-3'].push(inb('Hi Jane!', 150));
    const f2Before = conn('f-2');

    const report = await h.ctx.staleOutboundRefresh.run();
    expect(h.provider.historyCalls).toEqual(['f-1', 'f-2', 'f-3']);
    expect(report).toMatchObject({ scanned: 3, verified: 2, failed: 1, skipped: 0, newInboundDiscovered: 1, stoppedReason: null, remaining: 1 });
    expect(report.results.find((r) => r.prospectId === f2Before.prospectId)).toMatchObject({ outcome: 'failed', reason: 'READ_FAILED:COMPOSER_NOT_FOUND', stateAfter: 'OUTBOUND_NO_REPLY' });
    expect(conn('f-2')).toEqual(f2Before);
    expect(conn('f-3').conversationState).toBe('INBOUND_REPLY');
    expect(h.ctx.connectionSync.getStatus().status).not.toBe('paused'); // the sync loop state is not touched either
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('unsettled, empty-contradicting and unattributable reads write no messages; contradicting / ambiguous ones park the prospect for review', async () => {
    await pausedCampaignWith({ 'u-unsettled': [out(PRIOR, 300)], 'u-empty': [out(PRIOR, 300)], 'u-group': [out(PRIOR, 300)] });
    const messagesBefore = allMessages();
    h.clock.advance(30 * 3_600_000);
    h.provider.histories['u-unsettled'] = [];
    h.provider.historySettled = { 'u-unsettled': false };
    h.provider.histories['u-empty'] = [];
    h.provider.histories['u-group'] = [out(PRIOR, 330), { direction: null, text: 'Someone else in a group thread', sentAt: hoursAgo(2) }];

    const report = await h.ctx.staleOutboundRefresh.run();
    expect(report).toMatchObject({ scanned: 3, verified: 0, failed: 0, skipped: 3, newInboundDiscovered: 0, candidatesSuppressed: 0, remaining: 3 });
    const byReason = Object.fromEntries(report.results.map((r) => [r.name, r.reason]));
    expect(byReason).toEqual({ 'Jane u-unsettled': 'HISTORY_UNSETTLED', 'Jane u-empty': 'HISTORY_CONTRADICTION', 'Jane u-group': 'AMBIGUOUS_THREAD' });
    expect(allMessages()).toEqual(messagesBefore);
    for (const slug of ['u-unsettled', 'u-empty', 'u-group']) expect(conn(slug).conversationState).toBe('OUTBOUND_NO_REPLY'); // never downgraded
    expect(h.ctx.prospects.get(prospect('u-unsettled').id).requiresReview).toBe(false); // transient: just retried next time
    expect(h.ctx.prospects.get(prospect('u-empty').id).requiresReview).toBe(true);
    expect(h.ctx.prospects.get(prospect('u-group').id).requiresReview).toBe(true);
    // Parked prospects cannot be drafted or sent by the scheduler.
    expect(h.ctx.followUps.listSendableForScheduler(() => true, 10).map((c) => c.prospectId)).not.toContain(prospect('u-empty').id);
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('a LinkedIn challenge mid-batch stops the batch; the rest are skipped unread', async () => {
    await pausedCampaignWith({ 'c-1': [out(PRIOR, 300)], 'c-2': [out(PRIOR, 300)], 'c-3': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    const read = h.provider.getConversationHistory.bind(h.provider);
    vi.spyOn(h.provider, 'getConversationHistory').mockImplementation(async (target) => {
      const result = await read(target);
      h.provider.state = 'CHECKPOINT'; // the first read goes through, then LinkedIn challenges
      return result;
    });
    const report = await h.ctx.staleOutboundRefresh.run();
    expect(h.provider.historyCalls).toEqual(['c-1', 'c-2']);
    expect(report.stoppedReason).toMatch(/CHECKPOINT/);
    expect(report.results.map((r) => r.reason)).toEqual(['NO_CHANGE', 'SAFETY_STOP:CHECKPOINT', 'BATCH_STOPPED']);
    expect(report).toMatchObject({ verified: 1, failed: 1, skipped: 1 });
    expect(h.provider.sendCalls).toHaveLength(0);
  });
});

describe('guards and structural outbound prohibition', () => {
  it('refuses (reads and writes nothing) while a campaign is RUNNING, when LinkedIn is not connected, or with pauseAutomation; validates its inputs', async () => {
    const campaign = await pausedCampaignWith({ 'g-1': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    const messagesBefore = allMessages();

    const resumed = await h.ctx.campaigns.resume(campaign.id);
    expect(resumed.ok).toBe(true);
    let report = await h.ctx.staleOutboundRefresh.run();
    expect(report.refused).toMatch(/RUNNING/);
    expect(campaignStatus(campaign.id)).toBe('RUNNING'); // not changed by the refusal either
    h.ctx.campaigns.pause(campaign.id);

    h.ctx.settings.update({ pauseAutomation: true });
    report = await h.ctx.staleOutboundRefresh.run();
    expect(report.refused).toMatch(/pauseAutomation/);
    h.ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');

    await h.provider.close();
    report = await h.ctx.staleOutboundRefresh.run();
    expect(report.refused).toMatch(/not ready/);
    expect(h.provider.historyCalls).toEqual([]);
    expect(allMessages()).toEqual(messagesBefore);
    expect(report).toMatchObject({ scanned: 0, verified: 0, failed: 0, skipped: 0 });

    await expect(h.ctx.staleOutboundRefresh.run({ batchSize: 0 })).rejects.toBeInstanceOf(ValidationError);
    await expect(h.ctx.staleOutboundRefresh.run({ batchSize: 26 })).rejects.toBeInstanceOf(ValidationError);
    await expect(h.ctx.staleOutboundRefresh.run({ olderThanHours: -1 })).rejects.toBeInstanceOf(ValidationError);
    expect(StaleOutboundRefreshRequestSchema.safeParse({ batchSize: 5, olderThanHours: 48 }).success).toBe(true);
    expect(StaleOutboundRefreshRequestSchema.safeParse({ batchSize: 5, send: true }).success).toBe(false);
  });

  it('holds the shared browser lock: refuses while a send holds it, and a send cannot start while the refresh reads', async () => {
    await pausedCampaignWith({ 'l-1': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    const release = h.ctx.sendLock.tryAcquire('send')!;
    const busy = await h.ctx.staleOutboundRefresh.run();
    expect(busy.refused).toMatch(/busy/);
    release();

    let holderDuringRead: string | null = null;
    const read = h.provider.getConversationHistory.bind(h.provider);
    vi.spyOn(h.provider, 'getConversationHistory').mockImplementation(async (target) => {
      holderDuringRead = h.ctx.sendLock.currentHolder;
      return read(target);
    });
    await h.ctx.staleOutboundRefresh.run();
    expect(holderDuringRead).toBe('stale-outbound-refresh');
    expect(h.ctx.sendLock.isLocked).toBe(false);
  });

  it('the service can only ever touch getConversationHistory on the LinkedIn side: any other provider member throws, and it is never needed', async () => {
    await pausedCampaignWith({ 'p-1': [out(PRIOR, 300)], 'p-2': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    h.provider.histories['p-2'].push(inb('Hello', 1));
    const touched: string[] = [];
    const readerOnly = new Proxy(h.provider, {
      get(target, prop, receiver) {
        touched.push(String(prop));
        if (prop !== 'getConversationHistory') throw new Error(`refresh reached provider.${String(prop)}`);
        return Reflect.get(target, prop, receiver).bind(target);
      }
    });
    const ctx = h.ctx;
    const deps: StaleOutboundRefreshDeps = {
      reader: readerOnly,
      session: { verifyForAutomation: () => ctx.linkedinSession.verifyForAutomation(), recordObservedState: (r) => ctx.linkedinSession.recordObservedState(r) },
      isAutomationPaused: () => false,
      connections: ctx.connectionRepo,
      countInbound: (id) => ctx.messageRepo.countInbound(id),
      persistThread: (id, m, t, p) => void ctx.connectionSync.persistRefreshedThread(id, m, t, p),
      withdrawRepliedFollowUps: (id, c) => ctx.followUps.withdrawForRepliedProspect(id, c),
      flagForReview: (id, r) => ctx.prospectRepo.setRequiresReview(id, true, r),
      campaigns: { getRunning: () => ctx.campaignRepo.getRunning(), statuses: () => ctx.campaignRepo.list().map((c) => ({ id: c.id, status: c.status })) },
      atomically: (fn) => ctx.db.transaction(fn)(),
      activity: ctx.activity,
      lock: ctx.sendLock,
      now: () => h.clock.now,
      waitFn: async () => undefined
    };
    // No dependency that can send, draft, schedule or change a campaign exists in the service's contract.
    expect(Object.keys(deps).sort()).toEqual(['activity', 'atomically', 'campaigns', 'connections', 'countInbound', 'flagForReview', 'isAutomationPaused', 'lock', 'now', 'persistThread', 'reader', 'session', 'waitFn', 'withdrawRepliedFollowUps']);
    const spies = spyOutbound();
    const groqBefore = h.groq.calls.length;
    const report = await new StaleOutboundRefreshService(deps).run();
    expect(report).toMatchObject({ verified: 2, newInboundDiscovered: 1, candidatesSuppressed: 1 });
    expect(new Set(touched)).toEqual(new Set(['getConversationHistory']));
    expectNoOutbound(spies, groqBefore);
  });

  it('source-level guard: the refresh service and its wiring reference no send / draft / scheduler / campaign-lifecycle entry point', () => {
    const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const service = strip(readFileSync(join(__dirname, '../src/core/connections/stale-outbound-refresh.service.ts'), 'utf8'));
    const forbidden = /\b(sendMessage|sendFirstMessage|sendFollowUp|sendReply|sendNow|outboundStep|runCycle|scheduler|OutboundSendService|InboundReplyService|CampaignService|groq|draft\(|approve|resume|\.start\()/i;
    expect(service.match(forbidden)).toBeNull();
    const ctxSrc = readFileSync(join(__dirname, '../src/core/app-context.ts'), 'utf8');
    const wiring = strip(ctxSrc.slice(ctxSrc.indexOf('new StaleOutboundRefreshService('), ctxSrc.indexOf('this.replenishment = new CampaignReplenishmentService(')));
    expect(wiring.length).toBeGreaterThan(100);
    expect(wiring.match(forbidden)).toBeNull();
    expect(wiring).toContain('getConversationHistory: (target) => provider.getConversationHistory(target)');
  });
});

describe('targeted mode (connectionIds): exactly the requested conversations, never a substitute, never past the rules', () => {
  const setConn = (slug: string, sql: string) => h.ctx.db.prepare(`UPDATE linkedin_connections SET ${sql} WHERE id = ?`).run(conn(slug).id);

  it('reads exactly the requested ids in the requested order and nothing else; a second run with olderThanHours = 0 re-reads the SAME ids idempotently', async () => {
    const campaign = await pausedCampaignWith({ 't-a': [out(PRIOR, 300)], 't-b': [out(PRIOR, 300)], 't-c': [out(PRIOR, 300)], 't-other1': [out(PRIOR, 300)], 't-other2': [out(PRIOR, 300)] });
    await draftFollowUp('t-a');
    h.clock.advance(30 * 3_600_000);
    const ids = [conn('t-c').id, conn('t-a').id, conn('t-b').id];
    const spies = spyOutbound();
    const groqBefore = h.groq.calls.length;

    const first = await h.ctx.staleOutboundRefresh.run({ connectionIds: ids });
    expect(first.refused).toBeNull();
    expect(h.provider.historyCalls).toEqual(['t-c', 't-a', 't-b']); // exact, in order; the other stale rows were not read
    expect(first.results.map((r) => r.connectionId)).toEqual(ids);
    expect(first).toMatchObject({ scanned: 3, verified: 3, failed: 0, skipped: 0, newInboundDiscovered: 0, candidatesSuppressed: 0, remaining: 2 });
    const messagesAfterFirst = allMessages();
    const candidatesAfterFirst = allCandidates();
    const stagesAfterFirst = ['t-a', 't-b', 't-c'].map((s) => prospect(s).conversationStage);

    // The refreshed rows are no longer stale at 24 h: the normal selection would now pick the OTHER rows ...
    h.clock.advance(60_000);
    expect(h.ctx.connectionRepo.listStaleOutboundConversations(25, hoursAgo(24)).map((c) => c.id)).toEqual([conn('t-other1').id, conn('t-other2').id]);
    // ... and a targeted run at the default threshold refuses to re-read them rather than substituting anything.
    h.provider.historyCalls = [];
    const notStale = await h.ctx.staleOutboundRefresh.run({ connectionIds: ids });
    expect(h.provider.historyCalls).toEqual([]);
    expect(notStale.results.map((r) => [r.connectionId, r.outcome, r.reason])).toEqual(ids.map((id) => [id, 'skipped', 'NOT_ELIGIBLE:NOT_STALE']));

    // olderThanHours = 0 deliberately re-reads the same three - and only them.
    const second = await h.ctx.staleOutboundRefresh.run({ connectionIds: ids, olderThanHours: 0 });
    expect(h.provider.historyCalls).toEqual(['t-c', 't-a', 't-b']);
    expect(second.results.map((r) => [r.connectionId, r.outcome, r.reason])).toEqual(ids.map((id) => [id, 'verified', 'NO_CHANGE']));
    expect(allMessages()).toEqual(messagesAfterFirst);
    expect(allCandidates()).toEqual(candidatesAfterFirst);
    expect(['t-a', 't-b', 't-c'].map((s) => prospect(s).conversationStage)).toEqual(stagesAfterFirst);
    expect(campaignStatus(campaign.id)).toBe('PAUSED');
    expectNoOutbound(spies, groqBefore);
  });

  it('an ineligible requested id is reported and never read: DNC, wrong state, undiscovered, no prospect, bad profile URL, missing id; eligible ones still run and nothing is substituted', async () => {
    await pausedCampaignWith({ 'i-ok': [out(PRIOR, 300)], 'i-dnc': [out(PRIOR, 300)], 'i-state': [out(PRIOR, 300)], 'i-undisc': [out(PRIOR, 300)], 'i-nopros': [out(PRIOR, 300)], 'i-url': [out(PRIOR, 300)], 'i-empty': [out(PRIOR, 300)], 'i-spare': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    const id = (slug: string) => conn(slug).id;
    const ids = { ok: id('i-ok'), dnc: id('i-dnc'), state: id('i-state'), undisc: id('i-undisc'), nopros: id('i-nopros'), url: id('i-url'), empty: id('i-empty') };
    setConn('i-dnc', 'do_not_contact = 1'); // the flag alone (setDoNotContact would also move the state to OPTED_OUT)
    setConn('i-state', `conversation_state = 'INBOUND_REPLY'`);
    setConn('i-undisc', 'conversation_discovered = 0');
    setConn('i-nopros', 'prospect_id = NULL');
    setConn('i-url', `linkedin_url = 'https://www.linkedin.com/company/acme'`);
    setConn('i-empty', `linkedin_url = ''`);
    const missing = 999_999;
    const requested = [ids.dnc, ids.state, ids.undisc, ids.ok, ids.nopros, ids.url, ids.empty, missing];
    const messagesBefore = allMessages();
    const spies = spyOutbound();
    const groqBefore = h.groq.calls.length;

    const report = await h.ctx.staleOutboundRefresh.run({ connectionIds: requested });
    expect(h.provider.historyCalls).toEqual(['i-ok']); // i-spare (eligible, stale) is never substituted
    expect(report.results.map((r) => [r.connectionId, r.outcome, r.reason])).toEqual([
      [ids.dnc, 'skipped', 'NOT_ELIGIBLE:DO_NOT_CONTACT'],
      [ids.state, 'skipped', 'NOT_ELIGIBLE:WRONG_STATE:INBOUND_REPLY'],
      [ids.undisc, 'skipped', 'NOT_ELIGIBLE:NOT_DISCOVERED'],
      [ids.ok, 'verified', 'NO_CHANGE'],
      [ids.nopros, 'skipped', 'NOT_ELIGIBLE:NO_PROSPECT'],
      [ids.url, 'skipped', 'NOT_ELIGIBLE:INVALID_PROFILE_URL'],
      [ids.empty, 'skipped', 'NOT_ELIGIBLE:INVALID_PROFILE_URL'],
      [missing, 'skipped', 'NOT_FOUND']
    ]);
    expect(report).toMatchObject({ scanned: 8, verified: 1, failed: 0, skipped: 7 });
    expect(allMessages()).toEqual(messagesBefore);
    expectNoOutbound(spies, groqBefore);
  });

  it('input validation: duplicates, empty, > 25, non-integer, and combining with batchSize are rejected by the IPC schema and the service', async () => {
    const s = StaleOutboundRefreshRequestSchema;
    expect(s.safeParse({ connectionIds: [1, 2, 3], olderThanHours: 0 }).success).toBe(true);
    expect(s.safeParse({ connectionIds: [1, 1] }).success).toBe(false);
    expect(s.safeParse({ connectionIds: [] }).success).toBe(false);
    expect(s.safeParse({ connectionIds: Array.from({ length: 26 }, (_, i) => i + 1) }).success).toBe(false);
    expect(s.safeParse({ connectionIds: Array.from({ length: 25 }, (_, i) => i + 1) }).success).toBe(true);
    expect(s.safeParse({ connectionIds: [1.5] }).success).toBe(false);
    expect(s.safeParse({ connectionIds: [0] }).success).toBe(false);
    expect(s.safeParse({ connectionIds: [1], batchSize: 3 }).success).toBe(false);
    expect(s.safeParse({ batchSize: 3 }).success).toBe(true);
    expect(s.optional().safeParse(undefined).success).toBe(true);

    const run = (o: Parameters<typeof h.ctx.staleOutboundRefresh.run>[0]) => h.ctx.staleOutboundRefresh.run(o);
    await expect(run({ connectionIds: [4, 4] })).rejects.toBeInstanceOf(ValidationError);
    await expect(run({ connectionIds: [] })).rejects.toBeInstanceOf(ValidationError);
    await expect(run({ connectionIds: Array.from({ length: 26 }, (_, i) => i + 1) })).rejects.toBeInstanceOf(ValidationError);
    await expect(run({ connectionIds: [2.5] })).rejects.toBeInstanceOf(ValidationError);
    await expect(run({ connectionIds: [1], batchSize: 1 })).rejects.toBeInstanceOf(ValidationError);
    expect(h.provider.historyCalls).toEqual([]);
  });

  it('the RUNNING-campaign guard (and every other guard) still blocks a targeted run before anything is read', async () => {
    const campaign = await pausedCampaignWith({ 'x-1': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    const ids = [conn('x-1').id];
    const messagesBefore = allMessages();
    expect((await h.ctx.campaigns.resume(campaign.id)).ok).toBe(true);
    let report = await h.ctx.staleOutboundRefresh.run({ connectionIds: ids, olderThanHours: 0 });
    expect(report.refused).toMatch(/RUNNING/);
    expect(campaignStatus(campaign.id)).toBe('RUNNING');
    h.ctx.campaigns.pause(campaign.id);
    h.ctx.settings.update({ pauseAutomation: true });
    report = await h.ctx.staleOutboundRefresh.run({ connectionIds: ids });
    expect(report.refused).toMatch(/pauseAutomation/);
    h.ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');
    await h.provider.close();
    report = await h.ctx.staleOutboundRefresh.run({ connectionIds: ids });
    expect(report.refused).toMatch(/not ready/);
    expect(h.provider.historyCalls).toEqual([]);
    expect(allMessages()).toEqual(messagesBefore);
  });

  it('normal mode is unchanged when connectionIds is omitted: batchSize and threshold drive the same selection order', async () => {
    await pausedCampaignWith({ 'n-1': [out(PRIOR, 300)], 'n-2': [out(PRIOR, 300)], 'n-3': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    h.ctx.followUps.skip(h.ctx.followUpRepo.liveForProspect(prospect('n-1').id)!.id, 'operator skipped'); // no live work -> last
    const expected = h.ctx.connectionRepo.listStaleOutboundConversations(2, hoursAgo(24)).map((c) => c.linkedinProfileUrl.split('/').pop());
    expect(expected).toEqual(['n-2', 'n-3']);
    const report = await h.ctx.staleOutboundRefresh.run({ batchSize: 2 });
    expect(h.provider.historyCalls).toEqual(expected);
    expect(report).toMatchObject({ scanned: 2, remaining: 1 });
    expect(await h.ctx.staleOutboundRefresh.run({ olderThanHours: 48 })).toMatchObject({ scanned: 0 });
  });
});

describe('fail-closed on an unproven LinkedIn state, and the per-read diagnostic trace', () => {
  /** The live failure: the compose page never showed the authenticated shell within the settle window. */
  const UNKNOWN_FAILURE: LinkedInConversationHistory = {
    ok: false,
    code: 'LINKEDIN_STATE_UNKNOWN',
    accountState: 'UNKNOWN',
    message: 'LinkedIn state was UNKNOWN after opening the message composer; the send was stopped. (Member URL but no credible authenticated navigation was found (page may still be loading). at https://www.linkedin.com/messaging/compose/)'
  };
  const traceFor = (slug: string, ok: boolean): LinkedInSendTraceEntry[] => [
    { step: '1:initial-state:poll0', at: '2026-09-23T09:54:02.000Z', elapsedMs: 40, url: 'https://www.linkedin.com/feed/', pageIndex: 0, pageCount: 1, pageClosed: false, detail: { state: 'CONNECTED', authenticatedSignals: ['messaging', 'me'] } },
    { step: '2:profile-state:poll0', at: '2026-09-23T09:54:05.000Z', elapsedMs: 3_000, url: `https://www.linkedin.com/in/${slug}`, pageIndex: 0, pageCount: 1, pageClosed: false, detail: { state: 'CONNECTED' } },
    { step: '4:compose-state:poll0', at: '2026-09-23T09:54:12.000Z', elapsedMs: 10_000, url: 'https://www.linkedin.com/messaging/compose/', pageIndex: 0, pageCount: 1, pageClosed: false, detail: { state: ok ? 'CONNECTED' : 'UNKNOWN', authenticatedSignals: [], title: 'linkedin' } },
    { step: 'history:result', at: '2026-09-23T09:54:20.000Z', elapsedMs: 18_000, url: null, pageIndex: -1, pageCount: 1, pageClosed: true, detail: { ok } }
  ];
  /** Wrap the fake reader: scripted results per slug (the call is still recorded), every read returns a trace. */
  function scriptReads(script: Record<string, LinkedInConversationHistory>, withTrace = true) {
    const read = h.provider.getConversationHistory.bind(h.provider);
    return vi.spyOn(h.provider, 'getConversationHistory').mockImplementation(async (target) => {
      const slug = target.profileUrl.replace('https://www.linkedin.com/in/', '');
      let result: LinkedInConversationHistory;
      if (script[slug]) {
        h.provider.historyCalls.push(slug);
        result = script[slug];
      } else result = await read(target);
      return withTrace ? { ...result, trace: traceFor(slug, result.ok) } : result;
    });
  }
  const traceRows = () => h.ctx.db.prepare(`SELECT entity_id, severity, metadata_json FROM activity_log WHERE action = 'STALE_OUTBOUND_READ_TRACE' ORDER BY id`).all() as { entity_id: string; severity: string; metadata_json: string }[];

  it('LINKEDIN_STATE_UNKNOWN on one target: it is READ_FAILED, every later target is BATCH_STOPPED and never read, nothing is written for them', async () => {
    await pausedCampaignWith({ 'k-a': [out(PRIOR, 300)], 'k-b': [out(PRIOR, 300)], 'k-c': [out(PRIOR, 300)], 'k-d': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    h.provider.histories['k-c'].push(inb('Hello Jane', 10)); // would be imported if (wrongly) read
    scriptReads({ 'k-b': UNKNOWN_FAILURE });
    const ids = [conn('k-a').id, conn('k-b').id, conn('k-c').id, conn('k-d').id];
    const before = { c: conn('k-c'), d: conn('k-d'), messages: allMessages(), candidates: allCandidates() };
    const spies = spyOutbound();
    const groqBefore = h.groq.calls.length;

    const report = await h.ctx.staleOutboundRefresh.run({ connectionIds: ids, olderThanHours: 0 });
    expect(h.provider.historyCalls).toEqual(['k-a', 'k-b']); // k-c and k-d were never opened
    expect(report.results.map((r) => [r.connectionId, r.outcome, r.reason])).toEqual([
      [ids[0], 'verified', 'NO_CHANGE'],
      [ids[1], 'failed', 'READ_FAILED:LINKEDIN_STATE_UNKNOWN'],
      [ids[2], 'skipped', 'BATCH_STOPPED'],
      [ids[3], 'skipped', 'BATCH_STOPPED']
    ]);
    expect(report.stoppedReason).toMatch(/could not be proven CONNECTED.*LINKEDIN_STATE_UNKNOWN, UNKNOWN/);
    expect(report.results[1].detail).toMatch(/no credible authenticated navigation/); // the real reason is kept
    expect(report).toMatchObject({ verified: 1, failed: 1, skipped: 2, newInboundDiscovered: 0 });
    expect(conn('k-c')).toEqual(before.c);
    expect(conn('k-d')).toEqual(before.d);
    expect(allMessages()).toEqual(before.messages);
    expect(allCandidates()).toEqual(before.candidates);
    // Stopped targets were not read, so they carry no trace and no trace row.
    expect(report.results[2].trace).toBeUndefined();
    expect(traceRows().map((r) => Number(r.entity_id))).toEqual([ids[0], ids[1]]);
    expectNoOutbound(spies, groqBefore);
  });

  it('any other failed read whose state is not positively CONNECTED also stops the batch (e.g. a navigation failure observed as UNKNOWN)', async () => {
    await pausedCampaignWith({ 'm-a': [out(PRIOR, 300)], 'm-b': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    scriptReads({ 'm-a': { ok: false, code: 'NAVIGATION_FAILED', accountState: 'UNKNOWN', message: 'LinkedIn did not load in time.' } });
    const report = await h.ctx.staleOutboundRefresh.run({ connectionIds: [conn('m-a').id, conn('m-b').id] });
    expect(h.provider.historyCalls).toEqual(['m-a']);
    expect(report.results.map((r) => r.reason)).toEqual(['READ_FAILED:NAVIGATION_FAILED', 'BATCH_STOPPED']);
    expect(report.stoppedReason).toMatch(/NAVIGATION_FAILED, UNKNOWN/);
  });

  it('a failed read while LinkedIn is still positively CONNECTED does NOT trigger the stop: the batch continues as before', async () => {
    await pausedCampaignWith({ 'n-a': [out(PRIOR, 300)], 'n-b': [out(PRIOR, 300)], 'n-c': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    scriptReads({
      'n-a': { ok: false, code: 'RECIPIENT_MISMATCH', accountState: 'CONNECTED', message: 'The open conversation is with someone else.' },
      'n-b': { ok: false, code: 'COMPOSER_NOT_FOUND', accountState: 'CONNECTED', message: 'The message composer did not open.' }
    });
    const report = await h.ctx.staleOutboundRefresh.run({ connectionIds: [conn('n-a').id, conn('n-b').id, conn('n-c').id] });
    expect(h.provider.historyCalls).toEqual(['n-a', 'n-b', 'n-c']);
    expect(report.stoppedReason).toBeNull();
    expect(report.results.map((r) => r.reason)).toEqual(['READ_FAILED:RECIPIENT_MISMATCH', 'READ_FAILED:COMPOSER_NOT_FOUND', 'NO_CHANGE']);
  });

  it('existing stops are intact: a closed browser mid-batch still stops it (challenge stop is covered above)', async () => {
    await pausedCampaignWith({ 'b-a': [out(PRIOR, 300)], 'b-b': [out(PRIOR, 300)], 'b-c': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    scriptReads({ 'b-b': { ok: false, code: 'BROWSER_CLOSED', accountState: 'DISCONNECTED', message: 'The LinkedIn browser is not open.' } });
    const report = await h.ctx.staleOutboundRefresh.run({ connectionIds: [conn('b-a').id, conn('b-b').id, conn('b-c').id] });
    expect(h.provider.historyCalls).toEqual(['b-a', 'b-b']);
    expect(report.stoppedReason).toMatch(/no longer usable \(BROWSER_CLOSED, DISCONNECTED\)/);
    expect(report.results.map((r) => r.reason)).toEqual(['NO_CHANGE', 'READ_FAILED:BROWSER_CLOSED', 'BATCH_STOPPED']);
  });

  it('the trace of a successful and of a failed read is on the result and in one bounded activity row per read; nothing secret, nothing unbounded', async () => {
    await pausedCampaignWith({ 't-ok': [out(PRIOR, 300)], 't-bad': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    scriptReads({ 't-bad': { ok: false, code: 'COMPOSER_NOT_FOUND', accountState: 'CONNECTED', message: 'The message composer did not open.' } });
    const report = await h.ctx.staleOutboundRefresh.run({ connectionIds: [conn('t-ok').id, conn('t-bad').id] });
    const [ok, bad] = report.results;
    expect(ok.outcome).toBe('verified');
    expect(ok.trace!.map((s) => s.step)).toEqual(['1:initial-state:poll0', '2:profile-state:poll0', '4:compose-state:poll0', 'history:result']);
    expect(bad.outcome).toBe('failed');
    expect(bad.trace!.map((s) => s.step)).toEqual(['1:initial-state:poll0', '2:profile-state:poll0', '4:compose-state:poll0', 'history:result']);
    expect(ok.trace![0]).toEqual({ step: '1:initial-state:poll0', at: '2026-09-23T09:54:02.000Z', elapsedMs: 40, url: 'https://www.linkedin.com/feed/', detail: { state: 'CONNECTED', authenticatedSignals: ['messaging', 'me'] } });

    const rows = traceRows();
    expect(rows.map((r) => [Number(r.entity_id), r.severity])).toEqual([
      [conn('t-ok').id, 'info'],
      [conn('t-bad').id, 'warning']
    ]);
    const meta = JSON.parse(rows[1].metadata_json);
    expect(meta).toMatchObject({ connectionId: conn('t-bad').id, outcome: 'failed', reason: 'READ_FAILED:COMPOSER_NOT_FOUND', durationMs: 18_000 });
    expect(meta.trace).toHaveLength(4);
    expect(rows.map((r) => r.metadata_json).join('')).not.toMatch(/cookie|token|password|li_at|JSESSIONID/i);

    // Bounded: a runaway trace is cut at 60 steps.
    const long = Array.from({ length: 200 }, (_, i) => ({ step: `x:${i}`, at: '2026-09-23T10:00:00.000Z', elapsedMs: i, url: null, pageIndex: 0, pageCount: 1, pageClosed: false }));
    vi.restoreAllMocks();
    const read = h.provider.getConversationHistory.bind(h.provider);
    vi.spyOn(h.provider, 'getConversationHistory').mockImplementation(async (t) => ({ ...(await read(t)), trace: long }));
    h.clock.advance(60_000); // the frozen test clock: just-read rows are only "older than now" once time has moved
    const again = await h.ctx.staleOutboundRefresh.run({ connectionIds: [conn('t-ok').id], olderThanHours: 0 });
    expect(again.results[0].trace).toHaveLength(60);
  });

  it('the trace changes nothing: import, reclassification and PROSPECT_HAS_REPLIED suppression are identical with and without it', async () => {
    const outcome = async (withTrace: boolean) => {
      await pausedCampaignWith({ 'w-reply': [out(PRIOR, 300)], 'w-quiet': [out(PRIOR, 300)] });
      const replied = await draftFollowUp('w-reply');
      h.clock.advance(30 * 3_600_000);
      h.provider.histories['w-reply'].push(inb('Thanks Jane - what exactly do you do?', 150));
      scriptReads({}, withTrace);
      const report = await h.ctx.staleOutboundRefresh.run({ connectionIds: [conn('w-reply').id, conn('w-quiet').id] });
      const p = prospect('w-reply');
      return {
        results: report.results.map(({ trace: _trace, connectionId: _c, prospectId: _p, ...r }) => ({ ...r, suppressed: r.suppressedCandidateIds.length })).map(({ suppressedCandidateIds: _s, ...r }) => r),
        counts: { newInbound: report.newInboundDiscovered, suppressed: report.candidatesSuppressed },
        replied: { state: conn('w-reply').conversationState, inbound: h.ctx.messageRepo.countInbound(p.id), candidate: h.ctx.followUpRepo.get(replied.candidateId)!.status, draft: h.ctx.messageRepo.get(replied.draftId)!.status, stage: h.ctx.prospects.get(p.id).conversationStage },
        messages: (allMessages() as { direction: string; send_status: string; body: string; imported: number }[]).map((m) => [m.direction, m.send_status, m.body, m.imported]),
        traced: report.results.every((r) => (withTrace ? r.trace !== undefined : r.trace === undefined)),
        sends: h.provider.sendCalls.length
      };
    };
    const traced = await outcome(true);
    await h.cleanup();
    h = createHarness();
    await connect(h);
    h.provider.enforceThreadRules = true;
    const plain = await outcome(false);
    expect(traced.traced).toBe(true);
    expect(plain.traced).toBe(true);
    expect({ ...traced, traced: null }).toEqual({ ...plain, traced: null });
    expect(traced.replied).toMatchObject({ state: 'INBOUND_REPLY', inbound: 1, candidate: 'SKIPPED', draft: 'superseded' });
    expect(traced.counts).toEqual({ newInbound: 1, suppressed: 1 });
    expect(traced.sends).toBe(0);
  });
});

describe('connection last_outbound_at: a re-read never erases a known outbound time because LinkedIn rendered it without one', () => {
  const lastOut = (slug: string) => conn(slug).lastOutboundAt;
  const insertRow = (prospectId: number, status: string, sentAt: string, imported = 0) =>
    h.ctx.db
      .prepare(`INSERT INTO linkedin_messages (prospect_id, direction, message_type, stage, body, send_status, imported, sent_at) VALUES (?, 'outbound', 'followup', 2, ?, ?, ?, ?)`)
      .run(prospectId, `row ${status} ${sentAt}`, status, imported, sentAt);

  it('app-sent confirmed follow-up + LinkedIn shows it without a parseable time: the connection keeps the latest KNOWN time (the confirmed send), newer than the stale stored value, not NULL', async () => {
    const created = await startedCampaignWith({ 'lo-app': [out(PRIOR, 300)] });
    expect(lastOut('lo-app')).toBe(hoursAgo(300)); // stored from the first sync
    h.groq.queue.push(followUpDraft);
    h.clock.advance(60 * 60_000);
    await h.ctx.scheduler.runCycle();
    const send = h.provider.sendCalls.find((c) => c.options.mode === 'FOLLOW_UP')!;
    h.ctx.campaigns.pause(created.id);
    const p = prospect('lo-app');
    const confirmed = h.ctx.db.prepare(`SELECT id, sent_at FROM linkedin_messages WHERE prospect_id = ? AND imported = 0 AND send_status = 'sent' AND message_type = 'followup'`).get(p.id) as { id: number; sent_at: string };
    expect(confirmed.sent_at).toBeTruthy();
    // The live case (#626 / #640): the thread shows our follow-up, but with no time the rendering lets us parse.
    h.provider.histories['lo-app'].push({ direction: 'outbound', text: send.body, sentAt: null });
    const messagesBefore = allMessages();
    const candidatesBefore = allCandidates();
    h.clock.advance(30 * 3_600_000);
    h.provider.sendCalls = [];

    const report = await h.ctx.staleOutboundRefresh.run();
    expect(report.results[0]).toMatchObject({ outcome: 'verified', reason: 'NO_CHANGE' });
    // No import, stage intact, nothing sent.
    expect(allMessages()).toEqual(messagesBefore);
    expect(h.ctx.prospects.get(p.id).conversationStage).toBe(2);
    expect(h.provider.sendCalls).toHaveLength(0);
    // Candidate routing is untouched by the fix and still sees the RAW unknown time: with no stage-2 row yet, the
    // (pre-existing) once-per-stage path parks a new stage-2 candidate for review because the time is unknown.
    // (Live, stage-2 candidates 177 / 192 already existed, so the canary created nothing.)
    const added = (allCandidates() as { id: number }[]).filter((c) => !(candidatesBefore as { id: number }[]).some((b) => b.id === c.id));
    expect(added).toHaveLength(1);
    expect(h.ctx.followUpRepo.get(added[0].id)).toMatchObject({ stage: 2, status: 'REQUIRES_REVIEW', lastOutboundAt: null });
    // The fix: the stored display field keeps the latest KNOWN delivered outbound, not NULL.
    expect(lastOut('lo-app')).toBe(confirmed.sent_at);
    expect(Date.parse(confirmed.sent_at)).toBeGreaterThan(Date.parse(hoursAgo(300 + 31))); // newer than the stale stored value
    // The classification itself still reports the uncertainty honestly.
    const classified = h.ctx.activity
      .forEntity('prospect', p.id)
      .filter((a) => a.action === 'CONVERSATION_CLASSIFIED')
      .sort((a, b) => b.id - a.id)[0]; // the refresh's classification (newest)
    expect(classified.metadata).toMatchObject({ timingUncertain: true });
  });

  it('a newer parseable LinkedIn outbound time is used as-is (normal behaviour, even when an older local send exists)', async () => {
    await pausedCampaignWith({ 'lo-parse': [out(PRIOR, 300)] });
    h.clock.advance(30 * 3_600_000);
    h.provider.histories['lo-parse'].push(out('A note I typed directly on LinkedIn.', 5));
    await h.ctx.staleOutboundRefresh.run();
    expect(lastOut('lo-parse')).toBe(hoursAgo(5));
  });

  it('no trustworthy local time + LinkedIn shows the outbound without a time: stays NULL (nothing is invented, no created_at fallback)', async () => {
    await pausedCampaignWith({ 'lo-none': [{ direction: 'outbound', text: 'An old message shown with no usable time.', sentAt: null }] });
    const p = prospect('lo-none');
    expect(h.ctx.messageRepo.countConfirmedOutbound(p.id)).toBe(1); // imported, sent, but sent_at NULL
    expect(lastOut('lo-none')).toBeNull();
    h.clock.advance(30 * 3_600_000);
    await h.ctx.staleOutboundRefresh.run();
    expect(lastOut('lo-none')).toBeNull();
    expect(h.ctx.messageRepo.latestConfirmedOutboundSentAt(p.id)).toBeNull();
  });

  it('draft / failed / uncertain / sending / rejected / superseded / pending / approved / scheduled rows are never evidence of a delivered outbound; only send_status sent is', async () => {
    await pausedCampaignWith({ 'lo-status': [out(PRIOR, 300)] });
    const p = prospect('lo-status');
    const recent = hoursAgo(1);
    for (const status of ['draft', 'failed', 'uncertain', 'sending', 'rejected', 'superseded', 'pending_approval', 'approved', 'scheduled']) insertRow(p.id, status, recent);
    h.ctx.db.prepare(`INSERT INTO linkedin_messages (prospect_id, direction, message_type, stage, body, send_status, imported, sent_at) VALUES (?, 'inbound', 'reply', 0, 'inbound is not outbound', 'received', 1, ?)`).run(p.id, hoursAgo(2));
    expect(h.ctx.messageRepo.latestConfirmedOutboundSentAt(p.id)).toBe(hoursAgo(300));
    h.ctx.connectionSync.classifyAndPersist(conn('lo-status').id, [out(PRIOR, 300), { direction: 'outbound', text: 'shown without a time', sentAt: null }]);
    expect(lastOut('lo-status')).toBe(hoursAgo(300)); // the only delivered outbound with a real time
    // A later 'sent' row (app-sent or imported, with a real time) is evidence.
    insertRow(p.id, 'sent', hoursAgo(3));
    expect(h.ctx.messageRepo.latestConfirmedOutboundSentAt(p.id)).toBe(hoursAgo(3));
  });

  it('the follow-up policy still sees the raw (unknown) time: a first sync whose newest outbound has no time still parks the candidate for review; only the stored display field is filled', async () => {
    h.provider.connectionsList = [{ profileUrl: url('lo-policy'), fullName: 'Jane lo-policy', headline: null }];
    h.provider.histories = { 'lo-policy': [out(PRIOR, 300), { direction: 'outbound', text: 'A second message with no usable time.', sentAt: null }] };
    await h.ctx.connectionSync.runDiscoveryBatch(5);
    await h.ctx.connectionSync.runHistoryBatch(5);
    expect(conn('lo-policy').conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(lastOut('lo-policy')).toBe(hoursAgo(300)); // latest KNOWN delivered outbound
    const cand = h.ctx.followUpRepo.liveForProspect(prospect('lo-policy').id)!;
    expect(cand.status).toBe('REQUIRES_REVIEW'); // unchanged policy: the time of the last outbound message is unknown
    expect(cand.lastOutboundAt).toBeNull();
  });

  it('a reply found in the same read still wins: PROSPECT_HAS_REPLIED suppression and no reply sent; the known outbound time is kept', async () => {
    await pausedCampaignWith({ 'lo-reply': [out(PRIOR, 300)] });
    h.ctx.settings.update({ autoReplyToInbound: true });
    const drafted = await draftFollowUp('lo-reply');
    h.clock.advance(30 * 3_600_000);
    h.provider.histories['lo-reply'].push({ direction: 'outbound', text: 'Shown without a time.', sentAt: null }, inb('Thanks - tell me more.', 150));
    const spies = spyOutbound();
    const groqBefore = h.groq.calls.length;
    const report = await h.ctx.staleOutboundRefresh.run();
    expect(report.results[0]).toMatchObject({ reason: 'NEW_INBOUND', stateAfter: 'INBOUND_REPLY', suppressedCandidateIds: [drafted.candidateId] });
    expect(h.ctx.followUpRepo.get(drafted.candidateId)!.status).toBe('SKIPPED');
    expect(h.ctx.messageRepo.get(drafted.draftId)!.status).toBe('superseded');
    expect(lastOut('lo-reply')).toBe(hoursAgo(300 + 30));
    expectNoOutbound(spies, groqBefore);
  });
});


describe('Batch 1b: LinkedIn reports the conversation but none of it rendered', () => {
  it('is skipped as HISTORY_NOT_RENDERED: nothing written, not a contradiction, not parked, still due', async () => {
    await pausedCampaignWith({ 's-unrendered': [out(PRIOR, 300)] });
    const messagesBefore = allMessages();
    h.clock.advance(30 * 3_600_000);
    h.provider.histories['s-unrendered'] = [];
    h.provider.historyServerExisting = { 's-unrendered': true };

    const report = await h.ctx.staleOutboundRefresh.run();

    expect(report.results.map((r) => r.reason)).toEqual(['HISTORY_NOT_RENDERED']);
    expect(report).toMatchObject({ skipped: 1, verified: 0, remaining: 1 });
    expect(allMessages()).toEqual(messagesBefore);
    expect(conn('s-unrendered').conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(h.ctx.prospects.get(prospect('s-unrendered').id).requiresReview).toBe(false);
    expect(h.provider.sendCalls).toHaveLength(0);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import { resolveHistoricalUncertainSend, type HistoricalResolutionDeps, type HistoricalResolutionRequest } from '../src/core/maintenance/resolve-historical-uncertain';
import type { CampaignRecord } from '../src/shared/types/campaigns';
import type { LinkedInSendResult, LinkedInThreadMessage } from '../src/core/providers';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const PRIOR = 'Hi Jane, we are connected here but never had a chance to chat. What are you focused on these days?';
const FOLLOW_UP = 'Hi Jane, one quick thought since we last spoke: many teams I meet in Dubai are rethinking how they qualify leads this quarter. Is that on your radar, or should I leave it here?';

/**
 * The live failure signature of message 624: the Playwright click timed out
 * after reaching "performing click action", and the pre-fix code called that a
 * clean failure.
 */
const sendControlUnavailable = (): LinkedInSendResult => ({
  outcome: 'FAILED',
  code: 'SEND_CONTROL_UNAVAILABLE',
  accountState: 'CONNECTED',
  message: 'Send could not be clicked: TimeoutError: locator.click: Timeout 5000ms exceeded. ... - performing click action'
});

/**
 * 20:14:29Z on 2026-09-13 is 00:14 on 2026-09-14 in Asia/Dubai - the same
 * shape as the live attempt, whose UTC day and business date differ.
 */
const HISTORICAL_SUBMITTED_AT = '2026-09-13T20:14:29.000Z';
const BUSINESS_DATE = '2026-09-14';

const deps = (): HistoricalResolutionDeps => ({
  db: h.ctx.db,
  messages: h.ctx.messageRepo,
  followUps: h.ctx.followUpRepo,
  campaigns: h.ctx.campaigns,
  settings: h.ctx.settings,
  sending: h.ctx.sending,
  activity: h.ctx.activity
});

const request = (over: Partial<HistoricalResolutionRequest> = {}, expectOver: Partial<HistoricalResolutionRequest['expect']> = {}): HistoricalResolutionRequest => ({
  messageId: 0,
  expect: { prospectId: 0, candidateId: 0, sendStatus: 'failed', errorCode: 'SEND_CONTROL_UNAVAILABLE', candidateStatus: 'FAILED', ...expectOver },
  submittedAt: HISTORICAL_SUBMITTED_AT,
  verifiedBy: 'Operator saw the message in the LinkedIn conversation on 2026-09-18',
  apply: true,
  ...over
});

/** Two silent connections in a campaign that auto-sends follow-ups; returns the campaign. */
async function campaignWithSilentJanes(): Promise<CampaignRecord> {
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
  return started.campaign;
}

/**
 * Reproduce the live row: a follow-up whose send came back
 * FAILED / SEND_CONTROL_UNAVAILABLE, then the campaign paused - exactly the
 * state the database was found in on 2026-09-18.
 */
async function historicalFalseFailure(): Promise<{ campaign: CampaignRecord; messageId: number; candidateId: number; prospectId: number }> {
  const campaign = await campaignWithSilentJanes();
  const draft = { message: FOLLOW_UP, followupStyle: 'value-add', reasoningSummary: 'Adds one observation and makes declining easy.' } as never;
  h.groq.queue.push(draft, draft, draft);
  h.provider.sendScript = () => sendControlUnavailable();
  for (let i = 0; i < 6 && h.provider.sendCalls.filter((c) => c.options.mode === 'FOLLOW_UP').length === 0; i++) {
    h.clock.advance(60 * 60_000);
    await h.ctx.scheduler.runCycle();
  }
  const failed = h.ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.find((c) => c.status === 'FAILED');
  if (!failed || failed.draftMessageId === null) throw new Error('setup did not produce the historical failed follow-up');
  h.ctx.campaigns.pause(campaign.id);
  // The live database has this off (set by the operator); a fresh database defaults it on.
  h.ctx.settings.update({ schedulerEnabled: false });
  return { campaign, messageId: failed.draftMessageId, candidateId: failed.id, prospectId: failed.prospectId };
}

describe('historical resolution of a false clean failure (live message 624)', () => {
  it('reproduces the live row first: failed / SEND_CONTROL_UNAVAILABLE with no submission or send timestamps', async () => {
    const { messageId, candidateId } = await historicalFalseFailure();
    const m = h.ctx.messageRepo.get(messageId)!;
    expect(m).toMatchObject({ status: 'failed', errorCode: 'SEND_CONTROL_UNAVAILABLE', submittedAt: null, sentAt: null, confirmedAt: null, sentBusinessDate: null });
    expect(h.ctx.followUpRepo.get(candidateId)?.status).toBe('FAILED');
    expect(h.ctx.campaigns.getRunning()).toBeNull();
  });

  it('12. refuses a wrong message id and changes nothing', async () => {
    const { candidateId, prospectId } = await historicalFalseFailure();
    const report = resolveHistoricalUncertainSend(deps(), request({ messageId: 999_999 }, { candidateId, prospectId }));
    expect(report.applied).toBe(false);
    expect(report.problems.join(' ')).toMatch(/does not exist/);
  });

  it('12b. refuses every wrong precondition: status, error code, candidate, prospect, already-resolved timestamps', async () => {
    const { messageId, candidateId, prospectId } = await historicalFalseFailure();
    const wrongs: [string, HistoricalResolutionRequest][] = [
      ['status', request({ messageId }, { candidateId, prospectId, sendStatus: 'uncertain' })],
      ['error code', request({ messageId }, { candidateId, prospectId, errorCode: 'COMPOSER_TEXT_MISMATCH' })],
      ['candidate status', request({ messageId }, { candidateId, prospectId, candidateStatus: 'UNCERTAIN' })],
      ['candidate id', request({ messageId }, { candidateId: 999_999, prospectId })],
      ['prospect id', request({ messageId }, { candidateId, prospectId: 999_999 })]
    ];
    for (const [what, req] of wrongs) {
      const report = resolveHistoricalUncertainSend(deps(), req);
      expect(report.applied, what).toBe(false);
      expect(report.problems.length, what).toBeGreaterThan(0);
      expect(h.ctx.messageRepo.get(messageId)?.status, what).toBe('failed');
    }
  });

  it('12c. refuses while a campaign is RUNNING or the scheduler is enabled', async () => {
    const { campaign, messageId, candidateId, prospectId } = await historicalFalseFailure();
    await h.ctx.campaigns.resume(campaign.id);
    let report = resolveHistoricalUncertainSend(deps(), request({ messageId }, { candidateId, prospectId }));
    expect(report.applied).toBe(false);
    expect(report.problems.join(' ')).toMatch(/is RUNNING/);

    h.ctx.campaigns.pause(campaign.id);
    h.ctx.settings.update({ schedulerEnabled: true });
    report = resolveHistoricalUncertainSend(deps(), request({ messageId }, { candidateId, prospectId }));
    expect(report.applied).toBe(false);
    expect(report.problems.join(' ')).toMatch(/schedulerEnabled/);
    expect(h.ctx.messageRepo.get(messageId)?.status).toBe('failed');
  });

  it('12d. a dry run validates the preconditions and writes nothing', async () => {
    const { messageId, candidateId, prospectId } = await historicalFalseFailure();
    const counterBefore = h.ctx.counterRepo.get(BUSINESS_DATE);
    const report = resolveHistoricalUncertainSend(deps(), request({ messageId, apply: false }, { candidateId, prospectId }));
    expect(report.problems).toEqual([]);
    expect(report.applied).toBe(false);
    expect(h.ctx.messageRepo.get(messageId)).toMatchObject({ status: 'failed', submittedAt: null });
    expect(h.ctx.followUpRepo.get(candidateId)?.status).toBe('FAILED');
    expect(h.ctx.counterRepo.get(BUSINESS_DATE)?.messages_sent ?? 0).toBe(counterBefore?.messages_sent ?? 0);
  });

  it('13 + 16. resolves it as ONE confirmed send on the Asia/Dubai business date, with candidate and member state consistent', async () => {
    const { campaign, messageId, candidateId, prospectId } = await historicalFalseFailure();
    const sentBefore = h.ctx.counterRepo.get(BUSINESS_DATE)?.messages_sent ?? 0;
    const confirmedOutboundBefore = h.ctx.messageRepo.countConfirmedOutbound(prospectId);

    const report = resolveHistoricalUncertainSend(deps(), request({ messageId }, { candidateId, prospectId }));
    expect(report.problems).toEqual([]);
    expect(report.applied).toBe(true);

    const m = h.ctx.messageRepo.get(messageId)!;
    expect(m.status).toBe('sent');
    expect(m.submittedAt).toBe(HISTORICAL_SUBMITTED_AT);
    expect(m.sentAt).toBe(HISTORICAL_SUBMITTED_AT);
    expect(m.confirmedAt).toBeTruthy();
    expect(m.sentBusinessDate).toBe(BUSINESS_DATE); // 00:14 Dubai on the 14th, although 20:14Z on the 13th
    expect(m.errorCode).toBeNull();
    // 13. exactly one send accounted for, once.
    expect(h.ctx.counterRepo.get(BUSINESS_DATE)?.messages_sent).toBe(sentBefore + 1);
    expect(h.ctx.counterRepo.get(BUSINESS_DATE)?.messages_uncertain).toBe(0);
    expect(h.ctx.messageRepo.countConfirmedOutbound(prospectId)).toBe(confirmedOutboundBefore + 1);
    // 16. the normal rules moved everything else along.
    const candidate = h.ctx.followUpRepo.get(candidateId)!;
    expect(candidate.status).toBe('SENT');
    expect(candidate.attempts).toBe(1);
    const prospect = h.ctx.prospects.get(prospectId);
    expect(prospect.status).toBe('messaged');
    expect(prospect.conversationStage).toBeGreaterThanOrEqual(m.stage);
    expect(h.ctx.connectionRepo.getByProspect(prospectId)?.conversationState).toBe('OUTBOUND_NO_REPLY');
    // Member state is recomputed by the campaign (as it is on every lifecycle action and cycle), and the repaired
    // conversation is then counted as awaiting a reply rather than as something still queued to be sent.
    h.ctx.campaigns.refreshMemberStates(campaign.id);
    expect(h.ctx.campaignRepo.member(campaign.id, prospectId)?.state).toBe('WAITING_FOR_REPLY');
    const conversation = h.ctx.conversationRepo.getForProspect(prospectId);
    expect(conversation?.last_message_at).toBe(HISTORICAL_SUBMITTED_AT);
    // Audit trail: the maintenance entry and the normal operator-resolution entry.
    const actions = h.ctx.activity.list({ limit: 500, offset: 0 }).items.map((a) => a.action);
    expect(actions).toContain('HISTORICAL_SEND_REPAIRED');
    expect(actions).toContain('FIRST_MESSAGE_UNCERTAIN_RESOLVED');
  });

  it('13b. the frozen body, fingerprint and version are preserved exactly', async () => {
    const { messageId, candidateId, prospectId } = await historicalFalseFailure();
    const before = h.ctx.messageRepo.get(messageId)!;
    resolveHistoricalUncertainSend(deps(), request({ messageId }, { candidateId, prospectId }));
    const after = h.ctx.messageRepo.get(messageId)!;
    expect(after.messageText).toBe(before.messageText);
    expect(after.sendFingerprint).toBe(before.sendFingerprint);
    expect(after.version).toBe(before.version);
    expect(after.stage).toBe(before.stage);
    expect(after.candidateId).toBe(before.candidateId);
  });

  it('14. running it twice cannot double-count and creates no second message row', async () => {
    const { messageId, candidateId, prospectId } = await historicalFalseFailure();
    // Every row for this prospect, whatever its status: the repair must never add one.
    const countRows = (): number => (h.ctx.db.prepare('SELECT COUNT(*) n FROM linkedin_messages WHERE prospect_id = ?').get(prospectId) as { n: number }).n;
    const rowsBefore = countRows();
    const candidatesBefore = h.ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.filter((c) => c.prospectId === prospectId).length;
    resolveHistoricalUncertainSend(deps(), request({ messageId }, { candidateId, prospectId }));
    const sentAfterFirst = h.ctx.counterRepo.get(BUSINESS_DATE)?.messages_sent;
    const confirmedAt = h.ctx.messageRepo.get(messageId)?.confirmedAt;
    // Includes the imported history of this conversation; what matters is that it does not grow again.
    const outboundAfterFirst = h.ctx.messageRepo.countConfirmedOutbound(prospectId);

    const second = resolveHistoricalUncertainSend(deps(), request({ messageId }, { candidateId, prospectId }));

    expect(second.applied).toBe(false);
    expect(second.problems.join(' ')).toMatch(/send_status is "sent"/);
    expect(h.ctx.counterRepo.get(BUSINESS_DATE)?.messages_sent).toBe(sentAfterFirst);
    expect(h.ctx.messageRepo.get(messageId)?.confirmedAt).toBe(confirmedAt);
    expect(h.ctx.messageRepo.countConfirmedOutbound(prospectId)).toBe(outboundAfterFirst);
    expect(countRows()).toBe(rowsBefore); // no new row, ever
    // The repair invents no follow-up of its own (neither run added one).
    expect(h.ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.filter((c) => c.prospectId === prospectId)).toHaveLength(candidatesBefore);
  });

  it('15. the repair never goes near LinkedIn: no send, no history read, no browser call', async () => {
    const { messageId, candidateId, prospectId } = await historicalFalseFailure();
    const sendsBefore = h.provider.sendCalls.length;
    const historyBefore = h.provider.historyCalls.length;
    const connectionsBefore = h.provider.connectionsCalls.length;

    const report = resolveHistoricalUncertainSend(deps(), request({ messageId }, { candidateId, prospectId }));

    expect(report.applied).toBe(true);
    expect(h.provider.sendCalls).toHaveLength(sendsBefore);
    expect(h.provider.historyCalls).toHaveLength(historyBefore);
    expect(h.provider.connectionsCalls).toHaveLength(connectionsBefore);
  });

  it('15b. the repaired message is not re-sent afterwards, and no new follow-up is created for the same historical attempt', async () => {
    const { campaign, messageId, candidateId, prospectId } = await historicalFalseFailure();
    resolveHistoricalUncertainSend(deps(), request({ messageId }, { candidateId, prospectId }));
    const repairedProfile = h.ctx.prospects.get(prospectId).linkedinProfileUrl;
    const sendsToThisProspectBefore = h.provider.sendCalls.filter((c) => c.target.profileUrl === repairedProfile).length;
    const outboundAfterRepair = h.ctx.messageRepo.countConfirmedOutbound(prospectId);
    const candidatesAfterRepair = h.ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.filter((c) => c.prospectId === prospectId).length;

    // Even with the campaign resumed and a provider that would confirm, this conversation is never sent to again
    // on account of the repaired attempt (its candidate is SENT and its message is out of the send path).
    await h.ctx.campaigns.resume(campaign.id);
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 3; i++) {
      h.clock.advance(60 * 60_000);
      await h.ctx.scheduler.runCycle();
    }
    expect(h.provider.sendCalls.filter((c) => c.target.profileUrl === repairedProfile)).toHaveLength(sendsToThisProspectBefore);
    expect(h.ctx.messageRepo.get(messageId)?.status).toBe('sent');
    expect(h.ctx.messageRepo.countConfirmedOutbound(prospectId)).toBe(outboundAfterRepair);
    expect(h.ctx.followUpRepo.get(candidateId)?.status).toBe('SENT');
    // No replacement candidate was invented for the historical attempt.
    expect(h.ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.filter((c) => c.prospectId === prospectId)).toHaveLength(candidatesAfterRepair);
  });
});

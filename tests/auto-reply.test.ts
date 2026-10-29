import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import type { LinkedInSendResult, LinkedInThreadMessage } from '../src/core/providers';
import type { CampaignRecord } from '../src/shared/types/campaigns';
import { evaluatePreSend } from '../src/core/outreach/pre-send-policy';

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
const INBOUND = 'Thanks for reaching out - what exactly do you do?';
const pastPacing = (): void => h.clock.advance(60 * 60_000);
const acts = (category?: 'campaign' | 'scheduler' | 'linkedin'): string[] => h.ctx.activity.list({ limit: 500, offset: 0, category }).items.map((a) => a.action);
const replySends = () => h.provider.sendCalls.filter((c) => c.options.mode === 'REPLY');
const followUpSends = () => h.provider.sendCalls.filter((c) => c.options.mode === 'FOLLOW_UP');
const candidates = () => h.ctx.replyCandidateRepo.list({ limit: 50, offset: 0 }).items;
const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: hoursAgo(hours) });
const inb = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'inbound', text, sentAt: hoursAgo(hours) });

const uncertain = (): LinkedInSendResult => ({ outcome: 'UNCERTAIN', code: 'EVIDENCE_AMBIGUOUS', accountState: 'CONNECTED', submittedAt: h.clock.now.toISOString(), message: 'fake ambiguous' });

/**
 * A campaign with one connection who has written to us and is waiting, plus a
 * silent one so follow-up behaviour can be observed. `threads` lets a test
 * change what LinkedIn shows at send time without touching the database.
 */
async function campaignWithInbound(opts: { autoReply?: boolean; autoSendFollowUps?: boolean; inbound?: string } = {}): Promise<CampaignRecord> {
  h.provider.enforceThreadRules = true;
  h.provider.connectionsList = [
    { profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null },
    { profileUrl: url('jane-reply'), fullName: 'Jane Reply', headline: 'Head of Growth at Sample Co' },
    { profileUrl: url('jane-silent'), fullName: 'Jane Silent', headline: 'Founder at Other Co' }
  ];
  h.provider.histories = {
    'seed-0': [],
    'jane-reply': [out(PRIOR, 100), inb(opts.inbound ?? INBOUND, 2)],
    'jane-silent': [out(PRIOR, 100)]
  };
  await h.ctx.connectionSync.runDiscoveryBatch(10);
  await h.ctx.connectionSync.runHistoryBatch(10);
  const created = h.ctx.campaigns.create({
    name: 'Replies',
    autoSendFirstMessage: false,
    autoSendFollowUps: opts.autoSendFollowUps ?? false,
    activeHoursStart: '00:00',
    activeHoursEnd: '23:59'
  });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  const seed = h.ctx.prospectRepo.getByUrl(url('seed-0'))!;
  h.groq.queue.unshift(FakeGroq.goodDraft());
  await h.ctx.firstMessages.draft(seed.id, { trigger: 'manual' });
  h.ctx.settings.update({ autoReplyToInbound: opts.autoReply ?? true, minimumDelayBetweenMessages: 300 });
  return started.campaign;
}

const replyProspect = () => h.ctx.prospectRepo.getByUrl(url('jane-reply'))!;

/**
 * Draft without sending in the same cycle. Recording an outbound send "just
 * now" puts the global pacing clock in the way, so the cycle stops after
 * drafting (the scheduler never sends a reply anyway; for first messages and
 * follow-ups this keeps the cycle to drafting only).
 */
async function draftWithoutSending(): Promise<void> {
  const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
  h.ctx.counterRepo.ensure(ramp.businessDate, ramp.currentRampDay, ramp.dailyMessageLimit);
  h.ctx.counterRepo.recordConfirmedSend(ramp.businessDate, h.clock.now.toISOString());
  await h.ctx.scheduler.runCycle();
}

/** Let the scheduler draft Jane Reply's reply and return the DRAFTED candidate. */
async function draftedReply() {
  await draftWithoutSending();
  const drafted = candidates().find((c) => c.prospectId === replyProspect().id && c.status === 'DRAFTED');
  expect(drafted).toBeTruthy();
  return drafted!;
}

/** The operator approves the drafted reply: the explicit, manual send - the ONLY way a reply reaches LinkedIn. */
async function approve(candidateId: number) {
  pastPacing();
  return h.ctx.sending.sendReply(candidateId, 'manual');
}

/** Simulate a message the operator sent by hand on LinkedIn, as a history import would record it. */
function importOperatorReply(prospectId: number, text: string, hours: number): void {
  const conversation = h.ctx.conversationRepo.ensureForProspect(prospectId);
  h.ctx.messageRepo.insertImportedHistory({
    prospectId,
    conversationId: conversation.id,
    direction: 'outbound',
    messageType: 'reply',
    stage: 0,
    text,
    sentAt: hoursAgo(hours),
    sentBusinessDate: null,
    historyFingerprint: `manual:${prospectId}:${text.slice(0, 20)}`
  });
}

const followUpDraft = { message: 'Hi Jane, one quick thought since we last spoke: teams here are rethinking how they qualify leads.', followupStyle: 'value-add', reasoningSummary: 'Adds one observation.' } as never;

/**
 * Client rule: first messages and genuine no-reply follow-ups are automatic;
 * once a contact has replied, nothing further is sent without the client's
 * approval. Inbound messages are still detected, classified, reconciled and
 * (with autoReplyToInbound on) drafted automatically - but the only path to
 * LinkedIn is an explicit operator action (sendReply with a manual trigger).
 */
describe('replies after a contact responds: detected and drafted automatically, sent ONLY with operator approval', () => {
  it('36. no live LinkedIn provider is ever used in these tests', () => {
    expect(h.ctx.linkedinProvider.name).toBe('FakeLinkedInProvider');
  });

  it('1. with the setting OFF nothing is drafted or sent, although the inbound is still detected and reconciled', async () => {
    await campaignWithInbound({ autoReply: false });
    h.groq.queue.push(FakeGroq.goodReply());

    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }

    expect(replySends()).toHaveLength(0);
    const waiting = candidates().filter((c) => c.status === 'CANDIDATE');
    expect(waiting).toHaveLength(1);
    expect(waiting[0].prospectId).toBe(replyProspect().id);
    expect(acts('linkedin')).toContain('REPLY_CANDIDATE_CREATED');
    expect(acts('linkedin')).not.toContain('REPLY_DRAFTED');
    expect(acts('linkedin')).not.toContain('REPLY_SENT');
  });

  it('APPROVAL-1. setting ON + a reply classified AUTO_REPLY: the scheduler drafts it but NEVER sends it, however many cycles run', async () => {
    await campaignWithInbound({ autoReply: true });
    h.groq.queue.push(FakeGroq.goodReply());

    for (let i = 0; i < 8; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }

    expect(replySends()).toHaveLength(0);
    expect(h.provider.sendCalls).toHaveLength(0);
    const candidate = candidates().find((c) => c.prospectId === replyProspect().id)!;
    expect(candidate.decisionMode).toBe('AUTO_REPLY'); // the classification that used to be sent automatically
    expect(candidate.status).toBe('DRAFTED'); // waiting for approval
    expect(h.ctx.messageRepo.get(candidate.draftMessageId!)?.status).toBe('draft');
    expect(acts('linkedin')).toContain('REPLY_DRAFTED');
    expect(acts('linkedin')).not.toContain('REPLY_SEND_STARTED');
    expect(acts('linkedin')).not.toContain('REPLY_SENT');
  });

  it('APPROVAL-2. a scheduler-triggered reply send is refused before the browser is touched, with the setting ON or OFF', async () => {
    await campaignWithInbound({ autoReply: true });
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();

    for (const autoReplyToInbound of [true, false]) {
      h.ctx.settings.update({ autoReplyToInbound });
      pastPacing();
      const result = await h.ctx.sending.sendReply(drafted.id, 'scheduler');
      expect(result.outcome, String(autoReplyToInbound)).toBe('BLOCKED');
      expect(result.code, String(autoReplyToInbound)).toBe('REPLY_REQUIRES_APPROVAL');
    }
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.replyCandidateRepo.get(drafted.id)?.status).toBe('DRAFTED'); // untouched, still waiting for approval
    expect(h.ctx.messageRepo.get(drafted.draftMessageId!)?.status).toBe('draft');
  });

  it('APPROVAL-3. the pre-send policy itself refuses any REPLY with a scheduler trigger, whatever else is true', () => {
    const decision = evaluatePreSend({
      mode: 'REPLY',
      automationPausedSetting: false,
      sessionPaused: false,
      browserOpen: true,
      accountState: 'CONNECTED',
      withinActiveHours: true,
      remainingMessagesToday: 100,
      dailyMessageLimit: 100,
      lastSendAttemptAt: null,
      minimumDelaySeconds: 300,
      now: new Date(),
      prospect: { status: 'messaged', conversationStage: 1, doNotContact: false, requiresReview: false },
      unansweredInbound: true,
      followUp: null,
      reply: { eligible: true, reason: null, message: 'eligible' },
      draft: { status: 'draft', fingerprint: 'fp' },
      hasConfirmedFirstMessage: true,
      hasUncertainFirstMessage: false,
      duplicateFingerprintExists: false,
      sendInProgress: false,
      schedulerHalted: false,
      trigger: 'scheduler',
      campaignStatus: 'RUNNING'
    });
    expect(decision).toMatchObject({ allowed: false, reason: 'REPLY_REQUIRES_APPROVAL' });
  });

  it('2 + 19 + 24 + 29. an approved reply goes through the stabilised REPLY path and is booked correctly', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();
    expect(replySends()).toHaveLength(0);

    const result = await approve(drafted.id);
    expect(result.outcome).toBe('CONFIRMED');

    expect(replySends()).toHaveLength(1);
    const call = replySends()[0];
    expect(call.options.mode).toBe('REPLY');
    expect(call.options.expectedLastInboundText).toBe(INBOUND);
    expect(call.options.expectedLastOutboundText).toBeNull();
    expect(call.target.expectedFullName).toBe('Jane Reply');
    expect(call.fingerprint).toBeTruthy();
    const candidate = h.ctx.replyCandidateRepo.get(drafted.id)!;
    expect(candidate.status).toBe('SENT');
    expect(candidate.attempts).toBe(1);
    expect(candidate.intent).toBe('QUESTION');
    const message = h.ctx.messageRepo.get(candidate.draftMessageId!)!;
    expect(message.status).toBe('sent');
    expect(message.messageType).toBe('reply');
    expect(message.confirmedAt).toBeTruthy();
    expect(h.ctx.conversationRepo.getForProspect(replyProspect().id)?.unread_reply).toBe(0);
    expect(acts('linkedin')).toContain('REPLY_SENT');
  });

  it('3. the model is given the recent conversation, the inbound to answer and the persona - and no invented context', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await draftedReply();

    const prompt = JSON.stringify(h.groq.calls[h.groq.calls.length - 1].body);
    expect(prompt).toContain('CONVERSATION SO FAR');
    expect(prompt).toContain(INBOUND.slice(0, 30));
    expect(prompt).toContain(PRIOR.slice(0, 30));
    expect(prompt).toContain('SENDER PERSONA');
    expect(prompt).toContain('never invent prices');
  });

  it('4 + 28. an inbound the operator already answered is reconciled in the database: nothing is generated, nothing reaches LinkedIn', async () => {
    await campaignWithInbound();
    importOperatorReply(replyProspect().id, 'Sure - we do lead generation for UAE teams.', 1);
    h.provider.histories['jane-reply'] = [out(PRIOR, 100), inb(INBOUND, 2), out('Sure - we do lead generation for UAE teams.', 1)];
    h.groq.queue.push(FakeGroq.goodReply());

    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }

    expect(candidates().filter((c) => c.status === 'CANDIDATE' || c.status === 'DRAFTED')).toHaveLength(0);
    expect(replySends()).toHaveLength(0);
    expect(acts('linkedin')).not.toContain('REPLY_SENT');
    expect(acts('linkedin')).not.toContain('REPLY_DRAFTED');
  });

  it('4b. a candidate detected earlier is closed as handled once the operator answers by hand', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();

    importOperatorReply(replyProspect().id, 'I answered this one myself, thanks.', 0);
    const outcome = h.ctx.replies.reconcile(drafted.id);

    expect(outcome.stillActionable).toBe(false);
    const after = h.ctx.replyCandidateRepo.get(drafted.id)!;
    expect(after.status).toBe('SKIPPED');
    expect(h.ctx.messageRepo.get(drafted.draftMessageId!)?.status).toBe('superseded');
    expect(h.ctx.conversationRepo.getForProspect(replyProspect().id)?.unread_reply).toBe(0);
    expect(replySends()).toHaveLength(0);
  });

  it('5 + 25. the same inbound can never be replied to twice (durable identity + fingerprint protection)', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply(), FakeGroq.goodReply());
    const drafted = await draftedReply();
    expect((await approve(drafted.id)).outcome).toBe('CONFIRMED');

    for (let i = 0; i < 4; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(replySends()).toHaveLength(1);
    expect(candidates().filter((c) => c.prospectId === replyProspect().id)).toHaveLength(1);
    // A second approval of the same candidate is refused outright.
    const again = await approve(drafted.id);
    expect(again.outcome).toBe('BLOCKED');
    expect(replySends()).toHaveLength(1);
  });

  it('6 + 30. a restart neither duplicates an approved reply nor forgets the setting', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();
    expect((await approve(drafted.id)).outcome).toBe('CONFIRMED');

    const ctx = h.restart();
    expect(ctx.settings.get('autoReplyToInbound')).toBe(true);
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await ctx.scheduler.runCycle();
    }
    expect(replySends()).toHaveLength(0);
    expect(ctx.replyCandidateRepo.list({ limit: 50, offset: 0 }).items.filter((c) => c.status === 'SENT')).toHaveLength(1);
  });

  it('7 + 8. an approval after the operator already answered on LinkedIn is refused at send time and reconciled', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();

    h.provider.histories['jane-reply'] = [out(PRIOR, 100), inb(INBOUND, 2), out('Already replied by hand.', 0)];
    const result = await approve(drafted.id);

    expect(result.outcome).toBe('BLOCKED');
    expect(replySends()).toHaveLength(1); // the attempt reached the guarded provider path...
    const after = h.ctx.replyCandidateRepo.get(drafted.id)!;
    expect(after.status).toBe('SKIPPED'); // ...which refused it and reconciled the conversation
    expect(after.statusReason).toMatch(/INBOUND_ALREADY_ANSWERED/);
    expect(h.ctx.messageRepo.get(drafted.draftMessageId!)?.status).toBe('superseded');
    expect(acts('linkedin')).toContain('REPLY_SKIPPED');
    expect(acts('linkedin')).not.toContain('REPLY_SENT');
  });

  it('9. a newer inbound after drafting means the stale reply is not sent, even when approved', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();

    h.provider.histories['jane-reply'] = [out(PRIOR, 100), inb(INBOUND, 2), inb('Actually, never mind - wrong person.', 0)];
    await approve(drafted.id);

    const after = h.ctx.replyCandidateRepo.get(drafted.id)!;
    expect(after.status).toBe('SKIPPED');
    expect(after.statusReason).toMatch(/INBOUND_SUPERSEDED/);
    expect(acts('linkedin')).not.toContain('REPLY_SENT');
  });

  it('10 + 11 + 12 + 13. recipient mismatch, thread mismatch, unsettled history and a challenge all block an approved reply', async () => {
    for (const scenario of ['recipient', 'thread', 'unsettled', 'challenge'] as const) {
      h = createHarness();
      await connect(h);
      await campaignWithInbound();
      h.groq.queue.push(FakeGroq.goodReply());
      const drafted = await draftedReply();

      if (scenario === 'recipient') h.provider.sendScript = () => h.provider.blocked('RECIPIENT_MISMATCH');
      if (scenario === 'thread') h.provider.histories['jane-reply'] = [out('a completely different conversation', 50)];
      if (scenario === 'unsettled') {
        h.provider.histories['jane-reply'] = [];
        h.provider.historySettled['jane-reply'] = false;
      }
      if (scenario === 'challenge') h.provider.state = 'CHECKPOINT';

      await approve(drafted.id);

      const after = h.ctx.replyCandidateRepo.get(drafted.id)!;
      expect(after.status, scenario).not.toBe('SENT');
      expect(acts('linkedin'), scenario).not.toContain('REPLY_SENT');
      await h.cleanup();
      h = createHarness();
      await connect(h);
    }
  });

  it('14. a blatant do-not-contact request is stopped by the existing classification before a reply is ever considered', async () => {
    await campaignWithInbound({ inbound: 'Please do not contact me again.', autoSendFollowUps: true });
    const replyCalls = () => h.groq.calls.filter((c) => JSON.stringify(c.body).includes('CONVERSATION SO FAR'));
    h.groq.queue.push(FakeGroq.goodReply());

    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }

    // The conversation classifier already marked it OPTED_OUT at import time; the reply layer never sees it.
    expect(h.ctx.connectionRepo.getByProspect(replyProspect().id)?.conversationState).toBe('OPTED_OUT');
    expect(candidates().filter((c) => c.prospectId === replyProspect().id)).toHaveLength(0);
    expect(replySends()).toHaveLength(0);
    expect(replyCalls()).toHaveLength(0);
  });

  it('14b. an opt-out that only the reply layer recognises marks do-not-contact, cancels outreach and sends nothing', async () => {
    await campaignWithInbound({ inbound: 'Please take me off your list.', autoSendFollowUps: true });
    const replyCalls = () => h.groq.calls.filter((c) => JSON.stringify(c.body).includes('CONVERSATION SO FAR'));
    h.groq.queue.push(FakeGroq.goodReply());

    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }

    const candidate = candidates().find((c) => c.prospectId === replyProspect().id)!;
    expect(candidate.status).toBe('OPTED_OUT');
    expect(candidate.intent).toBe('OPT_OUT');
    expect(h.ctx.prospects.get(replyProspect().id).doNotContact).toBe(true);
    expect(h.ctx.connectionRepo.getByProspect(replyProspect().id)?.doNotContact).toBe(true);
    expect(replySends()).toHaveLength(0);
    expect(replyCalls()).toHaveLength(0); // the model was never asked to write an objection-handling reply
    expect(acts('linkedin')).toContain('REPLY_OPT_OUT');
  });

  it('15 + 16. an ambiguous refusal and an unsupported factual question are parked for review, never sent', async () => {
    for (const inbound of ['Maybe later, we will see.', 'How much does this cost?']) {
      h = createHarness();
      await connect(h);
      await campaignWithInbound({ inbound });
      h.groq.queue.push(FakeGroq.goodReply());
      for (let i = 0; i < 2; i++) {
        pastPacing();
        await h.ctx.scheduler.runCycle();
      }
      const candidate = candidates().find((c) => c.prospectId === replyProspect().id)!;
      expect(candidate.status, inbound).toBe('REQUIRES_REVIEW');
      expect(replySends(), inbound).toHaveLength(0);
      expect(h.groq.calls.filter((c) => JSON.stringify(c.body).includes('CONVERSATION SO FAR')), inbound).toHaveLength(0); // nothing is generated for a message we must not answer
      expect(acts('linkedin'), inbound).toContain('REPLY_NEEDS_REVIEW');
      await h.cleanup();
    }
    h = createHarness();
    await connect(h);
  });

  it('17 + 18. a reply that fails validation is never sent, and regeneration is bounded', async () => {
    await campaignWithInbound();
    h.ctx.settings.update({ autoReplyMaxDraftAttempts: 2 });
    // Both attempts invent a price: validation refuses them.
    h.groq.queue.push(FakeGroq.goodReply('Happy to help - it costs AED 5000 per month for the full service.'), FakeGroq.goodReply('Sure - our price is AED 4000 monthly with a guarantee.'));

    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }

    const candidate = candidates().find((c) => c.prospectId === replyProspect().id)!;
    expect(candidate.status).toBe('REQUIRES_REVIEW');
    expect(candidate.draftAttempts).toBe(2); // bounded: exactly the configured number, then a person decides
    expect(h.groq.calls.filter((c) => JSON.stringify(c.body).includes('CONVERSATION SO FAR'))).toHaveLength(2); // exactly the bounded number of reply generations
    expect(replySends()).toHaveLength(0);
    expect(acts('linkedin')).toContain('REPLY_DRAFT_REJECTED');
  });

  it('20 + 35. an approved reply advances the one global pacing clock by the configured interval', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();
    const before = h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday;
    expect((await approve(drafted.id)).outcome).toBe('CONFIRMED');

    const status = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(status.messagesSentToday).toBe(before + 1); // replies share the one global daily cap
    expect(Date.parse(status.nextEligibleSendAt!) - Date.parse(status.lastMessageSentAt!)).toBe(300_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1); // nothing else goes out inside the interval
  });

  it('21 + 27. a FAILED approved reply is marked FAILED and nothing else is sent in its place', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();
    h.provider.sendScript = () => h.provider.failed('SEND_REJECTED');

    const result = await approve(drafted.id);

    expect(result.outcome).toBe('FAILED');
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.replyCandidateRepo.get(drafted.id)?.status).toBe('FAILED');
  });

  it('22 + 23. an UNCERTAIN approved reply is terminal: never retried by the scheduler, not even after a restart', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();
    h.provider.sendScript = () => uncertain();

    expect((await approve(drafted.id)).outcome).toBe('UNCERTAIN');
    expect(h.ctx.replyCandidateRepo.get(drafted.id)?.status).toBe('UNCERTAIN');
    expect(acts('linkedin')).toContain('REPLY_UNCERTAIN');

    const ctx = h.restart();
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await ctx.scheduler.runCycle();
    }
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(ctx.replyCandidateRepo.get(drafted.id)?.status).toBe('UNCERTAIN');
  });

  it('26. with a drafted reply and a due no-reply follow-up, the scheduler sends the follow-up - never the reply', async () => {
    await campaignWithInbound({ autoSendFollowUps: true });
    h.groq.queue.push(FakeGroq.goodReply(), followUpDraft, followUpDraft);

    await draftWithoutSending();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }

    expect(replySends()).toHaveLength(0);
    expect(followUpSends().length).toBeGreaterThan(0); // genuine no-reply follow-ups stay automatic
    expect(followUpSends().every((c) => c.target.expectedFullName === 'Jane Silent')).toBe(true);
    expect(candidates().find((c) => c.prospectId === replyProspect().id)?.status).toBe('DRAFTED');
  });

  it('32. a paused campaign blocks an approved reply exactly as it blocks every other send to its members', async () => {
    const campaign = await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();

    h.ctx.campaigns.pause(campaign.id);
    const result = await approve(drafted.id);
    expect(result.outcome).toBe('BLOCKED');
    expect(result.code).toBe('CAMPAIGN_NOT_RUNNING');
    expect(replySends()).toHaveLength(0);
    expect(h.ctx.campaigns.get(campaign.id).status).toBe('PAUSED');
  });

  it('33 + 34. the daily cap and the active window apply to approved replies as well', async () => {
    const campaign = await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();
    pastPacing();

    // 33. daily cap: the day's allowance is already spent.
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    h.ctx.counterRepo.ensure(ramp.businessDate, ramp.currentRampDay, ramp.dailyMessageLimit);
    for (let i = 0; i < ramp.dailyMessageLimit; i++) h.ctx.counterRepo.recordConfirmedSend(ramp.businessDate, hoursAgo(1));
    expect((await h.ctx.sending.sendReply(drafted.id, 'manual')).code).toBe('DAILY_LIMIT_REACHED');
    expect(replySends()).toHaveLength(0);

    // 34. active hours: outside the window nothing is sent either.
    h.ctx.campaigns.updateSchedule(campaign.id, { activeHoursStart: '09:00', activeHoursEnd: '10:00' });
    h.clock.set('2026-09-15T20:00:00.000Z'); // midnight Dubai: outside 09:00-10:00
    expect((await h.ctx.sending.sendReply(drafted.id, 'manual')).code).toBe('OUTSIDE_ACTIVE_HOURS');
    expect(replySends()).toHaveLength(0);
  });
});

/** Regression: an UNCERTAIN reply resolved by the operator is booked as a REPLY, on its own reply candidate. */
describe('resolveUncertain for a reply (message_type = reply)', () => {
  async function uncertainReply(): Promise<{ candidateId: number; messageId: number }> {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    const drafted = await draftedReply();
    h.provider.sendScript = () => uncertain();
    expect((await approve(drafted.id)).outcome).toBe('UNCERTAIN');
    const message = h.ctx.messageRepo.get(drafted.draftMessageId!)!;
    expect(message.status).toBe('uncertain');
    expect(message.messageType).toBe('reply');
    return { candidateId: drafted.id, messageId: message.id };
  }
  const resolvedEntry = () => h.ctx.activity.list({ limit: 500, offset: 0 }).items.find((a) => a.action === 'FIRST_MESSAGE_UNCERTAIN_RESOLVED');
  const followUpSnapshot = () => h.ctx.followUpRepo.list({ limit: 500, offset: 0 }).items.map((c) => `${c.id}:${c.status}`);

  it("'sent': the message becomes sent, the reply candidate SENT, and it is recorded as a REPLY - not a first message", async () => {
    const { candidateId, messageId } = await uncertainReply();
    const followUpsBefore = followUpSnapshot();

    const updated = h.ctx.sending.resolveUncertain(messageId, 'sent');

    expect(updated.status).toBe('sent');
    expect(updated.messageType).toBe('reply');
    expect(h.ctx.replyCandidateRepo.get(candidateId)?.status).toBe('SENT');
    const entry = resolvedEntry()!;
    expect(entry.metadata).toMatchObject({ mode: 'REPLY', replyCandidateId: candidateId, resolution: 'sent' });
    expect(entry.summary).toMatch(/uncertain reply/);
    expect(entry.summary).not.toMatch(/first message/);
    expect(h.ctx.conversationRepo.getForProspect(replyProspect().id)?.unread_reply).toBe(0);
    expect(followUpSnapshot()).toEqual(followUpsBefore); // no follow-up candidate is touched
  });

  it("'not_sent': the message becomes failed and the SAME reply candidate is FAILED (no follow-up candidate is touched)", async () => {
    const { candidateId, messageId } = await uncertainReply();
    const followUpsBefore = followUpSnapshot();

    const updated = h.ctx.sending.resolveUncertain(messageId, 'not_sent');

    expect(updated.status).toBe('failed');
    expect(h.ctx.replyCandidateRepo.get(candidateId)?.status).toBe('FAILED');
    expect(followUpSnapshot()).toEqual(followUpsBefore);
    const entry = resolvedEntry()!;
    expect(entry.metadata).toMatchObject({ mode: 'REPLY', replyCandidateId: candidateId, resolution: 'not_sent' });
    expect(entry.summary).toMatch(/uncertain reply/);
  });

  it('a reply resolved as not sent is still never sent by the scheduler afterwards', async () => {
    const { candidateId, messageId } = await uncertainReply();
    h.ctx.sending.resolveUncertain(messageId, 'not_sent');
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(replySends()).toHaveLength(1); // only the original approved attempt
    expect(h.ctx.replyCandidateRepo.get(candidateId)?.status).toBe('FAILED');
  });
});

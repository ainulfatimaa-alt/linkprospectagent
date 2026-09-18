import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import type { LinkedInSendResult, LinkedInThreadMessage } from '../src/core/providers';
import type { CampaignRecord } from '../src/shared/types/campaigns';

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
 * silent one so follow-up priority can be observed. `threads` lets a test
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

/** Run cycles until a reply has been attempted, or the budget runs out. */
async function cyclesUntilReplySent(max = 6): Promise<void> {
  for (let i = 0; i < max && replySends().length === 0; i++) {
    pastPacing();
    await h.ctx.scheduler.runCycle();
  }
}

/**
 * Draft without sending in the same cycle. A cycle normally drafts AND sends
 * one message; recording an outbound send "just now" puts the global pacing
 * clock in the way, so the cycle drafts and then stops - which is how a test
 * gets hold of a DRAFTED reply before the send slot arrives.
 */
async function draftWithoutSending(): Promise<void> {
  const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
  h.ctx.counterRepo.ensure(ramp.businessDate, ramp.currentRampDay, ramp.dailyMessageLimit);
  h.ctx.counterRepo.recordConfirmedSend(ramp.businessDate, h.clock.now.toISOString());
  await h.ctx.scheduler.runCycle();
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

describe('guarded automatic replies to inbound LinkedIn messages', () => {
  it('36. no live LinkedIn provider is ever used in these tests', () => {
    expect(h.ctx.linkedinProvider.name).toBe('FakeLinkedInProvider');
  });

  it('1. with the setting OFF nothing is ever sent, although the inbound is still detected and reconciled', async () => {
    await campaignWithInbound({ autoReply: false });
    h.groq.queue.push(FakeGroq.goodReply());

    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }

    expect(replySends()).toHaveLength(0);
    // Detection still happened: the operator can see what is waiting.
    const waiting = candidates().filter((c) => c.status === 'CANDIDATE');
    expect(waiting).toHaveLength(1);
    expect(waiting[0].prospectId).toBe(replyProspect().id);
    expect(acts('linkedin')).toContain('REPLY_CANDIDATE_CREATED');
    // ... but nothing was drafted or sent while it is off.
    expect(acts('linkedin')).not.toContain('REPLY_DRAFTED');
    expect(acts('linkedin')).not.toContain('REPLY_SENT');
  });

  it('2 + 19 + 24 + 29. ON: an unanswered inbound is drafted, sent through the stabilised REPLY path and booked correctly', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());

    await cyclesUntilReplySent();

    expect(replySends()).toHaveLength(1);
    const call = replySends()[0];
    // 24. the same guarded provider path, with the reply-specific send-time expectation.
    expect(call.options.mode).toBe('REPLY');
    expect(call.options.expectedLastInboundText).toBe(INBOUND);
    expect(call.options.expectedLastOutboundText).toBeNull();
    expect(call.target.expectedFullName).toBe('Jane Reply');
    expect(call.fingerprint).toBeTruthy();
    // 19. bookkeeping
    const candidate = candidates().find((c) => c.prospectId === replyProspect().id)!;
    expect(candidate.status).toBe('SENT');
    expect(candidate.attempts).toBe(1);
    expect(candidate.intent).toBe('QUESTION');
    expect(candidate.decisionMode).toBe('AUTO_REPLY');
    const message = h.ctx.messageRepo.get(candidate.draftMessageId!)!;
    expect(message.status).toBe('sent');
    expect(message.messageType).toBe('reply');
    expect(message.confirmedAt).toBeTruthy();
    expect(h.ctx.conversationRepo.getForProspect(replyProspect().id)?.unread_reply).toBe(0); // no longer "waiting"
    expect(acts('linkedin')).toContain('REPLY_SENT');
  });

  it('3. the model is given the recent conversation, the inbound to answer and the persona - and no invented context', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await cyclesUntilReplySent();

    const prompt = JSON.stringify(h.groq.calls[h.groq.calls.length - 1].body);
    expect(prompt).toContain('CONVERSATION SO FAR');
    expect(prompt).toContain(INBOUND.slice(0, 30)); // the message to answer
    expect(prompt).toContain(PRIOR.slice(0, 30)); // what was said before
    expect(prompt).toContain('SENDER PERSONA');
    expect(prompt).toContain('never invent prices');
  });

  it('4 + 28. an inbound the operator already answered is reconciled in the database: nothing is generated, nothing reaches LinkedIn', async () => {
    await campaignWithInbound();
    // The operator replied by hand on LinkedIn; a history read has recorded that outbound message.
    importOperatorReply(replyProspect().id, 'Sure - we do lead generation for UAE teams.', 1);
    h.provider.histories['jane-reply'] = [out(PRIOR, 100), inb(INBOUND, 2), out('Sure - we do lead generation for UAE teams.', 1)];
    h.groq.queue.push(FakeGroq.goodReply());

    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }

    // Reconciled before anything happened: no candidate waiting, no model call, no send attempt at all.
    expect(candidates().filter((c) => c.status === 'CANDIDATE' || c.status === 'DRAFTED')).toHaveLength(0);
    expect(replySends()).toHaveLength(0);
    expect(acts('linkedin')).not.toContain('REPLY_SENT');
    expect(acts('linkedin')).not.toContain('REPLY_DRAFTED');
  });

  it('4b. a candidate detected earlier is closed as handled once the operator answers by hand', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await draftWithoutSending(); // candidate detected and drafted, waiting for a send slot
    const drafted = candidates().find((c) => c.status === 'DRAFTED');
    expect(drafted).toBeTruthy();

    importOperatorReply(replyProspect().id, 'I answered this one myself, thanks.', 0);
    const outcome = h.ctx.replies.reconcile(drafted!.id);

    expect(outcome.stillActionable).toBe(false);
    const after = h.ctx.replyCandidateRepo.get(drafted!.id)!;
    expect(after.status).toBe('SKIPPED');
    expect(h.ctx.messageRepo.get(drafted!.draftMessageId!)?.status).toBe('superseded');
    expect(h.ctx.conversationRepo.getForProspect(replyProspect().id)?.unread_reply).toBe(0);
    expect(replySends()).toHaveLength(0);
  });

  it('5 + 25. the same inbound can never be replied to twice (durable identity + fingerprint protection)', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply(), FakeGroq.goodReply());
    await cyclesUntilReplySent();
    expect(replySends()).toHaveLength(1);

    // Many more cycles, with the same inbound still the last message as far as the database knows.
    for (let i = 0; i < 4; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(replySends()).toHaveLength(1);
    expect(candidates().filter((c) => c.prospectId === replyProspect().id)).toHaveLength(1);
    // A second attempt through the service is refused outright.
    const candidate = candidates().find((c) => c.prospectId === replyProspect().id)!;
    const again = await h.ctx.sending.sendReply(candidate.id, 'scheduler');
    expect(again.outcome).toBe('BLOCKED');
    expect(replySends()).toHaveLength(1);
  });

  it('6 + 30. a restart neither duplicates a sent reply nor forgets the setting', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await cyclesUntilReplySent();
    expect(replySends()).toHaveLength(1);

    const ctx = h.restart();
    expect(ctx.settings.get('autoReplyToInbound')).toBe(true); // 30. survives restart
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await ctx.scheduler.runCycle();
    }
    expect(replySends()).toHaveLength(0); // the fresh provider records nothing: no duplicate reply
    expect(ctx.replyCandidateRepo.list({ limit: 50, offset: 0 }).items.filter((c) => c.status === 'SENT')).toHaveLength(1);
  });

  it('7 + 8. a manual outbound appearing after the draft supersedes it: nothing is sent', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    // Draft first (no send yet: pacing is not due).
    await draftWithoutSending();
    const drafted = candidates().find((c) => c.status === 'DRAFTED');
    expect(drafted).toBeTruthy();

    // The operator answers on LinkedIn before the send slot arrives.
    h.provider.histories['jane-reply'] = [out(PRIOR, 100), inb(INBOUND, 2), out('Already replied by hand.', 0)];
    pastPacing();
    await h.ctx.scheduler.runCycle();

    expect(replySends()).toHaveLength(1); // the attempt was made...
    const after = h.ctx.replyCandidateRepo.get(drafted!.id)!;
    expect(after.status).toBe('SKIPPED'); // ...and refused at send time, then reconciled
    expect(after.statusReason).toMatch(/INBOUND_ALREADY_ANSWERED/);
    expect(h.ctx.messageRepo.get(drafted!.draftMessageId!)?.status).toBe('superseded');
    expect(acts('linkedin')).toContain('REPLY_SKIPPED');
    expect(acts('linkedin')).not.toContain('REPLY_SENT');
  });

  it('9. a newer inbound after drafting means the stale reply is not sent', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await draftWithoutSending();
    const drafted = candidates().find((c) => c.status === 'DRAFTED')!;

    h.provider.histories['jane-reply'] = [out(PRIOR, 100), inb(INBOUND, 2), inb('Actually, never mind - wrong person.', 0)];
    pastPacing();
    await h.ctx.scheduler.runCycle();

    const after = h.ctx.replyCandidateRepo.get(drafted.id)!;
    expect(after.status).toBe('SKIPPED');
    expect(after.statusReason).toMatch(/INBOUND_SUPERSEDED/);
    expect(acts('linkedin')).not.toContain('REPLY_SENT');
  });

  it('10 + 11 + 12 + 13. recipient mismatch, thread mismatch, unsettled history and a challenge all block the reply', async () => {
    for (const scenario of ['recipient', 'thread', 'unsettled', 'challenge'] as const) {
      h = createHarness();
      await connect(h);
      await campaignWithInbound();
      h.groq.queue.push(FakeGroq.goodReply());
      await draftWithoutSending(); // draft
      const drafted = candidates().find((c) => c.status === 'DRAFTED');
      expect(drafted, scenario).toBeTruthy();

      if (scenario === 'recipient') h.provider.sendScript = () => h.provider.blocked('RECIPIENT_MISMATCH');
      if (scenario === 'thread') h.provider.histories['jane-reply'] = [out('a completely different conversation', 50)];
      if (scenario === 'unsettled') {
        h.provider.histories['jane-reply'] = [];
        h.provider.historySettled['jane-reply'] = false;
      }
      if (scenario === 'challenge') h.provider.state = 'CHECKPOINT';

      pastPacing();
      await h.ctx.scheduler.runCycle();

      const after = h.ctx.replyCandidateRepo.get(drafted!.id)!;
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

  it('20 + 35. a confirmed reply advances the one global pacing clock by the configured interval', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await cyclesUntilReplySent();
    expect(replySends()).toHaveLength(1);

    const status = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(status.messagesSentToday).toBe(1);
    expect(Date.parse(status.nextEligibleSendAt!) - Date.parse(status.lastMessageSentAt!)).toBe(300_000);
    // And the next cycle is refused by pacing, exactly like any other outbound.
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1); // nothing else goes out inside the interval
  });

  it('21 + 27. a FAILED reply does not hand the cycle to another prospect', async () => {
    await campaignWithInbound({ autoSendFollowUps: true });
    h.groq.queue.push(FakeGroq.goodReply(), { message: 'Hi Jane, one more thought since we last spoke about growth plans in Dubai.', followupStyle: 'value-add', reasoningSummary: 'Adds a thought.' } as never);
    await draftWithoutSending(); // draft(s)
    h.provider.sendScript = () => h.provider.failed('SEND_REJECTED');

    pastPacing();
    await h.ctx.scheduler.runCycle();

    expect(replySends()).toHaveLength(1);
    expect(h.provider.sendCalls).toHaveLength(1); // exactly one outbound action in the cycle, and it was the reply
    expect(followUpSends()).toHaveLength(0);
    const candidate = candidates().find((c) => c.prospectId === replyProspect().id)!;
    expect(candidate.status).toBe('FAILED');
  });

  it('22 + 23. an UNCERTAIN reply persists the scheduler halt and is never retried', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await draftWithoutSending();
    h.provider.sendScript = () => uncertain();

    pastPacing();
    await h.ctx.scheduler.runCycle();

    expect(replySends()).toHaveLength(1);
    const candidate = candidates().find((c) => c.prospectId === replyProspect().id)!;
    expect(candidate.status).toBe('UNCERTAIN');
    expect(h.ctx.schedulerHaltRepo.get().halted).toBe(true); // 22. persisted immediately
    expect(h.ctx.scheduler.isHalted()).toBe(true);
    expect(acts('linkedin')).toContain('REPLY_UNCERTAIN');

    // 23. never retried, not even after a restart with a provider that would confirm.
    const ctx = h.restart();
    expect(ctx.scheduler.isHalted()).toBe(true);
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await ctx.scheduler.runCycle();
    }
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(ctx.replyCandidateRepo.get(candidate.id)?.status).toBe('UNCERTAIN');
  });

  it('26. an eligible inbound reply is sent before a due cold follow-up', async () => {
    await campaignWithInbound({ autoSendFollowUps: true });
    const followUpDraft = { message: 'Hi Jane, one quick thought since we last spoke: teams here are rethinking how they qualify leads.', followupStyle: 'value-add', reasoningSummary: 'Adds one observation.' } as never;
    h.groq.queue.push(FakeGroq.goodReply(), followUpDraft, followUpDraft);

    await draftWithoutSending(); // drafting cycle
    pastPacing();
    await h.ctx.scheduler.runCycle(); // one send

    expect(replySends()).toHaveLength(1);
    expect(followUpSends()).toHaveLength(0); // the person who wrote to us goes first
    expect(h.provider.sendCalls).toHaveLength(1);
  });

  it('31. switching the setting OFF stops a pending drafted reply from being sent', async () => {
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await draftWithoutSending();
    expect(candidates().some((c) => c.status === 'DRAFTED')).toBe(true);

    h.ctx.settings.update({ autoReplyToInbound: false });
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(replySends()).toHaveLength(0);
    // An explicit scheduler-triggered send is refused too.
    const drafted = candidates().find((c) => c.status === 'DRAFTED')!;
    const result = await h.ctx.sending.sendReply(drafted.id, 'scheduler');
    expect(result.code).toBe('AUTO_REPLY_DISABLED');
    expect(replySends()).toHaveLength(0);
  });

  it('32. a paused campaign blocks automatic replies exactly as it blocks every other automatic send', async () => {
    const campaign = await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await draftWithoutSending();
    const drafted = candidates().find((c) => c.status === 'DRAFTED')!;

    h.ctx.campaigns.pause(campaign.id);
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(replySends()).toHaveLength(0);
    const result = await h.ctx.sending.sendReply(drafted.id, 'scheduler');
    expect(result.outcome).toBe('BLOCKED');
    expect(result.code).toBe('CAMPAIGN_NOT_RUNNING');
    expect(h.ctx.campaigns.get(campaign.id).status).toBe('PAUSED');
  });

  it('33 + 34. the daily cap and the active window apply to replies as well', async () => {
    const campaign = await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await draftWithoutSending();
    const drafted = candidates().find((c) => c.status === 'DRAFTED')!;

    // 33. daily cap: the day's allowance is already spent.
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    h.ctx.counterRepo.ensure(ramp.businessDate, ramp.currentRampDay, ramp.dailyMessageLimit);
    for (let i = 0; i < ramp.dailyMessageLimit; i++) h.ctx.counterRepo.recordConfirmedSend(ramp.businessDate, h.clock.now.toISOString());
    expect((await h.ctx.sending.sendReply(drafted.id, 'scheduler')).code).toBe('DAILY_LIMIT_REACHED');
    expect(replySends()).toHaveLength(0);

    // 34. active hours: outside the window nothing is sent either.
    h.ctx.campaigns.updateSchedule(campaign.id, { activeHoursStart: '09:00', activeHoursEnd: '10:00' });
    h.clock.set('2026-09-14T20:00:00.000Z'); // midnight Dubai: outside 09:00-10:00
    expect((await h.ctx.sending.sendReply(drafted.id, 'scheduler')).code).toBe('OUTSIDE_ACTIVE_HOURS');
    expect(replySends()).toHaveLength(0);
  });
});

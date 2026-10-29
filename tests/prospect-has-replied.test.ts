import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import type { LinkedInThreadMessage } from '../src/core/providers';
import type { CampaignRecord } from '../src/shared/types/campaigns';

/**
 * PROSPECT_HAS_REPLIED: the automatic no-reply follow-up sequence is only for
 * contacts who have NEVER replied. Any genuine inbound message - however old,
 * answered or not, imported or observed, with or without a timestamp - takes
 * the contact out of the sequence for good. Our own reply becoming the last
 * message in the thread does not bring them back in (live 2026-09-21: an
 * auto-reply to a six-week-old greeting turned into a 72 h "no reply" chase).
 */

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
  h.provider.enforceThreadRules = true;
});
afterEach(async () => {
  await h.cleanup();
});

const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: hoursAgo(hours) });
const inb = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'inbound', text, sentAt: hoursAgo(hours) });
const acts = (category?: 'campaign' | 'scheduler' | 'linkedin'): string[] => h.ctx.activity.list({ limit: 500, offset: 0, category }).items.map((a) => a.action);
const followUpSends = () => h.provider.sendCalls.filter((c) => c.options.mode === 'FOLLOW_UP');
const replySends = () => h.provider.sendCalls.filter((c) => c.options.mode === 'REPLY');
const pastPacing = (): void => h.clock.advance(60 * 60_000);
const candidatesFor = (prospectId: number) => h.ctx.followUpRepo.list({ limit: 100, offset: 0 }).items.filter((c) => c.prospectId === prospectId);
const groqFollowUpCalls = () => h.groq.calls.filter((x) => JSON.stringify(x.body).toLowerCase().includes('follow-up'));

const PRIOR = 'Hi Jane, we are connected here but never had a chance to chat. What are you focused on these days?';
const OUR_ANSWER = 'Hi Jane, thanks for asking - things are going well here. How is the quarter shaping up for you?';
const followUpDraft = { message: 'Hi Jane, one quick thought since we last spoke: many teams I meet in Dubai are rethinking how they qualify leads this quarter. Is that on your radar, or should I leave it here?', followupStyle: 'value-add', reasoningSummary: 'Adds one observation and makes declining easy.' };
const followUpDraft2 = { message: 'Hi Jane, closing the loop from my side. If lead qualification becomes a priority later this year, feel free to ping me - otherwise no need to reply.', followupStyle: 'gentle', reasoningSummary: 'Graceful close, no pressure.' };

/** Sync the given connections and START an auto-follow-up campaign (auto first messages off, wide hours). */
async function campaignWith(list: { profileUrl: string; fullName: string; headline: string | null }[], histories: Record<string, LinkedInThreadMessage[]>, opts: { autoReply?: boolean } = {}): Promise<CampaignRecord> {
  const seed = { profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null };
  h.provider.connectionsList = [seed, ...list];
  h.provider.histories = { 'seed-0': [], ...histories };
  await h.ctx.connectionSync.runDiscoveryBatch(Math.min(50, list.length + 1));
  await h.ctx.connectionSync.runHistoryBatch(Math.min(25, list.length + 1));
  const created = h.ctx.campaigns.create({ name: 'Replied protection', autoSendFirstMessage: false, autoSendFollowUps: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  const seedProspect = h.ctx.prospectRepo.getByUrl(seed.profileUrl)!;
  h.groq.queue.unshift(FakeGroq.goodDraft());
  await h.ctx.firstMessages.draft(seedProspect.id, { trigger: 'manual' });
  h.ctx.settings.update({ autoReplyToInbound: opts.autoReply ?? false, minimumDelayBetweenMessages: 300 });
  return started.campaign;
}

/** Record an inbound message as a history import would (optionally without any timestamp, as send-path thread reads do). */
function importInbound(prospectId: number, text: string, hours: number | null): void {
  const conversation = h.ctx.conversationRepo.ensureForProspect(prospectId);
  h.ctx.messageRepo.insertImportedHistory({
    prospectId,
    conversationId: conversation.id,
    direction: 'inbound',
    messageType: 'reply',
    stage: 0,
    text,
    sentAt: hours === null ? null : hoursAgo(hours),
    sentBusinessDate: null,
    historyFingerprint: `test-inbound:${prospectId}:${text.slice(0, 24)}`
  });
}

/** Draft in this cycle without sending: an outbound recorded "just now" puts global pacing in the way of the send slot. */
async function draftWithoutSending(): Promise<void> {
  const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
  h.ctx.counterRepo.ensure(ramp.businessDate, ramp.currentRampDay, ramp.dailyMessageLimit);
  h.ctx.counterRepo.recordConfirmedSend(ramp.businessDate, h.clock.now.toISOString());
  await h.ctx.scheduler.runCycle();
}

describe('candidate creation: a contact who has replied never enters the no-reply sequence', () => {
  it('sync classification "replied earlier, our message last" creates NO candidate row - and none on a re-sync either; a silent contact still gets one', async () => {
    const list = [
      { profileUrl: url('replied-0'), fullName: 'Jane Replied', headline: null },
      { profileUrl: url('silent-0'), fullName: 'Jane Silent', headline: null }
    ];
    await campaignWith(list, {
      'replied-0': [out(PRIOR, 400), inb('Hi! Good to connect.', 300), out(OUR_ANSWER, 250)],
      'silent-0': [out(PRIOR, 250)]
    });
    const replied = h.ctx.prospectRepo.getByUrl(url('replied-0'))!;
    const silent = h.ctx.prospectRepo.getByUrl(url('silent-0'))!;
    expect(h.ctx.connectionRepo.getByUrl(url('replied-0'))!.conversationState).toBe('OUTBOUND_NO_REPLY'); // the classifier still says "our message is last"...
    expect(h.ctx.messageRepo.countInbound(replied.id)).toBe(1);
    expect(candidatesFor(replied.id)).toHaveLength(0); // ...but no row of any status was created
    expect(acts('linkedin').filter((a) => a === 'FOLLOWUP_SKIPPED').length).toBeGreaterThanOrEqual(1); // audited instead
    expect(candidatesFor(silent.id).map((c) => c.status)).toEqual(['CANDIDATE']); // genuine no-reply: unchanged

    // Re-sync the same history: still no row (SKIPPED rows are not live, so this path must not insert anything).
    h.ctx.connectionSync.classifyAndPersist(h.ctx.connectionRepo.getByUrl(url('replied-0'))!.id, h.provider.histories['replied-0']);
    h.ctx.connectionSync.classifyAndPersist(h.ctx.connectionRepo.getByUrl(url('replied-0'))!.id, h.provider.histories['replied-0']);
    expect(candidatesFor(replied.id)).toHaveLength(0);
    expect(candidatesFor(silent.id)).toHaveLength(1);
  });

  it('ensureDueCandidates: an app-sent thread whose contact replied earlier (our reply last, 72 h passed) gets no candidate, no activity, and no Groq call over many cycles', async () => {
    const { list, histories } = { list: [{ profileUrl: url('app-0'), fullName: 'Jane App', headline: null }], histories: { 'app-0': [out(PRIOR, 400)] } };
    await campaignWith(list, histories);
    const p = h.ctx.prospectRepo.getByUrl(url('app-0'))!;
    // The stage-1 candidate the sync created is drafted and sent by the app (genuine no-reply at that point).
    h.groq.queue.push(followUpDraft);
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(followUpSends()).toHaveLength(1);
    expect(h.ctx.followUpRepo.sentCount(p.id)).toBe(1);
    h.provider.histories['app-0'].push(out(followUpSends()[0].body, 0));

    // Then the contact replies, and the operator answers by hand on LinkedIn (imported on the next thread read).
    h.clock.advance(5 * 3_600_000);
    importInbound(p.id, 'Thanks Jane, all good here.', 2);
    h.provider.histories['app-0'].push(inb('Thanks Jane, all good here.', 2));
    const conversation = h.ctx.conversationRepo.ensureForProspect(p.id);
    h.ctx.messageRepo.insertImportedHistory({ prospectId: p.id, conversationId: conversation.id, direction: 'outbound', messageType: 'reply', stage: 0, text: OUR_ANSWER, sentAt: hoursAgo(1), sentBusinessDate: null, historyFingerprint: `manual:${p.id}:answer` });
    h.provider.histories['app-0'].push(out(OUR_ANSWER, 1));

    // 73 h of silence after OUR answer: the old rule would chase them now. The new one never does.
    h.clock.advance(73 * 3_600_000);
    const groqBefore = groqFollowUpCalls().length;
    const activityBefore = acts('linkedin').filter((a) => a === 'FOLLOWUP_CANDIDATE_CREATED').length;
    for (let i = 0; i < 4; i++) {
      h.groq.queue.push(followUpDraft2);
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(followUpSends()).toHaveLength(1); // still only the pre-reply follow-up
    expect(h.ctx.followUpRepo.liveForProspect(p.id)).toBeNull();
    expect(candidatesFor(p.id).filter((c) => c.status !== 'SENT')).toHaveLength(0);
    expect(acts('linkedin').filter((a) => a === 'FOLLOWUP_CANDIDATE_CREATED')).toHaveLength(activityBefore);
    expect(acts('scheduler')).not.toContain('FOLLOWUP_CANDIDATES_ENSURED');
    expect(groqFollowUpCalls()).toHaveLength(groqBefore);
  });

  it('an approved app reply that becomes the last message does NOT restart the no-reply sequence (73 h of silence afterwards -> nothing)', async () => {
    const list = [{ profileUrl: url('jane-reply'), fullName: 'Jane Reply', headline: 'Head of Growth at Sample Co' }];
    await campaignWith(list, { 'jane-reply': [out(PRIOR, 100), inb('Thanks for reaching out - what exactly do you do?', 2)] }, { autoReply: true });
    const p = h.ctx.prospectRepo.getByUrl(url('jane-reply'))!;
    h.groq.queue.push(FakeGroq.goodReply());
    // The scheduler drafts the reply (it never sends one); the operator approves it - the only way a reply goes out.
    for (let i = 0; i < 6 && !h.ctx.replyCandidateRepo.liveForProspect(p.id)?.draftMessageId; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(replySends()).toHaveLength(0);
    const drafted = h.ctx.replyCandidateRepo.liveForProspect(p.id)!;
    pastPacing();
    expect((await h.ctx.sending.sendReply(drafted.id, 'manual')).outcome).toBe('CONFIRMED');
    expect(replySends()).toHaveLength(1); // the reply workflow answered them, with approval
    expect(followUpSends()).toHaveLength(0);
    h.provider.histories['jane-reply'].push(out(replySends()[0].body, 0));
    expect(h.ctx.messageRepo.lastConfirmedOutbound(p.id)?.messageType).toBe('reply');

    h.clock.advance(73 * 3_600_000); // our reply is now the last message, 73 h old, no answer
    const groqBefore = groqFollowUpCalls().length;
    for (let i = 0; i < 4; i++) {
      h.groq.queue.push(followUpDraft);
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(followUpSends()).toHaveLength(0);
    expect(h.provider.sendCalls).toHaveLength(1); // exactly the reply, nothing else ever
    expect(candidatesFor(p.id)).toHaveLength(0);
    expect(acts('scheduler')).not.toContain('FOLLOWUP_CANDIDATES_ENSURED');
    expect(groqFollowUpCalls()).toHaveLength(groqBefore);
  });
});

describe('existing rows: drafted or due candidates of a contact who replied are never drafted or sent', () => {
  it('a DRAFTED candidate whose prospect has inbound history is skipped by the scheduler; manual "Send now" is blocked with PROSPECT_HAS_REPLIED; a silent one still goes', async () => {
    const list = [
      { profileUrl: url('d-replied'), fullName: 'Jane Replied', headline: null },
      { profileUrl: url('d-silent'), fullName: 'Jane Silent', headline: null }
    ];
    await campaignWith(list, { 'd-replied': [out(PRIOR, 300)], 'd-silent': [out(PRIOR, 200)] });
    const replied = h.ctx.prospectRepo.getByUrl(url('d-replied'))!;
    const silent = h.ctx.prospectRepo.getByUrl(url('d-silent'))!;
    h.groq.queue.push(followUpDraft, followUpDraft);
    await draftWithoutSending();
    const drafted = h.ctx.followUpRepo.list({ limit: 10, offset: 0, status: 'DRAFTED' }).items;
    expect(drafted.map((c) => c.prospectId).sort()).toEqual([replied.id, silent.id].sort());
    const repliedCand = drafted.find((c) => c.prospectId === replied.id)!;

    // The database learns (from an import) that this contact replied long ago and was answered - our message is still last.
    importInbound(replied.id, 'Hello Jane, nice to connect.', 500);
    expect(h.ctx.messageRepo.countInbound(replied.id)).toBe(1);
    expect(h.ctx.followUps.listSendableForScheduler(() => true, 10).map((c) => c.prospectId)).toEqual([silent.id]);

    // Manual "Send now" is refused before any browser work (past pacing, so the follow-up policy is what answers).
    pastPacing();
    const manual = await h.ctx.sending.sendFollowUp(repliedCand.id, 'manual');
    expect(manual.outcome).toBe('BLOCKED');
    expect(manual.code).toBe('PROSPECT_HAS_REPLIED');
    expect(followUpSends()).toHaveLength(0);

    // The scheduler sends the silent one and never the replied one, across several cycles.
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(followUpSends().map((s) => s.target.profileUrl)).toEqual([url('d-silent')]);
    expect(h.ctx.followUpRepo.get(repliedCand.id)?.status).toBe('DRAFTED'); // untouched: existing rows are closed by the operator's reconciliation, not silently
    expect(h.ctx.followUpRepo.sentCount(silent.id)).toBe(1);
  });

  it('a due CANDIDATE row of a contact who replied is never drafted (no Groq call); an imported inbound WITHOUT a timestamp counts', async () => {
    const list = [{ profileUrl: url('c-replied'), fullName: 'Jane Replied', headline: null }];
    await campaignWith(list, { 'c-replied': [out(PRIOR, 300)] });
    const p = h.ctx.prospectRepo.getByUrl(url('c-replied'))!;
    const cand = h.ctx.followUpRepo.liveForProspect(p.id)!;
    expect(cand.status).toBe('CANDIDATE');
    importInbound(p.id, 'Hi Jane', null); // untimed, as a send-path thread read records it
    expect(h.ctx.messageRepo.countInbound(p.id)).toBe(1);

    expect(h.ctx.followUps.listDueForDrafting(() => true, 10)).toHaveLength(0);
    const groqBefore = h.groq.calls.length;
    for (let i = 0; i < 3; i++) {
      h.groq.queue.push(followUpDraft);
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(h.groq.calls.length).toBe(groqBefore);
    expect(followUpSends()).toHaveLength(0);
    expect(acts('linkedin')).not.toContain('FOLLOWUP_DRAFTED');
    expect(h.ctx.followUps.evaluate(cand, p, 'scheduler')).toMatchObject({ eligible: false, reason: 'PROSPECT_HAS_REPLIED' });
    expect(h.ctx.followUps.evaluate(cand, p, 'manual')).toMatchObject({ eligible: false, reason: 'PROSPECT_HAS_REPLIED' });
  });

  it('refreshEligibility parks a NOT_YET_ELIGIBLE candidate of a contact who replied as SKIPPED / PROSPECT_HAS_REPLIED', async () => {
    const list = [{ profileUrl: url('n-replied'), fullName: 'Jane Replied', headline: null }];
    await campaignWith(list, { 'n-replied': [out(PRIOR, 10)] });
    const p = h.ctx.prospectRepo.getByUrl(url('n-replied'))!;
    const cand = h.ctx.followUpRepo.liveForProspect(p.id)!;
    expect(cand.status).toBe('NOT_YET_ELIGIBLE');
    importInbound(p.id, 'Hey!', 400);
    h.clock.advance(80 * 3_600_000);
    h.ctx.followUps.refreshEligibility();
    const after = h.ctx.followUpRepo.get(cand.id)!;
    expect(after.status).toBe('SKIPPED');
    expect(after.statusReason).toMatch(/replied/);
  });
});

describe('live-thread backstop: an inbound the database does not know about yet', () => {
  it('a settled thread containing an old inbound (our expected message still last) blocks with PROSPECT_HAS_REPLIED, withdraws the draft, imports the thread and never retries', async () => {
    const list = [{ profileUrl: url('lt-0'), fullName: 'Jane Live', headline: null }];
    await campaignWith(list, { 'lt-0': [out(PRIOR, 300)] });
    const p = h.ctx.prospectRepo.getByUrl(url('lt-0'))!;
    h.groq.queue.push(followUpDraft);
    await draftWithoutSending();
    const cand = h.ctx.followUpRepo.liveForProspect(p.id)!;
    expect(cand.status).toBe('DRAFTED');
    expect(h.ctx.messageRepo.countInbound(p.id)).toBe(0);

    // LinkedIn shows a reply the sync never saw, older than our (still last) message.
    h.provider.histories['lt-0'] = [out('Hi Jane, first hello from months ago', 900), inb('Hello! Thanks for connecting.', 800), out(PRIOR, 300)];
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(followUpSends()).toHaveLength(1); // the browser path was entered...
    expect(h.ctx.messageRepo.listHistory(p.id).filter((m) => m.direction === 'outbound' && !m.imported && m.status === 'sent')).toHaveLength(0); // ...nothing was sent
    expect(h.ctx.followUpRepo.get(cand.id)?.status).toBe('SKIPPED');
    expect(h.ctx.followUpRepo.get(cand.id)?.statusReason).toMatch(/^PROSPECT_HAS_REPLIED/);
    expect(h.ctx.messageRepo.currentFollowUpDraft(cand.id)).toBeNull(); // superseded
    expect(acts('linkedin')).toContain('FOLLOWUP_SUPERSEDED');
    expect(h.ctx.messageRepo.countInbound(p.id)).toBe(1); // the observed thread was imported
    expect(h.ctx.prospectRepo.get(p.id)?.requiresReview).toBe(false); // routine, not a review case

    // From here the database gate holds: no candidate, no draft, no send, ever.
    h.clock.advance(100 * 3_600_000);
    const groqBefore = h.groq.calls.length;
    for (let i = 0; i < 3; i++) {
      h.groq.queue.push(followUpDraft2);
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(followUpSends()).toHaveLength(1);
    expect(h.ctx.followUpRepo.liveForProspect(p.id)).toBeNull();
    expect(h.groq.calls.length).toBe(groqBefore);
  });
});

describe('genuine no-reply contacts are unaffected', () => {
  it('two follow-ups still go out 72 h apart, the third is refused (FOLLOWUP_MAX_ATTEMPTS), and no candidate is ever duplicated', async () => {
    const slug = 'silent-max';
    await campaignWith([{ profileUrl: url(slug), fullName: 'Jane Silent', headline: null }], { [slug]: [out(PRIOR, 200)] });
    const p = h.ctx.prospectRepo.getByUrl(url(slug))!;
    const sendOnce = async (draft: typeof followUpDraft): Promise<void> => {
      for (let i = 0; i < 4; i++) {
        const before = followUpSends().length;
        h.groq.queue.push(draft);
        pastPacing();
        await h.ctx.scheduler.runCycle();
        if (followUpSends().length > before) break;
      }
      const last = followUpSends()[followUpSends().length - 1];
      h.provider.histories[slug].push(out(last.body, 0));
      h.clock.advance(73 * 3_600_000);
    };
    await sendOnce(followUpDraft);
    expect(followUpSends()).toHaveLength(1);
    await sendOnce(followUpDraft2);
    expect(followUpSends()).toHaveLength(2);
    expect(h.ctx.followUpRepo.sentCount(p.id)).toBe(2);
    expect(h.ctx.messageRepo.countInbound(p.id)).toBe(0);

    const groqBefore = h.groq.calls.length;
    for (let i = 0; i < 3; i++) {
      h.groq.queue.push(followUpDraft);
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(followUpSends()).toHaveLength(2); // never a third
    expect(h.groq.calls.length).toBe(groqBefore);
    expect(h.ctx.followUpRepo.liveForProspect(p.id)).toBeNull();
    const next = h.ctx.followUps.ensureCandidate(h.ctx.prospects.get(p.id), p.connectionId, 'test');
    expect(next?.status).toBe('SKIPPED');
    expect(next?.statusReason).toMatch(/Maximum follow-up attempts/);
    expect(candidatesFor(p.id).filter((c) => c.status === 'SENT')).toHaveLength(2);
    expect(new Set(candidatesFor(p.id).filter((c) => c.status === 'SENT').map((c) => c.stage)).size).toBe(2); // one per stage
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import type { LinkedInThreadMessage } from '../src/core/providers';
import type { CampaignRecord } from '../src/shared/types/campaigns';
import { checkFollowUpThread } from '../src/core/linkedin/followup-thread-check';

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
const summary = (): string => h.ctx.scheduler.getStatus().lastCycleSummary ?? '';
const followUpSends = () => h.provider.sendCalls.filter((c) => c.options.mode === 'FOLLOW_UP');
const firstSends = () => h.provider.sendCalls.filter((c) => c.options.mode === 'FIRST_MESSAGE');
const pastPacing = (): void => h.clock.advance(60 * 60_000);

const PRIOR = (name: string): string => `Hi ${name}, we are connected here but never had a chance to chat. What are you focused on these days?`;
/** Distinct from PRIOR (the validator rejects repetition of the previous outbound). */
const followUpDraft = (name: string) => ({ message: `Hi ${name}, one quick thought since we last spoke: many teams I meet in Dubai are rethinking how they qualify leads this quarter. Is that on your radar, or should I leave it here?`, followupStyle: 'value-add', reasoningSummary: 'Adds one observation and makes declining easy.' });
const followUpDraft2 = (name: string) => ({ message: `Hi ${name}, closing the loop from my side. If lead qualification becomes a priority later this year, feel free to ping me - otherwise no need to reply.`, followupStyle: 'gentle', reasoningSummary: 'Graceful close, no pressure.' });
const followUpDraft3 = (name: string) => ({ message: `Hi ${name}, a short note in case timing is better now: happy to compare notes on outbound whenever useful.`, followupStyle: 'gentle', reasoningSummary: 'Light touch.' });

/** N connections the client messaged `hoursSince` hours ago with no reply (imported history), all named Jane so drafts pass the name check. */
function silentJanes(n: number, prefix: string, hoursSince: number): { list: { profileUrl: string; fullName: string; headline: string | null }[]; histories: Record<string, LinkedInThreadMessage[]> } {
  const list = Array.from({ length: n }, (_, i) => ({ profileUrl: url(`${prefix}-${i}`), fullName: `Jane ${prefix.toUpperCase()}${i}`, headline: 'Founder at Sample Co' }));
  const histories = Object.fromEntries(list.map((p) => [p.profileUrl.split('/in/')[1], [out(PRIOR('Jane'), hoursSince)]]));
  return { list, histories };
}

/** Sync the given connections (read-only fake), create a campaign with the flag, START it (needs one eligible: a never-contacted seed). */
async function campaignWith(list: { profileUrl: string; fullName: string; headline: string | null }[], histories: Record<string, LinkedInThreadMessage[]>, opts: { autoSendFollowUps: boolean; autoSendFirstMessage?: boolean; rampStartLimit?: number; wideHours?: boolean }): Promise<CampaignRecord> {
  const seed = { profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null };
  h.provider.connectionsList = [seed, ...list];
  h.provider.histories = { 'seed-0': [], ...histories };
  await h.ctx.connectionSync.runDiscoveryBatch(Math.min(50, list.length + 1));
  await h.ctx.connectionSync.runHistoryBatch(Math.min(25, list.length + 1));
  const created = h.ctx.campaigns.create({ name: 'Auto follow-ups', autoSendFirstMessage: opts.autoSendFirstMessage ?? true, autoSendFollowUps: opts.autoSendFollowUps, rampStartLimit: opts.rampStartLimit, rampDailyIncrement: 10, rampMaximum: 100, ...(opts.wideHours ? { activeHoursStart: '00:00', activeHoursEnd: '23:59' } : {}) });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  // Draft the seed's first message up front with the default good draft, so the queued follow-up drafts in each test are consumed by follow-up drafting only.
  const seedProspect = h.ctx.prospectRepo.getByUrl(seed.profileUrl)!;
  h.groq.queue.unshift(FakeGroq.goodDraft());
  await h.ctx.firstMessages.draft(seedProspect.id, { trigger: 'manual' });
  return started.campaign;
}

describe('checkFollowUpThread (send-time rule on the settled live thread)', () => {
  it('passes only when the thread still ends with the outbound message the follow-up continues', () => {
    const prior = out(PRIOR('Jane'), 100);
    expect(checkFollowUpThread([], prior.text)).toMatchObject({ ok: false, code: 'NO_EXISTING_CONVERSATION' });
    expect(checkFollowUpThread([out('something else', 50)], prior.text)).toMatchObject({ ok: false, code: 'CONVERSATION_MISMATCH' });
    expect(checkFollowUpThread([prior], prior.text)).toEqual({ ok: true });
    // Any inbound anywhere in the thread - even an old, answered one with our message last - takes the contact out of the no-reply sequence.
    expect(checkFollowUpThread([inb('hello', 300), prior], prior.text)).toMatchObject({ ok: false, code: 'PROSPECT_HAS_REPLIED' });
    expect(checkFollowUpThread([out('first', 400), inb('hello', 300), out('answer', 250), prior], prior.text)).toMatchObject({ ok: false, code: 'PROSPECT_HAS_REPLIED' });
    expect(checkFollowUpThread([prior, inb('Sure, tell me more', 10)], prior.text)).toMatchObject({ ok: false, code: 'INBOUND_SINCE_DRAFT' });
    expect(checkFollowUpThread([prior, out('Operator typed this by hand', 5)], prior.text)).toMatchObject({ ok: false, code: 'CONVERSATION_ADVANCED' });
    expect(checkFollowUpThread([prior, { direction: null, text: '???', sentAt: null }], prior.text)).toMatchObject({ ok: false, code: 'CONVERSATION_MISMATCH' });
    expect(checkFollowUpThread([prior], null)).toEqual({ ok: true }); // nothing to compare against: existing behaviour
  });
});

describe('approval mode', () => {
  it('1+26. approval ON (default): the scheduler neither drafts nor sends follow-ups; PAUSED campaigns do nothing at all', async () => {
    const { list, histories } = silentJanes(3, 'on', 200);
    const c = await campaignWith(list, histories, { autoSendFollowUps: false });
    expect(c.requireApprovalAfterFirstMessage).toBe(true);
    expect(h.ctx.followUpRepo.list({ limit: 10, offset: 0, status: 'CANDIDATE' }).items).toHaveLength(3);
    await h.ctx.scheduler.runCycle(); // sends the seed first message (Stage-0 path unchanged)
    pastPacing();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(followUpSends()).toHaveLength(0);
    expect(h.groq.calls.filter((x) => JSON.stringify(x.body).includes('follow'))).toHaveLength(0);
    expect(h.ctx.followUpRepo.list({ limit: 10, offset: 0, status: 'DRAFTED' }).items).toHaveLength(0);
    expect(summary()).not.toMatch(/follow-up #/);

    h.ctx.campaigns.updateSchedule(c.id, { autoSendFollowUps: true });
    h.ctx.campaigns.pause(c.id);
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'));
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(summary()).toBe('No running campaign.');
    expect(h.ctx.followUpRepo.list({ limit: 10, offset: 0, status: 'DRAFTED' }).items).toHaveLength(0);
    expect(followUpSends()).toHaveLength(0);
  });

  it('27+28. the setting is explicit, persisted across restart and audit logged; new campaigns default to approval ON', async () => {
    const c = h.ctx.campaigns.create({ name: 'Default' });
    expect(c.requireApprovalAfterFirstMessage).toBe(true);
    const updated = h.ctx.campaigns.updateSchedule(c.id, { autoSendFollowUps: true });
    expect(updated.requireApprovalAfterFirstMessage).toBe(false);
    const log = h.ctx.activity.list({ limit: 20, offset: 0, category: 'campaign' }).items.find((a) => a.action === 'CAMPAIGN_UPDATED')!;
    expect(log.summary).toMatch(/Auto-send no-reply follow-ups: ON/);
    expect(log.summary).toMatch(/replies still require handling/i);
    expect((log.metadata as { changed: Record<string, unknown> }).changed).toEqual({ requireApprovalAfterFirstMessage: false });
    expect(h.ctx.campaigns.updateSchedule(c.id, { autoSendFollowUps: true })).toEqual(updated); // no-op change is not logged twice
    const ctx = h.restart();
    expect(ctx.campaigns.get(c.id).requireApprovalAfterFirstMessage).toBe(false);
    const back = ctx.campaigns.updateSchedule(c.id, { autoSendFollowUps: false });
    expect(back.requireApprovalAfterFirstMessage).toBe(true);
    expect(ctx.activity.list({ limit: 5, offset: 0, category: 'campaign' }).items[0].summary).toMatch(/Auto-send no-reply follow-ups: OFF/);
    const explicit = ctx.campaigns.create({ name: 'Explicit', autoSendFollowUps: true });
    expect(explicit.requireApprovalAfterFirstMessage).toBe(false);
  });
});

describe('automatic no-reply follow-ups (approval OFF)', () => {
  it('2+3+4+29. eligible OUTBOUND_NO_REPLY members are drafted (bounded, contextual), QUEUED (not waiting for approval) and sent ONE per cycle through the guarded follow-up path', async () => {
    const { list, histories } = silentJanes(4, 'go', 200);
    const c = await campaignWith(list, histories, { autoSendFollowUps: true, autoSendFirstMessage: false });
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane'));

    await h.ctx.scheduler.runCycle(); // drafts 2 follow-ups (bounded), then sends ONE
    expect(acts('linkedin').filter((a) => a === 'FOLLOWUP_DRAFTED')).toHaveLength(2);
    expect(followUpSends()).toHaveLength(1);
    expect(firstSends()).toHaveLength(0); // auto-send first messages is off in this campaign; the seed stays QUEUED
    expect(followUpSends()[0].options.expectedLastOutboundText).toBe(PRIOR('Jane'));
    expect(summary()).toMatch(/Send follow-up #\d+ to #\d+: CONFIRMED/);
    const m = h.ctx.campaigns.metrics(c.id);
    expect(m.autoSendFollowUps).toBe(true);
    expect(m.queuedFollowUps).toBe(1); // one drafted follow-up still queued
    expect(m.followUpsAwaitingApproval).toBe(0);
    expect(m.states.WAITING_FOR_APPROVAL).toBe(0); // never labelled as waiting for approval
    expect(m.queuedFirstMessages).toBe(1); // the seed's first-message draft (auto-send first messages off)
    const sentTo = h.ctx.prospectRepo.getByUrl(followUpSends()[0].target.profileUrl)!;
    expect(sentTo.conversationStage).toBe(2);
    expect(h.ctx.followUpRepo.liveForProspect(sentTo.id)).toBeNull();
    expect(h.ctx.followUpRepo.sentCount(sentTo.id)).toBe(1);

    await h.ctx.scheduler.runCycle(); // same instant: pacing -> nothing more (no burst)
    expect(followUpSends()).toHaveLength(1);
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(followUpSends()).toHaveLength(2);
    expect(new Set(followUpSends().map((s) => s.target.profileUrl)).size).toBe(2);
  });

  it('5+21+20. timing: nothing is followed up before 72 h; app-sent Stage-1 members get a candidate exactly when it comes due', async () => {
    const recent = silentJanes(2, 'soon', 10); // imported history 10 h old -> NOT_YET_ELIGIBLE
    const c = await campaignWith(recent.list, recent.histories, { autoSendFollowUps: true });
    h.groq.queue.push(followUpDraft('Jane'));
    await h.ctx.scheduler.runCycle(); // sends the seed's FIRST message (app-sent Stage-1 from here on)
    expect(firstSends()).toHaveLength(1);
    const seed = h.ctx.prospectRepo.getByUrl(url('seed-0'))!;
    expect(seed.conversationStage).toBe(1);

    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(followUpSends()).toHaveLength(0);
    expect(h.ctx.followUpRepo.list({ limit: 10, offset: 0, status: 'NOT_YET_ELIGIBLE' }).items).toHaveLength(2);
    expect(h.ctx.followUpRepo.liveForProspect(seed.id)).toBeNull(); // 21. app-sent, < 72 h: no candidate yet
    expect(acts('scheduler')).not.toContain('FOLLOWUP_CANDIDATES_ENSURED');

    h.clock.advance(70 * 3_600_000); // seed's first message is now ~73 h old; the imported ones ~83 h
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane')); // one per due candidate (drafting is bounded to 2 per cycle)
    await h.ctx.scheduler.runCycle();
    expect(acts('scheduler')).toContain('FOLLOWUP_CANDIDATES_ENSURED'); // 20. app-sent Stage-1 got its candidate when due
    const seedCand = h.ctx.followUpRepo.liveForProspect(seed.id)!;
    expect(seedCand.stage).toBe(1);
    expect(seedCand.lastOutboundText).toBe(h.provider.sendCalls[0].body);
    expect(['CANDIDATE', 'DRAFTED', 'SENT'].includes(seedCand.status) || h.ctx.followUpRepo.sentCount(seed.id) === 1).toBe(true);
    // No duplicate candidate on later cycles.
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.filter((x) => x.prospectId === seed.id && x.stage === 1)).toHaveLength(1);
    expect(h.ctx.campaigns.metrics(c.id).states.NEEDS_REVIEW).toBe(0);
  });

  it('6+18. maximum 2 app follow-ups per prospect; a duplicate candidate for the same stage is never created', async () => {
    const { list, histories } = silentJanes(1, 'max', 200);
    const slug = 'max-0';
    const c = await campaignWith(list, histories, { autoSendFollowUps: true, autoSendFirstMessage: false, wideHours: true });
    const p = h.ctx.prospectRepo.getByUrl(list[0].profileUrl)!;
    const sendAndAdvance = async (): Promise<void> => {
      h.groq.queue.push(followUpDraft('Jane'));
      await h.ctx.scheduler.runCycle(); // draft + send
      const last = followUpSends()[followUpSends().length - 1];
      h.provider.histories[slug].push(out(last.body, 0)); // LinkedIn now shows our follow-up as the last message
      h.clock.advance(73 * 3_600_000); // past 72 h and past pacing
    };
    await sendAndAdvance();
    expect(followUpSends()).toHaveLength(1);
    h.groq.queue.push(followUpDraft2('Jane')); // a second follow-up must not repeat the first one (validator)
    await h.ctx.scheduler.runCycle(); // ensure -> candidate stage 2 (due) -> draft -> send happens over cycles
    if (followUpSends().length < 2) {
      h.groq.queue.push(followUpDraft2('Jane'));
      await h.ctx.scheduler.runCycle();
    }
    if (followUpSends().length < 2) {
      h.groq.queue.push(followUpDraft2('Jane'));
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(followUpSends()).toHaveLength(2);
    expect(h.ctx.followUpRepo.sentCount(p.id)).toBe(2);
    const last = followUpSends()[1];
    h.provider.histories[slug].push(out(last.body, 0));
    h.clock.advance(73 * 3_600_000);
    const groqCallsAtMax = h.groq.calls.length;
    for (let i = 0; i < 3; i++) {
      h.groq.queue.push(followUpDraft3('Jane'));
      await h.ctx.scheduler.runCycle();
      pastPacing();
    }
    expect(followUpSends()).toHaveLength(2); // max reached: never a third
    expect(h.groq.calls.length).toBe(groqCallsAtMax); // no drafting for a prospect at the maximum either
    expect(h.ctx.followUpRepo.liveForProspect(p.id)).toBeNull();
    expect(h.ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.filter((x) => x.prospectId === p.id).length).toBeLessThanOrEqual(3);
    expect(h.ctx.campaigns.metrics(c.id).states.NEEDS_REVIEW).toBe(0);
  });

  it('7+8+11+12. INBOUND_REPLY, ACTIVE_CONVERSATION, opted-out and review-flagged members are never followed up', async () => {
    const list = [
      { profileUrl: url('r-0'), fullName: 'Jane R0', headline: null },
      { profileUrl: url('a-0'), fullName: 'Jane A0', headline: null },
      { profileUrl: url('o-0'), fullName: 'Jane O0', headline: null },
      { profileUrl: url('v-0'), fullName: 'Jane V0', headline: null }
    ];
    const histories: Record<string, LinkedInThreadMessage[]> = {
      'r-0': [out(PRIOR('Jane'), 300), inb('Interesting, tell me more', 200)],
      'a-0': [out(PRIOR('Jane'), 30), inb('Yes please', 5)],
      'o-0': [out(PRIOR('Jane'), 300), inb('Not interested, please stop.', 200)],
      'v-0': [out(PRIOR('Jane'), 300)]
    };
    const c = await campaignWith(list, histories, { autoSendFollowUps: true, autoSendFirstMessage: false });
    const v = h.ctx.prospectRepo.getByUrl(url('v-0'))!;
    h.ctx.prospectRepo.setRequiresReview(v.id, true, 'operator flagged');
    for (let i = 0; i < 3; i++) {
      h.groq.queue.push(followUpDraft('Jane'));
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(followUpSends()).toHaveLength(0);
    expect(h.groq.calls.filter((x) => JSON.stringify(x.body).includes('follow'))).toHaveLength(0);
    const k = h.ctx.campaigns.metrics(c.id).states;
    expect(k.WAITING_FOR_APPROVAL).toBe(2); // the two replies: handled by a human
    expect(k.OPTED_OUT).toBe(1);
    expect(k.NEEDS_REVIEW).toBe(1);
    expect(h.ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.filter((x) => x.status === 'DRAFTED')).toHaveLength(0);
    // Only the review-flagged one keeps a (never drafted) candidate row; replies/opt-out never got one.
    expect(h.ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.map((x) => x.prospectId)).toEqual([v.id]);
  });

  it('9+10. the live settled thread is authoritative at send time: a newer inbound or a manual outbound withdraws the stale draft and re-classifies (nothing sent)', async () => {
    const { list, histories } = silentJanes(2, 'st', 200);
    const c = await campaignWith(list, histories, { autoSendFollowUps: true, autoSendFirstMessage: false });
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'));
    // Draft both without sending: hold the send slot busy for this cycle.
    const release = h.ctx.sendLock.tryAcquire('manual:FIRST_MESSAGE')!;
    await h.ctx.scheduler.runCycle();
    release();
    expect(h.ctx.followUpRepo.list({ limit: 10, offset: 0, status: 'DRAFTED' }).items).toHaveLength(2);
    expect(followUpSends()).toHaveLength(0);

    // 10. the first contact replied after the draft was generated.
    h.provider.histories['st-0'].push(inb('Hey, sorry for the delay - what did you have in mind?', 1));
    // 9. the operator answered the second one by hand.
    h.provider.histories['st-1'].push(out('Hi Jane, just checking whether this reached you - happy to share details.', 1));
    pastPacing();
    await h.ctx.scheduler.runCycle(); // first drafted candidate: blocked INBOUND_SINCE_DRAFT
    pastPacing();
    await h.ctx.scheduler.runCycle(); // second: blocked CONVERSATION_ADVANCED
    expect(followUpSends().length).toBeGreaterThanOrEqual(1); // the browser path was entered...
    expect(h.ctx.messageRepo.listHistory(h.ctx.prospectRepo.getByUrl(url('st-0'))!.id).filter((m) => m.direction === 'outbound' && !m.imported && m.status === 'sent')).toHaveLength(0); // ...but nothing was sent
    expect(h.ctx.messageRepo.listHistory(h.ctx.prospectRepo.getByUrl(url('st-1'))!.id).filter((m) => m.direction === 'outbound' && !m.imported && m.status === 'sent')).toHaveLength(0);
    expect(acts('linkedin').filter((a) => a === 'FOLLOWUP_SUPERSEDED')).toHaveLength(2);

    const p0 = h.ctx.prospectRepo.getByUrl(url('st-0'))!;
    const p1 = h.ctx.prospectRepo.getByUrl(url('st-1'))!;
    expect(h.ctx.connectionRepo.getByUrl(url('st-0'))!.conversationState).toBe('ACTIVE_CONVERSATION'); // reply 1 h ago
    expect(p0.status).toBe('replied');
    expect(h.ctx.connectionRepo.getByUrl(url('st-1'))!.conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(p1.conversationStage).toBe(2); // the operator's message became stage 2
    const k = h.ctx.campaigns.metrics(c.id).states;
    expect(k.WAITING_FOR_APPROVAL).toBe(1); // p0: a reply to handle
    expect(k.WAITING_FOR_REPLY).toBeGreaterThanOrEqual(1); // p1: waiting again, new candidate only when due
    // The stale drafts can never be sent later: superseded, candidates closed.
    for (const p of [p0, p1]) {
      expect(h.ctx.followUpRepo.list({ limit: 50, offset: 0 }).items.filter((x) => x.prospectId === p.id && x.status === 'DRAFTED')).toHaveLength(0);
      expect(h.ctx.messageRepo.listHistory(p.id).filter((m) => m.status === 'draft')).toHaveLength(0);
    }
    expect(h.ctx.followUpRepo.liveForProspect(p1.id)?.status).toBe('NOT_YET_ELIGIBLE'); // stage-2 candidate: 1 h since the operator's message, not due yet
    expect(h.ctx.followUpRepo.liveForProspect(p1.id)?.stage).toBe(2);
    expect(k.NEEDS_REVIEW).toBe(0); // routine, not a review case
    for (let i = 0; i < 2; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(acts('linkedin').filter((a) => a === 'FOLLOWUP_SUPERSEDED')).toHaveLength(2); // no retry of the withdrawn drafts
  });

  it('13+14+15+16+17. recipient mismatch parks, unsettled history and UNKNOWN block transiently, a challenge safety-stops, UNCERTAIN halts and is never retried', async () => {
    const { list, histories } = silentJanes(3, 'g', 200);
    const c = await campaignWith(list, histories, { autoSendFollowUps: true, autoSendFirstMessage: false, wideHours: true });
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane'));
    const release = h.ctx.sendLock.tryAcquire('manual:FIRST_MESSAGE')!;
    await h.ctx.scheduler.runCycle(); // drafts 2
    release();

    // 14. unsettled history -> transient block; draft stays sendable, nothing parked.
    h.provider.historySettled = { 'g-0': false };
    h.provider.histories['g-0'] = [];
    await h.ctx.scheduler.runCycle();
    expect(summary()).toMatch(/CONVERSATION_HISTORY_UNCLEAR/);
    expect(h.ctx.followUpRepo.liveForProspect(h.ctx.prospectRepo.getByUrl(url('g-0'))!.id)?.status).toBe('DRAFTED'); // still sendable later
    expect(h.ctx.followUpRepo.list({ limit: 10, offset: 0, status: 'DRAFTED' }).items.length).toBeGreaterThanOrEqual(2);
    expect(h.ctx.campaigns.metrics(c.id).states.NEEDS_REVIEW).toBe(0);
    h.provider.historySettled = {};
    h.provider.histories['g-0'] = [out(PRIOR('Jane'), 200)];

    // 13. recipient mismatch -> parked (candidate REQUIRES_REVIEW, prospect requiresReview), never retried by the scheduler.
    h.provider.sendScript = () => h.provider.blocked('RECIPIENT_MISMATCH');
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(summary()).toMatch(/RECIPIENT_MISMATCH/);
    const parked = h.ctx.prospectRepo.getByUrl(url('g-0'))!;
    expect(parked.requiresReview).toBe(true);
    expect(h.ctx.followUpRepo.liveForProspect(parked.id)?.status).toBe('REQUIRES_REVIEW');
    expect(acts('linkedin')).toContain('PROSPECT_FLAGGED_FOR_REVIEW');
    h.provider.sendScript = () => h.provider.confirmed();

    // 15. UNKNOWN -> no send at all.
    h.provider.state = 'UNKNOWN';
    await h.ctx.linkedinSession.checkConnection();
    pastPacing();
    const before = h.provider.sendCalls.length;
    await h.ctx.scheduler.runCycle();
    expect(summary()).toMatch(/not ready/);
    expect(h.provider.sendCalls.length).toBe(before);
    h.provider.state = 'CONNECTED';
    await h.ctx.linkedinSession.checkConnection();
    h.ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');

    // 17. UNCERTAIN -> halt; the candidate is UNCERTAIN and never retried.
    h.provider.sendScript = () => h.provider.uncertain();
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.scheduler.isHalted()).toBe(true);
    const uncertainSends = followUpSends().length;
    expect(h.ctx.followUpRepo.list({ limit: 10, offset: 0, status: 'UNCERTAIN' }).items).toHaveLength(1);
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 2; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(followUpSends().length).toBe(uncertainSends);
    h.ctx.scheduler.clearHalt();

    // 16. a challenge observed during a send safety-stops the campaign.
    h.provider.stateDuringSend = 'CHECKPOINT';
    h.provider.sendScript = () => h.provider.blocked('LINKEDIN_CHECKPOINT');
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.campaigns.get(c.id).status).toBe('SAFETY_STOPPED');
    expect(acts('campaign')).toContain('CAMPAIGN_SAFETY_STOPPED');
  });

  it('19+22+23. no duplicate follow-up, Stage-0 and follow-ups share the daily ramp, and enabling auto-send creates no catch-up burst', async () => {
    const { list, histories } = silentJanes(6, 'b', 200); // 6 due follow-ups: "inventory"
    const c = await campaignWith(list, histories, { autoSendFollowUps: false, rampStartLimit: 3, wideHours: true });
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane'));
    await h.ctx.scheduler.runCycle(); // Stage-0: the seed is sent (1/3)
    expect(firstSends()).toHaveLength(1);
    h.ctx.campaigns.updateSchedule(c.id, { autoSendFollowUps: true }); // operator enables auto follow-ups with 6 due
    await h.ctx.scheduler.runCycle(); // same instant: drafts 2, but pacing blocks any send -> enabling never bursts
    expect(followUpSends()).toHaveLength(0);
    expect(summary()).toMatch(/Pacing/);
    expect(h.ctx.followUpRepo.list({ limit: 10, offset: 0, status: 'DRAFTED' }).items).toHaveLength(2);

    h.clock.set(h.ctx.dailyCounter.getStatus(h.clock.now).nextEligibleSendAt!);
    await h.ctx.scheduler.runCycle(); // ONE follow-up (2/3)
    expect(followUpSends()).toHaveLength(1);
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(2); // 22. one shared counter: 1 first message + 1 follow-up
    expect(ramp.firstMessagesSentToday).toBe(1);
    expect(ramp.followUpsSentToday).toBe(1);
    expect(ramp.remainingMessagesToday).toBe(1);
    expect(h.ctx.campaigns.metrics(c.id).sentToday).toBe(2);
    await h.ctx.scheduler.runCycle(); // same instant again: pacing, nothing more
    expect(followUpSends()).toHaveLength(1);

    // Next business day: still one per cycle under the day's limit; never the same prospect twice.
    h.clock.advance(24 * 3_600_000);
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane'));
    for (let i = 0; i < 3; i++) {
      const before = followUpSends().length;
      await h.ctx.scheduler.runCycle();
      expect(followUpSends().length - before).toBeLessThanOrEqual(1);
      const next = h.ctx.dailyCounter.getStatus(h.clock.now).nextEligibleSendAt;
      if (next && Date.parse(next) > h.clock.now.getTime()) h.clock.set(next);
    }
    expect(followUpSends().length).toBeGreaterThanOrEqual(2);
    const targets = followUpSends().map((s) => s.target.profileUrl);
    expect(new Set(targets).size).toBe(targets.length); // 19. never the same prospect twice
    expect(followUpSends().every((s) => s.fingerprint.length > 0)).toBe(true);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBeLessThanOrEqual(h.ctx.dailyCounter.getStatus(h.clock.now).dailyMessageLimit);
  });

  it('24+25. deterministic draft rejection parks after 2 attempts; a transient Groq failure keeps the candidate retryable', async () => {
    const { list, histories } = silentJanes(2, 'd', 200);
    const c = await campaignWith(list, histories, { autoSendFollowUps: true, autoSendFirstMessage: false });
    const bad = { message: PRIOR('Jane'), followupStyle: 'gentle', reasoningSummary: 'repeats the previous message' }; // repeats the last outbound -> deterministic rejection
    h.groq.queue.push(bad, bad, { status: 503, body: '{"error":"upstream"}' });
    await h.ctx.scheduler.runCycle();
    const parkedLog = acts('linkedin').filter((a) => a === 'PROSPECT_FLAGGED_FOR_REVIEW');
    expect(parkedLog).toHaveLength(1);
    const parked = h.ctx.prospectRepo.list({ limit: 10, offset: 0 }).items.find((p) => p.requiresReview)!;
    expect(parked.reviewReason).toMatch(/Follow-up draft generation rejected after 2 attempt/);
    expect(h.ctx.followUpRepo.liveForProspect(parked.id)?.status).toBe('REQUIRES_REVIEW');
    expect(h.ctx.campaigns.metrics(c.id).states.NEEDS_REVIEW).toBe(1);
    // The second candidate hit the Groq outage: still CANDIDATE, retried next cycle.
    const other = h.ctx.followUpRepo.list({ limit: 10, offset: 0, status: 'CANDIDATE' }).items;
    expect(other).toHaveLength(1);
    const groqCalls = h.groq.calls.length;
    h.groq.queue.push(followUpDraft('Jane'));
    await h.ctx.scheduler.runCycle();
    expect(h.groq.calls.length).toBe(groqCalls + 1); // exactly one more call: the retried candidate, not the parked one
    expect(h.ctx.followUpRepo.get(other[0].id)!.status === 'DRAFTED' || h.ctx.followUpRepo.get(other[0].id)!.status === 'SENT').toBe(true);
    expect(followUpSends().map((s) => s.target.profileUrl)).not.toContain(parked.linkedinProfileUrl);
  });

  it('30. replenishment still yields to a due follow-up send', async () => {
    h.ctx.settings.update({ campaignTopUpMode: 'bulk' }); // bulk top-up yielding; just-in-time reads nothing while anyone is left to message (campaign-jit-topup.test.ts)
    const { list, histories } = silentJanes(2, 'y', 200);
    const c = await campaignWith(list, histories, { autoSendFollowUps: true, autoSendFirstMessage: false });
    // More undiscovered connections so replenishment has work; supply is 0 (seed's first message is not auto-sent, so it is QUEUED... make it count as supply anyway)
    h.provider.connectionsList.push(...Array.from({ length: 10 }, (_, i) => ({ profileUrl: url(`more-${i}`), fullName: `Jane MORE${i}`, headline: null })));
    for (let i = 0; i < 10; i++) h.provider.histories[`more-${i}`] = [];
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'));
    h.provider.connectionsCalls = [];
    h.provider.historyCalls = [];
    await h.ctx.scheduler.runCycle(); // drafts, sends ONE follow-up: the browser slot is the send's; no discovery in this cycle
    expect(followUpSends()).toHaveLength(1);
    expect(h.provider.connectionsCalls).toEqual([]);
    expect(h.provider.historyCalls).toEqual([]);
    // Two minutes before the next send is due, the other drafted follow-up is sendable -> replenishment yields.
    const due = Date.parse(h.ctx.dailyCounter.getStatus(h.clock.now).nextEligibleSendAt!);
    h.clock.set(new Date(due - 2 * 60_000).toISOString());
    await h.ctx.scheduler.runCycle();
    expect(summary()).toMatch(/sending keeps priority/);
    expect(h.provider.connectionsCalls).toEqual([]);
    h.clock.set(new Date(due + 1_000).toISOString());
    await h.ctx.scheduler.runCycle();
    expect(followUpSends()).toHaveLength(2);
    expect(h.ctx.campaigns.get(c.id).status).toBe('RUNNING');
  });
});

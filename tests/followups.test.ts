import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, JANE, NOON_DUBAI, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';
import type { LinkedInThreadMessage } from '../src/core/providers';
import { FollowUpDraftSchema } from '../src/core/followups/followup.service';

const NOW = new Date(NOON_DUBAI);
const ago = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: ago(hours) });
const inb = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'inbound', text, sentAt: ago(hours) });

const PRIOR = 'Hi Jane, I help fintech growth teams in Dubai with outbound. Would you be open to comparing notes?';
const GOOD_FOLLOWUP = { message: 'Hi Jane, one quick thought: most fintech growth teams I speak with in Dubai lose time on manual lead qualification. Would a short comparison of what has worked be useful, or should I leave it here?', followupStyle: 'value-add', reasoningSummary: 'Adds a specific observation and makes it easy to decline.' };

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
  h.provider.enforceThreadRules = true;
});
afterEach(async () => {
  await h.cleanup();
});

/** Sync one connection (Jane) whose thread has `messages`, returning the created prospect id and live candidate. */
async function syncJane(messages: LinkedInThreadMessage[]): Promise<{ prospectId: number; candidateId: number | null; connectionId: number }> {
  h.provider.connectionsList = [{ profileUrl: JANE.linkedinProfileUrl, fullName: 'Jane Doe', headline: 'Head of Growth at Acme Fintech' }];
  h.provider.histories = { 'jane-doe-123': messages };
  h.ctx.connectionSync.start();
  await h.ctx.connectionSync.runBatch();
  await h.ctx.connectionSync.runBatch();
  const conn = h.ctx.connectionRepo.getByUrl(JANE.linkedinProfileUrl)!;
  const cand = h.ctx.followUpRepo.liveForProspect(conn.prospectId!);
  return { prospectId: conn.prospectId!, candidateId: cand?.id ?? null, connectionId: conn.id };
}

describe('follow-up candidates + drafting', () => {
  it('FollowUpDraftSchema is strict', () => {
    expect(FollowUpDraftSchema.safeParse({ message: 'x', followupStyle: 'Value Add', reasoningSummary: 'y' }).success).toBe(true);
    expect(FollowUpDraftSchema.safeParse({ message: 'x', followupStyle: 'pushy', reasoningSummary: 'y' }).success).toBe(false);
    expect(FollowUpDraftSchema.safeParse({ message: 'x', followupStyle: 'gentle', reasoningSummary: 'y', chainOfThought: 'no' }).success).toBe(false);
  });

  it('creates a CANDIDATE with eligible_at from the last outbound; too-recent outbound is NOT_YET_ELIGIBLE and becomes eligible with time', async () => {
    const { candidateId } = await syncJane([out(PRIOR, 100)]);
    const c = h.ctx.followUpRepo.get(candidateId!)!;
    expect(c.status).toBe('CANDIDATE');
    expect(c.stage).toBe(1);
    expect(c.eligibleAt).toBe(ago(100 - 72));

    const h2 = createHarness();
    await connect(h2);
    h2.provider.connectionsList = [{ profileUrl: 'https://www.linkedin.com/in/bob-b', fullName: 'Bob B', headline: null }];
    h2.provider.histories = { 'bob-b': [{ direction: 'outbound', text: 'Hi Bob', sentAt: new Date(h2.clock.now.getTime() - 10 * 3_600_000).toISOString() }] };
    h2.ctx.connectionSync.start();
    await h2.ctx.connectionSync.runBatch();
    await h2.ctx.connectionSync.runBatch();
    const conn = h2.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/bob-b')!;
    const cand = h2.ctx.followUpRepo.liveForProspect(conn.prospectId!)!;
    expect(cand.status).toBe('NOT_YET_ELIGIBLE');
    h2.clock.advance(70 * 3_600_000);
    expect(h2.ctx.followUps.refreshEligibility()).toBe(1);
    expect(h2.ctx.followUpRepo.get(cand.id)?.status).toBe('CANDIDATE');
    await h2.cleanup();
  });

  it('drafts a follow-up from the thread with Groq, validates, versions, and never sends', async () => {
    h.ctx.persona.updatePersona({ senderName: 'Sam Seller' });
    const { candidateId, prospectId } = await syncJane([out(PRIOR, 100)]);
    h.groq.queue.push(GOOD_FOLLOWUP);
    const m = await h.ctx.followUps.draft(candidateId!);
    expect(m.messageType).toBe('followup');
    expect(m.stage).toBe(2);
    expect(m.version).toBe(1);
    expect(m.followupStyle).toBe('value-add');
    expect(m.candidateId).toBe(candidateId);
    expect(m.status).toBe('draft');
    expect(h.ctx.followUpRepo.get(candidateId!)?.status).toBe('DRAFTED');
    expect(h.ctx.followUpRepo.get(candidateId!)?.draftMessageId).toBe(m.id);
    const prompt = JSON.stringify(h.groq.calls[0].body);
    expect(prompt).toContain(PRIOR);
    expect(prompt).toMatch(/never invent meetings/i);
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.prospects.get(prospectId).conversationStage).toBe(1);

    // regenerate -> v2 supersedes v1
    h.groq.queue.push({ ...GOOD_FOLLOWUP, message: 'Hi Jane, different angle: if lead qualification is not a priority right now, no problem at all. If it ever is, I am happy to share what other fintech growth teams in Dubai tried.', followupStyle: 'close' });
    const v2 = await h.ctx.followUps.draft(candidateId!);
    expect(v2.version).toBe(2);
    expect(h.ctx.messageRepo.listFollowUpVersions(candidateId!).map((v) => v.status)).toEqual(['draft', 'superseded']);
    expect(v2.sendFingerprint).not.toBe(m.sendFingerprint);
  });

  it('rejects "following up again" loops, repetition of the prior outbound, and invented statements', async () => {
    const { candidateId } = await syncJane([out(PRIOR, 100)]);
    const bad = [
      { ...GOOD_FOLLOWUP, message: 'Hi Jane, just following up again on my last note in case it got buried. Would you be open to comparing notes on outbound at Acme Fintech?' },
      { ...GOOD_FOLLOWUP, message: PRIOR },
      { ...GOOD_FOLLOWUP, message: 'Hi Jane, as you mentioned when we spoke, lead qualification is a priority for Acme Fintech this quarter. Shall we set up the call you agreed to?' }
    ];
    for (const b of bad) {
      h.groq.queue.push(b, b);
      await expect(h.ctx.followUps.draft(candidateId!)).rejects.toThrow(/did not pass validation/);
    }
    expect(h.ctx.messageRepo.currentFollowUpDraft(candidateId!)).toBeNull();
    expect(h.ctx.activity.forEntity('prospect', h.ctx.followUpRepo.get(candidateId!)!.prospectId).map((a) => a.action)).toContain('FOLLOWUP_DRAFT_REJECTED');
  });

  it('no candidate is created for replied / active / opted-out / unclear threads, and drafting refuses DNC or review prospects', async () => {
    const { candidateId, prospectId } = await syncJane([out(PRIOR, 300), inb('Not interested', 200)]);
    expect(candidateId).toBeNull();
    expect(h.ctx.prospects.get(prospectId).doNotContact).toBe(true);
    const manual = h.ctx.followUpRepo.insert({ prospectId, connectionId: null, conversationId: null, stage: 1, priorMessageSummary: '', lastOutboundText: PRIOR, lastOutboundAt: ago(300), lastInboundText: null, lastInboundAt: null, followupType: 'manual', status: 'CANDIDATE', eligibleAt: null, statusReason: null });
    await expect(h.ctx.followUps.draft(manual.id)).rejects.toThrow(/do-not-contact/);
  });
});

describe('follow-up sending through the guarded path (FOLLOW_UP mode)', () => {
  async function draftedCandidate(messages: LinkedInThreadMessage[] = [out(PRIOR, 100)]): Promise<{ candidateId: number; prospectId: number }> {
    const { candidateId, prospectId } = await syncJane(messages);
    h.groq.queue.push(GOOD_FOLLOWUP);
    await h.ctx.followUps.draft(candidateId!);
    return { candidateId: candidateId!, prospectId };
  }

  it('manual send: verifies the existing conversation, submits with mode FOLLOW_UP, stage 1 -> 2, counts toward the global cap', async () => {
    const { candidateId, prospectId } = await draftedCandidate();
    const r = await h.ctx.sending.sendFollowUp(candidateId, 'manual');
    expect(r.outcome).toBe('CONFIRMED');
    expect(r.mode).toBe('FOLLOW_UP');
    expect(h.provider.sendCalls).toHaveLength(1);
    // A follow-up continues a specific outbound message and carries no inbound expectation (that is the REPLY mode's).
    expect(h.provider.sendCalls[0].options).toEqual({ mode: 'FOLLOW_UP', expectedLastOutboundText: PRIOR, expectedLastInboundText: null });
    expect(h.provider.sendCalls[0].target.expectedFullName).toBe('Jane Doe');
    const p = h.ctx.prospects.get(prospectId);
    expect(p.conversationStage).toBe(2);
    expect(h.ctx.followUpRepo.get(candidateId)?.status).toBe('SENT');
    expect(h.ctx.followUpRepo.get(candidateId)?.attempts).toBe(1);
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(1);
    expect(ramp.followUpsSentToday).toBe(1);
    expect(ramp.firstMessagesSentToday).toBe(0);
    expect(h.ctx.messageRepo.listHistory(prospectId).map((m) => [m.direction, m.stage, m.imported])).toEqual([
      ['outbound', 1, true],
      ['outbound', 2, false]
    ]);
    expect(h.ctx.activity.forEntity('prospect', prospectId).map((a) => a.action)).toContain('FOLLOWUP_SENT');
    // the sent follow-up is immutable and a second send is refused
    expect((await h.ctx.sending.sendFollowUp(candidateId, 'manual')).outcome).toBe('BLOCKED');
    expect(h.provider.sendCalls).toHaveLength(1);
  });

  it('the scheduler never sends follow-ups (SCHEDULER trigger is refused by policy)', async () => {
    const { candidateId, prospectId } = await draftedCandidate();
    // Without a running campaign the scheduler trigger is refused outright ...
    const none = await h.ctx.sending.sendFollowUp(candidateId, 'scheduler');
    expect(none.outcome).toBe('BLOCKED');
    expect(none.code).toBe('CAMPAIGN_NOT_RUNNING');
    // ... and with one it is still refused by the follow-up policy (follow-ups are operator actions only).
    const eligible = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/eligible-e', firstName: 'Eli', lastName: 'E', fullName: 'Eli E' });
    await startCampaign(h, { prospectIds: [prospectId, eligible], autoSend: true });
    const r = await h.ctx.sending.sendFollowUp(candidateId, 'scheduler');
    expect(r.outcome).toBe('BLOCKED');
    expect(r.code).toBe('FOLLOWUP_NOT_ELIGIBLE');
    h.ctx.settings.update({ followUpRequireApproval: false });
    expect((await h.ctx.sending.sendFollowUp(candidateId, 'scheduler')).outcome).toBe('BLOCKED');
    h.provider.sendScript = () => h.provider.failed('MESSAGE_CONTROL_UNAVAILABLE'); // guard: if the cycle ever tried Eli, it would show up as a call
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls.map((c) => c.target.expectedFirstName)).not.toContain('Jane');
    expect(h.ctx.followUpRepo.get(candidateId)?.status).toBe('DRAFTED');
  });

  it('follow-up path requires an existing verified conversation: empty thread -> BLOCKED, wrong thread -> BLOCKED', async () => {
    const { candidateId } = await draftedCandidate();
    h.provider.histories['jane-doe-123'] = [];
    let r = await h.ctx.sending.sendFollowUp(candidateId, 'manual');
    expect(r.code).toBe('NO_EXISTING_CONVERSATION');
    h.provider.histories['jane-doe-123'] = [out('Some other message we never recorded', 100)];
    r = await h.ctx.sending.sendFollowUp(candidateId, 'manual');
    expect(r.code).toBe('CONVERSATION_MISMATCH');
    expect(h.ctx.messageRepo.currentFollowUpDraft(candidateId)?.status).toBe('draft');
    expect(h.ctx.prospects.get(h.ctx.followUpRepo.get(candidateId)!.prospectId).conversationStage).toBe(1);
  });

  it('first-message path still blocks an existing conversation (EXISTING_CONVERSATION)', async () => {
    const id = await prospectWithDraft(h);
    h.provider.histories['jane-doe-123'] = [out('An older message', 500)];
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('BLOCKED');
    expect(r.code).toBe('EXISTING_CONVERSATION');
    expect(h.provider.sendCalls[0].options.mode).toBe('FIRST_MESSAGE');
    expect(h.ctx.prospects.get(id).conversationStage).toBe(0);
  });

  it('recipient mismatch from the browser blocks a follow-up without advancing anything', async () => {
    const { candidateId, prospectId } = await draftedCandidate();
    h.provider.sendScript = () => h.provider.blocked('RECIPIENT_MISMATCH');
    const r = await h.ctx.sending.sendFollowUp(candidateId, 'manual');
    expect(r.code).toBe('RECIPIENT_MISMATCH');
    expect(h.ctx.prospects.get(prospectId).conversationStage).toBe(1);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(0);
  });

  it('FAILED / UNCERTAIN follow-ups do not advance stage or count; UNCERTAIN is never auto-retried', async () => {
    const { candidateId, prospectId } = await draftedCandidate();
    h.provider.sendScript = () => h.provider.failed('COMPOSER_NOT_FOUND');
    let r = await h.ctx.sending.sendFollowUp(candidateId, 'manual');
    expect(r.outcome).toBe('FAILED');
    expect(h.ctx.followUpRepo.get(candidateId)?.status).toBe('FAILED');
    expect(h.ctx.prospects.get(prospectId).conversationStage).toBe(1);

    h.provider.sendScript = () => h.provider.uncertain();
    h.clock.advance(600_000);
    r = await h.ctx.sending.sendFollowUp(candidateId, 'manual');
    expect(r.outcome).toBe('UNCERTAIN');
    expect(h.ctx.followUpRepo.get(candidateId)?.status).toBe('UNCERTAIN');
    expect(h.ctx.prospects.get(prospectId).conversationStage).toBe(1);
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(0);
    expect(ramp.messagesUncertainToday).toBe(1);

    h.provider.sendScript = () => h.provider.confirmed();
    h.clock.advance(3_600_000);
    expect((await h.ctx.sending.sendFollowUp(candidateId, 'manual')).code).toBe('FOLLOWUP_NOT_ELIGIBLE');
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2);
    await expect(h.ctx.followUps.draft(candidateId)).rejects.toThrow(/cannot be drafted/);

    // operator resolves it as delivered -> stage 2, counted
    const msg = h.ctx.messageRepo.currentFollowUpDraft(candidateId)!;
    h.ctx.sending.resolveUncertain(msg.id, 'sent');
    expect(h.ctx.prospects.get(prospectId).conversationStage).toBe(2);
    expect(h.ctx.followUpRepo.get(candidateId)?.status).toBe('SENT');
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(1);
  });

  it('unanswered inbound after our last outbound blocks a follow-up even if a candidate exists', async () => {
    const { candidateId, prospectId } = await draftedCandidate();
    h.ctx.messageRepo.insertImportedHistory({ prospectId, conversationId: null, direction: 'inbound', messageType: 'reply', stage: 0, text: 'Hey, sorry for the delay!', sentAt: ago(1), sentBusinessDate: null, historyFingerprint: 'late-reply' });
    const r = await h.ctx.sending.sendFollowUp(candidateId, 'manual');
    expect(r.code).toBe('UNANSWERED_INBOUND');
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('follow-up max attempts and minimum hours are enforced through the send path', async () => {
    h.ctx.settings.update({ followUpMaximumAttempts: 1 });
    const { candidateId, prospectId } = await draftedCandidate();
    expect((await h.ctx.sending.sendFollowUp(candidateId, 'manual')).outcome).toBe('CONFIRMED');
    // stage 2 candidate for the next follow-up
    h.clock.advance(100 * 3_600_000);
    const p = h.ctx.prospects.get(prospectId);
    const next = h.ctx.followUps.ensureCandidate(p, p.connectionId, 'test');
    expect(next?.status).toBe('SKIPPED');
    expect(next?.statusReason).toMatch(/Maximum follow-up attempts/);

    h.ctx.settings.update({ followUpMaximumAttempts: 3, followUpMinimumHoursAfterOutbound: 200 });
    h.ctx.followUpRepo.setStatus(next!.id, 'CANDIDATE', null);
    h.groq.queue.push({ ...GOOD_FOLLOWUP, message: 'Hi Jane, closing the loop here: if outbound qualification is not a priority at Acme Fintech right now, no problem at all. Happy to reconnect whenever it is.', followupStyle: 'close' });
    await h.ctx.followUps.draft(next!.id);
    const r = await h.ctx.sending.sendFollowUp(next!.id, 'manual');
    expect(r.code).toBe('FOLLOWUP_TOO_SOON');
  });

  it('fingerprints differ per stage and duplicates are refused', async () => {
    const { candidateId, prospectId } = await draftedCandidate();
    const draft = h.ctx.messageRepo.currentFollowUpDraft(candidateId)!;
    const first = h.ctx.messageRepo.listHistory(prospectId)[0];
    expect(draft.sendFingerprint).not.toBe(first.sendFingerprint);
    await h.ctx.sending.sendFollowUp(candidateId, 'manual');
    // a rogue second candidate row with the same text at the same stage would collide with the sent fingerprint
    const rogue = h.ctx.followUpRepo.insert({ prospectId, connectionId: null, conversationId: null, stage: 1, priorMessageSummary: '', lastOutboundText: PRIOR, lastOutboundAt: ago(100), lastInboundText: null, lastInboundAt: null, followupType: 'manual', status: 'CANDIDATE', eligibleAt: null, statusReason: null });
    h.ctx.messageRepo.insertFollowUpDraft({ prospectId, conversationId: null, candidateId: rogue.id, stage: 2, messageText: draft.messageText, followupStyle: 'gentle', reasoningSummary: 'x', generation: { model: null, latencyMs: null, promptTokens: null, completionTokens: null, attempts: 1, generatedAt: '' }, sendFingerprint: draft.sendFingerprint! });
    h.ctx.followUpRepo.setStatus(rogue.id, 'DRAFTED', null);
    h.clock.advance(3_600_000);
    const r = await h.ctx.sending.sendFollowUp(rogue.id, 'manual');
    expect(['DUPLICATE_FINGERPRINT', 'FOLLOWUP_MAX_ATTEMPTS', 'FOLLOWUP_NOT_ELIGIBLE']).toContain(r.code);
    expect(h.provider.sendCalls).toHaveLength(1);
  });
});

describe('global daily cap shared by first messages and follow-ups', () => {
  it('Day 1: 30 first messages + 15 follow-ups leave exactly 5; the scheduler and manual sends both stop at 50', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 30, activeHoursStart: '00:00', activeHoursEnd: '23:59', followUpMinimumHoursAfterOutbound: 1 });
    h.provider.enforceThreadRules = false;
    h.clock.set('2026-09-14T02:00:00.000Z');

    // 15 existing threads with one prior outbound each -> 15 follow-up candidates
    h.provider.connectionsList = Array.from({ length: 15 }, (_, i) => ({ profileUrl: `https://www.linkedin.com/in/fu-${i}`, fullName: `Jane F${i}`, headline: null }));
    h.provider.histories = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`fu-${i}`, [{ direction: 'outbound' as const, text: `Hi Jane, earlier note ${i}`, sentAt: new Date(h.clock.now.getTime() - 50 * 3_600_000).toISOString() }]]));
    h.ctx.settings.update({ connectionSyncBatchSize: 100, conversationSyncBatchSize: 25 });
    h.ctx.connectionSync.start();
    await h.ctx.connectionSync.runBatch();
    await h.ctx.connectionSync.runBatch();
    const candidates = h.ctx.followUpRepo.list({ limit: 50, offset: 0, status: 'CANDIDATE' }).items;
    expect(candidates).toHaveLength(15);

    // 30 first messages
    for (let i = 0; i < 30; i++) {
      const p = h.ctx.prospects.create({ linkedinProfileUrl: `linkedin.com/in/fm-${i}`, firstName: 'Jane', lastName: `M${i}`, fullName: `Jane M${i}` });
      h.groq.queue.push(FakeGroq.goodDraft({ message: `Hi Jane, note ${i}: I work with growth teams in Dubai on outbound systems. Would you be open to comparing notes on how you approach lead qualification at Acme?` }));
      await h.ctx.firstMessages.draft(p.id);
      h.clock.advance(31_000);
      expect((await h.ctx.sending.sendFirstMessage(p.id, 'manual')).outcome).toBe('CONFIRMED');
    }
    // 15 follow-ups
    for (const c of candidates) {
      h.groq.queue.push({ ...GOOD_FOLLOWUP, message: `Hi Jane, one quick thought on lead qualification for candidate ${c.id}: happy to share what other fintech growth teams in Dubai tried, or leave it here if it is not a priority.` });
      await h.ctx.followUps.draft(c.id);
      h.clock.advance(31_000);
      expect((await h.ctx.sending.sendFollowUp(c.id, 'manual')).outcome).toBe('CONFIRMED');
    }
    let ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(45);
    expect(ramp.firstMessagesSentToday).toBe(30);
    expect(ramp.followUpsSentToday).toBe(15);
    expect(ramp.remainingMessagesToday).toBe(5);

    // 5 more first messages fit, the 6th is blocked; the scheduler cannot exceed it either
    let lastId = 0;
    for (let i = 30; i < 36; i++) {
      const p = h.ctx.prospects.create({ linkedinProfileUrl: `linkedin.com/in/fm-${i}`, firstName: 'Jane', lastName: `M${i}`, fullName: `Jane M${i}` });
      lastId = p.id;
      h.groq.queue.push(FakeGroq.goodDraft({ message: `Hi Jane, note ${i}: I work with growth teams in Dubai on outbound systems. Would you be open to comparing notes on how you approach lead qualification at Acme?` }));
      await h.ctx.firstMessages.draft(p.id);
      h.clock.advance(31_000);
      const r = await h.ctx.sending.sendFirstMessage(p.id, 'manual');
      expect(r.code).toBe(i < 35 ? 'CONFIRMED' : 'DAILY_LIMIT_REACHED');
    }
    ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(50);
    expect(ramp.remainingMessagesToday).toBe(0);
    h.clock.advance(3_600_000);
    // A running campaign (its own Day 1 = 50) cannot push the GLOBAL confirmed count past the ceiling either.
    await startCampaign(h, { prospectIds: [lastId], autoSend: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(50);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/Daily limit reached/);
    expect(h.provider.sendCalls).toHaveLength(50);
  }, 90_000);
});

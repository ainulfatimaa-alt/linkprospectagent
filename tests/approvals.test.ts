import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import type { LinkedInSendResult, LinkedInThreadMessage } from '../src/core/providers';
import type { CampaignRecord } from '../src/shared/types/campaigns';
import type { ApprovalActor } from '../src/core/approvals/approval.service';
import { ApprovalEditSchema } from '../src/shared/schemas/approval.schema';

/**
 * Desktop reply approvals (Phase 3 of the overnight plan). Fake LinkedIn +
 * fake Groq on temporary databases: nothing here reaches LinkedIn.
 */

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const DESK: ApprovalActor = { by: 'desktop operator', channel: 'desktop' };
const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const PRIOR = 'Hi Jane, we are connected here but never had a chance to chat. What are you focused on these days?';
const INBOUND = 'Thanks for reaching out - what exactly do you do?';
const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: hoursAgo(hours) });
const inb = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'inbound', text, sentAt: hoursAgo(hours) });
const replySends = () => h.provider.sendCalls.filter((c) => c.options.mode === 'REPLY');
const pastPacing = (): void => h.clock.advance(60 * 60_000);
const replyProspect = () => h.ctx.prospectRepo.getByUrl(url('jane-reply'))!;
const uncertain = (): LinkedInSendResult => ({ outcome: 'UNCERTAIN', code: 'EVIDENCE_AMBIGUOUS', accountState: 'CONNECTED', submittedAt: h.clock.now.toISOString(), message: 'fake ambiguous' });

async function campaignWithInbound(opts: { autoReply?: boolean; inbound?: string } = {}): Promise<CampaignRecord> {
  h.provider.enforceThreadRules = true;
  h.provider.connectionsList = [
    { profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null },
    { profileUrl: url('jane-reply'), fullName: 'Jane Reply', headline: 'Head of Growth at Sample Co' }
  ];
  h.provider.histories = { 'seed-0': [], 'jane-reply': [out(PRIOR, 100), inb(opts.inbound ?? INBOUND, 2)] };
  await h.ctx.connectionSync.runDiscoveryBatch(10);
  await h.ctx.connectionSync.runHistoryBatch(10);
  const created = h.ctx.campaigns.create({ name: 'Replies', autoSendFirstMessage: false, autoSendFollowUps: false, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  // The seed already has its first-message draft, so scheduler cycles only draft replies.
  h.groq.queue.unshift(FakeGroq.goodDraft());
  await h.ctx.firstMessages.draft(h.ctx.prospectRepo.getByUrl(url('seed-0'))!.id, { trigger: 'manual' });
  h.ctx.settings.update({ autoReplyToInbound: opts.autoReply ?? true, minimumDelayBetweenMessages: 300 });
  return started.campaign;
}

/** Let the scheduler draft the reply (no send slot: a confirmed send is recorded "now"), then sync approvals. */
async function draftCycle(): Promise<void> {
  const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
  h.ctx.counterRepo.ensure(ramp.businessDate, ramp.currentRampDay, ramp.dailyMessageLimit);
  h.ctx.counterRepo.recordConfirmedSend(ramp.businessDate, h.clock.now.toISOString());
  h.groq.queue.push(FakeGroq.goodReply());
  await h.ctx.scheduler.runCycle();
  h.ctx.approvals.sync();
}

const pendingFor = (prospectId: number) => h.ctx.approvals.list({ states: ['PENDING'] }).items.filter((a) => a.prospectId === prospectId);

async function pendingApproval() {
  await campaignWithInbound();
  await draftCycle();
  const list = pendingFor(replyProspect().id);
  expect(list).toHaveLength(1);
  return list[0];
}

describe('approval creation', () => {
  it('a drafted reply opens ONE pending approval with an LP code, the suggestion, the inbound and an expiry; repeated syncs create nothing more', async () => {
    const a = await pendingApproval();
    expect(a.code).toMatch(/^LP-\d{4,}$/);
    expect(a.state).toBe('PENDING');
    expect(a.proposedContent).toBe(FakeGroq.goodReply().message);
    expect(a.inboundText).toBe(INBOUND);
    expect(a.prospectName).toBe('Jane Reply');
    expect(Date.parse(a.expiresAt!) - h.clock.now.getTime()).toBe(72 * 3_600_000);
    for (let i = 0; i < 3; i++) h.ctx.approvals.sync();
    expect(h.ctx.approvals.list().items).toHaveLength(1);
    expect(h.ctx.activity.list({ limit: 200, offset: 0, category: 'approval' }).items.map((x) => x.action)).toContain('APPROVAL_CREATED');
  });

  it('an inbound reply without an AI suggestion still gets an approval (operator may write the reply); APPROVE is refused, EDIT works', async () => {
    await campaignWithInbound({ autoReply: false }); // detection only: no drafting
    h.ctx.approvals.sync();
    const [a] = pendingFor(replyProspect().id);
    expect(a.proposedContent).toBe('');
    expect(a.draftMessageId).toBeNull();
    pastPacing();
    await expect(h.ctx.approvals.approve(a.id, DESK)).rejects.toThrow(/no AI suggestion/);
    const r = await h.ctx.approvals.edit(a.id, 'Happy to explain - we help teams in Dubai with outbound. What are you working on?', DESK);
    expect(r.outcome).toBe('SENT');
    expect(replySends()).toHaveLength(1);
  });

  it('codes are unique and never reused, even after cancellation and re-issue', async () => {
    const a = await pendingApproval();
    h.groq.queue.push(FakeGroq.goodReply('A different, newer suggestion that still answers the question directly. What do you think?'));
    await h.ctx.approvals.generateSuggestion(a.id);
    const all = h.ctx.approvals.list().items;
    expect(new Set(all.map((x) => x.code)).size).toBe(all.length);
    expect(all.find((x) => x.id === a.id)?.state).toBe('CANCELLED');
    expect(all.filter((x) => x.state === 'PENDING')).toHaveLength(1);
  });
});

describe('approve / edit / reject', () => {
  it('APPROVE sends exactly the suggestion through the guarded REPLY path, once; the approval and candidate become SENT', async () => {
    const a = await pendingApproval();
    pastPacing();
    const r = await h.ctx.approvals.approve(a.id, DESK);
    expect(r.outcome).toBe('SENT');
    expect(replySends()).toHaveLength(1);
    expect(replySends()[0].body).toBe(a.proposedContent);
    expect(replySends()[0].options.expectedLastInboundText).toBe(INBOUND);
    expect(h.ctx.approvals.detail(a.id)).toMatchObject({ state: 'SENT', finalContent: a.proposedContent, decidedBy: 'desktop operator', channel: 'desktop' });
    expect(h.ctx.replyCandidateRepo.get(a.replyCandidateId!)?.status).toBe('SENT');
    // Idempotent: a second approve or dispatch never sends again.
    await expect(h.ctx.approvals.approve(a.id, DESK)).rejects.toThrow(/SENT/);
    expect((await h.ctx.approvals.dispatch(a.id)).outcome).toBe('UPDATED');
    expect(replySends()).toHaveLength(1);
  });

  it('EDIT sends the operator text exactly (only surrounding whitespace removed), marked as not AI-generated', async () => {
    const a = await pendingApproval();
    pastPacing();
    const text = '  Thanks Jane!\n\nShort answer: we run outbound for UAE teams.  Coffee next week?\n ';
    const r = await h.ctx.approvals.edit(a.id, text, DESK);
    expect(r.outcome).toBe('SENT');
    const sent = replySends()[0].body;
    expect(sent).toBe('Thanks Jane!\n\nShort answer: we run outbound for UAE teams.  Coffee next week?');
    const approval = h.ctx.approvals.detail(a.id);
    expect(approval.state).toBe('SENT');
    expect(approval.finalContent).toBe(sent);
    const row = h.ctx.db.prepare('SELECT generated_by_ai, body FROM linkedin_messages WHERE id = ?').get(approval.sentMessageId) as { generated_by_ai: number; body: string };
    expect(row).toEqual({ generated_by_ai: 0, body: sent });
    // The AI suggestion was withdrawn, never sent.
    expect(h.ctx.messageRepo.get(a.draftMessageId!)?.status).toBe('superseded');
  });

  it('EDIT validation: empty and over-long texts are refused by the IPC schema and the service', async () => {
    const a = await pendingApproval();
    expect(ApprovalEditSchema.safeParse({ approvalId: a.id, text: '' }).success).toBe(false);
    expect(ApprovalEditSchema.safeParse({ approvalId: a.id, text: 'x'.repeat(8001) }).success).toBe(false);
    await expect(h.ctx.approvals.edit(a.id, '   \n ', DESK)).rejects.toThrow(/empty/);
    expect(replySends()).toHaveLength(0);
  });

  it('REJECT permanently prevents sending: the reply is closed, approve/edit/dispatch are refused and no new approval appears', async () => {
    const a = await pendingApproval();
    const r = h.ctx.approvals.reject(a.id, DESK, 'Not relevant');
    expect(r.outcome).toBe('REJECTED');
    expect(h.ctx.replyCandidateRepo.get(a.replyCandidateId!)).toMatchObject({ status: 'SKIPPED' });
    pastPacing();
    await expect(h.ctx.approvals.approve(a.id, DESK)).rejects.toThrow();
    await expect(h.ctx.approvals.edit(a.id, 'Sneaky text', DESK)).rejects.toThrow();
    expect((await h.ctx.approvals.dispatch(a.id)).outcome).toBe('UPDATED');
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    h.ctx.approvals.sync();
    expect(h.ctx.approvals.list({ states: ['PENDING'] }).items).toHaveLength(0);
    expect(replySends()).toHaveLength(0);
  });

  it('a new suggestion supersedes the old approval: the old ID can no longer be approved', async () => {
    const a = await pendingApproval();
    h.groq.queue.push(FakeGroq.goodReply('Another suggestion that answers the question and asks one light question. Does that help?'));
    const fresh = await h.ctx.approvals.generateSuggestion(a.id);
    expect(fresh.code).not.toBe(a.code);
    pastPacing();
    await expect(h.ctx.approvals.approve(a.id, DESK)).rejects.toThrow(/CANCELLED/);
    const r = await h.ctx.approvals.approve(fresh.id, DESK);
    expect(r.outcome).toBe('SENT');
    expect(replySends()[0].body).toBe(fresh.proposedContent);
  });

  it('two concurrent approvals of the same ID send exactly once', async () => {
    const a = await pendingApproval();
    pastPacing();
    const results = await Promise.allSettled([h.ctx.approvals.approve(a.id, DESK), h.ctx.approvals.approve(a.id, { by: '+971*****123', channel: 'whatsapp' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(replySends()).toHaveLength(1);
  });
});

describe('freshness, expiry and stale conversations', () => {
  it('an approval past its expiry is closed and cannot be approved; nothing is sent', async () => {
    const a = await pendingApproval();
    h.clock.advance(73 * 3_600_000);
    h.ctx.approvals.sync();
    expect(h.ctx.approvals.detail(a.id).state).toBe('EXPIRED');
    await expect(h.ctx.approvals.approve(a.id, DESK)).rejects.toThrow();
    expect(replySends()).toHaveLength(0);
  });

  it('if the operator already answered (newer outbound recorded), approving cancels the approval and sends nothing', async () => {
    const a = await pendingApproval();
    const p = replyProspect();
    const conv = h.ctx.conversationRepo.ensureForProspect(p.id);
    h.ctx.messageRepo.insertImportedHistory({ prospectId: p.id, conversationId: conv.id, direction: 'outbound', messageType: 'reply', stage: 0, text: 'Answered by hand on LinkedIn.', sentAt: h.clock.now.toISOString(), sentBusinessDate: null, historyFingerprint: 'hand-answer' });
    pastPacing();
    await expect(h.ctx.approvals.approve(a.id, DESK)).rejects.toThrow(/newer outbound/);
    expect(h.ctx.approvals.detail(a.id).state).toBe('CANCELLED');
    expect(replySends()).toHaveLength(0);
  });

  it('a newer inbound seen on LinkedIn at send time blocks the approved reply (deterministic): FAILED, candidate closed, never retried', async () => {
    const a = await pendingApproval();
    h.provider.histories['jane-reply'] = [out(PRIOR, 100), inb(INBOUND, 2), inb('Actually, never mind.', 0)];
    pastPacing();
    const r = await h.ctx.approvals.approve(a.id, DESK);
    expect(r.outcome).toBe('BLOCKED');
    expect(r.send?.code).toBe('INBOUND_SUPERSEDED');
    expect(h.ctx.approvals.detail(a.id).state).toBe('FAILED');
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(replySends()).toHaveLength(1); // the single refused attempt; nothing after it
  });

  it('a transient block (pacing) keeps the decision: QUEUED, then the scheduler sends it at the next slot - once', async () => {
    const a = await pendingApproval();
    // Pacing has NOT elapsed (draftCycle recorded a send just now).
    const r = await h.ctx.approvals.approve(a.id, DESK);
    expect(r.outcome).toBe('QUEUED');
    expect(h.ctx.approvals.detail(a.id)).toMatchObject({ state: 'APPROVED', deliveryCode: 'MINIMUM_DELAY_NOT_ELAPSED' });
    expect(replySends()).toHaveLength(0);
    const before = h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday;
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(replySends()).toHaveLength(1);
    expect(h.ctx.approvals.detail(a.id).state).toBe('SENT');
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(before + 1); // counts toward the one daily cap
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(replySends()).toHaveLength(1);
  });

  it('an approved reply that cannot be sent within the send window expires instead of going out stale', async () => {
    const campaign = await campaignWithInbound();
    await draftCycle();
    const [a] = pendingFor(replyProspect().id);
    h.ctx.campaigns.pause(campaign.id);
    pastPacing();
    expect((await h.ctx.approvals.approve(a.id, DESK)).outcome).toBe('QUEUED'); // paused campaign: waits
    h.clock.advance(25 * 3_600_000);
    h.ctx.approvals.sync();
    expect(h.ctx.approvals.detail(a.id).state).toBe('EXPIRED');
    expect(replySends()).toHaveLength(0);
  });
});

describe('uncertain, failed, restart', () => {
  it('UNCERTAIN is terminal: never retried by the scheduler; resolving the message as sent closes the approval as SENT', async () => {
    const a = await pendingApproval();
    h.provider.sendScript = () => uncertain();
    pastPacing();
    expect((await h.ctx.approvals.approve(a.id, DESK)).outcome).toBe('UNCERTAIN');
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(replySends()).toHaveLength(1);
    await expect(h.ctx.approvals.retry(a.id)).rejects.toThrow(/UNCERTAIN/);
    const detail = h.ctx.approvals.detail(a.id);
    h.ctx.sending.resolveUncertain(detail.sentMessageId!, 'sent');
    h.ctx.approvals.sync();
    expect(h.ctx.approvals.detail(a.id).state).toBe('SENT');
  });

  it('a clean FAILED send is retried only by an explicit operator retry', async () => {
    const a = await pendingApproval();
    h.provider.sendScript = () => h.provider.failed('SEND_REJECTED');
    pastPacing();
    expect((await h.ctx.approvals.approve(a.id, DESK)).outcome).toBe('FAILED');
    h.provider.sendScript = () => h.provider.confirmed();
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(replySends()).toHaveLength(1); // no automatic retry
    pastPacing();
    expect((await h.ctx.approvals.retry(a.id)).outcome).toBe('SENT');
    expect(replySends()).toHaveLength(2);
  });

  it('restart recovery: a claim whose message never entered the send path is released; one stuck mid-send becomes UNCERTAIN', async () => {
    const a = await pendingApproval();
    const draftId = a.draftMessageId!;
    // Simulate a crash right after the claim, before anything was typed.
    h.ctx.approvalRepo.decide(a.id, ['pending'], 'approved', { decidedBy: 'desktop operator', channel: 'desktop', finalContent: a.proposedContent, sentMessageId: draftId, at: h.clock.now.toISOString() });
    h.ctx.approvalRepo.claimForSending(a.id, h.clock.now.toISOString());
    let ctx = h.restart();
    expect(ctx.approvals.detail(a.id).state).toBe('APPROVED');

    // Simulate a crash inside the browser send: message row left 'sending'.
    ctx.approvalRepo.claimForSending(a.id, h.clock.now.toISOString());
    ctx.messageRepo.markSending(draftId);
    ctx = h.restart();
    expect(ctx.approvals.detail(a.id).state).toBe('UNCERTAIN');
    expect(ctx.messageRepo.get(draftId)?.status).toBe('uncertain');
  });
});

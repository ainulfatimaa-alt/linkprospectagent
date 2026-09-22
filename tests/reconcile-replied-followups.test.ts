import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import { reconcileRepliedFollowUps } from '../src/core/maintenance/reconcile-replied-followups';
import type { LinkedInThreadMessage } from '../src/core/providers';

/**
 * One-time reconciliation of the generic no-reply follow-up rows that existed
 * before the PROSPECT_HAS_REPLIED rule. Dry run by default; the affected set is
 * derived from the invariant (prospect has >= 1 inbound row), never from ids.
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
const acts = () => h.ctx.activity.list({ limit: 500, offset: 0 }).items;
const PRIOR = 'Hi Jane, we are connected here but never had a chance to chat. What are you focused on these days?';
const followUpDraft = { message: 'Hi Jane, one quick thought since we last spoke: many teams I meet in Dubai are rethinking how they qualify leads this quarter. Is that on your radar, or should I leave it here?', followupStyle: 'value-add', reasoningSummary: 'Adds one observation and makes declining easy.' };

const deps = () => ({ db: h.ctx.db, messages: h.ctx.messageRepo, followUps: h.ctx.followUpRepo, campaigns: h.ctx.campaigns, activity: h.ctx.activity });
const run = (apply: boolean) => reconcileRepliedFollowUps(deps(), { apply });

/** Sync connections, start a paused-after-start campaign, and return its record. */
async function campaignWith(list: { profileUrl: string; fullName: string; headline: string | null }[], histories: Record<string, LinkedInThreadMessage[]>, opts: { keepRunning?: boolean } = {}): Promise<void> {
  const seed = { profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null };
  h.provider.connectionsList = [seed, ...list];
  h.provider.histories = { 'seed-0': [], ...histories };
  await h.ctx.connectionSync.runDiscoveryBatch(50);
  await h.ctx.connectionSync.runHistoryBatch(25);
  const created = h.ctx.campaigns.create({ name: 'Reconcile', autoSendFirstMessage: false, autoSendFollowUps: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  const seedProspect = h.ctx.prospectRepo.getByUrl(seed.profileUrl)!;
  h.groq.queue.unshift(FakeGroq.goodDraft());
  await h.ctx.firstMessages.draft(seedProspect.id, { trigger: 'manual' });
  if (!opts.keepRunning) h.ctx.campaigns.pause(created.id, 'test'); // the reconciliation refuses to run while a campaign is RUNNING
}

/** Record an inbound message as a history import would (sentAt null = untimed, as send-path thread reads record it). */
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

describe('reconcile-replied-followups', () => {
  it('dry run reports every affected row with its details and writes nothing; apply closes them and is idempotent', async () => {
    await campaignWith(
      [
        { profileUrl: url('rep-drafted'), fullName: 'Jane Drafted', headline: null },
        { profileUrl: url('rep-cand'), fullName: 'Jane Candidate', headline: null },
        { profileUrl: url('silent-keep'), fullName: 'Jane Silent', headline: null }
      ],
      { 'rep-drafted': [out(PRIOR, 300)], 'rep-cand': [out(PRIOR, 300)], 'silent-keep': [out(PRIOR, 300)] }
    );
    const drafted = h.ctx.prospectRepo.getByUrl(url('rep-drafted'))!;
    const cand = h.ctx.prospectRepo.getByUrl(url('rep-cand'))!;
    const silent = h.ctx.prospectRepo.getByUrl(url('silent-keep'))!;
    // One of them gets a draft (as the scheduler would have produced before the rule existed).
    h.groq.queue.push(followUpDraft);
    const draftedCandId = h.ctx.followUpRepo.liveForProspect(drafted.id)!.id;
    const draftMessage = await h.ctx.followUps.draft(draftedCandId);
    expect(h.ctx.followUpRepo.get(draftedCandId)?.status).toBe('DRAFTED');
    // Both "replied" prospects learn of an inbound message; the silent one stays silent.
    importInbound(drafted.id, 'Hello! Good to connect.', 500);
    importInbound(cand.id, 'Hi Jane', null); // untimed import must count
    const candCandId = h.ctx.followUpRepo.liveForProspect(cand.id)!.id;
    const silentCandId = h.ctx.followUpRepo.liveForProspect(silent.id)!.id;

    const dry = run(false);
    expect(dry.applied).toBe(false);
    expect(dry.problems).toEqual([]);
    expect(dry.rows.map((r) => r.candidateId)).toEqual([draftedCandId, candCandId].sort((a, b) => a - b));
    expect(dry.unaffected).toBeGreaterThanOrEqual(1);
    const draftedRow = dry.rows.find((r) => r.candidateId === draftedCandId)!;
    expect(draftedRow).toMatchObject({
      prospectId: drafted.id,
      prospectName: 'Jane Drafted',
      currentStatus: 'DRAFTED',
      draftMessageId: draftMessage.id,
      draftStatus: 'draft',
      inboundCount: 1,
      proposedStatus: 'SKIPPED',
      supersedeDraft: true
    });
    expect(draftedRow.proposedReason).toMatch(/^PROSPECT_HAS_REPLIED:/);
    expect(dry.rows.find((r) => r.candidateId === candCandId)).toMatchObject({ currentStatus: 'CANDIDATE', draftMessageId: null, supersedeDraft: false, inboundCount: 1 });

    // Nothing was written by the dry run.
    expect(h.ctx.followUpRepo.get(draftedCandId)?.status).toBe('DRAFTED');
    expect(h.ctx.followUpRepo.get(candCandId)?.status).toBe('CANDIDATE');
    expect(h.ctx.messageRepo.get(draftMessage.id)?.status).toBe('draft');
    const activityBefore = acts().length;

    const applied = run(true);
    expect(applied.applied).toBe(true);
    expect(applied.rows).toHaveLength(2);
    expect(h.ctx.followUpRepo.get(draftedCandId)?.status).toBe('SKIPPED');
    expect(h.ctx.followUpRepo.get(draftedCandId)?.statusReason).toMatch(/^PROSPECT_HAS_REPLIED:/);
    expect(h.ctx.followUpRepo.get(candCandId)?.status).toBe('SKIPPED');
    expect(h.ctx.messageRepo.get(draftMessage.id)?.status).toBe('superseded');
    expect(h.ctx.followUpRepo.get(silentCandId)?.status).toBe('CANDIDATE'); // untouched

    // One audit entry per closed row.
    const added = acts().slice(0, acts().length - activityBefore);
    const skips = added.filter((a) => a.action === 'FOLLOWUP_SKIPPED');
    expect(skips).toHaveLength(2);
    expect(JSON.stringify(skips)).toMatch(/reconcile-replied-followups/);

    // Idempotent: a second run finds nothing, and changes nothing.
    const again = run(true);
    expect(again.rows).toHaveLength(0);
    expect(again.applied).toBe(false);
    expect(h.ctx.followUpRepo.get(draftedCandId)?.status).toBe('SKIPPED');
    expect(h.ctx.messageRepo.get(draftMessage.id)?.status).toBe('superseded');
  });

  it('never touches SENT candidates or their delivered messages', async () => {
    await campaignWith([{ profileUrl: url('sent-0'), fullName: 'Jane Sent', headline: null }], { 'sent-0': [out(PRIOR, 300)] }, { keepRunning: true });
    const p = h.ctx.prospectRepo.getByUrl(url('sent-0'))!;
    const candId = h.ctx.followUpRepo.liveForProspect(p.id)!.id;
    h.groq.queue.push(followUpDraft);
    await h.ctx.followUps.draft(candId);
    const sent = await h.ctx.sending.sendFollowUp(candId, 'manual');
    expect(sent.outcome).toBe('CONFIRMED');
    h.ctx.campaigns.pause(h.ctx.campaigns.getRunning()!.id, 'test');
    const sentCandidate = h.ctx.followUpRepo.get(candId)!;
    expect(sentCandidate.status).toBe('SENT');
    const sentMessage = h.ctx.messageRepo.get(sentCandidate.draftMessageId!)!;
    expect(sentMessage.status).toBe('sent');

    // The contact replies afterwards: the SENT history must stay exactly as it is.
    importInbound(p.id, 'Thanks for the note!', 1);
    const report = run(true);
    expect(report.rows.map((r) => r.candidateId)).not.toContain(candId);
    expect(h.ctx.followUpRepo.get(candId)?.status).toBe('SENT');
    expect(h.ctx.messageRepo.get(sentMessage.id)?.status).toBe('sent');
    expect(h.ctx.messageRepo.get(sentMessage.id)?.sentAt).toBe(sentMessage.sentAt);
  });

  it('closes FAILED and REQUIRES_REVIEW candidates too, superseding a failed draft but never a sent one', async () => {
    await campaignWith(
      [
        { profileUrl: url('fail-0'), fullName: 'Jane Failed', headline: null },
        { profileUrl: url('rev-0'), fullName: 'Jane Review', headline: null }
      ],
      { 'fail-0': [out(PRIOR, 300)], 'rev-0': [out(PRIOR, 300)] },
      { keepRunning: true }
    );
    const failed = h.ctx.prospectRepo.getByUrl(url('fail-0'))!;
    const review = h.ctx.prospectRepo.getByUrl(url('rev-0'))!;
    const failedCandId = h.ctx.followUpRepo.liveForProspect(failed.id)!.id;
    const reviewCandId = h.ctx.followUpRepo.liveForProspect(review.id)!.id;
    h.groq.queue.push(followUpDraft);
    const failedDraft = await h.ctx.followUps.draft(failedCandId);
    h.provider.sendScript = () => h.provider.failed('SEND_REJECTED');
    const attempt = await h.ctx.sending.sendFollowUp(failedCandId, 'manual');
    expect(attempt.outcome).toBe('FAILED');
    expect(h.ctx.followUpRepo.get(failedCandId)?.status).toBe('FAILED');
    expect(h.ctx.messageRepo.get(failedDraft.id)?.status).toBe('failed');
    h.ctx.followUpRepo.setStatus(reviewCandId, 'REQUIRES_REVIEW', 'parked by an earlier run');
    h.ctx.campaigns.pause(h.ctx.campaigns.getRunning()!.id, 'test');

    importInbound(failed.id, 'Hi there', 400);
    importInbound(review.id, 'Hello', 400);

    const dry = run(false);
    expect(dry.rows.map((r) => r.candidateId).sort((a, b) => a - b)).toEqual([failedCandId, reviewCandId].sort((a, b) => a - b));
    expect(dry.rows.find((r) => r.candidateId === failedCandId)).toMatchObject({ currentStatus: 'FAILED', draftStatus: 'failed', supersedeDraft: true });
    expect(dry.rows.find((r) => r.candidateId === reviewCandId)).toMatchObject({ currentStatus: 'REQUIRES_REVIEW', draftMessageId: null, supersedeDraft: false });

    run(true);
    expect(h.ctx.followUpRepo.get(failedCandId)?.status).toBe('SKIPPED');
    expect(h.ctx.followUpRepo.get(reviewCandId)?.status).toBe('SKIPPED');
    expect(h.ctx.messageRepo.get(failedDraft.id)?.status).toBe('superseded');
  });

  it('refuses to run while a campaign is RUNNING, and writes nothing', async () => {
    await campaignWith([{ profileUrl: url('run-0'), fullName: 'Jane Running', headline: null }], { 'run-0': [out(PRIOR, 300)] }, { keepRunning: true });
    const p = h.ctx.prospectRepo.getByUrl(url('run-0'))!;
    const candId = h.ctx.followUpRepo.liveForProspect(p.id)!.id;
    importInbound(p.id, 'Hi!', 400);
    expect(h.ctx.campaigns.getRunning()).not.toBeNull();

    const report = run(true);
    expect(report.applied).toBe(false);
    expect(report.problems.join(' ')).toMatch(/RUNNING/);
    expect(h.ctx.followUpRepo.get(candId)?.status).toBe('CANDIDATE');
  });

  it('leaves reply candidates, inbound rows and first-message drafts alone', async () => {
    await campaignWith([{ profileUrl: url('mix-0'), fullName: 'Jane Mixed', headline: null }], { 'mix-0': [out(PRIOR, 300)] });
    const p = h.ctx.prospectRepo.getByUrl(url('mix-0'))!;
    importInbound(p.id, 'Question for you', 2);
    h.ctx.replies.ensureCandidates();
    const replyCandidate = h.ctx.replyCandidateRepo.list({ limit: 10, offset: 0 }).items.find((c) => c.prospectId === p.id)!;
    const inboundBefore = h.ctx.messageRepo.countInbound(p.id);
    const seedDraft = h.ctx.messageRepo.listHistory(h.ctx.prospectRepo.getByUrl(url('seed-0'))!.id);

    run(true);

    expect(h.ctx.replyCandidateRepo.get(replyCandidate.id)?.status).toBe(replyCandidate.status);
    expect(h.ctx.messageRepo.countInbound(p.id)).toBe(inboundBefore);
    expect(h.ctx.messageRepo.listHistory(h.ctx.prospectRepo.getByUrl(url('seed-0'))!.id)).toEqual(seedDraft);
    const seedProspect = h.ctx.prospectRepo.getByUrl(url('seed-0'))!;
    expect(h.ctx.messageRepo.currentFirstMessage(seedProspect.id)?.status).toBe('draft');
  });
});

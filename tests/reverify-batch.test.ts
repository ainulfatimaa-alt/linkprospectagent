import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, type Harness } from './helpers/outreach-harness';
import { MAX_HISTORY_BATCH } from '../src/core/connections/connection-sync.service';
import { ValidationError } from '../src/core/errors';
import { HISTORY_UNSETTLED_REASON } from '../src/shared/constants/app';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
const MIGRATION_REASON = 'Classified NEVER_CONTACTED by the pre-fix history reader (async thread-attachment race); re-verify with the settled reader before first-message outreach.';

/**
 * Reproduce the live state migration 008 leaves behind: connections that
 * were classified NEVER_CONTACTED by the old single-read reader, already
 * discovered (so the ordinary history batch never revisits them), with
 * history_verified_settled = 0 and the linked prospect parked for review.
 */
async function seedPreFixNeverContacted(slugs: string[]): Promise<void> {
  h.provider.connectionsList = slugs.map((slug) => ({ profileUrl: url(slug), fullName: `Person ${slug}`, headline: null }));
  h.provider.histories = Object.fromEntries(slugs.map((s) => [s, []]));
  await h.ctx.connectionSync.runDiscoveryBatch(slugs.length);
  await h.ctx.connectionSync.runHistoryBatch(slugs.length);
  for (const slug of slugs) expect(h.ctx.connectionRepo.getByUrl(url(slug))!.conversationState).toBe('NEVER_CONTACTED');
  h.ctx.db.exec(`
    UPDATE linkedin_connections SET history_verified_settled = 0 WHERE conversation_state = 'NEVER_CONTACTED';
    UPDATE linkedin_prospects SET requires_review = 1, review_reason = '${MIGRATION_REASON}'
      WHERE id IN (SELECT prospect_id FROM linkedin_connections WHERE history_verified_settled = 0);
  `);
  h.provider.historyCalls = [];
}

describe('re-verification batch: pre-fix NEVER_CONTACTED rows re-read through the settled history reader', () => {
  it('the ordinary history batch never revisits already-discovered rows; the re-verify batch targets exactly the unverified ones, oldest first, and persists each result', async () => {
    await seedPreFixNeverContacted(['a-stable', 'b-outbound', 'c-replied', 'd-optout', 'e-unsettled']);
    expect(h.ctx.connectionRepo.stats().unverifiedNeverContacted).toBe(5);

    let st = await h.ctx.connectionSync.runHistoryBatch(10);
    expect(h.provider.historyCalls).toEqual([]); // nothing pending: conversation_discovered = 1 for all of them
    expect(h.ctx.connectionRepo.stats().unverifiedNeverContacted).toBe(5);

    // What LinkedIn shows now, through the settled reader.
    h.provider.histories = {
      'a-stable': [],
      'b-outbound': [{ direction: 'outbound', text: 'Hi B', sentAt: hoursAgo(400) }],
      'c-replied': [{ direction: 'outbound', text: 'Hi C', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Hello!', sentAt: hoursAgo(200) }],
      'd-optout': [{ direction: 'outbound', text: 'Hi D', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Not interested, please stop.', sentAt: hoursAgo(200) }],
      'e-unsettled': []
    };
    h.provider.historySettled = { 'e-unsettled': false };

    st = await h.ctx.connectionSync.runReverifyBatch(10);
    expect(st.status).toBe('idle'); // explicit batch: the automatic loop is untouched
    expect(h.provider.historyCalls).toEqual(['a-stable', 'b-outbound', 'c-replied', 'd-optout', 'e-unsettled']);
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.groq.calls).toHaveLength(0);

    const conn = (slug: string) => h.ctx.connectionRepo.getByUrl(url(slug))!;
    const prospect = (slug: string) => h.ctx.prospects.get(conn(slug).prospectId!);

    // Stable settled zero history: NEVER_CONTACTED, verified, migration flag cleared (the intended production path).
    expect(conn('a-stable').conversationState).toBe('NEVER_CONTACTED');
    expect(conn('a-stable').historyVerifiedSettled).toBe(true);
    expect(prospect('a-stable').requiresReview).toBe(false);
    expect(prospect('a-stable').reviewReason).toBeNull();

    expect(conn('b-outbound').conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(conn('b-outbound').historyVerifiedSettled).toBe(true);
    expect(prospect('b-outbound').requiresReview).toBe(false);
    expect(prospect('b-outbound').conversationStage).toBe(1);

    expect(conn('c-replied').conversationState).toBe('INBOUND_REPLY');
    expect(prospect('c-replied').status).toBe('replied');

    expect(conn('d-optout').conversationState).toBe('OPTED_OUT');
    expect(conn('d-optout').doNotContact).toBe(true);
    expect(prospect('d-optout').doNotContact).toBe(true);

    // An empty read that never settled is UNCLEAR and stays parked - never NEVER_CONTACTED from an unstable read.
    expect(conn('e-unsettled').conversationState).toBe('UNCLEAR');
    expect(conn('e-unsettled').historyVerifiedSettled).toBe(true);
    expect(prospect('e-unsettled').requiresReview).toBe(true);
    expect(prospect('e-unsettled').reviewReason).toMatch(/settle window/);

    expect(h.ctx.connectionRepo.stats().unverifiedNeverContacted).toBe(0);
    const progress = h.ctx.activity.list({ limit: 50, offset: 0, category: 'linkedin' }).items.find((a) => a.summary.startsWith('Re-verification batch:'));
    expect(progress?.summary).toContain('5 of 5');
    expect(progress?.summary).toContain('5 pre-fix NEVER_CONTACTED');
    expect(progress?.summary).toContain('1 still to re-verify'); // e-unsettled remains a deliberate-retry candidate

    // Running it again re-reads only the still-unsettled row; the settled ones are never touched again.
    h.provider.historyCalls = [];
    await h.ctx.connectionSync.runReverifyBatch(10);
    expect(h.provider.historyCalls).toEqual(['e-unsettled']);
  });

  it('is bounded and sequential: batch size capped like a history batch, only the first N re-read, the rest stay parked and unverified', async () => {
    await seedPreFixNeverContacted(['p1', 'p2', 'p3']);
    for (const bad of [0, MAX_HISTORY_BATCH + 1, 100]) await expect(h.ctx.connectionSync.runReverifyBatch(bad)).rejects.toBeInstanceOf(ValidationError);
    await h.ctx.connectionSync.runReverifyBatch(2);
    expect(h.provider.historyCalls).toEqual(['p1', 'p2']);
    expect(h.ctx.connectionRepo.stats().unverifiedNeverContacted).toBe(1);
    const p3 = h.ctx.prospects.get(h.ctx.connectionRepo.getByUrl(url('p3'))!.prospectId!);
    expect(p3.requiresReview).toBe(true);
    expect(p3.reviewReason).toBe(MIGRATION_REASON);
    expect(h.ctx.prospectRepo.listNeedingDraft(10).map((p) => p.id)).not.toContain(p3.id);
  });

  it('stops immediately on a LinkedIn safety state, a closed browser or pauseAutomation, leaving the remaining rows unverified and parked', async () => {
    await seedPreFixNeverContacted(['s1', 's2', 's3']);
    h.ctx.settings.update({ pauseAutomation: true });
    let st = await h.ctx.connectionSync.runReverifyBatch(3);
    expect(st.pausedReason).toMatch(/pauseAutomation/);
    expect(h.provider.historyCalls).toEqual([]);
    h.ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');

    h.provider.state = 'CAPTCHA';
    st = await h.ctx.connectionSync.runReverifyBatch(3);
    expect(st.status).toBe('paused');
    expect(st.pausedReason).toMatch(/CAPTCHA|not ready/);
    expect(h.provider.historyCalls).toEqual([]);
    expect(h.ctx.connectionRepo.stats().unverifiedNeverContacted).toBe(3);
    for (const slug of ['s1', 's2', 's3']) expect(h.ctx.prospects.get(h.ctx.connectionRepo.getByUrl(url(slug))!.prospectId!).requiresReview).toBe(true);

    // Healthy again: works, and a challenge observed mid-batch stops the rest.
    h.provider.state = 'CONNECTED';
    await h.ctx.linkedinSession.checkConnection();
    h.ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP'); // the CAPTCHA safety stop also sets the pause flag
    h.provider.state = 'CHECKPOINT';
    st = await h.ctx.connectionSync.runReverifyBatch(3);
    expect(st.status).toBe('paused');
    expect(st.pausedReason).toMatch(/CHECKPOINT|not ready/);
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('a do-not-contact connection is never re-read', async () => {
    await seedPreFixNeverContacted(['dnc', 'ok']);
    h.ctx.connectionSync.setDoNotContact(h.ctx.connectionRepo.getByUrl(url('dnc'))!.id, true, 'client asked');
    await h.ctx.connectionSync.runReverifyBatch(10);
    expect(h.provider.historyCalls).toEqual(['ok']);
  });
});

describe('targeted retry of UNCLEAR results caused by an unsettled empty read (the 2026-09-17 false-UNCLEAR case)', () => {
  const conn = (slug: string) => h.ctx.connectionRepo.getByUrl(url(slug))!;
  const prospect = (slug: string) => h.ctx.prospects.get(conn(slug).prospectId!);

  /** Every state the batch must NOT revisit, plus two unsettled-UNCLEAR rows it must. */
  async function seedMixedLiveState(): Promise<void> {
    const slugs = ['u-empty-1', 'u-empty-2', 'mismatch', 'outbound', 'replied', 'optout', 'dnc-later'];
    h.provider.connectionsList = slugs.map((slug) => ({ profileUrl: url(slug), fullName: `Person ${slug}`, headline: null }));
    h.provider.histories = {
      'u-empty-1': [],
      'u-empty-2': [],
      mismatch: [],
      outbound: [{ direction: 'outbound', text: 'Hi', sentAt: hoursAgo(400) }],
      replied: [{ direction: 'outbound', text: 'Hi', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Hello!', sentAt: hoursAgo(200) }],
      optout: [{ direction: 'outbound', text: 'Hi', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Not interested, please stop.', sentAt: hoursAgo(200) }],
      'dnc-later': []
    };
    h.provider.historySettled = { 'u-empty-1': false, 'u-empty-2': false, 'dnc-later': false };
    h.provider.historyFailures = { mismatch: 'RECIPIENT_MISMATCH' };
    await h.ctx.connectionSync.runDiscoveryBatch(slugs.length);
    await h.ctx.connectionSync.runHistoryBatch(slugs.length);
    expect(conn('u-empty-1').conversationState).toBe('UNCLEAR');
    expect(conn('u-empty-1').classificationReason).toBe(HISTORY_UNSETTLED_REASON);
    expect(conn('mismatch').conversationState).toBe('UNCLEAR');
    expect(conn('mismatch').classificationReason).toMatch(/RECIPIENT_MISMATCH/);
    expect(conn('outbound').conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(conn('replied').conversationState).toBe('INBOUND_REPLY');
    expect(conn('optout').conversationState).toBe('OPTED_OUT');
    h.ctx.connectionSync.setDoNotContact(conn('dnc-later').id, true, 'client asked');
    h.provider.historyCalls = [];
    h.provider.historyFailures = {};
  }

  it('re-reads ONLY rows that are UNCLEAR for the unsettled-history reason; never messaged/replied/opted-out/mismatch/do-not-contact rows', async () => {
    await seedMixedLiveState();
    expect(h.ctx.connectionRepo.stats().historyUnsettled).toBe(2); // the dnc row is excluded
    expect(h.ctx.connectionRepo.stats().unverifiedNeverContacted).toBe(0);

    // The defect is fixed: the same empty threads now settle; one of them turns out to have a message after all.
    h.provider.historySettled = {};
    h.provider.histories['u-empty-2'] = [{ direction: 'outbound', text: 'Hi again', sentAt: hoursAgo(500) }];

    const st = await h.ctx.connectionSync.runReverifyBatch(25);
    expect(st.status).toBe('idle');
    expect(h.provider.historyCalls).toEqual(['u-empty-1', 'u-empty-2']);
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.groq.calls).toHaveLength(0);

    // A settled zero-history result replaces the UNCLEAR classification through persistClassification and clears the review flag.
    expect(conn('u-empty-1').conversationState).toBe('NEVER_CONTACTED');
    expect(conn('u-empty-1').historyVerifiedSettled).toBe(true);
    expect(prospect('u-empty-1').requiresReview).toBe(false);
    expect(h.ctx.prospectRepo.listNeedingDraft(10).map((p) => p.id)).toContain(prospect('u-empty-1').id);

    // Messages found on the retry are decisive and route normally.
    expect(conn('u-empty-2').conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(prospect('u-empty-2').requiresReview).toBe(false);
    expect(prospect('u-empty-2').conversationStage).toBe(1);

    // Untouched.
    expect(conn('mismatch').conversationState).toBe('UNCLEAR');
    expect(prospect('mismatch').requiresReview).toBe(true);
    expect(conn('outbound').conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(conn('replied').conversationState).toBe('INBOUND_REPLY');
    expect(conn('optout').conversationState).toBe('OPTED_OUT');
    expect(conn('dnc-later').doNotContact).toBe(true);
    expect(h.ctx.connectionRepo.stats().historyUnsettled).toBe(0);

    // Audit trail: what was attempted, from which state, and how many settle polls each read took.
    const linkedin = h.ctx.activity.list({ limit: 100, offset: 0, category: 'linkedin' }).items;
    const progress = linkedin.find((a) => a.summary.startsWith('Re-verification batch:'));
    expect(progress?.summary).toContain('2 of 2');
    expect(progress?.summary).toContain('2 unsettled UNCLEAR');
    expect(progress?.summary).toContain('0 still to re-verify');
    expect((progress?.metadata as { attempted: Array<{ from: string }> }).attempted.map((a) => a.from)).toEqual(['UNCLEAR', 'UNCLEAR']);
    const classified = linkedin.filter((a) => a.action === 'CONVERSATION_CLASSIFIED' && /u-empty/.test(a.summary));
    expect(classified.length).toBeGreaterThanOrEqual(2);
    expect(classified.every((a) => typeof (a.metadata as { pollsUsed: unknown }).pollsUsed === 'number')).toBe(true);
  });

  it('a retry that is still ambiguous stays UNCLEAR / NEEDS_REVIEW and remains a candidate for a later deliberate retry', async () => {
    await seedMixedLiveState();
    // u-empty-1 still cannot settle; u-empty-2 does.
    h.provider.historySettled = { 'u-empty-1': false };
    await h.ctx.connectionSync.runReverifyBatch(25);
    expect(h.provider.historyCalls).toEqual(['u-empty-1', 'u-empty-2']);
    expect(conn('u-empty-1').conversationState).toBe('UNCLEAR');
    expect(prospect('u-empty-1').requiresReview).toBe(true);
    expect(prospect('u-empty-1').reviewReason).toBe(HISTORY_UNSETTLED_REASON);
    expect(h.ctx.prospectRepo.listNeedingDraft(10).map((p) => p.id)).not.toContain(prospect('u-empty-1').id);
    expect(conn('u-empty-2').conversationState).toBe('NEVER_CONTACTED');
    expect(h.ctx.connectionRepo.stats().historyUnsettled).toBe(1);
    // A later deliberate retry re-reads only what is still unsettled; once nothing is left, no LinkedIn read happens at all.
    h.provider.historySettled = {};
    h.provider.historyCalls = [];
    await h.ctx.connectionSync.runReverifyBatch(25);
    expect(h.provider.historyCalls).toEqual(['u-empty-1']);
    h.provider.historyCalls = [];
    await h.ctx.connectionSync.runReverifyBatch(25);
    expect(h.provider.historyCalls).toEqual([]);
  });

  it('pre-fix NEVER_CONTACTED rows are re-read before unsettled UNCLEAR rows, within one bounded batch', async () => {
    await seedMixedLiveState();
    // Simulate a migration-008 row next to the unsettled ones (test-only seeding of the pre-fix state).
    h.ctx.db.exec(`UPDATE linkedin_connections SET conversation_state = 'NEVER_CONTACTED', history_verified_settled = 0 WHERE linkedin_url = '${url('outbound')}'`);
    h.provider.historySettled = {};
    await h.ctx.connectionSync.runReverifyBatch(2);
    expect(h.provider.historyCalls).toEqual(['outbound', 'u-empty-1']); // pre-fix row first, then the oldest unsettled row; the batch cap holds
    expect(conn('outbound').conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(conn('outbound').historyVerifiedSettled).toBe(true);
    expect(h.ctx.connectionRepo.stats().historyUnsettled).toBe(1);
  });
});

describe('follow-up candidate created from a re-classification sees the post-classification prospect state (stale-record fix)', () => {
  it('a prospect parked by migration 008 whose settled re-read finds outbound history gets a normal (approval-gated) candidate, not REQUIRES_REVIEW; campaign state WAITING_FOR_REPLY', async () => {
    await seedPreFixNeverContacted(['stale-a', 'stale-b']);
    h.provider.histories = {
      'stale-a': [{ direction: 'outbound', text: 'Hi A', sentAt: hoursAgo(400) }],
      'stale-b': [{ direction: 'outbound', text: 'Hi B', sentAt: hoursAgo(10) }]
    };
    const campaign = h.ctx.campaigns.create({ name: 'Stale state' });
    h.ctx.campaigns.refreshMemberStates(campaign.id);
    expect(h.ctx.campaigns.members(campaign.id).map((m) => m.state)).toEqual(['NEEDS_REVIEW', 'NEEDS_REVIEW']);

    await h.ctx.connectionSync.runReverifyBatch(10);

    const a = h.ctx.prospects.get(h.ctx.connectionRepo.getByUrl(url('stale-a'))!.prospectId!);
    const b = h.ctx.prospects.get(h.ctx.connectionRepo.getByUrl(url('stale-b'))!.prospectId!);
    expect(a.requiresReview).toBe(false);
    expect(b.requiresReview).toBe(false);
    const candidates = h.ctx.followUps.list({ limit: 10, offset: 0 }).items;
    const candA = candidates.find((c) => c.prospectId === a.id)!;
    const candB = candidates.find((c) => c.prospectId === b.id)!;
    expect(candA.status).toBe('CANDIDATE'); // 400h > minimum hours: may be drafted, then approved by the operator
    expect(candB.status).toBe('NOT_YET_ELIGIBLE'); // 10h: waits for the minimum interval - never REQUIRES_REVIEW from a stale flag
    expect(candA.statusReason ?? '').not.toMatch(/history is unclear/);
    expect(candB.statusReason ?? '').not.toMatch(/history is unclear/);

    h.ctx.campaigns.refreshMemberStates(campaign.id);
    expect(h.ctx.campaigns.members(campaign.id).map((m) => m.state)).toEqual(['WAITING_FOR_REPLY', 'WAITING_FOR_REPLY']);

    // Approval gating is untouched: nothing was sent, follow-ups still require approval, and drafting stays an operator action.
    expect(h.ctx.settings.get('followUpRequireApproval')).toBe(true);
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.groq.calls).toHaveLength(0);
  });

  it('a genuinely unsettled prospect still never gets a follow-up candidate from classification', async () => {
    await seedPreFixNeverContacted(['still-unclear']);
    h.provider.historySettled = { 'still-unclear': false };
    await h.ctx.connectionSync.runReverifyBatch(10);
    const p = h.ctx.prospects.get(h.ctx.connectionRepo.getByUrl(url('still-unclear'))!.prospectId!);
    expect(p.requiresReview).toBe(true);
    expect(h.ctx.followUps.list({ limit: 10, offset: 0 }).items.find((c) => c.prospectId === p.id)).toBeUndefined();
  });
});

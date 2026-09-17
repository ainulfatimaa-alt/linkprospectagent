import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, type Harness } from './helpers/outreach-harness';
import { MAX_HISTORY_BATCH } from '../src/core/connections/connection-sync.service';
import { ValidationError } from '../src/core/errors';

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
    expect(progress?.summary).toContain('0 still unverified');

    // Running it again is a no-op: nothing is re-read.
    h.provider.historyCalls = [];
    await h.ctx.connectionSync.runReverifyBatch(10);
    expect(h.provider.historyCalls).toEqual([]);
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
    h.ctx.settings.update({ pauseAutomation: false });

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
    h.ctx.settings.update({ pauseAutomation: false }); // the CAPTCHA safety stop also sets the pause flag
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

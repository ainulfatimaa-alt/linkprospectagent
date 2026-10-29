import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, prospectWithDraft, type Harness } from './helpers/outreach-harness';
import { VERIFICATION_BLOCK_CODES } from '../src/core/outreach/first-message-send.service';

/**
 * Live campaign defect (2026-09-15): a connection classified NEVER_CONTACTED
 * from an empty history read was later found, at send time, to already have
 * a LinkedIn thread. The browser path correctly BLOCKED (EXISTING_CONVERSATION)
 * and nothing was sent - but the draft stayed the oldest sendable draft, so the
 * scheduler re-opened the same profile and compose page every cycle (4 attempts
 * in 4 minutes) and no other member of the campaign could be sent.
 */
describe('a verification block parks the prospect for review instead of being retried', () => {
  let h: Harness;
  beforeEach(async () => {
    h = createHarness();
    await connect(h);
  });
  afterEach(async () => {
    await h.cleanup();
  });

  async function runningCampaignWith(slugs: { slug: string; name: string }[]): Promise<number> {
    h.provider.connectionsList = slugs.map((c) => ({ profileUrl: `https://www.linkedin.com/in/${c.slug}`, fullName: c.name, headline: 'Founder at Sample Co' }));
    h.provider.histories = Object.fromEntries(slugs.map((c) => [c.slug, []])); // every history read comes back empty -> NEVER_CONTACTED
    h.ctx.settings.update({ connectionSyncBatchSize: 100, conversationSyncBatchSize: 25 });
    h.ctx.connectionSync.start();
    for (let i = 0; i < 4 && h.ctx.connectionSync.getStatus().status === 'running'; i++) await h.ctx.connectionSync.runBatch();
    const c = h.ctx.campaigns.create({ name: 'Existing connections', autoSendFirstMessage: true });
    expect((await h.ctx.campaigns.start(c.id)).ok).toBe(true);
    return c.id;
  }

  it('EXISTING_CONVERSATION from the scheduler: draft kept, prospect NEEDS_REVIEW, no automatic retry, the campaign moves on', async () => {
    const campaignId = await runningCampaignWith([
      { slug: 'nora-test-1', name: 'Nora Test' },
      { slug: 'sam-test-2', name: 'Sam Test' }
    ]);
    const nora = h.ctx.prospects.list({ limit: 10, offset: 0 }).items.find((p) => p.fullName === 'Nora Test')!;
    const sam = h.ctx.prospects.list({ limit: 10, offset: 0 }).items.find((p) => p.fullName === 'Sam Test')!;
    // Drafts for both (Nora's is older, so she is always first in the sendable order).
    h.groq.queue.push(FakeGroq.goodDraft({ message: FakeGroq.goodDraft().message.replace('Hi Jane', 'Hi Nora') }));
    h.groq.queue.push(FakeGroq.goodDraft({ message: FakeGroq.goodDraft().message.replace('Hi Jane', 'Hi Sam') }));
    await h.ctx.firstMessages.draft(nora.id);
    h.clock.advance(1_000);
    await h.ctx.firstMessages.draft(sam.id);
    h.ctx.campaigns.refreshMemberStates(campaignId);
    expect(h.ctx.campaigns.listSendable(campaignId, 10).map((p) => p.id)).toEqual([nora.id, sam.id]);

    // At send time LinkedIn shows a thread with Nora that the (empty) history read did not.
    h.provider.sendScript = ({ target }) => (target.expectedFirstName === 'Nora' ? h.provider.blocked('EXISTING_CONVERSATION') : h.provider.confirmed());
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls.map((s) => s.target.expectedFirstName)).toEqual(['Nora']);

    // Nothing sent to Nora; her draft is still a draft (immutable record of the attempt), but she is parked for review.
    const draft = h.ctx.messageRepo.currentFirstMessage(nora.id)!;
    expect(draft.status).toBe('draft');
    expect(draft.submittedAt).toBeNull();
    const parked = h.ctx.prospects.get(nora.id);
    expect(parked.requiresReview).toBe(true);
    expect(parked.reviewReason).toMatch(/EXISTING_CONVERSATION at send time \(FIRST_MESSAGE\)/);
    h.ctx.campaigns.refreshMemberStates(campaignId); // what every scheduler cycle does first
    expect(h.ctx.campaigns.members(campaignId).find((m) => m.prospectId === nora.id)!.state).toBe('NEEDS_REVIEW');
    expect(h.ctx.campaigns.listSendable(campaignId, 10).map((p) => p.id)).toEqual([sam.id]);
    const flagged = h.ctx.activity.forEntity('prospect', nora.id).find((a) => a.action === 'PROSPECT_FLAGGED_FOR_REVIEW')!;
    expect(flagged.metadata).toMatchObject({ prospectId: nora.id, code: 'EXISTING_CONVERSATION', mode: 'FIRST_MESSAGE', trigger: 'scheduler' });
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(0);

    // Next cycle (after the minimum delay) goes to Sam - Nora is never re-attempted by the scheduler.
    h.clock.advance(600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls.map((s) => s.target.expectedFirstName)).toEqual(['Nora', 'Sam']);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(1);
    h.clock.advance(600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2);

    // A manual Send Now is refused by policy without touching the browser.
    const manual = await h.ctx.sending.sendFirstMessage(nora.id, 'manual');
    expect(manual).toMatchObject({ outcome: 'BLOCKED', code: 'REQUIRES_REVIEW' });
    expect(h.provider.sendCalls).toHaveLength(2);

    // Operator review path: "Mark eligible" clears the flag through the existing connection action; only then is she sendable again.
    const connection = h.ctx.connectionRepo.getByProspect(nora.id)!;
    h.ctx.connectionSync.markEligible(connection.id);
    expect(h.ctx.prospects.get(nora.id).requiresReview).toBe(false);
    h.ctx.campaigns.refreshMemberStates(campaignId);
    expect(h.ctx.campaigns.listSendable(campaignId, 10).map((p) => p.id)).toEqual([nora.id]);
  });

  it('every browser verification code parks the prospect (first messages only); transient blocks and challenge states do not', async () => {
    expect([...VERIFICATION_BLOCK_CODES].sort()).toEqual(['COMPOSER_NOT_EMPTY', 'CONVERSATION_EMPTY_UNVERIFIED', 'CONVERSATION_MISMATCH', 'EXISTING_CONVERSATION', 'INVALID_PROFILE_URL', 'NO_EXISTING_CONVERSATION', 'RECIPIENT_MISMATCH']);
    const id = await prospectWithDraft(h);

    // RECIPIENT_MISMATCH: parked.
    h.provider.sendScript = () => h.provider.blocked('RECIPIENT_MISMATCH');
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('RECIPIENT_MISMATCH');
    expect(h.ctx.prospects.get(id).requiresReview).toBe(true);
    // The flag is set once; a second verification block does not rewrite the reason or log twice.
    h.ctx.prospectRepo.setRequiresReview(id, false, null);

    // LINKEDIN_STATE_UNKNOWN (transient, e.g. a page still loading): not parked, retryable.
    h.provider.sendScript = () => ({ outcome: 'BLOCKED', code: 'LINKEDIN_STATE_UNKNOWN', accountState: 'UNKNOWN', message: 'fake unknown' });
    h.clock.advance(600_000);
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('LINKEDIN_STATE_UNKNOWN');
    expect(h.ctx.prospects.get(id).requiresReview).toBe(false);

    // A challenge inside the send path is an account-level pause, not a prospect problem.
    h.provider.sendScript = () => h.provider.blocked('LINKEDIN_CHECKPOINT');
    h.provider.stateDuringSend = 'CHECKPOINT';
    h.clock.advance(600_000);
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('LINKEDIN_CHECKPOINT');
    expect(h.ctx.prospects.get(id).requiresReview).toBe(false);
    expect(h.ctx.activity.forEntity('prospect', id).filter((a) => a.action === 'PROSPECT_FLAGGED_FOR_REVIEW')).toHaveLength(1);
  });
});

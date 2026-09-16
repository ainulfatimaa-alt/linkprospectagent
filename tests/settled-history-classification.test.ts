import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, type Harness } from './helpers/outreach-harness';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

/**
 * Live defect (2026-09-15/16): a connection classified NEVER_CONTACTED from
 * an initial empty history read was later found, at send time, to already
 * have a LinkedIn thread. Classification and FIRST_MESSAGE send-time
 * verification now share ONE settled-history algorithm (thread-settle.ts).
 * getConversationHistory reports `settled: false` when an empty read could
 * not be confirmed stable within the bounded window; classification must
 * treat that as UNCLEAR, never NEVER_CONTACTED.
 */
describe('classification uses the settled history reader (thread-settle.ts)', () => {
  async function syncOne(slug: string, name: string, settled: boolean): Promise<void> {
    h.provider.connectionsList = [{ profileUrl: `https://www.linkedin.com/in/${slug}`, fullName: name, headline: null }];
    h.provider.histories = { [slug]: [] };
    h.provider.historySettled = { [slug]: settled };
    h.ctx.settings.update({ connectionSyncBatchSize: 10, conversationSyncBatchSize: 10 });
    h.ctx.connectionSync.start();
    for (let i = 0; i < 6 && h.ctx.connectionSync.getStatus().status === 'running'; i++) await h.ctx.connectionSync.runBatch();
  }

  it('an empty history read that settled (stable, verified recipient) is classified NEVER_CONTACTED as before', async () => {
    await syncOne('stable-empty', 'Stable Empty', true);
    const c = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/stable-empty')!;
    expect(c.conversationState).toBe('NEVER_CONTACTED');
    expect(c.historyVerifiedSettled).toBe(true);
    const prospect = h.ctx.prospects.get(c.prospectId!);
    expect(prospect.requiresReview).toBe(false);
    expect(h.ctx.prospectRepo.listNeedingDraft(10).map((p) => p.id)).toContain(prospect.id);
  });

  it('an empty history read that never settled is classified UNCLEAR, NOT NEVER_CONTACTED, and parked for review', async () => {
    await syncOne('unsettled', 'Unsettled Contact', false);
    const c = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/unsettled')!;
    expect(c.conversationState).toBe('UNCLEAR');
    expect(c.conversationState).not.toBe('NEVER_CONTACTED');
    const prospect = h.ctx.prospects.get(c.prospectId!);
    expect(prospect.requiresReview).toBe(true);
    expect(prospect.reviewReason).toMatch(/settle window/);
    // Never Stage-0 eligible from this classification alone.
    expect(h.ctx.prospectRepo.listNeedingDraft(10).map((p) => p.id)).not.toContain(prospect.id);
    const flagged = h.ctx.activity.forEntity('prospect', prospect.id).find((a) => a.action === 'CONVERSATION_CLASSIFIED');
    expect(flagged?.summary).toContain('UNCLEAR');
  });

  it('a settled read that finds messages is decisive regardless of the settled flag (messages are always trusted)', async () => {
    h.provider.connectionsList = [{ profileUrl: 'https://www.linkedin.com/in/has-msgs', fullName: 'Has Messages', headline: null }];
    h.provider.histories = { 'has-msgs': [{ direction: 'outbound', text: 'Hi there', sentAt: '2026-09-01T08:00:00.000Z' }] };
    h.provider.historySettled = { 'has-msgs': false }; // ignored: messages found is always decisive, per thread-settle.ts
    h.ctx.settings.update({ connectionSyncBatchSize: 10, conversationSyncBatchSize: 10 });
    h.ctx.connectionSync.start();
    for (let i = 0; i < 6 && h.ctx.connectionSync.getStatus().status === 'running'; i++) await h.ctx.connectionSync.runBatch();
    const c = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/has-msgs')!;
    expect(c.conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(c.historyVerifiedSettled).toBe(true);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, prospectWithDraft, type Harness } from './helpers/outreach-harness';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
  h.provider.enforceThreadRules = true;
});
afterEach(async () => {
  await h.cleanup();
});

/**
 * FIRST_MESSAGE submission must not become possible until settled
 * zero-history verification has succeeded (thread-settle.ts, shared with
 * classification). An empty read that has not settled blocks the send as
 * CONVERSATION_HISTORY_UNCLEAR - distinct from EXISTING_CONVERSATION - and,
 * unlike a verification-block code, is transient/retryable: it is NOT
 * parked, because the ambiguity may resolve on the next attempt.
 */
describe('FIRST_MESSAGE send-time: settled history required before submission', () => {
  it('an empty thread that has not settled blocks the send (CONVERSATION_HISTORY_UNCLEAR) and never reaches submission', async () => {
    const id = await prospectWithDraft(h);
    h.provider.histories = { 'jane-doe-123': [] };
    h.provider.historySettled = { 'jane-doe-123': false };

    const result = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'CONVERSATION_HISTORY_UNCLEAR' });
    expect(h.ctx.messageRepo.currentFirstMessage(id)?.status).toBe('draft');
    expect(h.ctx.messageRepo.currentFirstMessage(id)?.submittedAt).toBeNull();

    // Not a deterministic verification block: never parked, always retryable.
    expect(h.ctx.prospects.get(id).requiresReview).toBe(false);
  });

  it('once the history settles empty, the same draft can proceed to a normal FIRST_MESSAGE send', async () => {
    const id = await prospectWithDraft(h);
    h.provider.histories = { 'jane-doe-123': [] };
    h.provider.historySettled = { 'jane-doe-123': false };
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('CONVERSATION_HISTORY_UNCLEAR');

    h.clock.advance(600_000);
    h.provider.historySettled = { 'jane-doe-123': true };
    const result = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(result.outcome).toBe('CONFIRMED');
    expect(h.provider.sendCalls).toHaveLength(2); // the unsettled attempt never reached submission; this is the first real send
  });

  it('a settled thread that turns out non-empty is still EXISTING_CONVERSATION (settling never weakens the guard)', async () => {
    const id = await prospectWithDraft(h);
    h.provider.histories = { 'jane-doe-123': [{ direction: 'inbound', text: 'hey', sentAt: '2026-09-01T00:00:00.000Z' }] };
    h.provider.historySettled = { 'jane-doe-123': true };
    const result = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'EXISTING_CONVERSATION' });
  });
});

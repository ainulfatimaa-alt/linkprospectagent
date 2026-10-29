import { afterEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import type { LinkedInThreadMessage } from '../src/core/providers';
import { ConflictError } from '../src/core/errors';
import { suggestionFailureOf } from '../src/core/replies/suggestion-failure';
import { ConfigurationError, GroqError } from '../src/core/errors';

/**
 * AI reply suggestions on approvals (regression for "No AI suggestion" on
 * approvals such as an "All is well. Thank you for your message." reply).
 * Fake LinkedIn + fake Groq on temporary databases: nothing reaches LinkedIn
 * and nothing is approved, rejected or sent.
 */

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const PRIOR = 'Hi Adrian, we are connected here but never had a chance to chat. What are you focused on these days?';
/** The reported message: classified AMBIGUOUS, so the rules never answer it automatically. */
const AMBIGUOUS = 'All is well. Thank you for your message.';
const GOOD = { message: 'Glad to hear all is well, Adrian. Thanks for getting back to me.', reasoningSummary: 'Short, warm acknowledgement with no pitch.' };
const EMPTY = { message: '', reasoningSummary: 'Nothing to reply.' };

async function setup(opts: { autoReply: boolean; groqKey?: string | null; inbound?: string }): Promise<number> {
  h = createHarness(opts.groqKey === undefined ? {} : { groqKey: opts.groqKey });
  await connect(h);
  const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
  const msg = (direction: 'inbound' | 'outbound', text: string, hours: number): LinkedInThreadMessage => ({ direction, text, sentAt: hoursAgo(hours) });
  h.provider.enforceThreadRules = true;
  h.provider.connectionsList = [{ profileUrl: url('adrian'), fullName: 'Adrian Blanck', headline: 'Dentist' }];
  h.provider.histories = { adrian: [msg('outbound', PRIOR, 100), msg('inbound', opts.inbound ?? AMBIGUOUS, 2)] };
  await h.ctx.connectionSync.runDiscoveryBatch(10);
  await h.ctx.connectionSync.runHistoryBatch(10);
  h.ctx.settings.update({ autoReplyToInbound: opts.autoReply });
  h.ctx.approvals.sync();
  return h.ctx.prospectRepo.getByUrl(url('adrian'))!.id;
}

const pending = (prospectId: number) => h.ctx.approvals.list({ states: ['PENDING'] }).items.filter((a) => a.prospectId === prospectId);
const all = (prospectId: number) => h.ctx.approvals.list({}).items.filter((a) => a.prospectId === prospectId);
const lastPrompt = (): string => JSON.stringify(h.groq.calls[h.groq.calls.length - 1].body);

describe('the reported case: an AMBIGUOUS reply that needs a person', () => {
  it('opens ONE approval without a suggestion and says why (automatic suggestions off), never a bare "no suggestion"', async () => {
    const pid = await setup({ autoReply: false });
    const list = pending(pid);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ proposedContent: '', intent: null, suggestion: { state: 'AUTO_OFF' } });
    h.ctx.approvals.sync();
    expect(pending(pid)).toHaveLength(1);
  });

  it('ROOT CAUSE FIXED: an operator-requested suggestion for an AMBIGUOUS message is a real, reviewable reply (the prompt no longer says "Do not write a reply")', async () => {
    const pid = await setup({ autoReply: false });
    const before = pending(pid)[0];
    h.groq.queue.push(GOOD);
    const fresh = await h.ctx.approvals.generateSuggestion(before.id);
    expect(lastPrompt()).not.toContain('Do not write a reply');
    expect(lastPrompt()).toContain('The \\"message\\" must not be empty');
    expect(fresh).toMatchObject({ state: 'PENDING', proposedContent: GOOD.message, intent: 'AMBIGUOUS', suggestion: { state: 'READY' } });
    expect(fresh.id).not.toBe(before.id); // a new approval ID is bound to the new suggestion
    expect(pending(pid)).toHaveLength(1);
    expect(all(pid).find((a) => a.id === before.id)!.state).toBe('CANCELLED'); // the earlier approval stays in the history
    expect(h.provider.sendCalls).toHaveLength(0);
  });
});

describe('failures are categorised, shown, and safely retryable', () => {
  it('an empty AI reply is AI_EMPTY_RESPONSE (retried within the request, then recorded); the same approval stays; a retry later succeeds even after earlier failed attempts', async () => {
    const pid = await setup({ autoReply: false });
    const a = pending(pid)[0];
    const max = h.ctx.settings.get('autoReplyMaxDraftAttempts');
    for (let i = 0; i < max; i++) h.groq.queue.push(EMPTY);
    const callsBefore = h.groq.calls.length;
    const failed = await h.ctx.approvals.generateSuggestion(a.id);
    expect(h.groq.calls.length - callsBefore).toBe(max); // retried with the problem fed back, bounded
    expect(lastPrompt()).toContain('The previous \\"message\\" was empty');
    expect(failed).toMatchObject({ id: a.id, state: 'PENDING', proposedContent: '', suggestion: { state: 'FAILED', code: 'AI_EMPTY_RESPONSE', automatic: false } });
    expect(failed.suggestion.message).toMatch(/empty reply/);
    expect(pending(pid)).toHaveLength(1);
    const candidate = h.ctx.replyCandidateRepo.get(a.replyCandidateId!)!;
    expect(candidate.draftAttempts).toBeGreaterThanOrEqual(max); // counted...
    expect(candidate.statusReason ?? '').not.toMatch(/failed validation/); // ...but not misreported as "failed validation"

    // Like the reported approval (attempts already used up): the operator can still retry.
    h.groq.queue.push(GOOD);
    const ok = await h.ctx.approvals.generateSuggestion(a.id);
    expect(ok).toMatchObject({ proposedContent: GOOD.message, suggestion: { state: 'READY' } });
    expect(pending(pid)).toHaveLength(1);
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('service failures stop at once with their own category: rate limit, rejected key, outage', async () => {
    const pid = await setup({ autoReply: false });
    const a = pending(pid)[0];
    const cases: [{ status: number; body: string }, string][] = [
      [{ status: 429, body: '{"error":{"message":"rate limited"}}' }, 'AI_RATE_LIMITED'],
      [{ status: 401, body: '{"error":{"message":"invalid api key"}}' }, 'AI_AUTH_FAILED'],
      [{ status: 503, body: '{"error":{"message":"overloaded"}}' }, 'AI_UNAVAILABLE']
    ];
    for (const [response, code] of cases) {
      h.groq.queue.push(response);
      const callsBefore = h.groq.calls.length;
      const r = await h.ctx.approvals.generateSuggestion(a.id);
      expect(h.groq.calls.length - callsBefore, code).toBe(1);
      expect(r.suggestion, code).toMatchObject({ state: 'FAILED', code });
    }
    expect(JSON.stringify(pending(pid))).not.toMatch(/gsk_|Bearer/); // never a credential
    expect(pending(pid)).toHaveLength(1);
  });

  it('a second request while one is running is refused; retries never create a second pending approval', async () => {
    const pid = await setup({ autoReply: false });
    const a = pending(pid)[0];
    h.groq.queue.push(GOOD);
    const first = h.ctx.approvals.generateSuggestion(a.id);
    await expect(h.ctx.approvals.generateSuggestion(a.id)).rejects.toBeInstanceOf(ConflictError);
    const fresh = await first;
    h.groq.queue.push({ ...GOOD, message: 'Thanks Adrian, good to hear from you.' });
    await h.ctx.approvals.generateSuggestion(fresh.id);
    expect(pending(pid)).toHaveLength(1);
    expect(all(pid).filter((x) => x.state === 'CANCELLED')).toHaveLength(2);
    // The conversation history is untouched by suggestions.
    expect(h.ctx.approvals.detail(pending(pid)[0].id).conversation.map((m) => m.text)).toEqual([PRIOR, AMBIGUOUS]);
  });

  it('error categories from the Groq client', () => {
    expect(suggestionFailureOf(new ConfigurationError('Groq API key is not configured.')).code).toBe('AI_NOT_CONFIGURED');
    expect(suggestionFailureOf(new GroqError('The AI response did not match the expected format: String must contain at least 1 character(s)')).code).toBe('AI_EMPTY_RESPONSE');
    expect(suggestionFailureOf(new GroqError('The model returned no content - its completion-token budget was probably exhausted by reasoning.', { status: 400 })).code).toBe('AI_EMPTY_RESPONSE');
    expect(suggestionFailureOf(new GroqError('The AI response was not valid JSON.')).code).toBe('AI_BAD_FORMAT');
    expect(suggestionFailureOf(new GroqError('The Groq request timed out.')).code).toBe('AI_UNAVAILABLE');
  });
});

describe('automatic suggestions for new approvals', () => {
  it('with AI configured, a new approval without a suggestion gets ONE automatic attempt; a failure is shown and not repeated automatically', async () => {
    const pid = await setup({ autoReply: true });
    const a = pending(pid)[0];
    expect(a.suggestion.state).toBe('PENDING_AUTO');
    const max = h.ctx.settings.get('autoReplyMaxDraftAttempts');
    for (let i = 0; i < max; i++) h.groq.queue.push(EMPTY);
    expect(await h.ctx.approvals.autoSuggest()).toBe(1);
    const after = pending(pid)[0];
    expect(after).toMatchObject({ id: a.id, suggestion: { state: 'FAILED', code: 'AI_EMPTY_RESPONSE', automatic: true } });
    const calls = h.groq.calls.length;
    expect(await h.ctx.approvals.autoSuggest()).toBe(0); // not retried automatically
    expect(h.groq.calls.length).toBe(calls);
    expect(pending(pid)).toHaveLength(1);
  });

  it('with AI configured, a successful automatic attempt replaces the approval with one carrying the suggestion', async () => {
    const pid = await setup({ autoReply: true });
    h.groq.queue.push(GOOD);
    await h.ctx.approvals.autoSuggest();
    const list = pending(pid);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ proposedContent: GOOD.message, suggestion: { state: 'READY' } });
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('without an AI key nothing is attempted and the approval says so (AI_OFF)', async () => {
    const pid = await setup({ autoReply: true, groqKey: null });
    expect(await h.ctx.approvals.autoSuggest()).toBe(0);
    expect(pending(pid)[0].suggestion).toMatchObject({ state: 'AI_OFF', code: 'AI_NOT_CONFIGURED' });
    const r = await h.ctx.approvals.generateSuggestion(pending(pid)[0].id);
    expect(r.suggestion).toMatchObject({ state: 'FAILED', code: 'AI_NOT_CONFIGURED' });
  });

  it('a possible opt-out, a question needing facts we lack, or a reply whose bounded generation was used is MANUAL_ONLY: no automatic attempt, but it can be generated on request', async () => {
    for (const inbound of ['Maybe later, we will see.', 'How much does this cost?']) {
      const pid = await setup({ autoReply: true, inbound });
      const calls = h.groq.calls.length;
      expect(await h.ctx.approvals.autoSuggest(), inbound).toBe(0);
      expect(h.groq.calls.length, inbound).toBe(calls);
      expect(pending(pid)[0].suggestion.state, inbound).toBe('MANUAL_ONLY');
      h.groq.queue.push({ message: 'Thanks for letting me know - I will come back to you with the details.', reasoningSummary: 'Neutral holding reply.' });
      const r = await h.ctx.approvals.generateSuggestion(pending(pid)[0].id);
      expect(r.suggestion.state, inbound).toBe('READY');
      await h.cleanup();
    }
    const pid = await setup({ autoReply: true });
    h.ctx.replyCandidateRepo.recordDraftAttempt(pending(pid)[0].replyCandidateId!);
    expect(await h.ctx.approvals.autoSuggest()).toBe(0);
    expect(pending(pid)[0].suggestion.state).toBe('MANUAL_ONLY');
  });

  it('an approval that already has a suggestion is never regenerated automatically', async () => {
    const pid = await setup({ autoReply: false });
    h.groq.queue.push(GOOD);
    await h.ctx.approvals.generateSuggestion(pending(pid)[0].id);
    h.ctx.settings.update({ autoReplyToInbound: true });
    const calls = h.groq.calls.length;
    expect(await h.ctx.approvals.autoSuggest()).toBe(0);
    expect(h.groq.calls.length).toBe(calls);
    expect(FakeGroq).toBeDefined();
  });
});

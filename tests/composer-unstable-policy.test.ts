import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';
import { VERIFICATION_BLOCK_CODES } from '../src/core/outreach/first-message-send.service';
import { BLOCK_MESSAGE } from '../src/core/outreach/pre-send-policy';
import type { LinkedInSendResult, LinkedInThreadMessage } from '../src/core/providers';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const pastPacing = (): void => h.clock.advance(60 * 60_000);
const acts = (category?: 'campaign' | 'scheduler' | 'linkedin'): string[] => h.ctx.activity.list({ limit: 500, offset: 0, category }).items.map((a) => a.action);

/** What the stabilised provider returns when LinkedIn kept replacing the composer: transient, pre-click, nothing sent. */
const composerUnstable = (): LinkedInSendResult => ({
  outcome: 'BLOCKED',
  code: 'COMPOSER_UNSTABLE',
  accountState: 'CONNECTED',
  message: BLOCK_MESSAGE.COMPOSER_UNSTABLE
});

/** A genuine send failure: the composer never held the exact message, so nothing was submitted. */
const textMismatch = (): LinkedInSendResult => ({
  outcome: 'FAILED',
  code: 'COMPOSER_TEXT_MISMATCH',
  accountState: 'CONNECTED',
  message: 'The composer did not contain the exact message; nothing was sent.'
});

/**
 * The shape live message 624 should have had: the Send click reached
 * "performing click action", so delivery could not be ruled out and the bounded
 * confirmation was inconclusive.
 */
const ambiguousAfterClick = (): LinkedInSendResult => ({
  outcome: 'UNCERTAIN',
  code: 'EVIDENCE_AMBIGUOUS',
  accountState: 'CONNECTED',
  submittedAt: h.clock.now.toISOString(),
  message: 'The composer emptied after Send but the message could not be found in the thread within the confirmation window. Check LinkedIn manually.'
});

/**
 * COMPOSER_UNSTABLE describes LinkedIn's DOM, not the prospect: it happens
 * BEFORE any click, so it must stay retryable and must not spend the
 * consecutive-failure budget that halts auto-sending.
 */
describe('COMPOSER_UNSTABLE is transient, never a deterministic verification failure', () => {
  it('20. it is not one of the verification codes that park a prospect for review', () => {
    expect(VERIFICATION_BLOCK_CODES.has('COMPOSER_UNSTABLE')).toBe(false);
    // The deterministic set is unchanged: what LinkedIn showed contradicting the record still parks.
    expect([...VERIFICATION_BLOCK_CODES].sort()).toEqual(['COMPOSER_NOT_EMPTY', 'CONVERSATION_EMPTY_UNVERIFIED', 'CONVERSATION_MISMATCH', 'EXISTING_CONVERSATION', 'INVALID_PROFILE_URL', 'NO_EXISTING_CONVERSATION', 'RECIPIENT_MISMATCH']);
  });

  it('20b. it has an operator-facing explanation like every other block reason', () => {
    expect(BLOCK_MESSAGE.COMPOSER_UNSTABLE).toMatch(/composer/i);
    expect(BLOCK_MESSAGE.COMPOSER_UNSTABLE).toMatch(/nothing was typed or sent/i);
  });

  it('21. two of them in a row do NOT halt the scheduler and do NOT flag the prospect: the draft stays sendable', async () => {
    const jane = await prospectWithDraft(h);
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => composerUnstable();

    await h.ctx.scheduler.runCycle();
    pastPacing();
    await h.ctx.scheduler.runCycle();

    expect(h.provider.sendCalls).toHaveLength(2); // it really tried twice
    expect(h.ctx.scheduler.isHalted()).toBe(false);
    expect(h.ctx.scheduler.getStatus().haltedReason).toBeNull();
    expect(h.ctx.messageRepo.currentFirstMessage(jane)?.status).toBe('draft'); // back to a draft: retryable
    expect(h.ctx.prospects.get(jane).requiresReview).toBe(false);
    expect(acts('linkedin')).not.toContain('PROSPECT_FLAGGED_FOR_REVIEW');

    // And once LinkedIn settles, the very same draft goes out normally.
    h.provider.sendScript = () => h.provider.confirmed();
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.messageRepo.currentFirstMessage(jane)?.status).toBe('sent');
    expect(h.ctx.scheduler.getStatus().confirmedSendsThisSession).toBe(1);
  });

  it('21b. a transient block never counts towards the failure budget, so a later genuine failure starts from zero', async () => {
    await prospectWithDraft(h);
    await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    h.ctx.settings.update({ minimumDelayBetweenMessages: 30 });
    await startCampaign(h, { autoSend: true });

    h.provider.sendScript = () => composerUnstable();
    await h.ctx.scheduler.runCycle();
    pastPacing();
    h.provider.sendScript = () => textMismatch();
    await h.ctx.scheduler.runCycle(); // ONE genuine failure after one transient block
    expect(h.ctx.scheduler.isHalted()).toBe(false);

    pastPacing();
    await h.ctx.scheduler.runCycle(); // the second genuine failure is what halts
    expect(h.ctx.scheduler.isHalted()).toBe(true);
    expect(h.ctx.scheduler.getStatus().haltedReason).toMatch(/2 consecutive failed sends/);
  });

  it('22. two genuine FAILED sends still halt auto-sending under the existing policy', async () => {
    await prospectWithDraft(h);
    await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    h.ctx.settings.update({ minimumDelayBetweenMessages: 30 });
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => textMismatch();

    await h.ctx.scheduler.runCycle();
    pastPacing();
    await h.ctx.scheduler.runCycle();

    expect(h.ctx.scheduler.isHalted()).toBe(true);
    expect(h.ctx.scheduler.getStatus().haltedReason).toMatch(/consecutive failed/);
    expect(acts('scheduler')).toContain('SCHEDULER_HALTED');
    // Nothing is auto-retried while halted.
    const before = h.provider.sendCalls.length;
    pastPacing();
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(before);
  });
});

/**
 * Live message 624 regression (first-message shape). Its click reached
 * "performing click action" and was stored as a clean FAILED; with the
 * stabilised send path the same event is UNCERTAIN, which halts auto-sending
 * and waits for an operator instead of being retried.
 */
describe('UNCERTAIN sends are never retried automatically (live message 624 signature)', () => {
  it('18. an ambiguous post-click outcome is recorded UNCERTAIN, halts the scheduler and is never sent again', async () => {
    const jane = await prospectWithDraft(h);
    await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => ambiguousAfterClick();

    await h.ctx.scheduler.runCycle();
    const message = h.ctx.messageRepo.currentFirstMessage(jane);
    expect(message?.status).toBe('uncertain');
    expect(message?.errorCode).toBe('EVIDENCE_AMBIGUOUS');
    expect(h.ctx.scheduler.isHalted()).toBe(true);
    expect(h.ctx.scheduler.getStatus().haltedReason).toMatch(/UNCERTAIN/);
    expect(acts('linkedin')).toContain('FIRST_MESSAGE_UNCERTAIN');

    // Later cycles send nothing at all - not this prospect, not the next one.
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.messageRepo.currentFirstMessage(jane)?.status).toBe('uncertain');
    // Even an explicit scheduler-triggered send is refused while the halt stands.
    expect((await h.ctx.sending.sendFirstMessage(jane, 'scheduler')).code).toBe('SCHEDULER_HALTED');
  });

  it('18b. the uncertain row stays uncertain until an operator resolves it, and resolving is what releases it', async () => {
    const jane = await prospectWithDraft(h);
    await startCampaign(h, { autoSend: true });
    h.provider.sendScript = () => ambiguousAfterClick();
    await h.ctx.scheduler.runCycle();

    const id = h.ctx.messageRepo.currentFirstMessage(jane)!.id;
    expect(h.ctx.messageRepo.currentFirstMessage(jane)?.status).toBe('uncertain');
    // The operator checked LinkedIn and confirmed it did arrive: only then does it count as sent.
    await h.ctx.sending.resolveUncertain(id, 'sent');
    expect(h.ctx.messageRepo.currentFirstMessage(jane)?.status).toBe('sent');
  });
});

/**
 * The follow-up shape of the same regression: live message 624 was a stage-4
 * follow-up. The candidate must end UNCERTAIN (never FAILED, never re-sent),
 * because a click that may have been delivered must not be repeated.
 */
describe('UNCERTAIN follow-ups (the live message 624 path) are parked for the operator', () => {
  const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
  const PRIOR = 'Hi Jane, we are connected here but never had a chance to chat. What are you focused on these days?';
  const FOLLOW_UP = 'Hi Jane, one quick thought since we last spoke: many teams I meet in Dubai are rethinking how they qualify leads this quarter. Is that on your radar, or should I leave it here?';

  /** One silent connection whose first message went out 100 h ago with no reply, inside a campaign that auto-sends follow-ups. */
  async function campaignWithSilentJane(): Promise<void> {
    const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
    const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: hoursAgo(hours) });
    h.provider.enforceThreadRules = true;
    h.provider.connectionsList = [
      { profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null },
      { profileUrl: url('silent-jane'), fullName: 'Jane Silent', headline: 'Founder at Sample Co' }
    ];
    h.provider.histories = { 'seed-0': [], 'silent-jane': [out(PRIOR, 100)] };
    await h.ctx.connectionSync.runDiscoveryBatch(10);
    await h.ctx.connectionSync.runHistoryBatch(10);
    const created = h.ctx.campaigns.create({ name: 'Follow-ups', autoSendFirstMessage: false, autoSendFollowUps: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
    const started = await h.ctx.campaigns.start(created.id);
    if (!started.ok) throw new Error(started.problems.join(' '));
    const seed = h.ctx.prospectRepo.getByUrl(url('seed-0'))!;
    h.groq.queue.unshift(FakeGroq.goodDraft());
    await h.ctx.firstMessages.draft(seed.id, { trigger: 'manual' });
  }

  it('J. an ambiguous follow-up click leaves the candidate UNCERTAIN, halts the scheduler and is never automatically retried', async () => {
    await campaignWithSilentJane();
    h.groq.queue.push({ message: FOLLOW_UP, followupStyle: 'value-add', reasoningSummary: 'Adds one observation and makes declining easy.' } as never);

    // Cycles until the follow-up draft exists, then the send attempt that comes back ambiguous.
    h.provider.sendScript = () => ambiguousAfterClick();
    for (let i = 0; i < 6 && h.provider.sendCalls.filter((c) => c.options.mode === 'FOLLOW_UP').length === 0; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    const followUpSends = h.provider.sendCalls.filter((c) => c.options.mode === 'FOLLOW_UP');
    expect(followUpSends).toHaveLength(1);

    const candidates = h.ctx.followUps.list({ limit: 50, offset: 0 }).items.filter((c) => c.status === 'UNCERTAIN');
    expect(candidates).toHaveLength(1);
    expect(candidates[0].statusReason).toMatch(/EVIDENCE_AMBIGUOUS/);
    expect(h.ctx.scheduler.isHalted()).toBe(true);
    expect(acts('linkedin')).toContain('FOLLOWUP_UNCERTAIN');

    // No second attempt at the same follow-up, whatever the provider would now say.
    h.provider.sendScript = () => h.provider.confirmed();
    for (let i = 0; i < 3; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    expect(h.provider.sendCalls.filter((c) => c.options.mode === 'FOLLOW_UP')).toHaveLength(1);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import type { LinkedInThreadMessage, LinkedInSendResult } from '../src/core/providers';
import type { CampaignRecord } from '../src/shared/types/campaigns';
import { CYCLE_STALL_MS } from '../src/core/scheduler/outreach-scheduler.service';
import { describeSendingStatus, type SendingStatusInput } from '../src/core/scheduler/sending-status';
import { RECIPIENT_COOLDOWN_MINUTES, recipientCoolingDown } from '../src/core/followups/followup.service';
import { queuedMessage } from '../src/shared/types/approvals';
import { BrowserError } from '../src/core/errors';

/**
 * Regression tests for the 2026-10-27 live stall: a LinkedIn page stopped
 * answering, the scheduler went silent for an hour while the UI showed
 * RUNNING / CONNECTED with a "next send" that kept moving, and Resume stayed
 * on "Working..." because its health check waited forever on the same lock.
 */

let h: Harness;
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

beforeEach(async () => {
  h = createHarness({ extra: { linkedinOperationTimeoutMs: { check: 60, verify: 60 } } });
  await connect(h);
  h.provider.enforceThreadRules = true;
});
afterEach(async () => {
  await h.cleanup();
});

const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: hoursAgo(hours) });
const acts = (category?: 'campaign' | 'scheduler' | 'linkedin'): string[] => h.ctx.activity.list({ limit: 500, offset: 0, category }).items.map((a) => a.action);
const PRIOR = (name: string): string => `Hi ${name}, we are connected here but never had a chance to chat. What are you focused on these days?`;
const followUpDraft = (name: string) => ({ message: `Hi ${name}, one quick thought since we last spoke: many teams I meet in Dubai are rethinking how they qualify leads this quarter. Is that on your radar, or should I leave it here?`, followupStyle: 'value-add', reasoningSummary: 'Adds one observation and makes declining easy.' });

async function followUpCampaign(n: number): Promise<CampaignRecord> {
  const list = Array.from({ length: n }, (_, i) => ({ profileUrl: url(`q-${i}`), fullName: `Jane Q${i}`, headline: 'Founder at Sample Co' }));
  const seed = { profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null };
  h.provider.connectionsList = [seed, ...list];
  h.provider.histories = { 'seed-0': [], ...Object.fromEntries(list.map((p) => [p.profileUrl.split('/in/')[1], [out(PRIOR('Jane'), 200)]])) };
  await h.ctx.connectionSync.runDiscoveryBatch(n + 1);
  await h.ctx.connectionSync.runHistoryBatch(n + 1);
  const created = h.ctx.campaigns.create({ name: 'Stall', autoSendFirstMessage: false, autoSendFollowUps: true, rampDailyIncrement: 10, rampMaximum: 100, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  h.ctx.scheduler.start(); // timers are inert in the harness; cycles are run by hand
  return started.campaign;
}

describe('bounded LinkedIn browser operations (Resume stuck on "Working...")', () => {
  it('a connection check whose page never answers times out, records UNKNOWN, stops automation and releases the lock', async () => {
    const real = h.provider.getAccountState.bind(h.provider);
    let late: ((v: Awaited<ReturnType<typeof real>>) => void) | null = null;
    h.provider.getAccountState = () => new Promise((resolve) => (late = resolve));
    await expect(h.ctx.linkedinSession.checkConnection()).rejects.toBeInstanceOf(BrowserError);
    const status = h.ctx.linkedinSession.getStatus();
    expect(status.state).toBe('UNKNOWN');
    expect(status.unresponsiveSince).not.toBeNull();
    expect(status.operationInProgress).toBe(false); // the lock is free again
    expect(h.ctx.linkedinSession.isAutomationAllowed()).toBe(false);
    expect(acts('linkedin')).toContain('LINKEDIN_OPERATION_TIMEOUT');

    // A late answer from the abandoned call must not resurrect CONNECTED.
    late!(h.provider.result('CONNECTED'));
    await new Promise((r) => setTimeout(r, 10));
    expect(h.ctx.linkedinSession.getStatus().state).toBe('UNKNOWN');

    // The next check that succeeds re-establishes the real state.
    h.provider.getAccountState = real;
    const ok = await h.ctx.linkedinSession.checkConnection();
    expect(ok.state).toBe('CONNECTED');
    expect(ok.unresponsiveSince).toBeNull();
    expect(h.ctx.linkedinSession.isAutomationAllowed()).toBe(true);
  });

  it('a hung pre-send verify returns a blocking UNKNOWN state instead of hanging the send', async () => {
    h.provider.getAccountState = () => never();
    const status = await h.ctx.linkedinSession.verifyForAutomation();
    expect(status.state).toBe('UNKNOWN');
    expect(h.ctx.linkedinSession.isAutomationAllowed()).toBe(false);
  });

  it('resume always settles: a hung health check is a refusal with a reason, the campaign stays PAUSED', async () => {
    const c = await followUpCampaign(1);
    h.ctx.campaigns.pause(c.id);
    h.provider.getAccountState = () => never();
    const r = await h.ctx.campaigns.resume(c.id);
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toMatch(/did not complete/);
    expect(h.ctx.campaigns.get(c.id).status).toBe('PAUSED');
    expect(h.ctx.campaigns.metrics(c.id).transitionInProgress).toBe(false);
  });

  it('duplicate resume clicks are refused while one is running; resume of a RUNNING campaign is a no-op', async () => {
    const c = await followUpCampaign(1);
    h.ctx.campaigns.pause(c.id);
    const real = h.provider.getAccountState.bind(h.provider);
    let release: (() => void) | null = null;
    h.provider.getAccountState = () => new Promise((resolve) => (release = () => resolve(h.provider.result('CONNECTED'))));
    const first = h.ctx.campaigns.resume(c.id);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.ctx.campaigns.metrics(c.id).transitionInProgress).toBe(true);
    await expect(h.ctx.campaigns.resume(c.id)).rejects.toThrow(/already in progress/);
    release!();
    const r = await first;
    expect(r.ok).toBe(true);
    expect(h.ctx.campaigns.get(c.id).status).toBe('RUNNING');
    h.provider.getAccountState = real;
    const again = await h.ctx.campaigns.resume(c.id);
    expect(again).toMatchObject({ ok: true, alreadyInState: true });
    expect(acts('campaign').filter((a) => a === 'CAMPAIGN_RESUMED')).toHaveLength(1);
  });

  it('resume never navigates the LinkedIn window under a message in the send path', async () => {
    const c = await followUpCampaign(1);
    h.ctx.campaigns.pause(c.id);
    const release = h.ctx.sendLock.tryAcquire('manual:FOLLOW_UP')!;
    const r = await h.ctx.campaigns.resume(c.id);
    release();
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/browser is busy/);
    expect(h.ctx.campaigns.get(c.id).status).toBe('PAUSED');
  });
});

describe('scheduler starvation (the "next send" that kept moving)', () => {
  it('a cycle that never finishes is reported stalled and no longer blocks later cycles; the stuck send keeps the lock, so nothing double-sends', async () => {
    await followUpCampaign(2);
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane'));
    const release = h.ctx.sendLock.tryAcquire('manual:FIRST_MESSAGE')!;
    await h.ctx.scheduler.runCycle(); // drafts, cannot send (lock held)
    release();
    let sends = 0;
    h.provider.sendScript = () => {
      sends++;
      return never<LinkedInSendResult>();
    };
    void h.ctx.scheduler.runCycle(); // hangs inside the browser send
    await new Promise((r) => setTimeout(r, 20));
    expect(h.ctx.scheduler.getStatus().cycleInProgressSince).not.toBeNull();
    expect(h.ctx.scheduler.getStatus().cycleStalled).toBe(false);
    h.clock.advance(CYCLE_STALL_MS + 1_000);
    expect(h.ctx.scheduler.getStatus().cycleStalled).toBe(true);
    await h.ctx.scheduler.runCycle(); // a NEW cycle runs
    expect(acts('scheduler')).toContain('SCHEDULER_CYCLE_STALLED');
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/already in progress|SEND_IN_PROGRESS/);
    expect(sends).toBe(1);
  });

  it('a recipient blocked by a transient page problem steps aside for its cooldown; the queue moves on instead of retrying it every cycle', async () => {
    await followUpCampaign(3);
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane'));
    const release = h.ctx.sendLock.tryAcquire('manual:FIRST_MESSAGE')!;
    await h.ctx.scheduler.runCycle(); // drafts two, cannot send (lock held)
    release();
    const targets: string[] = [];
    h.provider.sendScript = (call) => {
      targets.push(call.target.profileUrl);
      return targets.length === 1 ? ({ outcome: 'BLOCKED', code: 'COMPOSER_UNSTABLE', accountState: 'CONNECTED', message: 'composer kept changing' } as LinkedInSendResult) : h.provider.confirmed();
    };
    await h.ctx.scheduler.runCycle(); // drafts the third; the first recipient is blocked (transient)
    expect(targets).toHaveLength(1);
    h.clock.advance(60_000);
    await h.ctx.scheduler.runCycle(); // one minute later: must NOT be the same recipient again
    expect(targets).toHaveLength(2);
    expect(targets[1]).not.toBe(targets[0]);
    const blockedSlug = targets[0];
    const blocked = h.ctx.prospectRepo.getByUrl(blockedSlug)!;
    expect(blocked.requiresReview).toBe(false); // transient: never parked
    // After the cooldown (and pacing) the first recipient is eligible again.
    h.clock.advance((RECIPIENT_COOLDOWN_MINUTES + 1) * 60_000);
    await h.ctx.scheduler.runCycle();
    expect(targets).toContain(blockedSlug);
    expect(targets.filter((t) => t === blockedSlug)).toHaveLength(2);
  });

  it('cooldown rule: only transient browser codes, measured from the recorded block, never for other codes', () => {
    const now = new Date('2026-10-27T10:40:00Z');
    const blockedAt = { lastAction: 'FOLLOWUP_BLOCKED', lastActionAt: '2026-10-27T10:32:26Z' };
    expect(recipientCoolingDown({ errorCode: 'LINKEDIN_STATE_UNKNOWN' }, blockedAt, now)).toBe(true);
    expect(recipientCoolingDown({ errorCode: 'COMPOSER_UNSTABLE' }, blockedAt, new Date('2026-10-27T11:03:00Z'))).toBe(false); // > 30 min
    expect(recipientCoolingDown({ errorCode: 'RECIPIENT_MISMATCH' }, blockedAt, now)).toBe(false); // parked by its own rule
    expect(recipientCoolingDown({ errorCode: null }, blockedAt, now)).toBe(false);
    expect(recipientCoolingDown({ errorCode: 'COMPOSER_UNSTABLE' }, { lastAction: 'FOLLOWUP_SENT', lastActionAt: blockedAt.lastActionAt }, now)).toBe(false);
  });

  it('the campaign page shows the actual reason instead of RUNNING, and a real next-send instant only for pacing', async () => {
    const c = await followUpCampaign(2);
    h.groq.queue.push(followUpDraft('Jane'), followUpDraft('Jane'), followUpDraft('Jane'));
    const release = h.ctx.sendLock.tryAcquire('manual:FIRST_MESSAGE')!;
    await h.ctx.scheduler.runCycle(); // drafts both, cannot send (lock held)
    release();
    await h.ctx.scheduler.runCycle(); // sends one; the other stays queued
    const sending = h.ctx.campaigns.metrics(c.id).sending!;
    expect(sending.waitingCode).toBe('PACING');
    const due = sending.nextEligibleSendAt;
    h.clock.advance(60_000);
    // Pacing: the instant is fixed, it does not move with the clock.
    expect(h.ctx.campaigns.metrics(c.id).sending!.nextEligibleSendAt).toBe(due);
    h.clock.advance(60 * 60_000);
    const now = h.ctx.campaigns.metrics(c.id).sending!;
    expect(now.canSendNow).toBe(true);
    expect(now.nextEligibleSendAt).toBeNull(); // "Now", never a timestamp that ticks along with the clock
    expect(now.eligibleRecipients).toBeGreaterThanOrEqual(1);

    // LinkedIn unproven: the reason says so even though the campaign is RUNNING.
    h.provider.getAccountState = () => never();
    await h.ctx.linkedinSession.verifyForAutomation();
    const stuck = h.ctx.campaigns.metrics(c.id).sending!;
    expect(stuck.canSendNow).toBe(false);
    expect(stuck.waitingCode).toBe('LINKEDIN_UNRESPONSIVE');
    expect(h.ctx.campaigns.get(c.id).status).toBe('RUNNING');
  });
});

describe('describeSendingStatus (pure)', () => {
  const base = (over: Partial<SendingStatusInput> = {}): SendingStatusInput => ({
    now: new Date('2026-10-27T10:40:00Z'),
    campaignStatus: 'RUNNING',
    halted: null,
    automationPaused: false,
    linkedin: { state: 'CONNECTED', browserOpen: true, sessionPaused: false, reason: 'ok', unresponsiveSince: null, lastError: null },
    scheduler: { running: true, pollSeconds: 60, lastCycleAt: '2026-10-27T10:39:30Z', lastCycleSummary: 'x', cycleInProgressSince: null, cycleStalled: false, sendInProgress: false },
    withinActiveHours: true,
    remainingToday: 36,
    sentToday: 14,
    dailyLimit: 50,
    nextEligibleSendAt: '2026-10-27T10:40:00Z',
    pacingIntervalSeconds: 300,
    eligibleRecipients: 101,
    coolingDownRecipients: 0,
    blockedRecipients: 0,
    approvedRepliesWaiting: 0,
    approvedRepliesSentToday: 0,
    lastSuccessfulSendAt: '2026-10-27T10:02:27Z',
    lastAttempt: { outcome: 'BLOCKED', code: 'LINKEDIN_STATE_UNKNOWN', message: 'state UNKNOWN after opening the profile', at: '2026-10-27T10:32:26Z' },
    ...over
  });

  it('gates are reported in the order the scheduler applies them', () => {
    expect(describeSendingStatus(base({ campaignStatus: 'PAUSED' })).waitingCode).toBe('NOT_RUNNING');
    expect(describeSendingStatus(base({ halted: 'UNCERTAIN send' })).waitingCode).toBe('HALTED');
    expect(describeSendingStatus(base({ linkedin: { ...base().linkedin, state: 'UNKNOWN' } })).waitingCode).toBe('LINKEDIN_NOT_READY');
    expect(describeSendingStatus(base({ scheduler: { ...base().scheduler, cycleStalled: true, cycleInProgressSince: '2026-10-27T10:20:00Z' } })).waitingCode).toBe('SCHEDULER_STALLED');
    expect(describeSendingStatus(base({ withinActiveHours: false, nextEligibleSendAt: '2026-10-28T07:50:00Z' }))).toMatchObject({ waitingCode: 'OUTSIDE_HOURS', nextEligibleSendAt: '2026-10-28T07:50:00Z' });
    expect(describeSendingStatus(base({ remainingToday: 0 })).waitingCode).toBe('DAILY_LIMIT');
    expect(describeSendingStatus(base({ eligibleRecipients: 0, coolingDownRecipients: 2, blockedRecipients: 1 })).waitingReason).toMatch(/2 recipient\(s\) wait out a short cooldown.*1 need your review/);
    expect(describeSendingStatus(base({ nextEligibleSendAt: '2026-10-27T10:45:00Z' }))).toMatchObject({ waitingCode: 'PACING', nextEligibleSendAt: '2026-10-27T10:45:00Z' });
  });

  it('eligible now is "now", with the last blocked attempt as the latest actionable problem', () => {
    const s = describeSendingStatus(base());
    expect(s).toMatchObject({ canSendNow: true, waitingCode: 'ELIGIBLE_NOW', nextEligibleSendAt: null });
    expect(s.latestActionableError).toMatch(/LINKEDIN_STATE_UNKNOWN/);
    // No recent scheduler check while eligible: say so (the live stall symptom).
    expect(describeSendingStatus(base({ scheduler: { ...base().scheduler, lastCycleAt: '2026-10-27T10:32:30Z' } })).waitingReason).toMatch(/has not checked recently/);
  });
});

describe('approval queue wording', () => {
  it('a queued approved reply says it is queued (never sent), with the reason in plain words', () => {
    expect(queuedMessage('MINIMUM_DELAY_NOT_ELAPSED')).toBe('Reply approved and queued. Waiting for the next eligible sending slot (the minimum gap between LinkedIn messages has not passed yet).');
    expect(queuedMessage(null)).toBe('Reply approved and queued. Waiting for the next eligible sending slot.');
    expect(FakeGroq).toBeDefined();
  });
});

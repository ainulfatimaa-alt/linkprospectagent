import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, type Harness } from './helpers/outreach-harness';
import { JIT_CHECK_MIN_GAP_MS } from '../src/shared/constants/app';
import { businessDay } from '../src/core/campaigns/replenishment.service';
import { isUnsafeAutomationState } from '../src/core/linkedin/pause-policy';
import { classifyAccountState } from '../src/core/linkedin/account-state';
import type { CampaignRecord } from '../src/shared/types/campaigns';
import type { LinkedInThreadMessage } from '../src/core/providers';

/**
 * Just-in-time campaign top-up (the default since 27 Nov 2026, after LinkedIn restricted the account for reading
 * too much profile data): a RUNNING campaign reads nothing while it has people to message; with nobody left it opens
 * ONE unchecked conversation per check, spaced, under a persisted daily cap, never re-reading the connections list
 * and never opening connections an earlier database shows as already contacted. A sign-out mid-automation stops it.
 */
let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const slugOf = (profileUrl: string): string => profileUrl.split('/in/')[1];
const acts = (category?: 'campaign' | 'scheduler' | 'linkedin'): string[] => h.ctx.activity.list({ limit: 500, offset: 0, category }).items.map((a) => a.action);
const summary = (): string => h.ctx.scheduler.getStatus().lastCycleSummary ?? '';
const janes = (n: number, prefix: string): { profileUrl: string; fullName: string; headline: string | null }[] =>
  Array.from({ length: n }, (_, i) => ({ profileUrl: url(`${prefix}-${i}`), fullName: `Jane ${prefix.toUpperCase()}${i}`, headline: 'Founder at Sample Co' }));
const contactedBefore: LinkedInThreadMessage[] = [{ direction: 'outbound', text: 'Hi Jane, an earlier note', sentAt: '2026-10-01T10:00:00.000Z' }];
const supply = (c: CampaignRecord): number => {
  h.ctx.campaigns.refreshMemberStates(c.id);
  const k = h.ctx.campaigns.stateCounts(c.id);
  return k.ELIGIBLE + k.QUEUED;
};
const afterGap = (): void => h.clock.advance(JIT_CHECK_MIN_GAP_MS + 1_000);

/**
 * A RUNNING campaign whose only prospect has been sent; `rest` are discovered (the connections list was read by the
 * operator earlier) but not yet checked. Each person's thread is given by `histories` (default: contacted before).
 */
async function runningWithNobodyLeft(rest: { profileUrl: string; fullName: string; headline: string | null }[], histories: Record<string, LinkedInThreadMessage[]> = {}): Promise<CampaignRecord> {
  const seed = janes(1, 'seed');
  h.provider.connectionsList = [...seed, ...rest];
  h.provider.histories = { [slugOf(seed[0].profileUrl)]: [], ...Object.fromEntries(rest.map((p) => [slugOf(p.profileUrl), contactedBefore])), ...histories };
  h.ctx.settings.update({ connectionSyncBatchSize: 50 });
  await h.ctx.connectionSync.runDiscoveryBatch(50); // the operator's earlier list read: everyone discovered, nobody checked
  await h.ctx.connectionSync.runHistoryBatch(1); // the seed only
  const created = h.ctx.campaigns.create({ name: 'JIT', autoSendFirstMessage: true });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  await h.ctx.scheduler.runCycle(); // drafts + sends the seed
  expect(h.provider.sendCalls).toHaveLength(1);
  expect(supply(started.campaign)).toBe(0);
  h.provider.historyCalls = [];
  h.provider.connectionsCalls = [];
  h.clock.advance(60 * 60_000); // past pacing
  return h.ctx.campaigns.get(created.id);
}

describe('just-in-time campaign top-up (default)', () => {
  it('is the default mode with a daily limit of 20', () => {
    expect(h.ctx.settings.get('campaignTopUpMode')).toBe('just-in-time');
    expect(h.ctx.settings.get('campaignDailyConversationChecks')).toBe(20);
  });

  it('nobody left to message: opens ONE conversation per check, spaced, and never re-reads the connections list', async () => {
    await runningWithNobodyLeft(janes(10, 'c'));

    await h.ctx.scheduler.runCycle();
    expect(h.provider.historyCalls).toHaveLength(1);
    expect(acts('scheduler')).toContain('REPLENISHMENT_CHECK');
    expect(summary()).toMatch(/checked 1 conversation \(1\/20 today\)/);

    await h.ctx.scheduler.runCycle(); // within the spacing: nothing is read
    await h.ctx.scheduler.runCycle();
    expect(h.provider.historyCalls).toHaveLength(1);
    expect(summary()).toMatch(/next conversation check after/);

    afterGap();
    await h.ctx.scheduler.runCycle();
    expect(h.provider.historyCalls).toHaveLength(2);
    expect(h.provider.connectionsCalls).toEqual([]); // the list itself is never read again
    expect(h.provider.sendCalls).toHaveLength(1); // contacted-before people are never messaged
  });

  it('a never-contacted person found by a check is messaged on a later cycle; while anyone is left to message nothing is read', async () => {
    const people = janes(3, 'n');
    const c = await runningWithNobodyLeft(people, { [slugOf(people[0].profileUrl)]: [] });

    await h.ctx.scheduler.runCycle(); // check: n-0 is never contacted -> ELIGIBLE
    expect(h.provider.historyCalls).toEqual([slugOf(people[0].profileUrl)]);
    expect(supply(c)).toBe(1);

    for (let i = 0; i < 4; i++) {
      afterGap();
      await h.ctx.scheduler.runCycle();
      if (h.provider.sendCalls.length > 1) break;
    }
    expect(h.provider.sendCalls).toHaveLength(2);
    expect(h.provider.historyCalls).toEqual([slugOf(people[0].profileUrl)]); // no read while n-0 was waiting to be messaged
  });

  it('the daily limit is persisted per business day, logged once, and a new day starts again', async () => {
    h.ctx.settings.update({ campaignDailyConversationChecks: 3 });
    const c = await runningWithNobodyLeft(janes(10, 'd'));
    for (let i = 0; i < 8; i++) {
      await h.ctx.scheduler.runCycle();
      afterGap();
    }
    expect(h.provider.historyCalls).toHaveLength(3);
    expect(acts('scheduler').filter((a) => a === 'REPLENISHMENT_DAILY_LIMIT')).toHaveLength(1);
    expect(summary()).toMatch(/daily conversation-check limit reached \(3\/3\)/);
    const day = businessDay(c.businessTimezone, h.clock.now);
    expect(h.ctx.db.prepare('SELECT reads FROM linkedin_read_budget WHERE day = ?').get(day)).toEqual({ reads: 3 });

    h.clock.advance(24 * 3_600_000);
    for (let i = 0; i < 3; i++) {
      await h.ctx.scheduler.runCycle();
      afterGap();
    }
    expect(h.provider.historyCalls.length).toBeGreaterThan(3);
    expect(h.provider.historyCalls.length).toBeLessThanOrEqual(6);
  });

  it('a limit of 0 means no conversation is ever opened to find people', async () => {
    h.ctx.settings.update({ campaignDailyConversationChecks: 0 });
    await runningWithNobodyLeft(janes(5, 'z'));
    for (let i = 0; i < 4; i++) {
      await h.ctx.scheduler.runCycle();
      afterGap();
    }
    expect(h.provider.historyCalls).toEqual([]);
  });

  it('connections an earlier database shows as contacted are never opened and do not count as pending', async () => {
    const people = janes(6, 'p');
    await runningWithNobodyLeft(people);
    const prior = people.slice(0, 4).map((p) => p.profileUrl);
    for (const u of prior) h.ctx.db.prepare(`UPDATE linkedin_connections SET prior_contact_source = 'test-import' WHERE linkedin_url = ?`).run(u);
    expect(h.ctx.connectionSync.getStatus().conversationsPending).toBe(2);

    for (let i = 0; i < 6; i++) {
      await h.ctx.scheduler.runCycle();
      afterGap();
    }
    expect(h.provider.historyCalls.sort()).toEqual(people.slice(4).map((p) => slugOf(p.profileUrl)).sort());
    expect(acts('scheduler')).toContain('REPLENISHMENT_EXHAUSTED');
    expect(summary()).toMatch(/nobody left to message or check/);
  });

  it('the operator can still choose the earlier bulk top-up', async () => {
    h.ctx.settings.update({ campaignTopUpMode: 'bulk', conversationSyncBatchSize: 8 });
    await runningWithNobodyLeft(janes(12, 'b'));
    await h.ctx.scheduler.runCycle();
    expect(h.provider.historyCalls.length).toBeGreaterThan(1);
  });
});

describe('sign-out or restriction during automation stops the campaign', () => {
  it('signed out before a check: the campaign is safety-stopped and nothing is read', async () => {
    const c = await runningWithNobodyLeft(janes(4, 's'));
    h.provider.state = 'LOGIN_REQUIRED';
    await h.ctx.scheduler.runCycle();
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.campaigns.get(c.id).status).toBe('SAFETY_STOPPED');
    expect(h.ctx.campaigns.get(c.id).safetyStopReason).toMatch(/LOGIN_REQUIRED/);
    expect(h.provider.historyCalls).toEqual([]);
    expect(h.provider.sendCalls).toHaveLength(1);

    // Signing in again never resumes it: the operator must resume explicitly.
    await connect(h);
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.campaigns.get(c.id).status).toBe('SAFETY_STOPPED');
    expect(summary()).toBe('No running campaign.');
  });

  it('a send blocked because LinkedIn signed the app out safety-stops the campaign', async () => {
    const people = janes(2, 'x');
    const c = await runningWithNobodyLeft(people, { [slugOf(people[0].profileUrl)]: [] });
    await h.ctx.scheduler.runCycle(); // check finds x-0 never contacted
    h.provider.stateDuringSend = 'LOGIN_REQUIRED';
    for (let i = 0; i < 4 && h.ctx.campaigns.get(c.id).status === 'RUNNING'; i++) {
      afterGap();
      await h.ctx.scheduler.runCycle();
    }
    expect(h.ctx.campaigns.get(c.id).status).toBe('SAFETY_STOPPED');
  });

  it('LinkedIn restriction page wording (27 Nov 2026) is recognised as TEMPORARILY_RESTRICTED', () => {
    const r = classifyAccountState({
      url: 'https://www.linkedin.com/checkpoint/challenge/AQHkU2vx/',
      hasLoginForm: false,
      hasAuthenticatedNav: false,
      hasCaptchaWidget: false,
      hasVerificationCodeInput: false,
      alertText: 'your account has been temporarily restricted',
      visibleText: 'we restricted your account because we detected that over time, it has accessed an unusually high volume of linkedin profile data. your restriction will be lifted on november 27, 2026 2:49 am pst. sign in join now',
      title: 'security verification | linkedin'
    });
    expect(r.state).toBe('TEMPORARILY_RESTRICTED');
    const bodyOnly = classifyAccountState({
      url: 'https://www.linkedin.com/checkpoint/challenge/AQHkU2vx/',
      hasLoginForm: false,
      hasAuthenticatedNav: false,
      hasCaptchaWidget: false,
      hasVerificationCodeInput: false,
      alertText: '',
      visibleText: 'we restricted your account because it has accessed an unusually high volume of linkedin profile data',
      title: ''
    });
    expect(bodyOnly.state).toBe('TEMPORARILY_RESTRICTED');
  });

  it('isUnsafeAutomationState covers every challenge and a sign-out, nothing else', () => {
    for (const s of ['CHECKPOINT', 'CAPTCHA', 'VERIFICATION_REQUIRED', 'TEMPORARILY_RESTRICTED', 'SUSPICIOUS_ACTIVITY', 'LOGIN_REQUIRED'] as const) expect(isUnsafeAutomationState(s), s).toBe(true);
    for (const s of ['CONNECTED', 'DISCONNECTED', 'UNKNOWN'] as const) expect(isUnsafeAutomationState(s), s).toBe(false);
  });
});

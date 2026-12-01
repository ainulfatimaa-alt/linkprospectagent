import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import { REPLENISH_DISCOVERY_BATCH, REPLENISH_HIGH_WATER, REPLENISH_HISTORY_BATCH, REPLENISH_LOW_WATER, REPLY_RECONCILE_BATCH } from '../src/shared/constants/app';
import type { CampaignRecord } from '../src/shared/types/campaigns';
import type { LinkedInThreadMessage } from '../src/core/providers';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  h.ctx.settings.update({ campaignTopUpMode: 'bulk' }); // this file covers the bulk top-up; just-in-time is in campaign-jit-topup.test.ts
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
const acts = (category?: 'campaign' | 'scheduler' | 'linkedin'): string[] => h.ctx.activity.list({ limit: 500, offset: 0, category }).items.map((a) => a.action);
const summary = (): string => h.ctx.scheduler.getStatus().lastCycleSummary ?? '';
const counts = (c: CampaignRecord) => {
  h.ctx.campaigns.refreshMemberStates(c.id);
  return h.ctx.campaigns.stateCounts(c.id);
};
const supply = (c: CampaignRecord): number => {
  const k = counts(c);
  return k.ELIGIBLE + k.QUEUED;
};
/** Every fake connection is a "Jane" so the default good draft ("Hi Jane, ...") passes the name check without queueing per prospect. */
const janes = (n: number, prefix: string): { profileUrl: string; fullName: string; headline: string | null }[] =>
  Array.from({ length: n }, (_, i) => ({ profileUrl: url(`${prefix}-${i}`), fullName: `Jane ${prefix.toUpperCase()}${i}`, headline: 'Founder at Sample Co' }));
const withHistory = (list: { profileUrl: string }[], history: LinkedInThreadMessage[]): Record<string, LinkedInThreadMessage[]> => Object.fromEntries(list.map((p) => [p.profileUrl.split('/in/')[1], history]));

/**
 * A RUNNING existing-connections campaign whose first (and only) discovered
 * prospect has already been sent - i.e. exactly the live situation on
 * 2026-09-17: RUNNING, ELIGIBLE 0, QUEUED 0, thousands of connections
 * undiscovered. `undiscovered` are appended to the fake connections list and
 * are NOT known to the app yet.
 */
async function runningCampaignWithEmptyQueue(undiscovered: { profileUrl: string; fullName: string; headline: string | null }[], histories: Record<string, LinkedInThreadMessage[]> = {}): Promise<CampaignRecord> {
  const seed = janes(1, 'seed');
  h.provider.connectionsList = [...seed, ...undiscovered];
  h.provider.histories = { ...withHistory(seed, []), ...withHistory(undiscovered, []), ...histories };
  h.ctx.settings.update({ connectionSyncBatchSize: 25, conversationSyncBatchSize: 8 });
  await h.ctx.connectionSync.runDiscoveryBatch(1); // the operator's original small sync: one connection, classified
  await h.ctx.connectionSync.runHistoryBatch(1);
  const created = h.ctx.campaigns.create({ name: 'Auto', autoSendFirstMessage: true });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  // Cycle 1 drafts + sends the seed prospect (the slot is used by the send: no replenishment yet).
  await h.ctx.scheduler.runCycle();
  expect(h.provider.sendCalls).toHaveLength(1);
  expect(supply(started.campaign)).toBe(0);
  h.provider.historyCalls = [];
  h.provider.connectionsCalls = [];
  return h.ctx.campaigns.get(created.id);
}

/** Advance past the pacing floor so the next cycle may send (never a burst: one per cycle regardless). */
const pastPacing = (): void => h.clock.advance(60 * 60_000);

describe('automatic campaign replenishment (RUNNING campaign keeps itself supplied from existing connections)', () => {
  it('1+5. running campaign + empty queue + undiscovered connections -> controlled replenishment: discover one page, classify a few, route NEVER_CONTACTED to Stage-0, draft, queue, paced send', async () => {
    const c = await runningCampaignWithEmptyQueue(janes(40, 'n'));

    pastPacing();
    await h.ctx.scheduler.runCycle(); // cycle 2: nothing sendable -> replenishment discovers ONE page
    expect(acts('scheduler')).toContain('REPLENISHMENT_STARTED');
    expect(h.provider.connectionsCalls).toEqual([{ offset: 1, batchSize: REPLENISH_DISCOVERY_BATCH }]);
    expect(h.provider.historyCalls).toEqual([]);
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(summary()).toMatch(/Replenishment: discovered up to 25/);

    await h.ctx.scheduler.runCycle(); // cycle 3: classify a small batch through the settled reader, fold into the audience
    expect(h.provider.historyCalls).toHaveLength(REPLENISH_HISTORY_BATCH);
    expect(h.provider.connectionsCalls).toHaveLength(1); // no second page this cycle: one browser operation per cycle
    expect(acts('campaign')).toContain('CAMPAIGN_AUDIENCE_REFRESHED');
    const k = counts(c);
    expect(k.ELIGIBLE).toBe(REPLENISH_HISTORY_BATCH);
    expect(h.provider.sendCalls).toHaveLength(1); // classification never sends

    await h.ctx.scheduler.runCycle(); // cycle 4: drafts (max 2) -> QUEUED; sends ONE (pacing already elapsed)
    expect(h.provider.sendCalls).toHaveLength(2);
    expect(h.provider.sendCalls[1].target.expectedFullName).toMatch(/^Jane N/);
    const sentProspect = h.ctx.prospects.list({ limit: 100, offset: 0 }).items.find((p) => p.fullName === h.provider.sendCalls[1].target.expectedFullName)!;
    expect(sentProspect.conversationStage).toBe(1);
    // Each replenished prospect went through the settled reader (an empty thread is watched for the whole settle
    // window and must be positively verified - never two quick reads) and the same guarded send path.
    const classified = h.ctx.activity.list({ limit: 500, offset: 0, category: 'linkedin' }).items.filter((a) => a.action === 'CONVERSATION_CLASSIFIED' && /Jane N/.test(a.summary));
    expect(classified.length).toBeGreaterThan(0);
    expect(classified.every((a) => (a.metadata as { pollsUsed: number }).pollsUsed > 2)).toBe(true);
  });

  it('2. a PAUSED campaign never replenishes (and a resumed one continues from the persisted cursor)', async () => {
    const c = await runningCampaignWithEmptyQueue(janes(30, 'p'));
    h.ctx.campaigns.pause(c.id);
    pastPacing();
    await h.ctx.scheduler.runCycle();
    await h.ctx.scheduler.runCycle();
    expect(summary()).toBe('No running campaign.');
    expect(h.provider.connectionsCalls).toEqual([]);
    expect(h.provider.historyCalls).toEqual([]);
    expect(acts('scheduler')).not.toContain('REPLENISHMENT_STARTED');

    await h.ctx.campaigns.resume(c.id);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.connectionsCalls).toEqual([{ offset: 1, batchSize: REPLENISH_DISCOVERY_BATCH }]);
  });

  it('3. a queued send that is due (or due within the priority window) takes precedence over discovery; replenishment resumes afterwards', async () => {
    const c = await runningCampaignWithEmptyQueue(janes(20, 'q'));
    // Build a small queue: discover + classify + draft (below high-water so replenishment stays active).
    pastPacing();
    await h.ctx.scheduler.runCycle(); // discover
    await h.ctx.scheduler.runCycle(); // classify 5 -> ELIGIBLE
    await h.ctx.scheduler.runCycle(); // draft 2, send 1 (slot used by the send)
    expect(h.provider.sendCalls).toHaveLength(2);
    const callsAfterSend = h.provider.historyCalls.length;

    // Immediately after a send the pacing floor is far away (> 5 min): replenishment may use the slot.
    await h.ctx.scheduler.runCycle();
    expect(summary()).toMatch(/Pacing/);
    expect(h.provider.historyCalls.length).toBeGreaterThan(callsAfterSend);

    // Two minutes before the next send is due, a sendable draft exists -> replenishment yields to the send.
    const due = Date.parse(h.ctx.dailyCounter.getStatus(h.clock.now).nextEligibleSendAt!);
    h.clock.set(new Date(due - 2 * 60_000).toISOString());
    const before = h.provider.historyCalls.length + h.provider.connectionsCalls.length;
    await h.ctx.scheduler.runCycle();
    expect(summary()).toMatch(/sending keeps priority/);
    expect(h.provider.historyCalls.length + h.provider.connectionsCalls.length).toBe(before);

    // When due, the send happens and no background read shares that cycle.
    h.clock.set(new Date(due + 1_000).toISOString());
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(3);
    expect(h.provider.historyCalls.length + h.provider.connectionsCalls.length).toBe(before);
    expect(counts(c).WAITING_FOR_REPLY).toBeGreaterThanOrEqual(3);
  });

  it('4. the shared browser lock: replenishment yields while a send holds the browser (no failure counted), and a send is BROWSER_BUSY while a replenishment batch runs', async () => {
    const c = await runningCampaignWithEmptyQueue(janes(10, 'l'));
    pastPacing();
    // Hold the lock as a send would.
    const release = h.ctx.sendLock.tryAcquire('manual:FIRST_MESSAGE')!;
    await h.ctx.scheduler.runCycle();
    expect(summary()).toMatch(/A send is already in progress|busy/);
    expect(h.provider.connectionsCalls).toEqual([]);
    expect(h.ctx.scheduler.getStatus().replenishment?.consecutiveFailures).toBe(0);
    release();

    // Now let a replenishment history batch hold the lock and try to send meanwhile.
    await h.ctx.scheduler.runCycle(); // discover
    let releaseRead!: () => void;
    const original = h.provider.getConversationHistory.bind(h.provider);
    h.provider.getConversationHistory = async (target) => {
      await new Promise<void>((r) => (releaseRead = r));
      h.provider.getConversationHistory = original;
      return original(target);
    };
    const cycle = h.ctx.scheduler.runCycle(); // classify batch: acquires the lock and blocks on the first read
    await new Promise((r) => setTimeout(r, 10));
    expect(h.ctx.sendLock.isLocked).toBe(true);
    expect(h.ctx.sendLock.currentHolder).toBe('sync');
    const blocked = await h.ctx.sending.sendFirstMessage(1, 'manual');
    expect(blocked.outcome).toBe('BLOCKED');
    expect(blocked.code).toBe('BROWSER_BUSY');
    releaseRead();
    await cycle;
    expect(h.ctx.sendLock.isLocked).toBe(false);
    expect(counts(c).ELIGIBLE).toBe(REPLENISH_HISTORY_BATCH);
  });

  it('6+17. OUTBOUND_NO_REPLY connections become follow-up candidates through the existing follow-up rules (timing, max attempts), never Stage-0 targets', async () => {
    const contacted = janes(3, 'o');
    const histories = {
      [contacted[0].profileUrl.split('/in/')[1]]: [{ direction: 'outbound' as const, text: 'Hi Jane, earlier note', sentAt: hoursAgo(400) }],
      [contacted[1].profileUrl.split('/in/')[1]]: [{ direction: 'outbound' as const, text: 'Hi Jane, yesterday', sentAt: hoursAgo(10) }],
      [contacted[2].profileUrl.split('/in/')[1]]: [{ direction: 'outbound' as const, text: 'Hi Jane, long ago', sentAt: hoursAgo(900) }]
    };
    h.ctx.settings.update({ followUpMaximumAttempts: 0 }); // makes the third one hit the max-attempts guard (0 allowed)
    const c = await runningCampaignWithEmptyQueue(contacted, histories);
    pastPacing();
    await h.ctx.scheduler.runCycle(); // discover
    await h.ctx.scheduler.runCycle(); // classify
    const prospects = h.ctx.prospects.list({ limit: 100, offset: 0 }).items.filter((p) => /^Jane O/.test(p.fullName));
    expect(prospects).toHaveLength(3);
    for (const p of prospects) {
      expect(p.status).toBe('messaged');
      expect(p.conversationStage).toBe(1);
      expect(p.requiresReview).toBe(false);
    }
    const cands = h.ctx.followUps.list({ limit: 50, offset: 0 }).items.filter((x) => prospects.some((p) => p.id === x.prospectId));
    expect(cands.map((x) => x.status).sort()).toEqual(['SKIPPED', 'SKIPPED', 'SKIPPED']); // max attempts = 0: bounded, no chasing
    expect(cands.every((x) => /Maximum follow-up attempts/.test(x.statusReason ?? ''))).toBe(true);

    h.ctx.settings.update({ followUpMaximumAttempts: 2 });
    for (const x of cands) h.ctx.followUps.skip(x.id, 'test reset');
    for (const p of prospects) h.ctx.followUps.ensureCandidate(p, p.connectionId, 'test');
    const again = h.ctx.followUps.list({ limit: 50, offset: 0 }).items.filter((x) => prospects.some((p) => p.id === x.prospectId) && x.status !== 'SKIPPED');
    expect(again.map((x) => x.status).sort()).toEqual(['CANDIDATE', 'CANDIDATE', 'NOT_YET_ELIGIBLE']); // 400 h / 900 h ready, 10 h too soon

    // Never Stage-0: not in the draft list, campaign state WAITING_FOR_REPLY, and later cycles never send them a first message.
    expect(h.ctx.campaigns.listNeedingDraft(c.id, 50).map((p) => p.id)).not.toEqual(expect.arrayContaining(prospects.map((p) => p.id)));
    const k = counts(c);
    expect(k.WAITING_FOR_REPLY).toBeGreaterThanOrEqual(3);
    await h.ctx.scheduler.runCycle();
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls.map((s) => s.target.expectedFullName)).not.toEqual(expect.arrayContaining(prospects.map((p) => p.fullName)));
    // Approval semantics untouched: the scheduler never sends follow-ups.
    expect(h.provider.sendCalls.filter((s) => s.options && (s.options as { mode?: string }).mode === 'FOLLOW_UP')).toHaveLength(0);
  });

  it('7. INBOUND_REPLY / ACTIVE_CONVERSATION connections are routed to manual reply handling: no blind follow-up, no Stage-0 message', async () => {
    const replied = janes(2, 'r');
    const histories = {
      [replied[0].profileUrl.split('/in/')[1]]: [
        { direction: 'outbound' as const, text: 'Hi Jane', sentAt: hoursAgo(300) },
        { direction: 'inbound' as const, text: 'Sure, tell me more', sentAt: hoursAgo(200) }
      ],
      [replied[1].profileUrl.split('/in/')[1]]: [
        { direction: 'outbound' as const, text: 'Hi Jane', sentAt: hoursAgo(30) },
        { direction: 'inbound' as const, text: 'Yes please', sentAt: hoursAgo(5) }
      ]
    };
    const c = await runningCampaignWithEmptyQueue(replied, histories);
    pastPacing();
    await h.ctx.scheduler.runCycle();
    await h.ctx.scheduler.runCycle();
    const prospects = h.ctx.prospects.list({ limit: 100, offset: 0 }).items.filter((p) => /^Jane R/.test(p.fullName));
    expect(prospects.map((p) => p.status)).toEqual(['replied', 'replied']);
    expect(h.ctx.followUps.list({ limit: 50, offset: 0 }).items.filter((x) => prospects.some((p) => p.id === x.prospectId))).toHaveLength(0);
    const k = counts(c);
    expect(k.WAITING_FOR_APPROVAL).toBe(2);
    for (let i = 0; i < 3; i++) await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls.map((s) => s.target.expectedFullName)).not.toEqual(expect.arrayContaining(prospects.map((p) => p.fullName)));
  });

  it('8. manual operator reply after an inbound message: the read-only reconcile re-reads the thread and clears the stale WAITING_FOR_APPROVAL state (nothing approved, nothing sent)', async () => {
    const replied = janes(1, 'm');
    const slug = replied[0].profileUrl.split('/in/')[1];
    const c = await runningCampaignWithEmptyQueue(replied, { [slug]: [{ direction: 'outbound', text: 'Hi Jane', sentAt: hoursAgo(400) }, { direction: 'inbound', text: 'Interesting - what do you do?', sentAt: hoursAgo(300) }] });
    pastPacing();
    await h.ctx.scheduler.runCycle();
    await h.ctx.scheduler.runCycle();
    const prospect = h.ctx.prospects.list({ limit: 100, offset: 0 }).items.find((p) => /^Jane M/.test(p.fullName))!;
    expect(counts(c).WAITING_FOR_APPROVAL).toBe(1);
    expect(h.ctx.connectionRepo.stats(h.clock.now).replyReconcilePending).toBe(0); // just read: not yet due

    // The operator answers on LinkedIn by hand. 25 h later the conversation is due for a read-only re-check.
    h.provider.histories[slug].push({ direction: 'outbound', text: 'Thanks Jane - we help founders with X. Happy to share more.', sentAt: hoursAgo(-1) });
    h.clock.advance(25 * 3_600_000);
    expect(h.ctx.connectionRepo.stats(h.clock.now).replyReconcilePending).toBe(1);
    h.provider.historyCalls = [];
    await h.ctx.scheduler.runCycle(); // supply is exhausted (list complete, nothing pending) -> the slot goes to reconciliation
    expect(h.provider.historyCalls).toEqual([slug]);
    expect(acts('linkedin')).toContain('REPLY_RECONCILED');
    const conn = h.ctx.connectionRepo.getByUrl(replied[0].profileUrl)!;
    expect(conn.conversationState).toBe('OUTBOUND_NO_REPLY');
    const after = h.ctx.prospects.get(prospect.id);
    expect(after.conversationStage).toBe(2);
    expect(after.status).toBe('messaged');
    const k = counts(c);
    expect(k.WAITING_FOR_APPROVAL).toBe(0);
    expect(k.WAITING_FOR_REPLY).toBeGreaterThanOrEqual(1);
    // The contact replied once, so the operator's answer must NOT restart the no-reply follow-up sequence: no candidate row at all (PROSPECT_HAS_REPLIED).
    expect(h.ctx.followUps.list({ limit: 50, offset: 0 }).items.find((x) => x.prospectId === prospect.id)).toBeUndefined();
    expect(h.ctx.messageRepo.countInbound(prospect.id)).toBe(1);
    expect(h.provider.sendCalls.map((s) => s.target.expectedFullName)).not.toContain(prospect.fullName);
    expect(h.ctx.messageRepo.listHistory(prospect.id).filter((m) => m.direction === 'outbound')).toHaveLength(2); // both outbound rows are imported history, none created by the app
    expect(h.ctx.connectionRepo.stats(h.clock.now).replyReconcilePending).toBe(0);

    // An unanswered reply stays exactly where it was after a re-read: still the contact's turn.
    const other = janes(1, 'm2');
    h.provider.connectionsList.push(...other);
    h.provider.histories[other[0].profileUrl.split('/in/')[1]] = [{ direction: 'outbound', text: 'Hi Jane', sentAt: hoursAgo(500) }, { direction: 'inbound', text: 'Not now, maybe later', sentAt: hoursAgo(450) }];
    await h.ctx.connectionSync.runDiscoveryBatch(5);
    await h.ctx.connectionSync.runHistoryBatch(5);
    h.clock.advance(25 * 3_600_000);
    await h.ctx.connectionSync.runReconcileBatch(REPLY_RECONCILE_BATCH);
    expect(h.ctx.connectionRepo.getByUrl(other[0].profileUrl)!.conversationState).toBe('INBOUND_REPLY');
    h.ctx.campaigns.refreshAudience(c.id); // classified by an explicit operator batch, so fold it into the campaign by hand
    expect(counts(c).WAITING_FOR_APPROVAL).toBe(1);
  });

  it('9+10. opted-out connections are excluded from everything; recipient mismatch parks the prospect for review', async () => {
    const people = janes(2, 'x');
    const [opt, mismatch] = people.map((p) => p.profileUrl.split('/in/')[1]);
    h.provider.historyFailures = { [mismatch]: 'RECIPIENT_MISMATCH' };
    const c = await runningCampaignWithEmptyQueue(people, { [opt]: [{ direction: 'outbound', text: 'Hi Jane', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Not interested, please stop.', sentAt: hoursAgo(200) }] });
    pastPacing();
    await h.ctx.scheduler.runCycle();
    await h.ctx.scheduler.runCycle();
    const optP = h.ctx.prospectRepo.getByUrl(people[0].profileUrl)!;
    const misP = h.ctx.prospectRepo.getByUrl(people[1].profileUrl)!;
    expect(optP.doNotContact).toBe(true);
    expect(h.ctx.connectionRepo.getByUrl(people[0].profileUrl)!.conversationState).toBe('OPTED_OUT');
    expect(misP.requiresReview).toBe(true);
    expect(h.ctx.connectionRepo.getByUrl(people[1].profileUrl)!.conversationState).toBe('UNCLEAR');
    const k = counts(c);
    expect(k.OPTED_OUT).toBe(1);
    expect(k.NEEDS_REVIEW).toBe(1);
    for (let i = 0; i < 3; i++) await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls.map((s) => s.target.expectedFullName)).not.toEqual(expect.arrayContaining([optP.fullName, misP.fullName]));
    // Opted-out rows are never re-read by reconciliation either.
    h.clock.advance(48 * 3_600_000);
    expect(h.ctx.connectionRepo.stats(h.clock.now).replyReconcilePending).toBe(0);
  });

  it('11. LinkedIn UNKNOWN blocks the cycle safely: no reads, no sends, campaign stays RUNNING; a read that fails mid-batch backs replenishment off instead of looping', async () => {
    const c = await runningCampaignWithEmptyQueue(janes(12, 'u'));
    pastPacing();
    h.provider.state = 'UNKNOWN';
    await h.ctx.linkedinSession.checkConnection();
    await h.ctx.scheduler.runCycle();
    expect(summary()).toMatch(/not ready/);
    expect(h.provider.connectionsCalls).toEqual([]);
    expect(h.provider.historyCalls).toEqual([]);
    expect(h.ctx.campaigns.get(c.id).status).toBe('RUNNING');

    // Healthy again: a page is discovered; then the third thread of the classification batch cannot be read.
    h.provider.state = 'CONNECTED';
    await h.ctx.linkedinSession.checkConnection();
    await h.ctx.scheduler.runCycle();
    expect(h.provider.connectionsCalls).toHaveLength(1);
    h.provider.historyFailures = { 'u-2': 'COMPOSER_NOT_FOUND' };
    await h.ctx.scheduler.runCycle();
    expect(h.provider.historyCalls).toEqual(['u-0', 'u-1', 'u-2']); // stopped at the failure; u-3.. untouched
    const st = h.ctx.scheduler.getStatus().replenishment!;
    expect(st.consecutiveFailures).toBe(1);
    expect(st.backoffUntil).not.toBeNull();
    expect(summary()).toMatch(/batch stopped/);
    expect(h.ctx.campaigns.get(c.id).status).toBe('RUNNING');
    // Within the backoff nothing is read (the two classified prospects may be drafted and one sent - that is the normal flow);
    // after the backoff, classification resumes exactly where it stopped.
    h.provider.historyCalls = [];
    await h.ctx.scheduler.runCycle();
    expect(h.provider.historyCalls).toEqual([]);
    expect(summary()).toMatch(/backing off|Send #/);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.historyCalls).toEqual([]);
    expect(summary()).toMatch(/backing off/);
    h.provider.historyFailures = {};
    // After the backoff (and once any due send has had its cycle - sends keep priority), classification resumes at u-2.
    pastPacing();
    for (let i = 0; i < 3 && h.provider.historyCalls.length === 0; i++) await h.ctx.scheduler.runCycle();
    expect(h.provider.historyCalls[0]).toBe('u-2');
    expect(h.ctx.scheduler.getStatus().replenishment!.consecutiveFailures).toBe(0);
  });

  it('12. a challenge / restriction observed during replenishment safety-stops the campaign through the existing path', async () => {
    const c = await runningCampaignWithEmptyQueue(janes(6, 'c'));
    pastPacing();
    await h.ctx.scheduler.runCycle(); // discover
    h.provider.state = 'CHECKPOINT'; // LinkedIn flips before the classification batch
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.campaigns.get(c.id).status).toBe('SAFETY_STOPPED');
    expect(h.ctx.campaigns.get(c.id).safetyStopReason).toMatch(/CHECKPOINT|paused/);
    expect(acts('campaign')).toContain('CAMPAIGN_SAFETY_STOPPED');
    expect(h.provider.historyCalls).toEqual([]); // the live re-check refused the batch before any thread was opened
    expect(h.provider.sendCalls).toHaveLength(1);
    await h.ctx.scheduler.runCycle();
    expect(summary()).toBe('No running campaign.');
  });

  it('13. restart preserves the discovery cursor and replenishment state; the running campaign continues from where it was', async () => {
    const c = await runningCampaignWithEmptyQueue(janes(40, 'k'));
    pastPacing();
    await h.ctx.scheduler.runCycle(); // discover page 1 (offset 1 -> 26)
    expect(h.ctx.connectionSync.getStatus().cursor.offset).toBe(26);
    const ctx = h.restart();
    expect(ctx.connectionSync.getStatus().cursor.offset).toBe(26);
    expect(ctx.connectionSync.getStatus().conversationsPending).toBe(25);
    expect(ctx.campaigns.get(c.id).status).toBe('RUNNING');
    // Fresh fake after restart: it must be told the same list, then the next cycle classifies (no re-discovery from 0).
    h.provider.connectionsList = [...janes(1, 'seed'), ...janes(40, 'k')];
    h.provider.histories = withHistory(h.provider.connectionsList, []);
    await connect(h);
    await ctx.scheduler.runCycle();
    expect(h.provider.connectionsCalls).toEqual([]);
    expect(h.provider.historyCalls).toEqual(['k-0', 'k-1', 'k-2', 'k-3', 'k-4']);
    expect(ctx.connectionSync.getStatus().cursor.offset).toBe(26);
  });

  it('14+16. low-water / high-water hysteresis prevents bulk processing and there is never a catch-up burst', async () => {
    const c = await runningCampaignWithEmptyQueue(janes(60, 'w'));
    pastPacing();
    let cycles = 0;
    while (cycles < 12 && !acts('scheduler').includes('REPLENISHMENT_SATISFIED')) {
      const reads = h.provider.historyCalls.length;
      const pages = h.provider.connectionsCalls.length;
      const sends = h.provider.sendCalls.length;
      await h.ctx.scheduler.runCycle();
      cycles++;
      // One browser operation per cycle: at most one page OR at most REPLENISH_HISTORY_BATCH threads OR one send.
      const ops = [h.provider.historyCalls.length - reads > 0 ? 1 : 0, h.provider.connectionsCalls.length - pages, h.provider.sendCalls.length - sends].reduce((a, b) => a + b, 0);
      expect(ops).toBeLessThanOrEqual(1);
      expect(h.provider.historyCalls.length - reads).toBeLessThanOrEqual(REPLENISH_HISTORY_BATCH);
      expect(h.provider.sendCalls.length - sends).toBeLessThanOrEqual(1);
    }
    expect(acts('scheduler')).toContain('REPLENISHMENT_SATISFIED');
    expect(supply(c)).toBeGreaterThanOrEqual(REPLENISH_HIGH_WATER);
    expect(h.provider.historyCalls.length).toBeLessThanOrEqual(REPLENISH_HIGH_WATER + REPLENISH_HISTORY_BATCH); // stopped promptly at high-water
    expect(h.provider.historyCalls.length).toBeLessThan(60); // never "all at once"
    expect(h.ctx.scheduler.getStatus().replenishment!.active).toBe(false);
    // Above low-water, cycles do no background reads at all.
    const reads = h.provider.historyCalls.length;
    const pages = h.provider.connectionsCalls.length;
    await h.ctx.scheduler.runCycle();
    expect(h.provider.historyCalls.length).toBe(reads);
    expect(h.provider.connectionsCalls.length).toBe(pages);
    expect(summary()).toMatch(new RegExp(`>= low-water ${REPLENISH_LOW_WATER}`));
  });

  it('15. the daily ramp stays authoritative: replenished supply never lifts the day limit; reads may continue but sends stop', async () => {
    const seed = janes(1, 'seed');
    const more = janes(12, 'd');
    h.provider.connectionsList = [...seed, ...more];
    h.provider.histories = withHistory(h.provider.connectionsList, []);
    await h.ctx.connectionSync.runDiscoveryBatch(1);
    await h.ctx.connectionSync.runHistoryBatch(1);
    const created = h.ctx.campaigns.create({ name: 'Ramp 1', autoSendFirstMessage: true, rampStartLimit: 1, rampDailyIncrement: 1, rampMaximum: 5 });
    const started = await h.ctx.campaigns.start(created.id);
    expect(started.ok).toBe(true);
    await h.ctx.scheduler.runCycle(); // sends the single seed (day limit 1 reached)
    expect(h.provider.sendCalls).toHaveLength(1);
    pastPacing();
    for (let i = 0; i < 6; i++) await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(summary()).toMatch(/Daily limit reached \(1\/1\)/);
    expect(counts(started.campaign).ELIGIBLE + counts(started.campaign).QUEUED).toBeGreaterThan(0); // supply was replenished...
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).remainingMessagesToday).toBe(0); // ...but the allowance is unchanged
  });

  it('18. deterministic Stage-0 rejection of a replenished prospect still parks after 2 bounded attempts; the rest keep flowing', async () => {
    const c = await runningCampaignWithEmptyQueue(janes(3, 'g'));
    pastPacing();
    await h.ctx.scheduler.runCycle();
    await h.ctx.scheduler.runCycle();
    expect(counts(c).ELIGIBLE).toBe(3);
    const bad = FakeGroq.goodDraft({ message: 'Hi Jane, I help teams like yours accelerate growth. Open to connecting on that?' });
    h.groq.queue.push(bad, bad); // the first prospect's two attempts
    await h.ctx.scheduler.runCycle();
    expect(acts('linkedin')).toContain('PROSPECT_FLAGGED_FOR_REVIEW');
    const parked = h.ctx.prospects.list({ limit: 100, offset: 0 }).items.find((p) => p.requiresReview && /^Jane G/.test(p.fullName))!;
    expect(parked.reviewReason).toMatch(/rejected after 2 attempt/);
    const groqCallsAfterPark = h.groq.calls.length;
    await h.ctx.scheduler.runCycle();
    await h.ctx.scheduler.runCycle();
    expect(h.groq.calls.filter((x) => JSON.stringify(x.body).includes(parked.fullName)).length).toBeLessThanOrEqual(2);
    expect(h.groq.calls.length).toBeGreaterThanOrEqual(groqCallsAfterPark); // others still drafted
    expect(counts(c).NEEDS_REVIEW).toBe(1);
    expect(h.provider.sendCalls.map((s) => s.target.expectedFullName)).not.toContain(parked.fullName);
  });

  it('19+20. an UNCERTAIN send halts auto-sending AND replenishment until cleared; nothing is ever sent twice to the same prospect', async () => {
    const c = await runningCampaignWithEmptyQueue(janes(8, 'z'));
    pastPacing();
    await h.ctx.scheduler.runCycle(); // discover
    await h.ctx.scheduler.runCycle(); // classify 5
    h.provider.sendScript = () => h.provider.uncertain();
    await h.ctx.scheduler.runCycle(); // draft 2, send 1 -> UNCERTAIN -> halt
    expect(h.provider.sendCalls).toHaveLength(2);
    expect(h.ctx.scheduler.isHalted()).toBe(true);
    const uncertainTarget = h.provider.sendCalls[1].target.expectedFullName;
    h.provider.sendScript = () => h.provider.confirmed();
    pastPacing();
    const reads = h.provider.historyCalls.length;
    for (let i = 0; i < 3; i++) await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2); // never retried automatically
    expect(h.provider.historyCalls.length).toBe(reads); // replenishment does not run while halted
    expect(summary()).toMatch(/halted/);

    h.ctx.scheduler.clearHalt();
    expect(h.ctx.scheduler.getStatus().replenishment!.haltedReason).toBeNull();
    for (let i = 0; i < 6; i++) {
      pastPacing();
      await h.ctx.scheduler.runCycle();
    }
    const targets = h.provider.sendCalls.map((s) => s.target.expectedFullName);
    expect(new Set(targets).size).toBe(targets.length); // no duplicate sends
    expect(targets.filter((t) => t === uncertainTarget)).toHaveLength(1); // the UNCERTAIN one stays for manual resolution
    expect(counts(c).NEEDS_REVIEW).toBeGreaterThanOrEqual(1);
  });

  it('status surfaces the replenishment state for the running campaign only', async () => {
    expect(h.ctx.scheduler.getStatus().replenishment).toBeNull();
    const c = await runningCampaignWithEmptyQueue(janes(3, 's'));
    const st = h.ctx.scheduler.getStatus().replenishment!;
    expect(st).toMatchObject({ supply: 0, lowWater: REPLENISH_LOW_WATER, highWater: REPLENISH_HIGH_WATER, pendingHistory: 0, discoveryComplete: false, exhausted: false, haltedReason: null });
    pastPacing();
    await h.ctx.scheduler.runCycle();
    await h.ctx.scheduler.runCycle();
    const after = h.ctx.scheduler.getStatus().replenishment!;
    expect(after.active).toBe(true);
    expect(after.lastAction).toMatch(/classified up to 3/);
    expect(after.discoveryComplete).toBe(true);
    h.ctx.campaigns.pause(c.id);
    expect(h.ctx.scheduler.getStatus().replenishment).toBeNull();
  });
});

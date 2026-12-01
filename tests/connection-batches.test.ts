import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';
import { MAX_DISCOVERY_BATCH, MAX_HISTORY_BATCH } from '../src/core/connections/connection-sync.service';
import { ValidationError } from '../src/core/errors';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
const people = (n: number, prefix = 'c') => Array.from({ length: n }, (_, i) => ({ profileUrl: `https://www.linkedin.com/in/${prefix}-${i}`, fullName: `Person ${prefix.toUpperCase()}${i}`, headline: 'Founder at Sample Co' }));

describe('explicit read-only batches (operator-controlled, independent of the automatic loop)', () => {
  it('Sync next batch reads one page from the saved cursor, persists the cursor, dedupes, and never touches the phase or sends', async () => {
    h.provider.connectionsList = people(60);
    let st = await h.ctx.connectionSync.runDiscoveryBatch(25);
    expect(st.cursor.offset).toBe(25);
    expect(st.connectionsDiscovered).toBe(25);
    expect(st.status).toBe('idle'); // the automatic loop was never started
    expect(h.provider.connectionsCalls).toEqual([{ offset: 0, batchSize: 25 }]);
    st = await h.ctx.connectionSync.runDiscoveryBatch(25);
    expect(st.cursor.offset).toBe(50);
    expect(h.ctx.connectionRepo.count()).toBe(50);
    // Re-reading an overlapping page (same URLs) creates nothing new.
    h.ctx.syncStateRepo.update({ cursor_offset: 40 });
    st = await h.ctx.connectionSync.runDiscoveryBatch(25);
    expect(h.ctx.connectionRepo.count()).toBe(60);
    expect(st.listComplete).toBe(true); // end of the list was reached
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.groq.calls).toHaveLength(0);
    expect(st.historyChecked).toBe(0);
    expect(st.conversationsPending).toBe(60);
  });

  it('batch sizes are capped: no unlimited / all-at-once mode', async () => {
    h.provider.connectionsList = people(10);
    for (const bad of [0, -1, MAX_DISCOVERY_BATCH + 1, 4000, 2.5]) await expect(h.ctx.connectionSync.runDiscoveryBatch(bad)).rejects.toBeInstanceOf(ValidationError);
    for (const bad of [0, MAX_HISTORY_BATCH + 1, 100]) await expect(h.ctx.connectionSync.runHistoryBatch(bad)).rejects.toBeInstanceOf(ValidationError);
    expect(MAX_DISCOVERY_BATCH).toBe(50);
    expect(MAX_HISTORY_BATCH).toBe(25);
    expect(h.provider.connectionsCalls).toHaveLength(0);
    // Default = the configured batch size.
    h.ctx.settings.update({ connectionSyncBatchSize: 10 });
    await h.ctx.connectionSync.runDiscoveryBatch();
    expect(h.provider.connectionsCalls).toEqual([{ offset: 0, batchSize: 10 }]);
  });

  it('Check next batch classifies the next N unchecked connections, persisting each one before the next thread is opened; the rest wait', async () => {
    h.provider.connectionsList = [
      { profileUrl: 'https://www.linkedin.com/in/never-n', fullName: 'Nora N', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/reply-r', fullName: 'Rita R', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/opt-o', fullName: 'Otto O', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/later-l', fullName: 'Lena L', headline: null }
    ];
    h.provider.histories = {
      'never-n': [],
      'reply-r': [{ direction: 'outbound', text: 'Hi Rita', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Sure', sentAt: hoursAgo(100) }],
      'opt-o': [{ direction: 'outbound', text: 'Hi Otto', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Not interested, please stop.', sentAt: hoursAgo(200) }],
      'later-l': []
    };
    await h.ctx.connectionSync.runDiscoveryBatch(10);
    // Fail on the third thread: the first two must already be persisted, the batch stops with a visible reason.
    h.provider.historyFailures = { 'opt-o': 'COMPOSER_NOT_FOUND' };
    let st = await h.ctx.connectionSync.runHistoryBatch(3);
    expect(st.historyChecked).toBe(2);
    expect(st.conversationsPending).toBe(2);
    expect(st.status).toBe('paused');
    expect(st.pausedReason).toMatch(/Could not read the conversation with Otto O/);
    expect(h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/never-n')?.conversationState).toBe('NEVER_CONTACTED');
    expect(h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/reply-r')?.conversationState).toBe('INBOUND_REPLY');
    expect(h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/opt-o')?.conversationDiscovered).toBe(false);
    // After the operator fixes the cause, the next explicit batch continues with the unchecked ones only.
    h.provider.historyFailures = {};
    st = await h.ctx.connectionSync.runHistoryBatch(10);
    expect(st.historyChecked).toBe(4);
    expect(st.conversationsPending).toBe(0);
    expect(h.provider.historyCalls).toEqual(['never-n', 'reply-r', 'opt-o', 'opt-o', 'later-l']);
    expect(h.ctx.connectionRepo.stats()).toMatchObject({ neverContacted: 2, inboundReply: 1, optedOut: 1, unclear: 0 });
    // Nothing pending: an explicit batch is a no-op that does not flip the loop to "completed".
    st = await h.ctx.connectionSync.runHistoryBatch(10);
    expect(st.status).toBe('paused');
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.groq.calls).toHaveLength(0); // classification never drafts
    expect(h.ctx.messageRepo.currentFirstMessage(h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/never-n')!.prospectId!)).toBeNull();
  });

  it('cursor and checked state survive a restart; the next batches continue where they stopped', async () => {
    h.provider.connectionsList = people(30);
    h.provider.histories = Object.fromEntries(people(30).map((p) => [p.profileUrl.split('/in/')[1], []]));
    await h.ctx.connectionSync.runDiscoveryBatch(10);
    await h.ctx.connectionSync.runHistoryBatch(4);
    const ctx = h.restart();
    await connect(h);
    h.provider.connectionsList = people(30); // the fake LinkedIn is recreated with the context; the DB is not
    h.provider.histories = Object.fromEntries(people(30).map((p) => [p.profileUrl.split('/in/')[1], []]));
    const st = ctx.connectionSync.getStatus();
    expect(st.cursor.offset).toBe(10);
    expect(st.historyChecked).toBe(4);
    await ctx.connectionSync.runDiscoveryBatch(10);
    expect(ctx.connectionSync.getStatus().cursor.offset).toBe(20);
    expect(h.provider.connectionsCalls).toEqual([{ offset: 10, batchSize: 10 }]); // fresh fake after restart: only the new call
    await ctx.connectionSync.runHistoryBatch(4);
    expect(h.provider.historyCalls).toEqual(['c-4', 'c-5', 'c-6', 'c-7']);
    expect(ctx.connectionRepo.count()).toBe(20);
  });

  it('a challenge / closed browser / pauseAutomation stops an explicit batch immediately with a visible reason; healthy again -> works', async () => {
    h.provider.connectionsList = people(5);
    h.provider.state = 'CAPTCHA';
    let st = await h.ctx.connectionSync.runDiscoveryBatch(5);
    expect(st.status).toBe('paused');
    expect(st.pausedReason).toMatch(/CAPTCHA/);
    expect(h.provider.connectionsCalls).toHaveLength(0);
    h.provider.state = 'CONNECTED';
    await h.ctx.linkedinSession.checkConnection();
    h.ctx.settings.update({ pauseAutomation: true });
    st = await h.ctx.connectionSync.runDiscoveryBatch(5);
    expect(st.pausedReason).toMatch(/pauseAutomation/);
    h.ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');
    st = await h.ctx.connectionSync.runDiscoveryBatch(5);
    expect(st.cursor.offset).toBe(5);
    // A challenge reported mid-batch by the provider pauses too.
    h.provider.histories = Object.fromEntries(people(5).map((p) => [p.profileUrl.split('/in/')[1], []]));
    h.provider.state = 'CHECKPOINT';
    st = await h.ctx.connectionSync.runHistoryBatch(5);
    expect(st.status).toBe('paused');
    expect(st.pausedReason).toMatch(/not ready|CHECKPOINT/);
    expect(h.ctx.linkedinSession.getStatus().sessionPaused || h.ctx.linkedinSession.getStatus().state !== 'CONNECTED').toBe(true);
  });

  it('the shared browser lock serialises LinkedIn work: an explicit batch refuses while a send is in the browser, and a send is BROWSER_BUSY during a batch', async () => {
    h.provider.connectionsList = people(3);
    const id = await prospectWithDraft(h);
    let releaseSend!: () => void;
    h.provider.gate = new Promise<void>((r) => (releaseSend = r));
    const sendPromise = h.ctx.sending.sendFirstMessage(id, 'manual');
    await new Promise((r) => setTimeout(r, 10));
    await expect(h.ctx.connectionSync.runDiscoveryBatch(3)).rejects.toThrow(/browser is busy/);
    releaseSend();
    await sendPromise;
    // Now hold the lock with a batch and try to send.
    let releaseBatch!: () => void;
    const original = h.provider.getExistingConnections.bind(h.provider);
    h.provider.getExistingConnections = async (cursor, size) => {
      await new Promise<void>((r) => (releaseBatch = r));
      return original(cursor, size);
    };
    const batchPromise = h.ctx.connectionSync.runDiscoveryBatch(3);
    await new Promise((r) => setTimeout(r, 10));
    const bob = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    const blocked = await h.ctx.sending.sendFirstMessage(bob, 'manual');
    expect(blocked.outcome).toBe('BLOCKED');
    expect(blocked.code).toBe('BROWSER_BUSY');
    releaseBatch();
    await batchPromise;
  });
});

describe('classification -> campaign routing (Refresh Audience never sends)', () => {
  it('routes every state; the confirmed Stage-1 prospect stays WAITING_FOR_REPLY and rejected drafts stay NEEDS_REVIEW; PAUSED campaign neither drafts nor sends', async () => {
    // A campaign with one prospect already sent (stage 1) and one rejected draft, then paused.
    const sent = await prospectWithDraft(h);
    const rejected = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/rej-r', firstName: 'Rae', lastName: 'R', fullName: 'Rae R' });
    const c = await startCampaign(h, { autoSend: false, prospectIds: [sent, rejected] });
    expect((await h.ctx.sending.sendFirstMessage(sent, 'manual')).outcome).toBe('CONFIRMED');
    h.ctx.firstMessages.rejectCurrentDraft(rejected, 'OUTREACH_STRATEGY_CHANGED', 'Withdrawn.');
    h.ctx.campaigns.pause(c.id);

    // Discover + classify a small batch of existing connections (read-only).
    h.provider.connectionsList = [
      { profileUrl: 'https://www.linkedin.com/in/never-n', fullName: 'Nora N', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/noreply-x', fullName: 'Xan X', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/reply-r', fullName: 'Rita R', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/active-a', fullName: 'Ada A', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/opt-o', fullName: 'Otto O', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/unclear-u', fullName: 'Uma U', headline: null }
    ];
    h.provider.histories = {
      'never-n': [],
      'noreply-x': [{ direction: 'outbound', text: 'Hi Xan, earlier note', sentAt: hoursAgo(200) }],
      'reply-r': [{ direction: 'outbound', text: 'Hi Rita', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Sure, send details', sentAt: hoursAgo(120) }],
      'active-a': [{ direction: 'outbound', text: 'Hi Ada', sentAt: hoursAgo(30) }, { direction: 'inbound', text: 'Yes, tell me more', sentAt: hoursAgo(5) }],
      'opt-o': [{ direction: 'outbound', text: 'Hi Otto', sentAt: hoursAgo(300) }, { direction: 'inbound', text: 'Not interested, please stop.', sentAt: hoursAgo(200) }],
      'unclear-u': [{ direction: 'outbound', text: 'Hi Uma', sentAt: hoursAgo(100) }, { direction: null as unknown as 'inbound', text: '???', sentAt: hoursAgo(50) }]
    };
    await h.ctx.connectionSync.runDiscoveryBatch(10);
    await h.ctx.connectionSync.runHistoryBatch(10);
    expect(h.provider.sendCalls).toHaveLength(1); // only the deliberate send above
    expect(h.groq.calls).toHaveLength(2); // only the two deliberate drafts above

    const r = h.ctx.campaigns.refreshAudience(c.id);
    expect(r).toEqual({ added: 6, audienceCount: 8 });
    expect(h.provider.sendCalls).toHaveLength(1);
    const byName = Object.fromEntries(h.ctx.campaigns.members(c.id).map((m) => [m.prospect!.fullName, m.state]));
    expect(byName).toEqual({
      'Jane Doe': 'WAITING_FOR_REPLY',
      'Rae R': 'NEEDS_REVIEW',
      'Nora N': 'ELIGIBLE',
      'Xan X': 'WAITING_FOR_REPLY',
      'Rita R': 'WAITING_FOR_APPROVAL',
      'Ada A': 'WAITING_FOR_APPROVAL',
      'Otto O': 'OPTED_OUT',
      'Uma U': 'NEEDS_REVIEW'
    });
    // Stage-0 candidates are exactly the never-contacted ones; the confirmed prospect can never be a candidate again.
    expect(h.ctx.campaigns.listNeedingDraft(c.id, 10).map((p) => p.fullName)).toEqual(['Nora N']);
    expect(h.ctx.campaigns.listSendable(c.id, 10)).toHaveLength(0);
    expect(h.ctx.firstMessages.canDraft(sent).ok).toBe(false);
    expect(h.ctx.followUpRepo.liveForProspect(h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/noreply-x')!.prospectId!)).not.toBeNull(); // follow-up candidate, approval-gated

    // PAUSED campaign: scheduler cycles draft nothing and send nothing.
    await h.ctx.scheduler.runCycle();
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.groq.calls).toHaveLength(2);
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toBe('No running campaign.');

    // Resumed with auto-send: exactly Nora gets a conversation-first draft and (paced) send; nobody else.
    h.ctx.campaigns.updateSchedule(c.id, { autoSendFirstMessage: true });
    expect((await h.ctx.campaigns.resume(c.id)).ok).toBe(true);
    h.groq.queue.push(FakeGroq.goodDraft({ message: FakeGroq.goodDraft().message.replace('Hi Jane', 'Hi Nora') }));
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls.map((s) => s.target.expectedFirstName)).toEqual(['Jane', 'Nora']);
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2); // nothing else is eligible; rejected/replied/opted-out/unclear untouched
    expect(h.ctx.campaigns.get(c.id).requireApprovalAfterFirstMessage).toBe(true);
  });
});

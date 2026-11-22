import { afterEach, describe, expect, it } from 'vitest';
import { connect, createHarness, JANE, NOON_DUBAI, type Harness } from './helpers/outreach-harness';
import type { LinkedInConnectionsPage, LinkedInConversationHistory, LinkedInThreadMessage } from '../src/core/providers';
import { priorFollowUpCount } from '../src/core/followups/followup-policy';
import { withReadDeadline } from '../src/core/linkedin/read-deadline';

/**
 * Regression tests for the four issues inherited from RC4 (found while
 * diagnosing the RC3 sync stall and the replenishment stop):
 *  1. PROFILE_NOT_FOUND follow-up retried in a loop (draft -> send -> fail -> halt, 17 times).
 *  2. "Sync next batch" moved the sync from the conversations phase back to the connections phase.
 *  3. A LinkedIn history / connections read had no upper time bound; a hung read blocked every sync button.
 *  4. The follow-up cap counted only app-sent follow-ups, ignoring imported outbound history.
 */

let h: Harness;
afterEach(async () => {
  await h.cleanup();
});

const NOW = new Date(NOON_DUBAI);
const ago = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: ago(hours) });
const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const PRIOR = 'Hi Jane, I help fintech growth teams in Dubai with outbound. Would you be open to comparing notes?';
const GOOD_FOLLOWUP = { message: 'Hi Jane, one quick thought: most fintech growth teams I speak with in Dubai lose time on manual lead qualification. Would a short comparison of what has worked be useful, or should I leave it here?', followupStyle: 'value-add', reasoningSummary: 'Adds a specific observation and makes it easy to decline.' };

async function harness(extra: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  h = createHarness(extra);
  await connect(h);
  h.provider.enforceThreadRules = true;
  return h;
}

async function syncJane(messages: LinkedInThreadMessage[]): Promise<{ prospectId: number; candidateId: number | null }> {
  h.provider.connectionsList = [{ profileUrl: JANE.linkedinProfileUrl, fullName: 'Jane Doe', headline: 'Head of Growth at Acme Fintech' }];
  h.provider.histories = { 'jane-doe-123': messages };
  h.ctx.connectionSync.start();
  await h.ctx.connectionSync.runBatch();
  await h.ctx.connectionSync.runBatch();
  const conn = h.ctx.connectionRepo.getByUrl(JANE.linkedinProfileUrl)!;
  return { prospectId: conn.prospectId!, candidateId: h.ctx.followUpRepo.liveForProspect(conn.prospectId!)?.id ?? null };
}

/** A promise the test resolves by hand: models a browser read that never comes back by itself. */
function hung<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const flush = () => new Promise((r) => setTimeout(r, 20));

describe('1. PROFILE_NOT_FOUND is permanent: parked for review, never re-drafted or re-sent', () => {
  it('a follow-up whose profile no longer exists parks the candidate and prospect; no new candidate, no new draft, no second send', async () => {
    await harness();
    const { prospectId, candidateId } = await syncJane([out(PRIOR, 100)]);
    h.groq.queue.push(GOOD_FOLLOWUP);
    await h.ctx.followUps.draft(candidateId!);
    h.provider.sendScript = () => ({ outcome: 'FAILED', code: 'PROFILE_NOT_FOUND', accountState: 'CONNECTED', message: 'LinkedIn reports this profile does not exist or is unavailable.' });

    const r = await h.ctx.sending.sendFollowUp(candidateId!, 'manual');
    expect(r.outcome).toBe('FAILED'); // still a failed send (counts toward the existing two-failure halt)
    expect(r.code).toBe('PROFILE_NOT_FOUND');
    expect(h.ctx.followUpRepo.get(candidateId!)!.status).toBe('REQUIRES_REVIEW');
    expect(h.ctx.prospects.get(prospectId).requiresReview).toBe(true);

    // The loop: before the fix the FAILED row was not "live", so a new candidate was created and drafted every cycle.
    const groqCalls = h.groq.calls.length;
    h.clock.advance(7 * 24 * 3_600_000);
    expect(h.ctx.followUps.ensureDueCandidates([h.ctx.prospects.get(prospectId)])).toBe(0);
    expect(h.ctx.followUpRepo.liveForProspect(prospectId)!.id).toBe(candidateId);
    expect(h.ctx.followUpRepo.listForProspect(prospectId)).toHaveLength(1);
    await expect(h.ctx.followUps.draft(candidateId!)).rejects.toThrow();
    await h.ctx.scheduler.runCycle();
    expect(h.groq.calls.length).toBe(groqCalls);
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.activity.forEntity('prospect', prospectId).map((a) => a.action)).toContain('PROSPECT_FLAGGED_FOR_REVIEW');
  });

  it('an ordinary transient failure is unchanged: candidate FAILED, prospect not flagged', async () => {
    await harness();
    const { prospectId, candidateId } = await syncJane([out(PRIOR, 100)]);
    h.groq.queue.push(GOOD_FOLLOWUP);
    await h.ctx.followUps.draft(candidateId!);
    h.provider.sendScript = () => h.provider.failed('COMPOSER_NOT_FOUND');
    expect((await h.ctx.sending.sendFollowUp(candidateId!, 'manual')).outcome).toBe('FAILED');
    expect(h.ctx.followUpRepo.get(candidateId!)!.status).toBe('FAILED');
    expect(h.ctx.prospects.get(prospectId).requiresReview).toBe(false);
  });
});

describe('2. "Sync next batch" never moves the sync phase backwards', () => {
  it('after the list is complete (phase conversations), a discovery batch that finds more connections keeps the conversations phase', async () => {
    await harness();
    h.provider.connectionsList = ['a', 'b'].map((s) => ({ profileUrl: url(`p-${s}`), fullName: `P ${s}`, headline: null }));
    h.provider.histories = { 'p-a': [], 'p-b': [] };
    h.ctx.settings.update({ connectionSyncBatchSize: 5 });
    await h.ctx.connectionSync.runDiscoveryBatch(5);
    expect(h.ctx.connectionSync.getStatus().phase).toBe('conversations');
    await h.ctx.connectionSync.runHistoryBatch(2);
    const checkedBefore = h.ctx.connectionSync.getStatus().conversationsInspected;

    // The list grew on LinkedIn: more than one page of new connections.
    for (const s of ['c', 'd', 'e', 'f', 'g', 'h', 'i']) {
      h.provider.connectionsList.push({ profileUrl: url(`p-${s}`), fullName: `P ${s}`, headline: null });
      h.provider.histories[`p-${s}`] = [];
    }
    await h.ctx.connectionSync.runDiscoveryBatch(5); // a page with a next cursor
    const st = h.ctx.connectionSync.getStatus();
    expect(st.phase).toBe('conversations'); // RC4: 'connections'
    expect(h.ctx.connectionRepo.count()).toBe(7);
    expect(h.ctx.connectionRepo.countPendingHistory()).toBe(5);
    expect(st.conversationsInspected).toBe(checkedBefore); // checked history is never reset

    // The next discovery batch continues from the advanced cursor (no re-read of the list from the top).
    await h.ctx.connectionSync.runDiscoveryBatch(5);
    expect(h.provider.connectionsCalls.map((c) => c.offset)).toEqual([0, 2, 7]);
    expect(h.ctx.connectionRepo.count()).toBe(9);
    expect(h.ctx.connectionSync.getStatus().phase).toBe('conversations');
  });

  it('during the connections phase the behaviour is unchanged: it stays in connections until the list is complete', async () => {
    await harness();
    h.provider.connectionsList = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((s) => ({ profileUrl: url(`q-${s}`), fullName: `Q ${s}`, headline: null }));
    await h.ctx.connectionSync.runDiscoveryBatch(5);
    expect(h.ctx.connectionSync.getStatus().phase).toBe('connections');
    await h.ctx.connectionSync.runDiscoveryBatch(5);
    expect(h.ctx.connectionSync.getStatus().phase).toBe('conversations');
  });
});

describe('3. LinkedIn reads have an upper time bound', () => {
  it('withReadDeadline: a slow operation times out and hands back the pending operation; a fast one returns its value', async () => {
    const slow = hung<number>();
    const r = await withReadDeadline(slow.promise, 20);
    expect(r.timedOut).toBe(true);
    let settled = false;
    if (r.timedOut) void r.pending.then(() => (settled = true));
    slow.resolve(1);
    await flush();
    expect(settled).toBe(true);
    expect(await withReadDeadline(Promise.resolve(7), 1000)).toEqual({ timedOut: false, value: 7 });
  });

  it('a hung history read ends the batch (buttons usable again), writes nothing, keeps the browser lock until the read ends, and the connection stays unchecked', async () => {
    await harness({ extra: { linkedinReadTimeouts: { historyMs: 40, connectionsPageMs: 40 } } });
    h.provider.connectionsList = [{ profileUrl: url('slow-1'), fullName: 'Slow One', headline: null }];
    h.provider.histories = { 'slow-1': [out(PRIOR, 100)] };
    await h.ctx.connectionSync.runDiscoveryBatch(5);
    const read = hung<LinkedInConversationHistory>();
    const original = h.provider.getConversationHistory.bind(h.provider);
    h.provider.getConversationHistory = () => read.promise;

    const status = await h.ctx.connectionSync.runHistoryBatch(1); // returns instead of hanging forever
    expect(status.batchInProgress).toBe(false);
    expect(status.status).toBe('paused');
    expect(status.pausedReason).toMatch(/did not finish within/);
    expect(h.ctx.connectionRepo.countPendingHistory()).toBe(1);
    expect(h.ctx.messageRepo.listHistory(h.ctx.prospectRepo.getByUrl(url('slow-1'))?.id ?? -1)).toHaveLength(0);
    // The read is still using the browser: no send may start, and another batch explains why.
    expect(h.ctx.sendLock.isLocked).toBe(true);
    await expect(h.ctx.connectionSync.runHistoryBatch(1)).rejects.toThrow(/timed out and is still running/);

    // The late answer is discarded; once it ends, the lock is released and a new batch works normally.
    read.resolve(await original({ profileUrl: url('slow-1'), expectedFullName: 'Slow One', expectedFirstName: 'Slow' }));
    await flush();
    expect(h.ctx.sendLock.isLocked).toBe(false);
    expect(h.ctx.connectionRepo.countPendingHistory()).toBe(1);
    h.provider.getConversationHistory = original;
    await h.ctx.connectionSync.runHistoryBatch(1);
    expect(h.ctx.connectionRepo.countPendingHistory()).toBe(0);
    expect(h.ctx.connectionRepo.getByUrl(url('slow-1'))!.conversationState).toBe('OUTBOUND_NO_REPLY');
  });

  it('a hung connections-list read ends the batch without moving the cursor', async () => {
    await harness({ extra: { linkedinReadTimeouts: { historyMs: 40, connectionsPageMs: 40 } } });
    h.provider.connectionsList = [{ profileUrl: url('l-1'), fullName: 'L One', headline: null }];
    const page = hung<LinkedInConnectionsPage>();
    h.provider.getExistingConnections = () => page.promise;
    const status = await h.ctx.connectionSync.runDiscoveryBatch(5);
    expect(status.batchInProgress).toBe(false);
    expect(status.pausedReason).toMatch(/connections list did not finish/);
    expect(status.cursor.offset).toBe(0);
    expect(h.ctx.connectionRepo.count()).toBe(0);
    page.resolve({ ok: true, items: [{ profileUrl: url('l-1'), fullName: 'L One', headline: null }], nextCursor: null, accountState: 'CONNECTED' });
    await flush();
    expect(h.ctx.connectionRepo.count()).toBe(0); // late result discarded
    expect(h.ctx.sendLock.isLocked).toBe(false);
  });

  it('the stale-outbound refresh stops on a hung read, writes nothing and holds the lock until the read ends', async () => {
    await harness({ extra: { linkedinReadTimeouts: { historyMs: 40 } } });
    h.provider.connectionsList = [{ profileUrl: url('st-1'), fullName: 'St One', headline: null }, { profileUrl: url('st-2'), fullName: 'St Two', headline: null }];
    h.provider.histories = { 'st-1': [out(PRIOR, 300)], 'st-2': [out(PRIOR, 300)] };
    await h.ctx.connectionSync.runDiscoveryBatch(5);
    await h.ctx.connectionSync.runHistoryBatch(5);
    h.clock.advance(30 * 3_600_000);
    const read = hung<LinkedInConversationHistory>();
    const original = h.provider.getConversationHistory.bind(h.provider);
    h.provider.getConversationHistory = () => read.promise;
    const report = await h.ctx.staleOutboundRefresh.run();
    expect(report.results.map((r) => r.reason)).toEqual(['READ_TIMEOUT', 'BATCH_STOPPED']);
    expect(h.ctx.sendLock.isLocked).toBe(true);
    read.resolve(await original({ profileUrl: url('st-1'), expectedFullName: 'St One', expectedFirstName: 'St' }));
    await flush();
    expect(h.ctx.sendLock.isLocked).toBe(false);
    expect(h.provider.sendCalls).toHaveLength(0);
  });
});

describe('4. the follow-up cap counts imported outbound history', () => {
  it('priorFollowUpCount: the largest of app-sent, outbound-1 and stage-1', () => {
    expect(priorFollowUpCount({ appSentFollowUps: 0, confirmedOutboundMessages: 1, conversationStage: 1 })).toBe(0);
    expect(priorFollowUpCount({ appSentFollowUps: 0, confirmedOutboundMessages: 8, conversationStage: 8 })).toBe(7);
    expect(priorFollowUpCount({ appSentFollowUps: 2, confirmedOutboundMessages: 1, conversationStage: 1 })).toBe(2);
    expect(priorFollowUpCount({ appSentFollowUps: 0, confirmedOutboundMessages: 0, conversationStage: 0 })).toBe(0);
  });

  it('a contact already followed up by hand (imported: 1 first message + 2 follow-ups) gets no automatic follow-up with the default cap of 2', async () => {
    await harness();
    const { prospectId, candidateId } = await syncJane([out(PRIOR, 500), out('Hi Jane, following on from my note.', 300), out('Hi Jane, last note from me.', 200)]);
    expect(h.ctx.settings.get('followUpMaximumAttempts')).toBe(2);
    const live = candidateId ? h.ctx.followUpRepo.get(candidateId) : null;
    expect(live?.status ?? 'none').not.toBe('CANDIDATE');
    const rows = h.ctx.followUpRepo.listForProspect(prospectId);
    expect(rows.every((r) => r.status === 'SKIPPED')).toBe(true);
    expect(h.ctx.followUps.ensureDueCandidates([h.ctx.prospects.get(prospectId)])).toBe(0);
  });

  it('a contact with 1 imported follow-up still gets exactly one more (cap 2), and the send-time check enforces the cap too', async () => {
    await harness();
    const { prospectId, candidateId } = await syncJane([out(PRIOR, 500), out('Hi Jane, following on from my note.', 300)]);
    expect(h.ctx.followUpRepo.get(candidateId!)!.status).toBe('CANDIDATE');
    h.groq.queue.push(GOOD_FOLLOWUP);
    await h.ctx.followUps.draft(candidateId!);
    expect((await h.ctx.sending.sendFollowUp(candidateId!, 'manual')).outcome).toBe('CONFIRMED');
    // Now 3 outbound: cap reached. Lowering the cap below what was already sent never enables more either.
    h.clock.advance(10 * 24 * 3_600_000);
    expect(h.ctx.followUps.ensureDueCandidates([h.ctx.prospects.get(prospectId)])).toBe(0);
    expect(h.ctx.followUps.priorFollowUps(h.ctx.prospects.get(prospectId))).toBe(2);
  });

  it('a send of a candidate drafted before the fix is blocked at send time once imported history reaches the cap', async () => {
    await harness();
    const { prospectId, candidateId } = await syncJane([out(PRIOR, 500)]);
    h.groq.queue.push(GOOD_FOLLOWUP);
    await h.ctx.followUps.draft(candidateId!);
    // Imported history now shows 2 earlier follow-ups (e.g. sent by hand on LinkedIn), recorded as delivered outbound.
    h.ctx.db.prepare(`UPDATE linkedin_prospects SET conversation_stage = 3 WHERE id = ?`).run(prospectId);
    const r = await h.ctx.sending.sendFollowUp(candidateId!, 'manual');
    expect(r.outcome).toBe('BLOCKED');
    expect(r.code).toBe('FOLLOWUP_MAX_ATTEMPTS');
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('unchanged for app-only history: first message by the app, then up to 2 app follow-ups', () => {
    expect(priorFollowUpCount({ appSentFollowUps: 1, confirmedOutboundMessages: 2, conversationStage: 2 })).toBe(1);
  });
});


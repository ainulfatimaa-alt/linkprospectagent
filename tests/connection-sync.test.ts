import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, JANE, type Harness } from './helpers/outreach-harness';
import type { LinkedInThreadMessage } from '../src/core/providers';

const NOW = new Date('2026-09-14T08:00:00.000Z');
const ago = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: ago(hours) });
const inb = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'inbound', text, sentAt: ago(hours) });

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
  h.provider.connectionsList = Array.from({ length: 60 }, (_, i) => ({
    profileUrl: `https://www.linkedin.com/in/conn-${i}`,
    fullName: `Conn ${i}`,
    headline: i % 2 ? `Role ${i} at Company ${i}` : null
  }));
});
afterEach(async () => {
  await h.cleanup();
});

const acts = (): string[] => h.ctx.activity.list({ limit: 200, offset: 0, category: 'linkedin' }).items.map((a) => a.action);

describe('connection sync - discovery, dedupe, resume', () => {
  it('reads the list in batches, persists the cursor after every batch and dedupes by URL', async () => {
    h.ctx.settings.update({ connectionSyncBatchSize: 25 });
    h.ctx.connectionSync.start();
    let st = await h.ctx.connectionSync.runBatch();
    expect(st.status).toBe('running');
    expect(st.phase).toBe('connections');
    expect(st.cursor.offset).toBe(25);
    expect(st.connectionsDiscovered).toBe(25);
    expect(h.provider.connectionsCalls).toEqual([{ offset: 0, batchSize: 25 }]);

    st = await h.ctx.connectionSync.runBatch();
    expect(st.cursor.offset).toBe(50);
    st = await h.ctx.connectionSync.runBatch();
    expect(st.cursor.offset).toBe(60);
    expect(st.phase).toBe('conversations');
    expect(h.ctx.connectionRepo.count()).toBe(60);
    expect(acts()).toContain('CONNECTION_SYNC_STARTED');
    expect(acts().filter((a) => a === 'CONNECTION_DISCOVERED')).toHaveLength(60);
    expect(acts().filter((a) => a === 'CONNECTION_SYNC_PROGRESS')).toHaveLength(3);

    // A second pass over the same list creates nothing new.
    h.ctx.syncStateRepo.update({ phase: 'connections', cursor_offset: 0 });
    await h.ctx.connectionSync.runBatch();
    expect(h.ctx.connectionRepo.count()).toBe(60);
    expect(h.ctx.connectionSync.getStatus().connectionsDiscovered).toBe(60);
  });

  it('never duplicates an existing prospect: a synced connection links to it by canonical URL', async () => {
    const jane = h.ctx.prospects.create(JANE);
    h.provider.connectionsList = [{ profileUrl: 'https://www.linkedin.com/in/JANE-DOE-123/', fullName: 'Jane Doe', headline: 'Head of Growth at Acme Fintech' }];
    h.ctx.connectionSync.start();
    await h.ctx.connectionSync.runBatch();
    const conn = h.ctx.connectionRepo.getByUrl(jane.linkedinProfileUrl)!;
    expect(conn).not.toBeNull();
    expect(conn.prospectId).toBe(jane.id);
    expect(h.ctx.prospectRepo.count()).toBe(1);
    await h.ctx.connectionSync.runBatch(); // conversations phase: empty thread
    expect(h.ctx.prospectRepo.count()).toBe(1);
    expect(h.ctx.prospects.get(jane.id).connectionId).toBe(conn.id);
  });

  it('resumes from the persisted position after a restart (never from connection 1)', async () => {
    h.ctx.settings.update({ connectionSyncBatchSize: 25 });
    h.ctx.connectionSync.start();
    await h.ctx.connectionSync.runBatch();
    expect(h.ctx.connectionSync.getStatus().cursor.offset).toBe(25);

    const ctx2 = h.restart();
    const st = ctx2.connectionSync.getStatus();
    expect(st.status).toBe('paused'); // interrupted syncs never auto-run after a restart
    expect(st.cursor.offset).toBe(25);
    expect(st.pausedReason).toMatch(/app stopped/i);
    await connect(h);
    h.provider.connectionsList = Array.from({ length: 60 }, (_, i) => ({ profileUrl: `https://www.linkedin.com/in/conn-${i}`, fullName: `Conn ${i}`, headline: null }));
    ctx2.connectionSync.resume();
    await ctx2.connectionSync.runBatch();
    expect(h.provider.connectionsCalls).toEqual([{ offset: 25, batchSize: 25 }]);
    expect(ctx2.connectionSync.getStatus().cursor.offset).toBe(50);
    expect(ctx2.connectionRepo.count()).toBe(50);
  });

  it('pauses itself on a security state, on a closed browser and when automation is paused; never opens the browser', async () => {
    h.ctx.connectionSync.start();
    h.provider.state = 'CHECKPOINT';
    let st = await h.ctx.connectionSync.runBatch();
    expect(st.status).toBe('paused');
    expect(st.pausedReason).toMatch(/CHECKPOINT/);
    expect(h.provider.connectionsCalls).toHaveLength(0);
    expect(acts()).toContain('CONNECTION_SYNC_PAUSED');
    expect(h.ctx.settings.get('pauseAutomation')).toBe(true); // pause policy engaged by the live check

    h.ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');
    h.provider.state = 'CONNECTED';
    await h.ctx.linkedinSession.checkConnection();
    await h.ctx.linkedinSession.closeBrowser();
    h.ctx.connectionSync.resume();
    st = await h.ctx.connectionSync.runBatch();
    expect(st.status).toBe('paused');
    expect(h.provider.isBrowserOpen()).toBe(false);
    expect(h.provider.connectionsCalls).toHaveLength(0);

    await connect(h);
    h.ctx.settings.update({ pauseAutomation: true });
    h.ctx.connectionSync.resume();
    st = await h.ctx.connectionSync.runBatch();
    expect(st.status).toBe('paused');
    expect(st.pausedReason).toMatch(/pauseAutomation/);
  });

  it('a mid-batch challenge reported by the provider pauses the sync and the session', async () => {
    h.ctx.connectionSync.start();
    await h.ctx.connectionSync.runBatch();
    const original = h.provider.getExistingConnections.bind(h.provider);
    h.provider.getExistingConnections = async (cursor, size) => {
      const page = await original(cursor, size);
      return { ...page, accountState: 'CAPTCHA' } as typeof page;
    };
    const st = await h.ctx.connectionSync.runBatch();
    expect(st.status).toBe('paused');
    expect(st.pausedReason).toMatch(/CAPTCHA/);
    expect(h.ctx.linkedinSession.getStatus().sessionPaused).toBe(true);
  });

  it('holds the shared browser lock while a batch runs, so a send is BLOCKED (BROWSER_BUSY) meanwhile', async () => {
    const release = h.ctx.sendLock.tryAcquire('sync')!;
    const p = h.ctx.prospects.create(JANE);
    await h.ctx.firstMessages.draft(p.id);
    const r = await h.ctx.sending.sendFirstMessage(p.id, 'manual');
    expect(r.code).toBe('BROWSER_BUSY');
    release();
    // and vice versa: a sync batch does nothing while a send holds the lock
    const hold = h.ctx.sendLock.tryAcquire('manual:x')!;
    h.ctx.connectionSync.start();
    await h.ctx.connectionSync.runBatch();
    expect(h.provider.connectionsCalls).toHaveLength(0);
    hold();
  });
});

describe('connection sync - conversation classification and routing', () => {
  async function syncAll(): Promise<void> {
    h.ctx.settings.update({ connectionSyncBatchSize: 100, conversationSyncBatchSize: 25 });
    h.ctx.connectionSync.start();
    for (let i = 0; i < 6 && h.ctx.connectionSync.getStatus().status === 'running'; i++) await h.ctx.connectionSync.runBatch();
  }

  beforeEach(() => {
    h.provider.connectionsList = [
      { profileUrl: 'https://www.linkedin.com/in/never', fullName: 'Nora Never', headline: 'CEO at NeverCo' },
      { profileUrl: 'https://www.linkedin.com/in/noreply', fullName: 'Oscar Noreply', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/replied', fullName: 'Rita Replied', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/optout', fullName: 'Otto Optout', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/active', fullName: 'Ada Active', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/unclear', fullName: 'Uma Unclear', headline: null },
      { profileUrl: 'https://www.linkedin.com/in/mismatch', fullName: 'Mia Mismatch', headline: null }
    ];
    h.provider.histories = {
      noreply: [out('Hi Oscar, I help fintech teams with outbound. Open to a chat?', 200), out('Any thoughts, Oscar?', 100)],
      replied: [out('Hi Rita', 300), inb('Sure, send me details', 120)],
      optout: [out('Hi Otto', 300), inb('Not interested, please stop.', 200)],
      active: [out('Hi Ada', 30), inb('Hi! Yes, tell me more', 5)],
      unclear: [out('Hi Uma', 100), { direction: null, text: '???', sentAt: ago(50) }]
    };
    h.provider.historyFailures = { mismatch: 'RECIPIENT_MISMATCH' };
  });

  it('classifies every state, creates prospects, stores history, sets stage/gates and routes next actions', async () => {
    await syncAll();
    const st = h.ctx.connectionSync.getStatus();
    expect(st.status).toBe('completed');
    expect(st.conversationsInspected).toBe(7);
    expect(acts()).toContain('CONNECTION_SYNC_COMPLETED');
    expect(h.provider.historyCalls).toHaveLength(7);

    const byUrl = (slug: string) => h.ctx.connectionRepo.getByUrl(`https://www.linkedin.com/in/${slug}`)!;
    const prospectOf = (slug: string) => h.ctx.prospects.get(byUrl(slug).prospectId!);

    expect(byUrl('never').conversationState).toBe('NEVER_CONTACTED');
    expect(byUrl('never').nextAction).toBe('first_message');
    expect(prospectOf('never').conversationStage).toBe(0);
    expect(prospectOf('never').companyName).toBe('NeverCo');
    expect(prospectOf('never').source).toBe('connection');
    expect(h.ctx.prospectRepo.listNeedingDraft(10).map((p) => p.id)).toContain(prospectOf('never').id);

    expect(byUrl('noreply').conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(prospectOf('noreply').conversationStage).toBe(2);
    expect(prospectOf('noreply').status).toBe('messaged');
    const history = h.ctx.messageRepo.listHistory(prospectOf('noreply').id);
    expect(history.map((m) => [m.direction, m.messageType, m.stage, m.imported])).toEqual([
      ['outbound', 'first_message', 1, true],
      ['outbound', 'followup', 2, true]
    ]);
    expect(h.ctx.messageRepo.hasConfirmedFirstMessage(prospectOf('noreply').id)).toBe(true);
    const cand = h.ctx.followUpRepo.liveForProspect(prospectOf('noreply').id)!;
    expect(cand.stage).toBe(2);
    expect(cand.status).toBe('CANDIDATE');
    expect(cand.lastOutboundText).toBe('Any thoughts, Oscar?');
    expect(acts()).toContain('FOLLOWUP_CANDIDATE_CREATED');

    expect(byUrl('replied').conversationState).toBe('INBOUND_REPLY');
    expect(byUrl('replied').nextAction).toBe('reply_candidate');
    expect(prospectOf('replied').status).toBe('replied');
    expect(h.ctx.followUpRepo.liveForProspect(prospectOf('replied').id)).toBeNull();
    expect(h.ctx.conversationRepo.getForProspect(prospectOf('replied').id)?.unread_reply).toBe(1);

    expect(byUrl('optout').conversationState).toBe('OPTED_OUT');
    expect(byUrl('optout').doNotContact).toBe(true);
    expect(prospectOf('optout').doNotContact).toBe(true);
    expect(prospectOf('optout').status).toBe('disqualified');

    expect(byUrl('active').conversationState).toBe('ACTIVE_CONVERSATION');
    expect(byUrl('active').nextAction).toBe('conversation_candidate');

    expect(byUrl('unclear').conversationState).toBe('UNCLEAR');
    expect(prospectOf('unclear').requiresReview).toBe(true);
    expect(byUrl('mismatch').conversationState).toBe('UNCLEAR');
    expect(byUrl('mismatch').classificationReason).toMatch(/RECIPIENT_MISMATCH/);

    // Gates: unclear / opted-out / replied prospects are never auto-drafted or auto-sent.
    const needing = h.ctx.prospectRepo.listNeedingDraft(50).map((p) => p.linkedinProfileUrl);
    expect(needing).toEqual(['https://www.linkedin.com/in/never']);
    expect(h.ctx.prospectRepo.listSendable(50)).toHaveLength(0);
    expect(acts().filter((a) => a === 'CONVERSATION_CLASSIFIED')).toHaveLength(7);
  });

  it('re-running the classification is idempotent (no duplicate history rows or candidates)', async () => {
    await syncAll();
    const conn = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/noreply')!;
    const before = h.ctx.messageRepo.listHistory(conn.prospectId!).length;
    h.ctx.connectionSync.classifyAndPersist(conn.id, h.provider.histories.noreply);
    expect(h.ctx.messageRepo.listHistory(conn.prospectId!).length).toBe(before);
    expect(h.ctx.followUpRepo.list({ limit: 10, offset: 0 }).items.filter((c) => c.prospectId === conn.prospectId)).toHaveLength(1);
  });

  it('persists thread timing provenance (raw LinkedIn text, display timezone, source) next to the corrected UTC instant, and the follow-up window uses that instant', async () => {
    await syncAll();
    const conn = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/never')!;
    // Displayed in Dubai as "Sep 13, 3:00 PM" = 11:00Z; harness NOW is 2026-09-14T08:00Z -> 21 h ago.
    const msg: LinkedInThreadMessage = {
      direction: 'outbound',
      text: 'Hi Nora, quick hello.',
      sentAt: '2026-09-13T11:00:00.000Z',
      timing: { rawDateText: 'Sep 13', rawTimeText: '3:00 PM', rawDatetime: null, displayTimeZone: 'Asia/Dubai', source: 'display' }
    };
    const c = h.ctx.connectionSync.classifyAndPersist(conn.id, [msg]);
    expect(c.state).toBe('OUTBOUND_NO_REPLY');
    expect(c.lastOutboundAt).toBe('2026-09-13T11:00:00.000Z');
    const stored = h.ctx.messageRepo.listHistory(conn.prospectId!);
    expect(stored).toHaveLength(1);
    expect(stored[0].sentAt).toBe('2026-09-13T11:00:00.000Z');
    expect(stored[0].sentBusinessDate).toBe('2026-09-13'); // business day in Asia/Dubai
    expect(stored[0].timing).toEqual(msg.timing);
    // Follow-up eligibility counts from the corrected instant: 21 h < the 72 h minimum -> not yet eligible.
    const cand = h.ctx.followUpRepo.liveForProspect(conn.prospectId!)!;
    expect(cand.lastOutboundAt).toBe('2026-09-13T11:00:00.000Z');
    expect(cand.eligibleAt).toBe('2026-09-16T11:00:00.000Z');
    // Untimed history rows (unknown display timezone) keep their raw text and carry no instant.
    const untimed: LinkedInThreadMessage = { direction: 'outbound', text: 'Hi Nora, again.', sentAt: null, timing: { rawDateText: 'Sep 13', rawTimeText: '4:00 PM', rawDatetime: null, displayTimeZone: null, source: 'none' } };
    const c2 = h.ctx.connectionSync.classifyAndPersist(conn.id, [msg, untimed]);
    expect(c2.timingUncertain).toBe(true);
    const rows = h.ctx.messageRepo.listHistory(conn.prospectId!);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.messageText === untimed.text)!.timing).toEqual(untimed.timing);
    expect(rows.find((r) => r.messageText === untimed.text)!.sentAt).toBeNull();
  });

  it('DNC enforcement: marking do-not-contact blocks drafting, sending and cancels the candidate; clearing restores nothing automatically', async () => {
    await syncAll();
    const conn = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/noreply')!;
    h.ctx.connectionSync.setDoNotContact(conn.id, true, 'Asked in person.');
    expect(acts()[0]).toBe('DO_NOT_CONTACT_SET');
    const p = h.ctx.prospects.get(conn.prospectId!);
    expect(p.doNotContact).toBe(true);
    const cand = h.ctx.followUpRepo.list({ limit: 10, offset: 0 }).items.find((c) => c.prospectId === p.id)!;
    expect(cand.status).toBe('OPTED_OUT');
    await expect(h.ctx.followUps.draft(cand.id)).rejects.toThrow(/cannot be drafted|do-not-contact/i);
    expect((await h.ctx.sending.sendFollowUp(cand.id, 'manual')).code).toBe('DO_NOT_CONTACT');

    const never = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/never')!;
    h.ctx.connectionSync.setDoNotContact(never.id, true, 'DNC');
    expect(h.ctx.prospectRepo.listNeedingDraft(50)).toHaveLength(0);
    await h.ctx.firstMessages.draft(never.prospectId!).catch(() => undefined);
    expect(h.ctx.messageRepo.currentFirstMessage(never.prospectId!)).toBeNull();
  });

  it('Mark eligible clears review for an UNCLEAR connection and creates a candidate when there is prior outbound', async () => {
    await syncAll();
    const unclear = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/unclear')!;
    const updated = h.ctx.connectionSync.markEligible(unclear.id);
    expect(updated.conversationState).toBe('OUTBOUND_NO_REPLY');
    expect(h.ctx.prospects.get(unclear.prospectId!).requiresReview).toBe(false);
    expect(h.ctx.followUpRepo.liveForProspect(unclear.prospectId!)).not.toBeNull();
  });

  it('conversation summary exposes the recorded thread', async () => {
    await syncAll();
    const conn = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/replied')!;
    const s = h.ctx.connectionSync.conversationSummary(conn.id);
    expect(s.state).toBe('INBOUND_REPLY');
    expect(s.messages.map((m) => m.direction)).toEqual(['outbound', 'inbound']);
    expect(s.stage).toBe(1);
  });
});

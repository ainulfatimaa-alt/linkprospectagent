import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HISTORY_EXISTING_UNREAD_REASON } from '../src/shared/constants/app';
import { connect, createHarness, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';

/**
 * Batch 1b: the app database is a second, independent witness. A FIRST_MESSAGE
 * requires that NOTHING is recorded with the prospect - no inbound message, no
 * imported history row (timestamped or not), no confirmed outbound - whatever
 * LinkedIn shows. Existing rows are never modified by this check.
 */

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
  h.provider.enforceThreadRules = true;
  h.provider.histories = { 'jane-doe-123': [] }; // LinkedIn would verify the thread empty: only the database can object
});
afterEach(async () => {
  await h.cleanup();
});

const messageRows = () => h.ctx.db.prepare('SELECT id, direction, send_status, imported, body, sent_at FROM linkedin_messages ORDER BY id').all();

function importHistory(prospectId: number, direction: 'inbound' | 'outbound', sentAt: string | null, messageType: 'first_message' | 'followup' | 'reply' = direction === 'outbound' ? 'followup' : 'reply'): void {
  const conversation = h.ctx.conversationRepo.ensureForProspect(prospectId);
  h.ctx.messageRepo.insertImportedHistory({
    prospectId,
    conversationId: conversation.id,
    direction,
    messageType,
    stage: direction === 'outbound' ? 1 : 0,
    text: `${direction} history row`,
    sentAt,
    sentBusinessDate: null,
    historyFingerprint: `hist:${prospectId}:${direction}:${sentAt ?? 'untimed'}`
  });
}

describe('database history protection for first messages', () => {
  for (const [label, direction, sentAt] of [
    ['an imported inbound message', 'inbound', '2026-08-01T10:00:00.000Z'],
    ['an imported inbound message WITHOUT a timestamp', 'inbound', null],
    ['an imported later outbound message WITHOUT a timestamp', 'outbound', null]
  ] as const) {
    it(`${label} blocks the first message (RECORDED_HISTORY_EXISTS) before the browser is touched, parks the prospect, and changes no message row`, async () => {
      const id = await prospectWithDraft(h);
      importHistory(id, direction, sentAt);
      const before = messageRows();

      const result = await h.ctx.sending.sendFirstMessage(id, 'manual');

      expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'RECORDED_HISTORY_EXISTS' });
      expect(h.provider.sendCalls).toHaveLength(0);
      expect(h.ctx.prospects.get(id).requiresReview).toBe(true);
      expect(h.ctx.prospects.get(id).conversationStage).toBe(0);
      // Only the draft's block code may change; the history rows are untouched.
      const after = messageRows() as { id: number; imported: number }[];
      expect(after.filter((r) => r.imported === 1)).toEqual((before as { id: number; imported: number }[]).filter((r) => r.imported === 1));
      expect(after).toHaveLength(before.length);
    });
  }

  it('an imported FIRST outbound message is refused by the older ALREADY_SENT guard (still never sent)', async () => {
    const id = await prospectWithDraft(h);
    importHistory(id, 'outbound', null, 'first_message');
    const result = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(result.outcome).toBe('BLOCKED');
    expect(['ALREADY_SENT', 'RECORDED_HISTORY_EXISTS']).toContain(result.code);
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('history excludes the prospect from automatic drafting and from the sendable queue (global and campaign)', async () => {
    const id = await prospectWithDraft(h);
    const fresh = h.ctx.prospects.create({ ...JANE_2 });
    expect(h.ctx.prospectRepo.listSendable(10).map((p) => p.id)).toContain(id);
    expect(h.ctx.prospectRepo.listNeedingDraft(10).map((p) => p.id)).toContain(fresh.id);

    importHistory(id, 'inbound', null);
    importHistory(fresh.id, 'inbound', null);
    expect(h.ctx.prospectRepo.listSendable(10).map((p) => p.id)).not.toContain(id);
    expect(h.ctx.prospectRepo.listNeedingDraft(10).map((p) => p.id)).not.toContain(fresh.id);

    const clean = h.ctx.prospects.create({ ...JANE_2, linkedinProfileUrl: 'https://www.linkedin.com/in/jane-three-789', lastName: 'Three', fullName: 'Jane Three' });
    const campaign = await startCampaign(h, { prospectIds: [id, fresh.id, clean.id], autoSend: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
    expect(h.ctx.campaignRepo.listSendable(campaign.id, 10).map((p) => p.id)).not.toContain(id);
    expect(h.ctx.campaignRepo.listNeedingDraft(campaign.id, 10).map((p) => p.id)).not.toContain(fresh.id);
    // ... and the campaign shows why instead of leaving them silently queued.
    const members = h.ctx.campaigns.members(campaign.id);
    for (const pid of [id, fresh.id]) {
      const m = members.find((x) => x.prospectId === pid)!;
      expect(m.state).toBe('NEEDS_REVIEW');
      expect(m.stateReason).toMatch(/already recorded/);
    }
  });

  it('drafts, rejected, superseded and cleanly failed rows are NOT history: a failed first attempt can still be sent', async () => {
    const id = await prospectWithDraft(h);
    const draft = h.ctx.messageRepo.currentFirstMessage(id)!;
    h.ctx.messageRepo.markFailed(draft.id, 'COMPOSER_NOT_FOUND', 'composer did not open');
    expect(h.ctx.messageRepo.countRecordedHistory(id)).toBe(0);

    const result = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(result.outcome).toBe('CONFIRMED');
  });

  it('an UNCERTAIN earlier attempt keeps its own, more specific guard (UNCERTAIN_PENDING_REVIEW)', async () => {
    const id = await prospectWithDraft(h);
    h.provider.sendScript = () => h.provider.uncertain();
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).outcome).toBe('UNCERTAIN');
    h.clock.advance(3_600_000);
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('UNCERTAIN_PENDING_REVIEW');
  });
});

describe('connection sync: a conversation LinkedIn reports as existing is never NEVER_CONTACTED', () => {
  it('existing-conversation signal with zero rendered messages -> UNCLEAR (HISTORY_EXISTING_UNREAD_REASON), parked, not drafted, not auto re-read', async () => {
    h.provider.connectionsList = [{ profileUrl: 'https://www.linkedin.com/in/server-says-existing', fullName: 'Server Existing', headline: null }];
    h.provider.histories = { 'server-says-existing': [] };
    h.provider.historyServerExisting = { 'server-says-existing': true };
    await h.ctx.connectionSync.runDiscoveryBatch(10);
    await h.ctx.connectionSync.runHistoryBatch(10);

    const c = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/server-says-existing')!;
    expect(c.conversationState).toBe('UNCLEAR');
    expect(c.classificationReason).toBe(HISTORY_EXISTING_UNREAD_REASON);
    const prospect = h.ctx.prospects.get(c.prospectId!);
    expect(prospect.requiresReview).toBe(true);
    expect(h.ctx.prospectRepo.listNeedingDraft(10).map((p) => p.id)).not.toContain(prospect.id);
    expect(h.ctx.connectionRepo.listReverifyCandidates(10).map((x) => x.id)).not.toContain(c.id);
  });

  it('a positively verified empty thread is still classified NEVER_CONTACTED (the gate is not a blanket ban)', async () => {
    h.provider.connectionsList = [{ profileUrl: 'https://www.linkedin.com/in/verified-new', fullName: 'Verified New', headline: null }];
    h.provider.histories = { 'verified-new': [] };
    await h.ctx.connectionSync.runDiscoveryBatch(10);
    await h.ctx.connectionSync.runHistoryBatch(10);
    expect(h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/verified-new')!.conversationState).toBe('NEVER_CONTACTED');
  });

  it('send time: a FIRST_MESSAGE to a thread LinkedIn reports as existing is refused as EXISTING_CONVERSATION and parked', async () => {
    const id = await prospectWithDraft(h);
    h.provider.historyServerExisting = { 'jane-doe-123': true };
    const result = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'EXISTING_CONVERSATION' });
    expect(h.ctx.prospects.get(id).requiresReview).toBe(true);
  });
});

const JANE_2 = {
  linkedinProfileUrl: 'https://www.linkedin.com/in/jane-two-456',
  firstName: 'Jane',
  lastName: 'Two',
  fullName: 'Jane Two',
  companyName: 'Acme',
  jobTitle: 'Founder',
  industry: 'Retail',
  location: 'Dubai',
  notes: '',
  source: 'manual' as const
};

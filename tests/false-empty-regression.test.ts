import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LinkedInBrowserProvider } from '../src/core/linkedin/LinkedInBrowserProvider';
import { DEFAULT_THREAD_SETTLE_OPTIONS, settleThreadHistory, type ThreadReadOutcome } from '../src/core/linkedin/thread-settle';
import type { RawThreadEvent } from '../src/core/linkedin/linkedin-dom';
import type { LinkedInAccountStateResult } from '../src/shared/types/linkedin';
import { HISTORY_EMPTY_UNVERIFIED_REASON } from '../src/shared/constants/app';
import { connect, createHarness, FakeGroq, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';

/**
 * Regression for the false-empty conversation defect (live 2026-09-23,
 * connection 42): LinkedIn attaches an existing thread to a freshly opened
 * composer asynchronously. Send traces showed messages appearing ~1.7-2.1 s
 * after the composer, once at 3.6 s and once only at ~10 s. The old rule
 * ("two identical empty reads ~1.5 s apart = empty") declared connection 42's
 * thread empty after two reads 1.6 s apart under a "New message" compose
 * header, although the same thread had shown a message on two earlier reads.
 * That rule also authorized FIRST_MESSAGE sends and NEVER_CONTACTED
 * classification. Now: an empty thread is only ever EMPTY_OBSERVED unless
 * POSITIVELY verified, and only EMPTY_VERIFIED authorizes either.
 */

const COMPOSER_TO_FIRST_READ_MS = 400; // what one live poll costs (state + header + events), ~0.2-0.6 s observed
const START = Date.parse('2026-09-23T12:15:00.000Z');
const CONNECTED: LinkedInAccountStateResult = { state: 'CONNECTED', isAuthenticated: true, currentUrl: 'https://www.linkedin.com/messaging/compose/', reason: 'test', detectedAt: '2026-09-23T12:15:00.000Z' };
const inboundEvent = (text: string): RawThreadEvent => ({ senderName: 'Jane Doe', senderHref: null, dateText: null, timeText: null, datetime: null, text });

describe('settle algorithm: late-attaching messages (default settle options, simulated clock)', () => {
  let now = START;
  beforeEach(() => {
    now = START;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => vi.restoreAllMocks());

  /** A thread whose messages attach `appearsAtMs` after the composer was found; every read costs one poll's work. */
  function lateThread(appearsAtMs: number | null): { readOnce: () => Promise<ThreadReadOutcome>; emptyReadsBefore: () => number } {
    let empties = 0;
    let seen = false;
    return {
      readOnce: async () => {
        now += COMPOSER_TO_FIRST_READ_MS;
        if (appearsAtMs !== null && now - START >= appearsAtMs) {
          seen = true;
          return { kind: 'messages', shownName: 'Jane Doe', isNew: false, threadUrl: null, messages: [{ direction: 'inbound', text: 'Hi again', sentAt: null }] };
        }
        if (!seen) empties++;
        return { kind: 'empty', shownName: 'Jane Doe', isNew: true, threadUrl: null };
      },
      emptyReadsBefore: () => empties
    };
  }
  const wait = async (ms: number): Promise<void> => {
    now += ms;
  };

  for (const appearsAtMs of [1_700, 2_100, 3_600, 10_000]) {
    it(`messages attaching ${appearsAtMs / 1000} s after the composer -> EXISTING_CONVERSATION, never an empty thread`, async () => {
      const thread = lateThread(appearsAtMs);
      const result = await settleThreadHistory(thread.readOnce, wait, DEFAULT_THREAD_SETTLE_OPTIONS);
      expect(result.outcome).toBe('EXISTING_CONVERSATION');
      expect(result.messages).toHaveLength(1);
      if (appearsAtMs >= 3_600) {
        // The old rule would have stopped after two identical empty reads and declared this thread empty.
        expect(thread.emptyReadsBefore()).toBeGreaterThanOrEqual(2);
      }
    });
  }

  it('messages attaching only after the whole window -> EMPTY_OBSERVED (fail closed), never EMPTY_VERIFIED', async () => {
    const thread = lateThread(DEFAULT_THREAD_SETTLE_OPTIONS.maxWaitMs + 5_000);
    const result = await settleThreadHistory(thread.readOnce, wait, DEFAULT_THREAD_SETTLE_OPTIONS);
    expect(result.outcome).toBe('EMPTY_OBSERVED');
    expect(result.settled).toBe(false);
  });

  it('connection 42: two identical empty reads 1.6 s apart under the same "New message" identity are NOT an empty thread', async () => {
    // Exactly what the 12:15Z trace showed: reads ~1.6 s apart, isNew=true, same shownName, no thread anchor.
    const reads: ThreadReadOutcome[] = [];
    const readOnce = async (): Promise<ThreadReadOutcome> => {
      const r: ThreadReadOutcome = { kind: 'empty', shownName: 'Connection 42', isNew: true, threadUrl: null };
      reads.push(r);
      now += 100;
      return r;
    };
    const result = await settleThreadHistory(readOnce, async (ms) => void (now += ms), DEFAULT_THREAD_SETTLE_OPTIONS);
    expect(reads.length).toBeGreaterThan(2); // the settler kept looking after the second identical empty read
    expect(result.outcome).toBe('EMPTY_OBSERVED');
    expect(result.settled).toBe(false);
  });
});

/**
 * The REAL provider send path (sendMessageTraced) with the browser replaced by
 * scripted reads: the FIRST_MESSAGE gate itself, not a model of it.
 */
class ThreadScriptProvider extends LinkedInBrowserProvider {
  clock = START;
  /** Raw events visible `elapsedMs` after the composer was found. */
  timeline: (elapsedMs: number) => RawThreadEvent[] = () => [];
  shownName = 'Jane Doe';
  composerReached = 0;
  reads = 0;
  constructor() {
    super({ profileDir: 'unused', getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 1000 }), onBrowserClosed: () => undefined });
    const page = { url: () => 'https://www.linkedin.com/messaging/compose/', isClosed: () => false, frames: () => [], mainFrame: () => null };
    const self = this as unknown as Record<string, unknown>;
    self.openVerifiedConversation = async () => ({ ok: true, page, scope: page, composer: {}, container: null, state: CONNECTED, headerName: this.shownName, isNewConversation: true, participantHrefs: [] });
    self.safeInspect = async () => CONNECTED;
    // The compose header always says "New message" (isNew) - with or without history; it is never evidence of emptiness.
    self.verifyConversationHeader = async () => ({ ok: true, message: 'ok', shownName: this.shownName, isNew: true, participantHrefs: [] });
    self.readThreadEvents = async () => {
      this.reads++;
      this.clock += COMPOSER_TO_FIRST_READ_MS;
      return this.timeline(this.clock - START);
    };
    self.threadUrl = async () => null;
    self.detectDisplayTimeZone = async () => 'Asia/Dubai';
    self.clearComposer = async () => undefined;
    self.closeConversationOverlay = async () => undefined;
    self.composerSurface = () => {
      this.composerReached++;
      throw new Error('the composer must not be reached in this scenario');
    };
  }
  protected override async pause(ms: number): Promise<void> {
    this.clock += ms;
  }
}

describe('provider send path: only a positively verified empty thread may authorize a FIRST_MESSAGE', () => {
  let p: ThreadScriptProvider;
  const target = { profileUrl: 'https://www.linkedin.com/in/jane-doe-123', expectedFullName: 'Jane Doe', expectedFirstName: 'Jane' };
  beforeEach(() => {
    p = new ThreadScriptProvider();
    vi.spyOn(Date, 'now').mockImplementation(() => p.clock);
  });
  afterEach(() => vi.restoreAllMocks());

  it('an empty thread for the whole window is refused as CONVERSATION_EMPTY_UNVERIFIED; nothing is typed or clicked', async () => {
    const result = await p.sendMessage(target, 'Hi Jane', 'fp', { mode: 'FIRST_MESSAGE' });
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'CONVERSATION_EMPTY_UNVERIFIED' });
    expect(p.composerReached).toBe(0);
    expect(p.reads).toBeGreaterThan(2);
    expect(result.trace?.some((t) => t.step === '5b:outcome' && (t.detail as { outcome: string }).outcome === 'EMPTY_OBSERVED')).toBe(true);
  });

  it('connection 42 replayed through the provider: "New message", two identical empties 1.6 s apart -> refused, never sent', async () => {
    p.shownName = 'Connection 42';
    const result = await p.sendMessage({ ...target, expectedFullName: 'Connection 42', expectedFirstName: 'Connection' }, 'Hi', 'fp', { mode: 'FIRST_MESSAGE' });
    expect(result.outcome).toBe('BLOCKED');
    expect(result.code).toBe('CONVERSATION_EMPTY_UNVERIFIED');
    expect(p.composerReached).toBe(0);
  });

  for (const appearsAtMs of [1_700, 2_100, 3_600, 10_000]) {
    it(`a thread whose history attaches ${appearsAtMs / 1000} s late is refused as EXISTING_CONVERSATION`, async () => {
      p.timeline = (elapsed) => (elapsed >= appearsAtMs ? [inboundEvent('Hi, good to connect')] : []);
      const result = await p.sendMessage(target, 'Hi Jane', 'fp', { mode: 'FIRST_MESSAGE' });
      expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'EXISTING_CONVERSATION' });
      expect(p.composerReached).toBe(0);
    });
  }

  it('FOLLOW_UP on an observed-empty thread fails closed as NO_EXISTING_CONVERSATION (unchanged)', async () => {
    const result = await p.sendMessage(target, 'Following up', 'fp', { mode: 'FOLLOW_UP', expectedLastOutboundText: 'Hi Jane' });
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'NO_EXISTING_CONVERSATION' });
    expect(p.composerReached).toBe(0);
  });

  it('a history read of an observed-empty thread reports emptiness EMPTY_OBSERVED (settled=false), never a trustworthy empty', async () => {
    const history = await p.getConversationHistory(target);
    expect(history.ok).toBe(true);
    if (!history.ok) return;
    expect(history.emptiness).toBe('EMPTY_OBSERVED');
    expect(history.settled).toBe(false);
    expect(history.found).toBe(false);
  });

  it('a history read of a late-attaching thread reports EXISTING_CONVERSATION with the messages', async () => {
    p.timeline = (elapsed) => (elapsed >= 3_600 ? [inboundEvent('Hello')] : []);
    const history = await p.getConversationHistory(target);
    expect(history.ok && history.emptiness).toBe('EXISTING_CONVERSATION');
    expect(history.ok && history.messages).toHaveLength(1);
  });
});

describe('end to end with the app: an observed-empty thread never becomes NEVER_CONTACTED or a first message', () => {
  let h: Harness;
  beforeEach(async () => {
    h = createHarness();
    await connect(h);
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('classification: EMPTY_OBSERVED -> UNCLEAR with the unverified-empty reason, parked for review, not Stage-0 eligible, not re-read automatically', async () => {
    h.provider.connectionsList = [{ profileUrl: 'https://www.linkedin.com/in/conn-42', fullName: 'Connection Fortytwo', headline: null }];
    h.provider.histories = { 'conn-42': [] };
    h.provider.historyUnverifiedEmpty = { 'conn-42': true };
    await h.ctx.connectionSync.runDiscoveryBatch(10);
    await h.ctx.connectionSync.runHistoryBatch(10);

    const c = h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/conn-42')!;
    expect(c.conversationState).toBe('UNCLEAR');
    expect(c.conversationState).not.toBe('NEVER_CONTACTED');
    expect(c.classificationReason).toBe(HISTORY_EMPTY_UNVERIFIED_REASON);
    const prospect = h.ctx.prospects.get(c.prospectId!);
    expect(prospect.requiresReview).toBe(true);
    expect(h.ctx.prospectRepo.listNeedingDraft(10).map((x) => x.id)).not.toContain(prospect.id);
    // Not an "unsettled" row: re-reading with the same reader cannot verify it, so it is not queued for automatic re-reads.
    expect(h.ctx.connectionRepo.listReverifyCandidates(10).map((x) => x.id)).not.toContain(c.id);
  });

  it('send: a FIRST_MESSAGE to an observed-empty thread is refused (CONVERSATION_EMPTY_UNVERIFIED), never submitted, and the prospect is parked for review', async () => {
    h.provider.enforceThreadRules = true;
    const id = await prospectWithDraft(h);
    h.provider.histories = { 'jane-doe-123': [] };
    h.provider.historyUnverifiedEmpty = { 'jane-doe-123': true };

    const result = await h.ctx.sending.sendFirstMessage(id, 'manual');

    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'CONVERSATION_EMPTY_UNVERIFIED' });
    const draft = h.ctx.messageRepo.currentFirstMessage(id)!;
    expect(draft.status).toBe('draft');
    expect(draft.submittedAt).toBeNull();
    expect(h.ctx.prospects.get(id).requiresReview).toBe(true);
    expect(h.ctx.prospects.get(id).conversationStage).toBe(0);
  });

  it('scheduler: an auto-send campaign attempts the unverified first message once, parks the prospect, and never retries it', async () => {
    h.provider.enforceThreadRules = true;
    const id = await prospectWithDraft(h);
    h.provider.histories = { 'jane-doe-123': [] };
    h.provider.historyUnverifiedEmpty = { 'jane-doe-123': true };
    await startCampaign(h, { prospectIds: [id], autoSend: true, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
    h.groq.queue.push(FakeGroq.goodDraft());

    for (let i = 0; i < 4; i++) {
      h.clock.advance(60 * 60_000);
      await h.ctx.scheduler.runCycle();
    }

    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.messageRepo.countConfirmedOutbound(id)).toBe(0);
    expect(h.ctx.prospects.get(id).requiresReview).toBe(true);
  });

  it('a positively verified empty thread still sends normally (the gate is not a blanket ban)', async () => {
    h.provider.enforceThreadRules = true;
    const id = await prospectWithDraft(h);
    h.provider.histories = { 'jane-doe-123': [] }; // the fake reports EMPTY_VERIFIED for this thread
    const result = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(result.outcome).toBe('CONFIRMED');
  });
});

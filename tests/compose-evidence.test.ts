import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ComposeEvidenceRecorder,
  composeRecipientId,
  evaluateComposeEvidence,
  reduceComposeResponse,
  type ObservableResponse,
  type ObservedComposeResponse,
  type ResponseSource
} from '../src/core/linkedin/compose-evidence';
import { settleThreadHistory, type ThreadReadOutcome } from '../src/core/linkedin/thread-settle';
import { LinkedInBrowserProvider } from '../src/core/linkedin/LinkedInBrowserProvider';
import type { RawThreadEvent } from '../src/core/linkedin/linkedin-dom';
import type { LinkedInAccountStateResult } from '../src/shared/types/linkedin';

/**
 * Batch 1b: positive, recipient-bound conversation evidence. All payloads are
 * SYNTHETIC, built from the response STRUCTURE observed in the read-only live
 * investigation (2026-10-26) - no real ids, names or message text.
 */

const R = 'ACoAAATestRecipient00000000000000000000';
const OTHER = 'ACoAAAOtherMember000000000000000000000';
const ME = 'ACoAAAMailboxOwner00000000000000000000';
const SECRET = 'a private message body that must never be retained';

type Raw = { url: string; status: number; fromServiceWorker: boolean; body: string | null };

const composeOption = (o: { recipient?: string; urlRecipient?: string; existing?: boolean; status?: number; cached?: boolean; urns?: string[]; dropUrns?: boolean; dropType?: boolean } = {}): Raw => {
  const recipient = o.recipient ?? R;
  const details: Record<string, unknown> = { $type: 'com.linkedin.voyager.dash.messaging.ComposeOptionDetails', paidInMail: false, genericRecipientsUnions: [{ profile: `urn:li:fsd_profile:${recipient}` }] };
  if (!o.dropUrns) details.recipientUrns = o.urns ?? [`urn:li:fsd_profile:${recipient}`];
  if (o.existing) details.existingConversationUrn = `urn:li:msg_conversation:(urn:li:fsd_profile:${ME},2-SYNTHETIC==)`;
  const data: Record<string, unknown> = { $type: 'com.linkedin.voyager.dash.messaging.ComposeOption', entityUrn: 'urn:li:fsd_composeOption:(x)', composeOptionDetailsUnionForRecipient: details };
  if (!o.dropType) data.composeOptionType = 'CONNECTION_MESSAGE';
  return {
    url: `https://www.linkedin.com/voyager/api/voyagerMessagingDashComposeOptions/urn%3Ali%3Afsd_composeOption%3A(${o.urlRecipient ?? recipient}%2CNONE%2CEMPTY_CONTEXT_ENTITY_URN)`,
    status: o.status ?? 200,
    fromServiceWorker: o.cached ?? false,
    body: JSON.stringify({ data, included: [] })
  };
};
const conversation = (who: string) => ({ _type: 'com.linkedin.messenger.Conversation', backendUrn: 'urn:li:messagingThread:2-SYNTHETIC==', participants: [{ hostIdentityUrn: `urn:li:fsd_profile:${who}` }], lastMessage: SECRET });
const lookup = (o: { count?: number; recipient?: string; status?: number; cached?: boolean; dropElements?: boolean } = {}): Raw => {
  const recipient = o.recipient ?? R;
  const collection = o.dropElements ? { _type: 'x', items: [] } : { _type: 'x', elements: Array.from({ length: o.count ?? 0 }, () => conversation(recipient)) };
  return {
    url: `https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations.9c3ab648&variables=(mailboxUrn:urn%3Ali%3Afsd_profile%3A${ME},recipients:List(urn%3Ali%3Afsd_profile%3A${recipient}))`,
    status: o.status ?? 200,
    fromServiceWorker: o.cached ?? false,
    body: JSON.stringify({ data: { _type: 'x', messengerConversationsByRecipients: collection } })
  };
};
const inbox = (o: { includes?: string; status?: number } = {}): Raw => ({
  url: `https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerConversations.0d5e6781&variables=(mailboxUrn:urn%3Ali%3Afsd_profile%3A${ME})`,
  status: o.status ?? 200,
  fromServiceWorker: false,
  body: JSON.stringify({ data: { _type: 'x', messengerConversationsBySyncToken: { _type: 'x', elements: [conversation('ACoAAASomeoneElse000000000000000000000'), ...(o.includes ? [conversation(o.includes)] : [])] } } })
});
const messages = (who: string): Raw => ({
  url: 'https://www.linkedin.com/voyager/api/voyagerMessagingGraphQL/graphql?queryId=messengerMessages.5846eeb7&variables=(conversationUrn:urn%3Ali%3Amsg_conversation%3A(x))',
  status: 200,
  fromServiceWorker: false,
  body: JSON.stringify({ data: { _type: 'x', messengerMessagesBySyncToken: { _type: 'x', elements: [{ body: { text: SECRET }, sender: { hostIdentityUrn: `urn:li:fsd_profile:${who}` } }] } } })
});
const presence = (): Raw => ({ url: 'https://www.linkedin.com/voyager/api/messaging/dash/presenceStatuses', status: 200, fromServiceWorker: false, body: JSON.stringify({ data: { results: { [`urn:li:fsd_profile:${R}`]: { available: true } } } }) });

const evaluate = (raws: Raw[], recipient = R) => evaluateComposeEvidence(raws.map((r) => reduceComposeResponse(r, recipient)).filter((x): x is ObservedComposeResponse => x !== null), recipient);

describe('evaluateComposeEvidence: the decision matrix', () => {
  it('confirmed new conversation: recipient-bound compose option without a conversation + recipient lookup with 0 -> NEW', () => {
    const r = evaluate([inbox(), composeOption(), lookup({ count: 0 }), presence()]);
    expect(r.verdict).toBe('NEW');
    expect(r.reason).toMatch(/no existing conversation/);
  });

  it('existing-conversation identifier in the compose option -> EXISTING (overrides everything else)', () => {
    expect(evaluate([composeOption({ existing: true }), lookup({ count: 0 })]).verdict).toBe('EXISTING');
    expect(evaluate([composeOption({ existing: true })]).verdict).toBe('EXISTING');
  });

  it('existing conversation returned by the recipient lookup -> EXISTING', () => {
    expect(evaluate([composeOption(), lookup({ count: 1 })]).verdict).toBe('EXISTING');
  });

  it('missing responses -> UNKNOWN (no compose option, no lookup, or nothing at all)', () => {
    expect(evaluate([lookup({ count: 0 })]).verdict).toBe('UNKNOWN');
    expect(evaluate([composeOption()]).verdict).toBe('UNKNOWN');
    expect(evaluate([]).verdict).toBe('UNKNOWN');
    expect(evaluate([inbox(), presence()]).verdict).toBe('UNKNOWN');
  });

  it('failed responses -> UNKNOWN (compose option, lookup, or any conversation payload)', () => {
    expect(evaluate([composeOption({ status: 500 }), lookup()]).verdict).toBe('UNKNOWN');
    expect(evaluate([composeOption(), lookup({ status: 503 })]).verdict).toBe('UNKNOWN');
    expect(evaluate([composeOption(), lookup(), inbox({ status: 429 })]).verdict).toBe('UNKNOWN');
  });

  it('changed response format -> UNKNOWN (no recipientUrns, no composeOptionType, no elements, not JSON)', () => {
    expect(evaluate([composeOption({ dropUrns: true }), lookup()]).verdict).toBe('UNKNOWN');
    expect(evaluate([composeOption({ dropType: true }), lookup()]).verdict).toBe('UNKNOWN');
    expect(evaluate([composeOption(), lookup({ dropElements: true })]).verdict).toBe('UNKNOWN');
    expect(evaluate([{ ...composeOption(), body: '<html>maintenance</html>' }, lookup()]).verdict).toBe('UNKNOWN');
    expect(evaluate([composeOption(), { ...lookup(), body: null }]).verdict).toBe('UNKNOWN');
  });

  it('wrong recipient -> UNKNOWN (compose option for another member, recipient list that is not exactly ours)', () => {
    expect(evaluate([composeOption({ recipient: OTHER }), lookup()]).verdict).toBe('UNKNOWN');
    expect(evaluate([composeOption({ urns: [`urn:li:fsd_profile:${OTHER}`] }), lookup()]).verdict).toBe('UNKNOWN');
    expect(evaluate([composeOption({ urns: [`urn:li:fsd_profile:${R}`, `urn:li:fsd_profile:${OTHER}`] }), lookup()]).verdict).toBe('UNKNOWN');
    // A lookup for someone else is not a lookup for our recipient at all: ours is still missing.
    expect(evaluate([composeOption(), lookup({ recipient: OTHER })]).verdict).toBe('UNKNOWN');
    // Another member's existing conversation never decides ours.
    expect(evaluate([composeOption({ recipient: OTHER, existing: true }), lookup()]).verdict).toBe('UNKNOWN');
  });

  it('contradictory responses -> EXISTING (duplicates that disagree, lookup vs compose, messages / inbox naming the recipient)', () => {
    expect(evaluate([composeOption(), composeOption({ existing: true }), lookup()]).verdict).toBe('EXISTING');
    expect(evaluate([composeOption(), lookup({ count: 0 }), lookup({ count: 1 })]).verdict).toBe('EXISTING');
    expect(evaluate([composeOption(), lookup(), messages(R)]).verdict).toBe('EXISTING');
    expect(evaluate([composeOption(), lookup(), inbox({ includes: R })]).verdict).toBe('EXISTING');
  });

  it('cached responses -> UNKNOWN (but a cached existing-conversation signal still means EXISTING)', () => {
    expect(evaluate([composeOption({ cached: true }), lookup()]).verdict).toBe('UNKNOWN');
    expect(evaluate([composeOption(), lookup({ cached: true })]).verdict).toBe('UNKNOWN');
    expect(evaluate([composeOption({ cached: true, existing: true }), lookup()]).verdict).toBe('EXISTING');
  });

  it('unrelated responses naming the recipient (presence) are not evidence either way', () => {
    expect(evaluate([composeOption(), lookup(), presence()]).verdict).toBe('NEW');
    expect(reduceComposeResponse(presence(), R)).toBeNull();
  });

  it('no usable recipient id -> UNKNOWN; composeRecipientId only accepts a real recipient parameter', () => {
    expect(evaluate([composeOption(), lookup()], '').verdict).toBe('UNKNOWN');
    expect(composeRecipientId(`https://www.linkedin.com/messaging/compose/?profileUrn=x&recipient=${R}&interop=msgOverlay`)).toBe(R);
    expect(composeRecipientId('https://www.linkedin.com/messaging/compose/')).toBeNull();
    expect(composeRecipientId('/messaging/compose/?recipient=short')).toBeNull();
    expect(composeRecipientId(null)).toBeNull();
  });

  it('privacy: a reduced observation holds no body, text, name, URN or recipient id - only facts', () => {
    const reduced = [composeOption({ existing: true }), lookup({ count: 2 }), inbox({ includes: R }), messages(R)].map((r) => reduceComposeResponse(r, R));
    const serialized = JSON.stringify(reduced);
    expect(serialized).not.toContain(R);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain('urn:li');
    expect(serialized).not.toContain('2-SYNTHETIC');
    for (const r of reduced) {
      for (const value of Object.values(r!)) expect(['string', 'number', 'boolean', 'object'].includes(typeof value) && (typeof value !== 'string' || ['COMPOSE_OPTION', 'RECIPIENT_LOOKUP', 'CONVERSATIONS', 'MESSAGES'].includes(value))).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------

class FakeResponsePage implements ResponseSource {
  readonly listeners = new Set<(r: ObservableResponse) => void>();
  on(_event: 'response', listener: (r: ObservableResponse) => void): void {
    this.listeners.add(listener);
  }
  off(_event: 'response', listener: (r: ObservableResponse) => void): void {
    this.listeners.delete(listener);
  }
  emit(raw: Raw, text?: () => Promise<string>): void {
    const response: ObservableResponse = { url: () => raw.url, status: () => raw.status, fromServiceWorker: () => raw.fromServiceWorker, text: text ?? (async () => raw.body ?? '') };
    for (const l of [...this.listeners]) l(response);
  }
  // Minimal Page surface for the provider's tracer.
  url(): string {
    return 'https://www.linkedin.com/messaging/compose/';
  }
  isClosed(): boolean {
    return false;
  }
  frames(): unknown[] {
    return [];
  }
  mainFrame(): null {
    return null;
  }
}

describe('ComposeEvidenceRecorder: passive, recipient-bound, always detached', () => {
  it('attaches exactly one listener and detach removes it (idempotent); responses after detach are ignored', async () => {
    const page = new FakeResponsePage();
    const rec = new ComposeEvidenceRecorder(page, R);
    expect(page.listeners.size).toBe(1);
    page.emit(composeOption());
    await new Promise((r) => setTimeout(r, 0)); // its body has been read
    rec.detach();
    rec.detach();
    expect(page.listeners.size).toBe(0);
    expect(rec.isAttached).toBe(false);
    page.emit(lookup());
    expect((await rec.evaluate()).verdict).toBe('UNKNOWN'); // the lookup arrived after detach: missing
    expect(rec.snapshot().map((s) => s.kind)).toEqual(['COMPOSE_OPTION']);
  });

  it('a body that finishes reading only after detach is dropped (nothing is recorded once the operation ended)', async () => {
    const page = new FakeResponsePage();
    const rec = new ComposeEvidenceRecorder(page, R);
    page.emit(composeOption());
    rec.detach(); // before the body read completed
    await new Promise((r) => setTimeout(r, 0));
    expect(rec.snapshot()).toEqual([]);
  });

  it('ignores responses that are not messaging evidence', async () => {
    const page = new FakeResponsePage();
    const rec = new ComposeEvidenceRecorder(page, R);
    page.emit(presence());
    page.emit({ url: 'https://www.linkedin.com/voyager/api/voyagerPremiumDashFeatureAccess', status: 200, fromServiceWorker: false, body: '{}' });
    await rec.evaluate();
    expect(rec.snapshot()).toEqual([]);
    rec.detach();
  });

  it('a body that cannot be read is recorded as unrecognized -> UNKNOWN', async () => {
    const page = new FakeResponsePage();
    const rec = new ComposeEvidenceRecorder(page, R);
    page.emit(composeOption(), async () => {
      throw new Error('body unavailable');
    });
    page.emit(lookup());
    expect((await rec.evaluate()).verdict).toBe('UNKNOWN');
    rec.detach();
  });

  it('waits (bounded) for bodies still being read; a read still pending at the deadline -> UNKNOWN', async () => {
    const page = new FakeResponsePage();
    const rec = new ComposeEvidenceRecorder(page, R);
    let release!: (body: string) => void;
    page.emit(composeOption(), () => new Promise<string>((r) => (release = r)));
    page.emit(lookup());
    const pending = rec.evaluate(50);
    expect((await pending).verdict).toBe('UNKNOWN');
    release(composeOption().body!);
    await new Promise((r) => setTimeout(r, 0));
    expect((await rec.evaluate(50)).verdict).toBe('NEW');
    rec.detach();
  });
});

describe('settle step: an existing-conversation verdict overrides an empty page', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-26T10:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());
  const wait = async (ms: number): Promise<void> => void vi.setSystemTime(Date.now() + ms);
  const empty = async (): Promise<ThreadReadOutcome> => ({ kind: 'empty', shownName: 'Jane Doe', isNew: true, threadUrl: null });

  it('empty page + "existing" -> EXISTING_CONVERSATION with no messages and settled=false (history exists but was not read)', async () => {
    const r = await settleThreadHistory(empty, wait, undefined, async () => ({ verified: false, existing: true, reason: 'LinkedIn reported an existing conversation' }));
    expect(r.outcome).toBe('EXISTING_CONVERSATION');
    expect(r.messages).toEqual([]);
    expect(r.settled).toBe(false);
    expect(r.emptyEvidence).toMatch(/existing conversation/);
  });

  it('empty page + "NEW" -> EMPTY_VERIFIED; a message on the confirming read still wins', async () => {
    expect((await settleThreadHistory(empty, wait, undefined, async () => ({ verified: true, evidence: 'new' }))).outcome).toBe('EMPTY_VERIFIED');
    let verified = false;
    const late = async (): Promise<ThreadReadOutcome> => (verified ? { kind: 'messages', shownName: 'Jane Doe', isNew: false, threadUrl: null, messages: [{ direction: 'inbound', text: 'hi', sentAt: null }] } : empty());
    const r = await settleThreadHistory(late, wait, undefined, async () => {
      verified = true;
      return { verified: true, evidence: 'new' };
    });
    expect(r.outcome).toBe('EXISTING_CONVERSATION');
  });
});

// ---------------------------------------------------------------------------

const START = Date.parse('2026-10-26T10:00:00.000Z');
const CONNECTED: LinkedInAccountStateResult = { state: 'CONNECTED', isAuthenticated: true, currentUrl: 'https://www.linkedin.com/messaging/compose/', reason: 'test', detectedAt: '2026-10-26T10:00:00.000Z' };
const inboundEvent = (text: string): RawThreadEvent => ({ senderName: 'Jane Doe', senderHref: null, dateText: null, timeText: null, datetime: null, text });

/**
 * The REAL provider send/read paths, with the browser replaced: the page is a
 * FakeResponsePage, thread reads are scripted, and openVerifiedConversationSteps
 * is stubbed to do what the real one does with evidence - create the recorder
 * (through the real seam) before the compose route "loads", then let LinkedIn's
 * responses arrive.
 */
class EvidenceProvider extends LinkedInBrowserProvider {
  clock = START;
  readonly page = new FakeResponsePage();
  timeline: (elapsedMs: number) => RawThreadEvent[] = () => [];
  /** LinkedIn's responses for this compose (emitted when the compose route "loads"). */
  responses: Raw[] = [];
  /** Simulates the legacy click path: no compose URL, so no recorder. */
  clickPath = false;
  /** Make the open fail (or throw) after the recorder was created. */
  openOutcome: 'ok' | 'fail' | 'throw' = 'ok';
  composerReached = 0;
  constructor() {
    super({ profileDir: 'unused', getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 1000 }), onBrowserClosed: () => undefined });
    const self = this as unknown as Record<string, unknown>;
    self.openVerifiedConversationSteps = async (_target: unknown, _tracer: unknown, holder: { recorder: ComposeEvidenceRecorder | null }) => {
      if (!this.clickPath) holder.recorder = this.createComposeEvidence(this.page as never, R);
      for (const r of this.responses) this.page.emit(r);
      if (this.openOutcome === 'throw') throw new Error('navigation exploded');
      if (this.openOutcome === 'fail') return { ok: false, result: { outcome: 'FAILED', code: 'COMPOSER_NOT_FOUND', accountState: 'CONNECTED', message: 'no composer' } };
      return { ok: true, page: this.page, scope: this.page, composer: {}, container: null, state: CONNECTED, headerName: 'Jane Doe', isNewConversation: true, participantHrefs: [], evidence: holder.recorder };
    };
    self.safeInspect = async () => CONNECTED;
    self.verifyConversationHeader = async () => ({ ok: true, message: 'ok', shownName: 'Jane Doe', isNew: true, participantHrefs: [] });
    self.readThreadEvents = async () => {
      this.clock += 400;
      return this.timeline(this.clock - START);
    };
    self.threadUrl = async () => null;
    self.detectDisplayTimeZone = async () => 'Asia/Dubai';
    self.clearComposer = async () => undefined;
    self.closeConversationOverlay = async () => undefined;
    self.composerSurface = () => {
      this.composerReached++;
      throw new Error('COMPOSER_REACHED');
    };
  }
  protected override async pause(ms: number): Promise<void> {
    this.clock += ms;
  }
}

describe('provider: only recipient-bound NEW evidence + an empty page authorizes a FIRST_MESSAGE', () => {
  let p: EvidenceProvider;
  const target = { profileUrl: 'https://www.linkedin.com/in/jane-doe-123', expectedFullName: 'Jane Doe', expectedFirstName: 'Jane' };
  beforeEach(() => {
    p = new EvidenceProvider();
    vi.spyOn(Date, 'now').mockImplementation(() => p.clock);
  });
  afterEach(() => vi.restoreAllMocks());

  it('confirmed new conversation: the send proceeds to the composer (EMPTY_VERIFIED), and the listener is removed afterwards', async () => {
    p.responses = [inbox(), composeOption(), lookup({ count: 0 })];
    await expect(p.sendMessage(target, 'Hi Jane', 'fp', { mode: 'FIRST_MESSAGE' })).rejects.toThrow('COMPOSER_REACHED');
    expect(p.composerReached).toBe(1);
    expect(p.page.listeners.size).toBe(0);
  });

  it('connection-42 reproduction: empty page + LinkedIn reports an existing conversation -> EXISTING_CONVERSATION, nothing typed', async () => {
    p.responses = [composeOption({ existing: true })];
    const r = await p.sendMessage(target, 'Hi', 'fp', { mode: 'FIRST_MESSAGE' });
    expect(r).toMatchObject({ outcome: 'BLOCKED', code: 'EXISTING_CONVERSATION' });
    expect(p.composerReached).toBe(0);
    expect(p.page.listeners.size).toBe(0);
    expect(r.trace?.some((t) => t.step === '5b:history:compose-evidence' && (t.detail as { verdict: string }).verdict === 'EXISTING')).toBe(true);
  });

  it('missing / late evidence (nothing arrived in time) -> CONVERSATION_EMPTY_UNVERIFIED', async () => {
    p.responses = [];
    const r = await p.sendMessage(target, 'Hi', 'fp', { mode: 'FIRST_MESSAGE' });
    expect(r).toMatchObject({ outcome: 'BLOCKED', code: 'CONVERSATION_EMPTY_UNVERIFIED' });
    p.page.emit(composeOption()); // arriving after the decision changes nothing: the listener is gone
    expect(p.composerReached).toBe(0);
    expect(p.page.listeners.size).toBe(0);
  });

  it('wrong recipient, failed or cached evidence -> CONVERSATION_EMPTY_UNVERIFIED', async () => {
    for (const responses of [[composeOption({ recipient: OTHER }), lookup()], [composeOption({ status: 500 }), lookup()], [composeOption({ cached: true }), lookup()]]) {
      p = new EvidenceProvider();
      vi.spyOn(Date, 'now').mockImplementation(() => p.clock);
      p.responses = responses;
      const r = await p.sendMessage(target, 'Hi', 'fp', { mode: 'FIRST_MESSAGE' });
      expect(r.code).toBe('CONVERSATION_EMPTY_UNVERIFIED');
      expect(p.composerReached).toBe(0);
    }
  });

  it('click-navigation fallback (no compose URL, no recorder) can never be EMPTY_VERIFIED', async () => {
    p.clickPath = true;
    p.responses = [composeOption(), lookup({ count: 0 })]; // even perfect evidence is not observed without a bound recorder
    const r = await p.sendMessage(target, 'Hi', 'fp', { mode: 'FIRST_MESSAGE' });
    expect(r).toMatchObject({ outcome: 'BLOCKED', code: 'CONVERSATION_EMPTY_UNVERIFIED' });
    expect(p.composerReached).toBe(0);
  });

  for (const appearsAtMs of [1_700, 2_100, 3_600, 10_000]) {
    it(`late-loading messages at ${appearsAtMs / 1000} s beat NEW evidence -> EXISTING_CONVERSATION`, async () => {
      p.responses = [composeOption(), lookup({ count: 0 })];
      p.timeline = (elapsed) => (elapsed >= appearsAtMs ? [inboundEvent('Hello again')] : []);
      const r = await p.sendMessage(target, 'Hi', 'fp', { mode: 'FIRST_MESSAGE' });
      expect(r).toMatchObject({ outcome: 'BLOCKED', code: 'EXISTING_CONVERSATION' });
      expect(p.composerReached).toBe(0);
    });
  }

  it('FOLLOW_UP with existing evidence but nothing rendered still fails closed (NO_EXISTING_CONVERSATION)', async () => {
    p.responses = [composeOption({ existing: true })];
    const r = await p.sendMessage(target, 'Following up', 'fp', { mode: 'FOLLOW_UP', expectedLastOutboundText: 'Hi Jane' });
    expect(r).toMatchObject({ outcome: 'BLOCKED', code: 'NO_EXISTING_CONVERSATION' });
    expect(p.page.listeners.size).toBe(0);
  });

  it('listener cleanup on a failed open and on an exception during the open', async () => {
    p.openOutcome = 'fail';
    const failed = await p.sendMessage(target, 'Hi', 'fp', { mode: 'FIRST_MESSAGE' });
    expect(failed.outcome).toBe('FAILED');
    expect(p.page.listeners.size).toBe(0);

    p = new EvidenceProvider();
    p.openOutcome = 'throw';
    await expect(p.getConversationHistory(target)).rejects.toThrow('navigation exploded');
    expect(p.page.listeners.size).toBe(0);
  });

  it('history read: existing evidence + empty page -> emptiness EXISTING_CONVERSATION, found=false, settled=false; listener removed', async () => {
    p.responses = [composeOption({ existing: true })];
    const h = await p.getConversationHistory(target);
    expect(h.ok).toBe(true);
    if (!h.ok) return;
    expect(h.emptiness).toBe('EXISTING_CONVERSATION');
    expect(h.found).toBe(false);
    expect(h.settled).toBe(false);
    expect(p.page.listeners.size).toBe(0);
  });

  it('history read: NEW evidence + empty page -> EMPTY_VERIFIED (settled)', async () => {
    p.responses = [composeOption(), lookup({ count: 0 })];
    const h = await p.getConversationHistory(target);
    expect(h.ok && h.emptiness).toBe('EMPTY_VERIFIED');
    expect(h.ok && h.settled).toBe(true);
    expect(p.page.listeners.size).toBe(0);
  });
});

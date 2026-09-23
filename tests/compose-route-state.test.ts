import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyAccountState, type PageSignals } from '../src/core/linkedin/account-state';
import { LinkedInBrowserProvider, SendTracer } from '../src/core/linkedin/LinkedInBrowserProvider';
import { decideComposerPrefill } from '../src/core/linkedin/linkedin-dom';
import { connect, createHarness, FakeGroq, JANE, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';

const NOW = new Date('2026-09-15T07:39:40Z');
const COMPOSE_URL = 'https://www.linkedin.com/messaging/thread/new/?recipient=ACoAA_TEST_CONTACT';
const base: PageSignals = { url: COMPOSE_URL, hasLoginForm: false, hasAuthenticatedNav: false, hasCaptchaWidget: false, hasVerificationCodeInput: false, alertText: '', visibleText: '', title: 'linkedin' };
/** Exactly what the live compose route exposed once its header had hydrated (3 s after load). */
const HYDRATED: PageSignals = { ...base, hasAuthenticatedNav: true, authenticatedSignals: ['messaging', 'notifications', 'mynetwork', 'me', 'jobs', 'legacy-global-nav'], title: '(10) messaging | linkedin' };
/** ... and what it exposed immediately after `load`, before the header existed (the moment the failed send inspected it). */
const HYDRATING: PageSignals = { ...base, hasAuthenticatedNav: false, authenticatedSignals: [], title: 'linkedin' };

describe('account state on the full-page new-message compose route (/messaging/thread/new/?recipient=...)', () => {
  it('authenticated feed / profile / existing thread / compose route with positive nav evidence -> CONNECTED', () => {
    for (const url of ['https://www.linkedin.com/feed/', 'https://www.linkedin.com/in/alex-morgan-test-123/', 'https://www.linkedin.com/messaging/thread/2-abc==/', COMPOSE_URL, 'https://www.linkedin.com/messaging/compose/?profileUrn=urn%3Ali%3Afsd_profile%3AACoAA_TEST&recipient=ACoAA_TEST&interop=msgOverlay']) {
      const r = classifyAccountState({ ...HYDRATED, url }, NOW);
      expect(r.state, url).toBe('CONNECTED');
      expect(r.reason).toMatch(/Authenticated navigation on a member page \(messaging, notifications, mynetwork, me/);
    }
  });

  it('the same compose URL without authenticated evidence is NOT CONNECTED (UNKNOWN, "may still be loading") - the URL alone never counts', () => {
    const r = classifyAccountState(HYDRATING, NOW);
    expect(r.state).toBe('UNKNOWN');
    expect(r.isAuthenticated).toBe(false);
    expect(r.reason).toMatch(/no credible authenticated navigation/);
    // Supportive-only signals are not enough either.
    expect(classifyAccountState({ ...HYDRATING, authenticatedSignals: ['jobs', 'home'] }, NOW).state).toBe('UNKNOWN');
  });

  it('challenge states on / around the compose route keep precedence: checkpoint, captcha, verification, restriction, suspicious activity', () => {
    expect(classifyAccountState({ ...HYDRATED, url: 'https://www.linkedin.com/checkpoint/challenge/AgF...' }, NOW).state).toBe('CHECKPOINT');
    expect(classifyAccountState({ ...HYDRATED, url: 'https://www.linkedin.com/checkpoint/authentication/verify' }, NOW).state).toBe('CHECKPOINT');
    expect(classifyAccountState({ ...HYDRATED, url: 'https://www.linkedin.com/checkpoint/lg/login-submit' }, NOW).state).toBe('LOGIN_REQUIRED');
    expect(classifyAccountState({ ...HYDRATED, hasCaptchaWidget: true }, NOW).state).toBe('CAPTCHA');
    expect(classifyAccountState({ ...HYDRATING, hasCaptchaWidget: true }, NOW).state).toBe('CAPTCHA');
    expect(classifyAccountState({ ...HYDRATED, hasVerificationCodeInput: true }, NOW).state).toBe('VERIFICATION_REQUIRED');
    expect(classifyAccountState({ ...HYDRATED, alertText: 'your account has been temporarily restricted' }, NOW).state).toBe('TEMPORARILY_RESTRICTED');
    expect(classifyAccountState({ ...HYDRATED, alertText: 'we noticed some unusual activity on your account' }, NOW).state).toBe('SUSPICIOUS_ACTIVITY');
    expect(classifyAccountState({ ...HYDRATED, hasLoginForm: true }, NOW).state).toBe('LOGIN_REQUIRED');
  });
});

/**
 * Reproduces the live failure: the provider inspected the compose page once,
 * ~2 s after navigation, while its header was still hydrating -> UNKNOWN ->
 * the send was stopped although the account was authenticated. The gating
 * inspection now settles (re-polls UNKNOWN on a member URL for up to 8 s);
 * it still blocks when the page never hydrates and returns challenge states
 * at once.
 */
class ScriptedProvider extends LinkedInBrowserProvider {
  script: PageSignals[] = [];
  inspections = 0;
  pauses: number[] = [];
  clock = Date.parse('2026-09-15T07:39:40Z');
  protected override async pause(ms: number): Promise<void> {
    this.pauses.push(ms);
    this.clock += ms; // the settle deadline is wall-clock based; advance it without sleeping
  }
  protected override async collectSignals(): Promise<PageSignals> {
    this.inspections++;
    return this.script[Math.min(this.inspections - 1, this.script.length - 1)];
  }
  async settled(): Promise<{ state: string; reason: string }> {
    // @ts-expect-error - private
    return this.safeInspectSettled({ url: () => COMPOSE_URL } as never);
  }
  async settledTraced(tracer: SendTracer, step: string, fakePage: unknown): Promise<{ state: string; reason: string }> {
    // @ts-expect-error - private
    return this.safeInspectSettled(fakePage as never, tracer, step);
  }
  async single(): Promise<{ state: string }> {
    // @ts-expect-error - private
    return this.safeInspect({ url: () => COMPOSE_URL } as never);
  }
}

describe('provider gating inspection settles on a hydrating member page (regression for LINKEDIN_STATE_UNKNOWN right before submission)', () => {
  const make = (): ScriptedProvider => {
    const p = new ScriptedProvider({ profileDir: 'unused', getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 1000 }), onBrowserClosed: () => undefined });
    vi.spyOn(Date, 'now').mockImplementation(() => p.clock);
    return p;
  };
  afterEach(() => vi.restoreAllMocks());

  it('single-shot inspection at t=0 reports UNKNOWN (the old behaviour); the settled inspection waits for the header and reports CONNECTED', async () => {
    const p = make();
    p.script = [HYDRATING, HYDRATING, HYDRATING, HYDRATED];
    expect((await p.single()).state).toBe('UNKNOWN');
    p.inspections = 0;
    const r = await p.settled();
    expect(r.state).toBe('CONNECTED');
    expect(r.reason).toMatch(/messaging, notifications, mynetwork, me/);
    expect(p.inspections).toBe(4);
    expect(p.pauses).toEqual([1000, 1000, 1000]);
  });

  it('a page that never hydrates still blocks: UNKNOWN after the settle window (never CONNECTED from the URL)', async () => {
    const p = make();
    p.script = [HYDRATING];
    const r = await p.settled();
    expect(r.state).toBe('UNKNOWN');
    expect(p.inspections).toBe(9); // initial + 8 x 1 s re-polls, then it gives up and blocks
    expect(p.pauses.reduce((a, b) => a + b, 0)).toBe(8000);
  });

  it('challenge / login states are returned immediately without waiting', async () => {
    for (const [signals, expected] of [
      [{ ...HYDRATING, hasCaptchaWidget: true }, 'CAPTCHA'],
      [{ ...HYDRATING, url: 'https://www.linkedin.com/checkpoint/challenge/x' }, 'CHECKPOINT'],
      [{ ...HYDRATING, hasVerificationCodeInput: true }, 'VERIFICATION_REQUIRED'],
      [{ ...HYDRATING, hasLoginForm: true }, 'LOGIN_REQUIRED']
    ] as [PageSignals, string][]) {
      const p = make();
      p.script = [signals, HYDRATED];
      expect((await p.settled()).state).toBe(expected);
      expect(p.inspections).toBe(1);
      expect(p.pauses).toEqual([]);
    }
  });
});

describe('production send trace (what the activity log records for a blocked attempt)', () => {
  it('records every pre-submit settle poll with timestamp, URL (query stripped), page identity, state, reason and signals', async () => {
    const p = new ScriptedProvider({ profileDir: 'unused', getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 1000 }), onBrowserClosed: () => undefined });
    vi.spyOn(Date, 'now').mockImplementation(() => p.clock);
    p.script = [HYDRATING, HYDRATING, HYDRATED];
    const fakePage = { url: () => COMPOSE_URL, isClosed: () => false, frames: () => [], mainFrame: () => null };
    const tracer = new SendTracer(() => [fakePage as never]);
    const r = await p.settledTraced(tracer, '7:pre-submit-state', fakePage);
    expect(r.state).toBe('CONNECTED');
    expect(tracer.entries.map((e) => e.step)).toEqual(['7:pre-submit-state:poll0', '7:pre-submit-state:poll1', '7:pre-submit-state:poll2']);
    expect(tracer.entries.map((e) => e.detail?.state)).toEqual(['UNKNOWN', 'UNKNOWN', 'CONNECTED']);
    expect(tracer.entries[0].detail).toMatchObject({ reason: expect.stringMatching(/no credible authenticated navigation/), authenticatedSignals: [], hasAuthenticatedNav: false, hasCaptchaWidget: false, hasLoginForm: false });
    expect(tracer.entries[2].detail).toMatchObject({ authenticatedSignals: expect.arrayContaining(['messaging', 'me']), hasAuthenticatedNav: true });
    expect(tracer.entries[0].url).toBe('https://www.linkedin.com/messaging/thread/new/'); // query (recipient id) stripped
    expect(tracer.entries[0]).toMatchObject({ pageIndex: 0, pageCount: 1, pageClosed: false });
    expect(tracer.entries[2].elapsedMs).toBe(2000);
    expect(JSON.stringify(tracer.entries)).not.toMatch(/ACoAA_TEST_CONTACT|cookie|token/i);
    vi.restoreAllMocks();
  });

  it('a UNKNOWN block carries the classifier reason and path in its message, and the trace reaches the activity log with lock/campaign context', async () => {
    const h = createHarness();
    await connect(h);
    const id = await prospectWithDraft(h);
    const trace = [
      { step: '6:composer-ready', at: '2026-09-15T08:17:12.000Z', elapsedMs: 30_000, url: 'https://www.linkedin.com/messaging/thread/new/', pageIndex: 0, pageCount: 1, pageClosed: false, detail: { composerScope: 'page' } },
      { step: '7:pre-submit-state:poll0', at: '2026-09-15T08:17:13.000Z', elapsedMs: 31_000, url: 'https://www.linkedin.com/messaging/thread/new/', pageIndex: 0, pageCount: 1, pageClosed: false, detail: { state: 'UNKNOWN', reason: 'Member URL but no credible authenticated navigation was found (page may still be loading).', authenticatedSignals: [] } }
    ];
    h.provider.sendScript = () => ({ outcome: 'BLOCKED', code: 'LINKEDIN_STATE_UNKNOWN', accountState: 'UNKNOWN', message: 'LinkedIn state was UNKNOWN right before submission; the send was stopped. (Member URL but no credible authenticated navigation was found (page may still be loading). at https://www.linkedin.com/messaging/thread/new/)', trace });
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('BLOCKED');
    expect(r.message).toMatch(/no credible authenticated navigation/);
    const entry = h.ctx.activity.forEntity('prospect', id).find((a) => a.action === 'SEND_TRACE')!;
    expect(entry).toBeDefined();
    expect(entry.metadata).toMatchObject({ code: 'LINKEDIN_STATE_UNKNOWN', lockHolder: 'manual:FIRST_MESSAGE', campaignStatus: null, schedulerHalted: false, trace });
    expect(h.ctx.messageRepo.currentFirstMessage(id)?.status).toBe('draft');
    await h.cleanup();
  });
});

describe('populated-composer protection (decideComposerPrefill)', () => {
  const DRAFT = 'Hi Munea, we’re connected here but haven’t had a chance to say hello. I see you’re an architect and area sales manager. How are things going for you?';
  it('empty composer -> type; exact draft already present -> prepared (never typed twice); anything else -> mismatch (block, never append)', () => {
    expect(decideComposerPrefill('', DRAFT)).toBe('empty');
    expect(decideComposerPrefill('   \n', DRAFT)).toBe('empty');
    expect(decideComposerPrefill(DRAFT, DRAFT)).toBe('prepared');
    expect(decideComposerPrefill(`  ${DRAFT.replace(/\s+/g, '  ')} ${String.fromCharCode(0xa0)}`, DRAFT)).toBe('prepared'); // whitespace / nbsp differences only
    expect(decideComposerPrefill(`${DRAFT}\n${DRAFT}`, DRAFT)).toBe('mismatch'); // a duplicate copy is not "prepared"
    expect(decideComposerPrefill('Hi Munea, different text', DRAFT)).toBe('mismatch');
    expect(decideComposerPrefill(`${DRAFT} extra`, DRAFT)).toBe('mismatch');
  });
});

describe('send-path guarantees around the retry (fake provider, real service)', () => {
  let h: Harness;
  beforeEach(async () => {
    h = createHarness();
    await connect(h);
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('UNKNOWN state from the provider blocks the send and marks the draft blocked (still sendable later), nothing counted, no retry', async () => {
    const id = await prospectWithDraft(h);
    h.provider.stateDuringSend = 'UNKNOWN';
    h.provider.sendScript = () => h.provider.blocked('LINKEDIN_CHECKPOINT');
    // The fake cannot emit LINKEDIN_STATE_UNKNOWN directly; emulate the provider stopping with an UNKNOWN account state.
    h.provider.sendScript = () => ({ outcome: 'BLOCKED', code: 'LINKEDIN_STATE_UNKNOWN', accountState: 'UNKNOWN', message: 'LinkedIn state was UNKNOWN right before submission; the send was stopped.' });
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('BLOCKED');
    expect(r.code).toBe('LINKEDIN_STATE_UNKNOWN');
    const m = h.ctx.messageRepo.currentFirstMessage(id)!;
    expect(m.status).toBe('draft');
    expect(m.submittedAt).toBeNull();
    expect(m.sentAt).toBeNull();
    expect(m.confirmedAt).toBeNull();
    expect(m.errorCode).toBe('LINKEDIN_STATE_UNKNOWN');
    expect(h.provider.sendCalls).toHaveLength(1); // exactly one attempt, no automatic retry
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(0);
    expect(ramp.messagesUncertainToday).toBe(0);
    expect(h.ctx.prospects.get(id).conversationStage).toBe(0);
  });

  it('a mismatching prefilled composer is a BLOCK (nothing typed, nothing sent); a wrong recipient blocks too', async () => {
    const id = await prospectWithDraft(h);
    h.provider.sendScript = () => ({ outcome: 'BLOCKED', code: 'COMPOSER_NOT_EMPTY', accountState: 'CONNECTED', message: 'The composer already contains text that is not this draft; it was left untouched and nothing was sent.' });
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('BLOCKED');
    expect(r.code).toBe('COMPOSER_NOT_EMPTY');
    expect(h.ctx.messageRepo.currentFirstMessage(id)?.status).toBe('draft');
    // A verification block parks the prospect: the next attempt is refused by policy before the browser is touched.
    expect(h.ctx.prospects.get(id).requiresReview).toBe(true);
    h.clock.advance(600_000);
    h.provider.sendScript = () => h.provider.blocked('RECIPIENT_MISMATCH');
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('REQUIRES_REVIEW');
    expect(h.provider.sendCalls).toHaveLength(1);
    h.ctx.prospectRepo.setRequiresReview(id, false, null); // operator review
    const w = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(w.outcome).toBe('BLOCKED');
    expect(w.code).toBe('RECIPIENT_MISMATCH');
    expect(h.ctx.prospects.get(id).requiresReview).toBe(true);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(0);
  });

  it('submit happens at most once: a CONFIRMED send cannot be re-sent (fingerprint / stage / immutability), and UNCERTAIN is never retried', async () => {
    const id = await prospectWithDraft(h);
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).outcome).toBe('CONFIRMED');
    h.clock.advance(600_000);
    for (const trigger of ['manual', 'scheduler'] as const) expect((await h.ctx.sending.sendFirstMessage(id, trigger)).outcome).toBe('BLOCKED');
    expect(h.provider.sendCalls).toHaveLength(1);
    const dupe = h.ctx.messageRepo.currentFirstMessage(id)!;
    expect(h.ctx.messageRepo.findSentWithFingerprint(dupe.sendFingerprint!, -1)?.id).toBe(dupe.id);

    const bob = await prospectWithDraft(h, { ...JANE, linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    h.provider.sendScript = () => h.provider.uncertain();
    expect((await h.ctx.sending.sendFirstMessage(bob, 'manual')).outcome).toBe('UNCERTAIN');
    h.provider.sendScript = () => h.provider.confirmed();
    h.clock.advance(3_600_000);
    expect((await h.ctx.sending.sendFirstMessage(bob, 'manual')).code).toBe('UNCERTAIN_PENDING_REVIEW');
    expect(h.provider.sendCalls).toHaveLength(2);
  });

  it('campaign PAUSED prevents manual Send Now for a member; RUNNING is required for scheduled sends', async () => {
    const id = await prospectWithDraft(h);
    const c = await startCampaign(h, { autoSend: false });
    h.ctx.campaigns.pause(c.id);
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('BLOCKED');
    expect(r.code).toBe('CAMPAIGN_NOT_RUNNING');
    expect(h.provider.sendCalls).toHaveLength(0);
    expect((await h.ctx.sending.sendFirstMessage(id, 'scheduler')).code).toBe('CAMPAIGN_NOT_RUNNING');
    expect((await h.ctx.campaigns.resume(c.id)).ok).toBe(true);
    h.groq.queue.push(FakeGroq.goodDraft()); // unused; keeps the fake queue explicit
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).outcome).toBe('CONFIRMED');
    expect(h.provider.sendCalls).toHaveLength(1);
  });
});

describe('read trace on the real provider (getConversationHistory)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a read that finds the page still unproven (UNKNOWN) fails exactly as before and returns its step trace: every state poll plus the final result', async () => {
    const p = new ScriptedProvider({ profileDir: 'unused', getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 1000 }), onBrowserClosed: () => undefined });
    vi.spyOn(Date, 'now').mockImplementation(() => p.clock);
    // The live canary: the browser was left on a compose page whose authenticated shell never rendered.
    const STUCK = { ...HYDRATING, url: 'https://www.linkedin.com/messaging/compose/' };
    p.script = [STUCK];
    const fakePage = { url: () => STUCK.url, isClosed: () => false, frames: () => [], mainFrame: () => null };
    const internals = p as unknown as { context: unknown; ensurePage: () => Promise<unknown> };
    internals.context = { pages: () => [fakePage] };
    internals.ensurePage = async () => fakePage;

    const r = await p.getConversationHistory({ profileUrl: 'https://www.linkedin.com/in/amol-test-1', expectedFullName: 'Amol Test', expectedFirstName: 'Amol' });
    expect(r).toMatchObject({ ok: false, code: 'LINKEDIN_STATE_UNKNOWN', accountState: 'UNKNOWN' });
    expect(r.ok ? '' : r.message).toMatch(/before navigating to the profile.*no credible authenticated navigation/);
    expect(p.inspections).toBe(9); // unchanged 8 s settle window: initial + 8 re-polls, nothing extra for the trace
    const steps = r.trace!.map((e) => e.step);
    expect(steps).toEqual([...Array.from({ length: 9 }, (_, i) => `1:initial-state:poll${i}`), 'history:result']);
    expect(r.trace![0]).toMatchObject({ url: 'https://www.linkedin.com/messaging/compose/', detail: { state: 'UNKNOWN', authenticatedSignals: [], hasAuthenticatedNav: false, title: 'linkedin' } });
    expect(r.trace![9]).toMatchObject({ step: 'history:result', detail: { ok: false, code: 'LINKEDIN_STATE_UNKNOWN', accountState: 'UNKNOWN' } });
    expect(r.trace![8].elapsedMs).toBe(8000);
    expect(JSON.stringify(r.trace)).not.toMatch(/cookie|token|password/i);
  });
});

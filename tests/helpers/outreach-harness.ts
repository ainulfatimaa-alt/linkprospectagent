import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppContext, type AppContextOptions } from '../../src/core/app-context';
import { PhaseNotAvailableError } from '../../src/core/errors';
import { checkFollowUpThread } from '../../src/core/linkedin/followup-thread-check';
import { checkReplyThread } from '../../src/core/linkedin/reply-thread-check';
import type { ThreadHistoryOutcome } from '../../src/core/linkedin/thread-settle';
import type {
  LinkedInConnectionsCursor,
  LinkedInConnectionsPage,
  LinkedInConversationHistory,
  LinkedInProvider,
  LinkedInSendOptions,
  LinkedInSendResult,
  LinkedInSendTarget,
  LinkedInThreadMessage,
  WhatsAppProvider
} from '../../src/core/providers';
import type { LinkedInAccountState, LinkedInAccountStateResult } from '../../src/shared/types/linkedin';
import type { FirstMessageDraft } from '../../src/shared/schemas/outreach.schema';
import type { CampaignRecord } from '../../src/shared/types/campaigns';
import { FakeFacebookProvider } from './fake-facebook';
import { FakeSocialProvider } from './fake-social';

/**
 * Scripted LinkedIn provider for Phase 3 tests: no Playwright, no network.
 * `state` is what every inspection returns; `sendScript` decides what a
 * send does (and records every call so tests can assert single-send).
 */
export class FakeLinkedInProvider implements LinkedInProvider {
  readonly name = 'FakeLinkedInProvider';
  open = false;
  state: LinkedInAccountState = 'CONNECTED';
  /** Optional state to report from inside sendMessage (e.g. a checkpoint mid-send). */
  stateDuringSend: LinkedInAccountState | null = null;
  sendCalls: { target: LinkedInSendTarget; body: string; fingerprint: string; options: LinkedInSendOptions; at: number }[] = [];
  sendScript: (call: { target: LinkedInSendTarget; body: string; fingerprint: string; options: LinkedInSendOptions }) => Promise<LinkedInSendResult> | LinkedInSendResult = () => this.confirmed();
  /** Phase 3.5: the fake "LinkedIn": connections list + per-slug thread histories. */
  connectionsList: { profileUrl: string; fullName: string; headline: string | null }[] = [];
  histories: Record<string, LinkedInThreadMessage[]> = {};
  historyCalls: string[] = [];
  connectionsCalls: { offset: number; batchSize: number }[] = [];
  /** Slugs whose thread read should fail with the given code. */
  historyFailures: Record<string, 'RECIPIENT_MISMATCH' | 'PROFILE_NOT_FOUND' | 'COMPOSER_NOT_FOUND'> = {};
  /** Slugs whose EMPTY history read could not be settled within the bounded window (default true = settled). Ignored when messages are present - finding messages is always decisive. */
  historySettled: Record<string, boolean> = {};
  /**
   * Slugs whose EMPTY thread reads as EMPTY_OBSERVED: nothing seen, but no positive verification (what the real
   * provider reports for every empty thread today). Unlisted empty threads default to EMPTY_VERIFIED, i.e. the fake
   * models a provider that can positively verify emptiness.
   */
  historyUnverifiedEmpty: Record<string, boolean> = {};
  /** Slugs whose EMPTY-looking thread LinkedIn reports as an existing conversation (compose evidence): EXISTING_CONVERSATION with no messages read. */
  historyServerExisting: Record<string, boolean> = {};
  /** When set, thread contents are ALSO enforced by sendMessage (FIRST_MESSAGE blocks on non-empty, FOLLOW_UP requires non-empty + expected text). */
  enforceThreadRules = false;
  /** Resolve this to release an in-flight send (for mutex tests). */
  gate: Promise<void> | null = null;
  onBrowserClosed: ((reason: string) => void) | null = null;
  /** Harness clock so timestamps line up with the injected `now`. */
  now: () => Date = () => new Date();

  result(state: LinkedInAccountState = this.state): LinkedInAccountStateResult {
    return { state, isAuthenticated: state === 'CONNECTED', currentUrl: 'https://www.linkedin.com/feed/', reason: `fake ${state}`, detectedAt: new Date().toISOString() };
  }
  confirmed(): LinkedInSendResult {
    const now = this.now().toISOString();
    return { outcome: 'CONFIRMED', code: 'CONFIRMED', accountState: this.stateDuringSend ?? this.state, threadUrl: 'https://www.linkedin.com/messaging/thread/abc/', submittedAt: now, confirmedAt: now, message: 'fake confirmed' };
  }
  failed(code: 'COMPOSER_NOT_FOUND' | 'MESSAGE_CONTROL_UNAVAILABLE' | 'SEND_REJECTED' = 'COMPOSER_NOT_FOUND'): LinkedInSendResult {
    return { outcome: 'FAILED', code, accountState: this.stateDuringSend ?? this.state, message: `fake ${code}` };
  }
  uncertain(): LinkedInSendResult {
    return { outcome: 'UNCERTAIN', code: 'CONFIRMATION_TIMEOUT', accountState: this.stateDuringSend ?? this.state, submittedAt: this.now().toISOString(), message: 'fake timeout' };
  }
  blocked(code: 'RECIPIENT_MISMATCH' | 'EXISTING_CONVERSATION' | 'LINKEDIN_CHECKPOINT' = 'RECIPIENT_MISMATCH'): LinkedInSendResult {
    return { outcome: 'BLOCKED', code, accountState: this.stateDuringSend ?? this.state, message: `fake ${code}` };
  }

  async initialize(): Promise<void> {
    this.open = true;
  }
  async openLogin(): Promise<LinkedInAccountStateResult> {
    this.open = true;
    return this.result();
  }
  async getAccountState(): Promise<LinkedInAccountStateResult> {
    return this.open ? this.result() : this.result('DISCONNECTED');
  }
  async isLoggedIn(): Promise<boolean> {
    return this.open && this.state === 'CONNECTED';
  }
  isBrowserOpen(): boolean {
    return this.open;
  }
  async close(): Promise<void> {
    this.open = false;
  }
  async sendMessage(target: LinkedInSendTarget, body: string, fingerprint: string, options: LinkedInSendOptions): Promise<LinkedInSendResult> {
    this.sendCalls.push({ target, body, fingerprint, options, at: this.now().getTime() });
    if (this.gate) await this.gate;
    if (this.enforceThreadRules) {
      const slug = target.profileUrl.replace('https://www.linkedin.com/in/', '');
      const thread = this.histories[slug] ?? [];
      const emptiness = this.emptinessFor(slug, thread);
      if (emptiness === 'UNKNOWN') return { outcome: 'BLOCKED', code: 'CONVERSATION_HISTORY_UNCLEAR', accountState: this.state, message: 'fake unsettled history' };
      if (options.mode === 'FIRST_MESSAGE' && (thread.length > 0 || emptiness === 'EXISTING_CONVERSATION')) return this.blocked('EXISTING_CONVERSATION');
      if (options.mode === 'FIRST_MESSAGE' && emptiness !== 'EMPTY_VERIFIED') return { outcome: 'BLOCKED', code: 'CONVERSATION_EMPTY_UNVERIFIED', accountState: this.state, message: 'fake unverified empty thread' };
      if (options.mode === 'FOLLOW_UP') {
        const check = checkFollowUpThread(thread, options.expectedLastOutboundText);
        if (!check.ok) return { outcome: 'BLOCKED', code: check.code, accountState: this.state, message: `fake ${check.code}`, observedThread: thread, threadUrl: `https://www.linkedin.com/messaging/thread/${slug}/` };
      }
      if (options.mode === 'REPLY') {
        // Same send-time rule the real provider applies: the inbound being answered must still be the last message.
        const check = checkReplyThread(thread, options.expectedLastInboundText);
        if (!check.ok) return { outcome: 'BLOCKED', code: check.code, accountState: this.state, message: `fake ${check.code}`, observedThread: thread, threadUrl: `https://www.linkedin.com/messaging/thread/${slug}/` };
      }
    }
    return this.sendScript({ target, body, fingerprint, options });
  }
  async getExistingConnections(cursor: LinkedInConnectionsCursor | null, batchSize: number): Promise<LinkedInConnectionsPage> {
    const offset = cursor?.offset ?? 0;
    this.connectionsCalls.push({ offset, batchSize });
    if (!this.open) return { ok: false, code: 'BROWSER_CLOSED', accountState: 'DISCONNECTED', message: 'closed' };
    if (this.state !== 'CONNECTED') return { ok: false, code: 'LINKEDIN_CHECKPOINT', accountState: this.state, message: `fake ${this.state}` };
    const items = this.connectionsList.slice(offset, offset + batchSize);
    const end = offset + items.length >= this.connectionsList.length;
    return { ok: true, items, nextCursor: end ? null : { offset: offset + items.length, lastSlug: items[items.length - 1]?.profileUrl.split('/in/')[1] ?? null }, accountState: this.state };
  }
  async getConversationHistory(target: LinkedInSendTarget): Promise<LinkedInConversationHistory> {
    const slug = target.profileUrl.replace('https://www.linkedin.com/in/', '');
    this.historyCalls.push(slug);
    if (!this.open) return { ok: false, code: 'BROWSER_CLOSED', accountState: 'DISCONNECTED', message: 'closed' };
    if (this.state !== 'CONNECTED') return { ok: false, code: 'LINKEDIN_CHECKPOINT', accountState: this.state, message: `fake ${this.state}` };
    const failure = this.historyFailures[slug];
    if (failure) return { ok: false, code: failure, accountState: this.state, message: `fake ${failure}` };
    const messages = this.histories[slug] ?? [];
    const emptiness = this.emptinessFor(slug, messages);
    const settled = (emptiness === 'EXISTING_CONVERSATION' && messages.length > 0) || emptiness === 'EMPTY_VERIFIED';
    return { ok: true, found: messages.length > 0, settled, emptiness, pollsUsed: messages.length > 0 ? 1 : 9, threadUrl: messages.length ? `https://www.linkedin.com/messaging/thread/${slug}/` : null, participantName: target.expectedFullName, messages, displayTimeZone: 'Asia/Dubai', accountState: this.state };
  }
  emptinessFor(slug: string, thread: LinkedInThreadMessage[]): ThreadHistoryOutcome {
    if (thread.length > 0) return 'EXISTING_CONVERSATION';
    if (this.historyServerExisting[slug]) return 'EXISTING_CONVERSATION';
    if (!(this.historySettled[slug] ?? true)) return 'UNKNOWN';
    return this.historyUnverifiedEmpty[slug] ? 'EMPTY_OBSERVED' : 'EMPTY_VERIFIED';
  }
  async getNewReplies(): Promise<never> {
    throw new PhaseNotAvailableError('x', 'Phase 4');
  }
  async getConversation(): Promise<never> {
    throw new PhaseNotAvailableError('x', 'Phase 4');
  }
  async createPost(): Promise<never> {
    throw new PhaseNotAvailableError('x', 'later');
  }
  async publishPost(): Promise<never> {
    throw new PhaseNotAvailableError('x', 'later');
  }
  async getProfile(): Promise<never> {
    throw new PhaseNotAvailableError('x', 'Phase 4');
  }
}

/** Fake Groq endpoint. Queue raw response bodies (strings) or draft objects. */
export class FakeGroq {
  queue: (string | FirstMessageDraft | Record<string, unknown> | { status: number; body: string })[] = [];
  calls: { body: unknown }[] = [];

  /** A sensible default stage-0 (conversation-first) draft for the prospect used in most tests. */
  static goodDraft(overrides: Partial<FirstMessageDraft> = {}): FirstMessageDraft {
    return {
      message: 'Hi Jane, we are connected here but never really had a chance to chat. How are things going on your side these days?',
      openerStyle: 'question',
      approach: 'INDIRECT',
      reasoningSummary: 'Neutral connection acknowledgement (no verified duration) and one open question; no facts beyond the first name were needed.',
      prospectFactsUsed: ['firstName'],
      inferredClaims: [],
      ...overrides
    };
  }

  /** A sensible reply draft: answers the contact, adds no facts, pushes no CTA. */
  static goodReply(message = 'Happy to - the short version is that we help UAE teams keep their outbound consistent. What part is most useful for you?'): { message: string; reasoningSummary: string } {
    return { message, reasoningSummary: 'Answers the question directly and asks one light follow-up; no new facts introduced.' };
  }

  fetch: typeof fetch = async (_url, init) => {
    this.calls.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
    const next = this.queue.shift() ?? FakeGroq.goodDraft();
    if (typeof next === 'object' && 'status' in next && 'body' in next && typeof next.status === 'number') {
      return new Response(String(next.body), { status: next.status, headers: { 'Content-Type': 'application/json' } });
    }
    const content = typeof next === 'string' ? next : JSON.stringify(next);
    const body = { id: 'x', model: 'fake-model', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
}

export interface Harness {
  ctx: AppContext;
  provider: FakeLinkedInProvider;
  groq: FakeGroq;
  clock: { now: Date; set(iso: string): void; advance(ms: number): void };
  dir: string;
  cleanup(): Promise<void>;
  /**
   * Reopen the same database with a fresh context (restart simulation). The startup safety hold always applies; by
   * default the harness then acts as the operator who releases the stop and resumes what was running, so older tests
   * can exercise post-restart behaviour. `{ hold: true }` = exactly what the app does.
   */
  restart(opts?: { hold?: boolean }): AppContext;
}

/** 12:00 Asia/Dubai on the given date = 08:00Z; inside the default 09:00-18:00 active window. */
export const NOON_DUBAI = '2026-09-14T08:00:00.000Z';

export function createHarness(options: { groqKey?: string | null; nowIso?: string; whatsappProviderFactory?: () => WhatsAppProvider; extra?: Partial<AppContextOptions>; /** Keep the production default (emergency stop ON). */ keepEmergencyStop?: boolean } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'lp-p3-'));
  const clock = {
    now: new Date(options.nowIso ?? NOON_DUBAI),
    set(iso: string) {
      this.now = new Date(iso);
    },
    advance(ms: number) {
      this.now = new Date(this.now.getTime() + ms);
    }
  };
  const groq = new FakeGroq();
  let provider!: FakeLinkedInProvider;
  const make = (): AppContext =>
    AppContext.create({
      databasePath: join(dir, 'test.sqlite'),
      linkedinProfileDir: join(dir, 'browser', 'linkedin-profile'),
      env: { groqApiKey: options.groqKey === undefined ? 'gsk_test_key_1234567890' : options.groqKey, groqModel: null },
      groqFetch: groq.fetch,
      now: () => clock.now,
      timers: { setTimeoutFn: (() => 0) as unknown as typeof setTimeout, clearTimeoutFn: () => undefined, waitFn: async () => undefined },
      whatsappProviderFactory: options.whatsappProviderFactory,
      // Never a real browser in tests: scripted Facebook / Instagram / Reddit providers unless a test injects its own.
      facebookProviderFactory: () => new FakeFacebookProvider(),
      instagramProviderFactory: () => new FakeSocialProvider('instagram'),
      redditProviderFactory: () => new FakeSocialProvider('reddit'),
      ...options.extra,
      linkedinProviderFactory: ({ onBrowserClosed }) => {
        provider = new FakeLinkedInProvider();
        provider.onBrowserClosed = onBrowserClosed;
        provider.now = () => clock.now;
        return provider;
      }
    });
  let ctx = make();
  // Production starts with the emergency stop ON; sending tests release it the way an operator does.
  if (!options.keepEmergencyStop) ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');
  const harness: Harness = {
    get ctx() {
      return ctx;
    },
    get provider() {
      return provider;
    },
    groq,
    clock,
    dir,
    async cleanup() {
      await ctx.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
    restart(opts = {}) {
      const released = !ctx.settings.isEmergencyStopOn();
      const running = (ctx.db.prepare(`SELECT id FROM linkedin_campaigns WHERE status = 'RUNNING'`).all() as { id: number }[]).map((r) => r.id);
      ctx.close();
      ctx = make();
      if (!opts.hold) {
        if (released) ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');
        for (const id of running) ctx.db.prepare(`UPDATE linkedin_campaigns SET status = 'RUNNING', paused_at = NULL WHERE id = ?`).run(id);
      }
      return ctx;
    }
  };
  return harness;
}

export const JANE = {
  linkedinProfileUrl: 'https://www.linkedin.com/in/jane-doe-123',
  firstName: 'Jane',
  lastName: 'Doe',
  fullName: 'Jane Doe',
  companyName: 'Acme Fintech',
  jobTitle: 'Head of Growth',
  industry: 'Fintech',
  location: 'Dubai',
  notes: '',
  source: 'manual' as const
};

/** Bring the fake LinkedIn to a CONNECTED, checked state so automation is allowed. */
export async function connect(h: Harness): Promise<void> {
  h.provider.state = 'CONNECTED';
  await h.ctx.linkedinSession.checkConnection();
}

/**
 * Create a campaign containing the given prospects (or every prospect when omitted) and START it through the
 * real lifecycle (LinkedIn health check included; call connect(h) first). Auto-send defaults to the global setting.
 */
export async function startCampaign(h: Harness, opts: { prospectIds?: number[]; autoSend?: boolean; name?: string; activeHoursStart?: string; activeHoursEnd?: string } = {}): Promise<CampaignRecord> {
  const campaign = h.ctx.campaigns.create({
    name: opts.name ?? 'Test campaign',
    autoSendFirstMessage: opts.autoSend ?? h.ctx.settings.get('autoSendFirstMessage'),
    activeHoursStart: opts.activeHoursStart,
    activeHoursEnd: opts.activeHoursEnd
  });
  // Oldest prospect first: membership added_at is wall-clock time, so the insert order must match creation order
  // (a newest-first insert spanning a millisecond boundary used to reorder drafting under load).
  const ids = opts.prospectIds ?? h.ctx.prospects.list({ limit: 500, offset: 0 }).items.map((p) => p.id).sort((a, b) => a - b);
  h.ctx.campaigns.addProspects(campaign.id, ids);
  const result = await h.ctx.campaigns.start(campaign.id);
  if (!result.ok) throw new Error(`campaign did not start: ${result.problems.join(' ')}`);
  return result.campaign;
}

/** Create Jane and draft her first message with the default good draft. */
export async function prospectWithDraft(h: Harness, overrides: Partial<typeof JANE> = {}): Promise<number> {
  const data = { ...JANE, ...overrides };
  if (data.firstName !== 'Jane') {
    h.groq.queue.unshift(FakeGroq.goodDraft({ message: FakeGroq.goodDraft().message.replace('Hi Jane', `Hi ${data.firstName}`) }));
  }
  const p = h.ctx.prospects.create(data);
  await h.ctx.firstMessages.draft(p.id);
  return p.id;
}

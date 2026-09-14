import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppContext } from '../../src/core/app-context';
import { PhaseNotAvailableError } from '../../src/core/errors';
import type { LinkedInProvider, LinkedInSendResult, LinkedInSendTarget } from '../../src/core/providers';
import type { LinkedInAccountState, LinkedInAccountStateResult } from '../../src/shared/types/linkedin';
import type { FirstMessageDraft } from '../../src/shared/schemas/outreach.schema';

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
  sendCalls: { target: LinkedInSendTarget; body: string; fingerprint: string; at: number }[] = [];
  sendScript: (call: { target: LinkedInSendTarget; body: string; fingerprint: string }) => Promise<LinkedInSendResult> | LinkedInSendResult = () => this.confirmed();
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
  async sendMessage(target: LinkedInSendTarget, body: string, fingerprint: string): Promise<LinkedInSendResult> {
    this.sendCalls.push({ target, body, fingerprint, at: this.now().getTime() });
    if (this.gate) await this.gate;
    return this.sendScript({ target, body, fingerprint });
  }
  async getNewConnections(): Promise<never> {
    throw new PhaseNotAvailableError('x', 'Phase 4');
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
  queue: (string | FirstMessageDraft | { status: number; body: string })[] = [];
  calls: { body: unknown }[] = [];

  /** A sensible default draft for the prospect used in most tests. */
  static goodDraft(overrides: Partial<FirstMessageDraft> = {}): FirstMessageDraft {
    return {
      message: 'Hi Jane, I work with founders in Dubai on outbound systems. Your role at Acme Fintech caught my eye - would you be open to comparing notes on how you approach lead qualification?',
      openerStyle: 'question',
      approach: 'INDIRECT',
      reasoningSummary: 'Led with the prospect role and company because those are the only known facts.',
      ...overrides
    };
  }

  fetch: typeof fetch = async (_url, init) => {
    this.calls.push({ body: init?.body ? JSON.parse(String(init.body)) : null });
    const next = this.queue.shift() ?? FakeGroq.goodDraft();
    if (typeof next === 'object' && 'status' in next && 'body' in next) {
      return new Response(next.body, { status: next.status, headers: { 'Content-Type': 'application/json' } });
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
  /** Reopen the same database with a fresh context (restart simulation). */
  restart(): AppContext;
}

/** 12:00 Asia/Dubai on the given date = 08:00Z; inside the default 09:00-18:00 active window. */
export const NOON_DUBAI = '2026-09-14T08:00:00.000Z';

export function createHarness(options: { groqKey?: string | null; nowIso?: string } = {}): Harness {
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
      timers: { setTimeoutFn: (() => 0) as unknown as typeof setTimeout, clearTimeoutFn: () => undefined },
      linkedinProviderFactory: ({ onBrowserClosed }) => {
        provider = new FakeLinkedInProvider();
        provider.onBrowserClosed = onBrowserClosed;
        provider.now = () => clock.now;
        return provider;
      }
    });
  let ctx = make();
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
    restart() {
      ctx.close();
      ctx = make();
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

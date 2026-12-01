import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppContext } from '../src/core/app-context';
import { BrowserError, PhaseNotAvailableError } from '../src/core/errors';
import type { LinkedInProvider } from '../src/core/providers';
import type { LinkedInAccountState, LinkedInAccountStateResult } from '../src/shared/types/linkedin';

/** Scripted fake provider: no Playwright, no network. */
class FakeProvider implements LinkedInProvider {
  readonly name = 'FakeProvider';
  open = false;
  queue: LinkedInAccountState[] = [];
  failLaunch: Error | null = null;
  calls: string[] = [];
  onBrowserClosed: ((reason: string) => void) | null = null;

  private result(state: LinkedInAccountState): LinkedInAccountStateResult {
    return { state, isAuthenticated: state === 'CONNECTED', currentUrl: 'https://www.linkedin.com/feed/', reason: `fake ${state}`, detectedAt: new Date().toISOString() };
  }
  private next(): LinkedInAccountStateResult {
    const s = this.queue.length > 1 ? this.queue.shift()! : (this.queue[0] ?? 'UNKNOWN');
    return this.result(s);
  }
  async initialize(): Promise<void> {
    this.calls.push('initialize');
    if (this.failLaunch) throw this.failLaunch;
    this.open = true;
  }
  async openLogin(): Promise<LinkedInAccountStateResult> {
    this.calls.push('openLogin');
    await this.initialize();
    return this.next();
  }
  async getAccountState(): Promise<LinkedInAccountStateResult> {
    this.calls.push('getAccountState');
    if (!this.open) return this.result('DISCONNECTED');
    return this.next();
  }
  async isLoggedIn(): Promise<boolean> {
    return (await this.getAccountState()).isAuthenticated;
  }
  isBrowserOpen(): boolean {
    return this.open;
  }
  async close(): Promise<void> {
    this.calls.push('close');
    this.open = false;
  }
  simulateUserClosedWindow(): void {
    this.open = false;
    this.onBrowserClosed?.('The LinkedIn browser window was closed.');
  }
  async getExistingConnections(): Promise<never> { throw new PhaseNotAvailableError('x', 'Phase 3.5'); }
  async getConversationHistory(): Promise<never> { throw new PhaseNotAvailableError('x', 'Phase 3.5'); }
  async getNewReplies(): Promise<never> { throw new PhaseNotAvailableError('x', 'Phase 3'); }
  async getConversation(): Promise<never> { throw new PhaseNotAvailableError('x', 'Phase 3'); }
  async sendMessage(): Promise<never> { throw new PhaseNotAvailableError('x', 'Phase 3'); }
  async createPost(): Promise<never> { throw new PhaseNotAvailableError('x', 'later'); }
  async publishPost(): Promise<never> { throw new PhaseNotAvailableError('x', 'later'); }
  async getProfile(): Promise<never> { throw new PhaseNotAvailableError('x', 'Phase 3'); }
}

let dir: string;
let ctx: AppContext;
let fake: FakeProvider;

function create(): AppContext {
  const created = AppContext.create({
    databasePath: join(dir, 'test.sqlite'),
    linkedinProfileDir: join(dir, 'browser', 'linkedin-profile'),
    env: { groqApiKey: null, groqModel: null },
    linkedinProviderFactory: ({ onBrowserClosed }) => {
      fake = new FakeProvider();
      fake.onBrowserClosed = onBrowserClosed;
      return fake;
    }
  });
  // Only a fresh database (default ON) is released; a restart keeps whatever was persisted.
  if (!created.activity.list({ limit: 50, offset: 0 }).items.some((a) => a.action === 'EMERGENCY_STOP_RELEASED')) created.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');
  return created;
}

const actions = (): string[] => ctx.activity.list({ limit: 50, offset: 0, category: 'linkedin' }).items.map((i) => i.action);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lp-session-'));
  ctx = create();
});

afterEach(async () => {
  await ctx.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

describe('LinkedInSessionService', () => {
  it('starts DISCONNECTED with the dedicated profile path', () => {
    const s = ctx.linkedinSession.getStatus();
    expect(s.state).toBe('DISCONNECTED');
    expect(s.browserOpen).toBe(false);
    expect(s.profilePath).toBe(join(dir, 'browser', 'linkedin-profile'));
    expect(s.automationPausedSetting).toBe(false);
  });

  it('openLogin -> LOGIN_REQUIRED starts the watcher; tick -> CONNECTED stops it', async () => {
    fake.queue = ['LOGIN_REQUIRED', 'LOGIN_REQUIRED', 'CONNECTED'];
    const s1 = await ctx.linkedinSession.openLogin();
    expect(s1.state).toBe('LOGIN_REQUIRED');
    expect(s1.loginInProgress).toBe(true);
    expect(s1.browserOpen).toBe(true);
    expect(actions()).toEqual(expect.arrayContaining(['LINKEDIN_BROWSER_OPENED', 'LINKEDIN_LOGIN_REQUIRED']));

    await ctx.linkedinSession.tick(); // still LOGIN_REQUIRED
    expect(ctx.linkedinSession.getStatus().loginInProgress).toBe(true);
    await ctx.linkedinSession.tick(); // CONNECTED
    const s2 = ctx.linkedinSession.getStatus();
    expect(s2.state).toBe('CONNECTED');
    expect(s2.isAuthenticated).toBe(true);
    expect(s2.loginInProgress).toBe(false);
    expect(actions()[0]).toBe('LINKEDIN_CONNECTED');
    expect(ctx.linkedinSession.isAutomationAllowed()).toBe(true);
  });

  it('detects an existing session immediately (persistent profile reuse)', async () => {
    fake.queue = ['CONNECTED'];
    const s = await ctx.linkedinSession.openLogin();
    expect(s.state).toBe('CONNECTED');
    expect(s.loginInProgress).toBe(false);
  });

  it('2FA during the login flow pauses the session but keeps waiting and does not persist pauseAutomation', async () => {
    fake.queue = ['VERIFICATION_REQUIRED', 'CONNECTED'];
    const s1 = await ctx.linkedinSession.openLogin();
    expect(s1.state).toBe('VERIFICATION_REQUIRED');
    expect(s1.sessionPaused).toBe(true);
    expect(s1.loginInProgress).toBe(true);
    expect(s1.automationPausedSetting).toBe(false);
    expect(actions()).toContain('LINKEDIN_VERIFICATION_REQUIRED');

    await ctx.linkedinSession.tick();
    const s2 = ctx.linkedinSession.getStatus();
    expect(s2.state).toBe('CONNECTED');
    expect(s2.sessionPaused).toBe(false);
    expect(actions()).toContain('LINKEDIN_SESSION_RESUMED');
  });

  it('a captcha found by a connection check persists pauseAutomation = true', async () => {
    fake.queue = ['CAPTCHA'];
    const s = await ctx.linkedinSession.checkConnection();
    expect(s.state).toBe('CAPTCHA');
    expect(s.sessionPaused).toBe(true);
    expect(s.automationPausedSetting).toBe(true);
    expect(ctx.settings.get('pauseAutomation')).toBe(true);
    expect(actions()).toEqual(expect.arrayContaining(['LINKEDIN_CAPTCHA_DETECTED', 'LINKEDIN_AUTOMATION_PAUSED']));
    expect(ctx.linkedinSession.isAutomationAllowed()).toBe(false);
  });

  it('a restriction during login stops the watcher and persists the pause', async () => {
    fake.queue = ['TEMPORARILY_RESTRICTED'];
    const s = await ctx.linkedinSession.openLogin();
    expect(s.state).toBe('TEMPORARILY_RESTRICTED');
    expect(s.loginInProgress).toBe(false);
    expect(s.automationPausedSetting).toBe(true);
    expect(actions()).toContain('LINKEDIN_RESTRICTION_DETECTED');
  });

  it('pauseAutomation is never cleared automatically, even after CONNECTED', async () => {
    fake.queue = ['SUSPICIOUS_ACTIVITY'];
    await ctx.linkedinSession.checkConnection();
    expect(ctx.settings.get('pauseAutomation')).toBe(true);
    fake.queue = ['CONNECTED'];
    const s = await ctx.linkedinSession.checkConnection();
    expect(s.state).toBe('CONNECTED');
    expect(s.sessionPaused).toBe(false);
    expect(s.automationPausedSetting).toBe(true);
    expect(ctx.linkedinSession.isAutomationAllowed()).toBe(false);
  });

  it('recovers safely from the live sequence: captcha during login -> login -> feed UNKNOWN -> later check CONNECTED', async () => {
    // What happened on the client machine: a genuine challenge during sign-in paused the session
    // (login-flow: not persisted), then the feed was misread as UNKNOWN so the pause never lifted.
    fake.queue = ['CAPTCHA', 'LOGIN_REQUIRED', 'UNKNOWN', 'UNKNOWN'];
    const s1 = await ctx.linkedinSession.openLogin();
    expect(s1.state).toBe('CAPTCHA');
    expect(s1.sessionPaused).toBe(true);
    expect(s1.sessionPausedReason).toMatch(/captcha/i);
    expect(s1.automationPausedSetting).toBe(false);
    await ctx.linkedinSession.tick(); // LOGIN_REQUIRED
    await ctx.linkedinSession.tick(); // UNKNOWN (feed not recognised)
    const stuck = ctx.linkedinSession.getStatus();
    expect(stuck.state).toBe('UNKNOWN');
    expect(stuck.sessionPaused).toBe(true); // the stale challenge pause is still shown
    expect(ctx.settings.get('pauseAutomation')).toBe(false); // but nothing was persisted

    // With detection fixed, a user-initiated Check Connection sees CONNECTED and lifts ONLY the runtime pause.
    fake.queue = ['CONNECTED'];
    const ok = await ctx.linkedinSession.checkConnection();
    expect(ok.state).toBe('CONNECTED');
    expect(ok.sessionPaused).toBe(false);
    expect(ok.sessionPausedReason).toBeNull();
    expect(ok.loginInProgress).toBe(false);
    expect(ok.automationPausedSetting).toBe(false);
    expect(ctx.linkedinSession.isAutomationAllowed()).toBe(true);
    expect(actions()).toContain('LINKEDIN_SESSION_RESUMED');
  });

  it('a deliberate pauseAutomation = true is respected through recovery', async () => {
    ctx.settings.update({ pauseAutomation: true });
    fake.queue = ['CAPTCHA', 'UNKNOWN'];
    await ctx.linkedinSession.openLogin();
    await ctx.linkedinSession.tick();
    fake.queue = ['CONNECTED'];
    const s = await ctx.linkedinSession.checkConnection();
    expect(s.state).toBe('CONNECTED');
    expect(s.sessionPaused).toBe(false);
    expect(s.automationPausedSetting).toBe(true);
    expect(ctx.settings.get('pauseAutomation')).toBe(true);
    expect(ctx.linkedinSession.isAutomationAllowed()).toBe(false);
  });

  it('closeBrowser keeps the profile path and returns to DISCONNECTED', async () => {
    fake.queue = ['CONNECTED'];
    await ctx.linkedinSession.openLogin();
    const s = await ctx.linkedinSession.closeBrowser();
    expect(s.state).toBe('DISCONNECTED');
    expect(s.browserOpen).toBe(false);
    expect(s.profilePath).toBe(join(dir, 'browser', 'linkedin-profile'));
    expect(actions()[0]).toBe('LINKEDIN_BROWSER_CLOSED');
    expect(fake.calls.filter((c) => c === 'close')).toHaveLength(1);
  });

  it('handles the user closing the browser window', async () => {
    fake.queue = ['LOGIN_REQUIRED'];
    await ctx.linkedinSession.openLogin();
    fake.simulateUserClosedWindow();
    const s = ctx.linkedinSession.getStatus();
    expect(s.state).toBe('DISCONNECTED');
    expect(s.loginInProgress).toBe(false);
    expect(actions()[0]).toBe('LINKEDIN_BROWSER_CLOSED');
  });

  it('surfaces launch failures as clean errors without crashing', async () => {
    fake.failLaunch = new BrowserError('No supported browser was found. Install Google Chrome or Microsoft Edge.');
    await expect(ctx.linkedinSession.openLogin()).rejects.toBeInstanceOf(BrowserError);
    const s = ctx.linkedinSession.getStatus();
    expect(s.state).toBe('DISCONNECTED');
    expect(s.lastError).toMatch(/No supported browser/);
    expect(actions()).toContain('LINKEDIN_BROWSER_ERROR');
  });

  it('login watcher times out and logs instead of looping forever', async () => {
    ctx.settings.update({ linkedinLoginWatchMinutes: 1 });
    fake.queue = ['LOGIN_REQUIRED'];
    await ctx.linkedinSession.openLogin();
    // Monkey-patch time by advancing the deadline check via a very old start.
    (ctx.linkedinSession as unknown as { watchDeadline: number }).watchDeadline = Date.now() - 1;
    await ctx.linkedinSession.tick();
    expect(ctx.linkedinSession.getStatus().loginInProgress).toBe(false);
    expect(actions()).toContain('LINKEDIN_LOGIN_TIMEOUT');
  });

  it('later-phase provider methods throw PhaseNotAvailableError (no fake implementations)', async () => {
    await expect(ctx.linkedinProvider.getNewReplies(null)).rejects.toBeInstanceOf(PhaseNotAvailableError);
    await expect(ctx.linkedinProvider.getConversation('t')).rejects.toBeInstanceOf(PhaseNotAvailableError);
    await expect(ctx.linkedinProvider.getProfile('https://www.linkedin.com/in/x')).rejects.toBeInstanceOf(PhaseNotAvailableError);
  });

  it('never logs cookies, tokens or credentials in activity metadata', () => {
    const items = ctx.activity.list({ limit: 100, offset: 0 }).items;
    const blob = JSON.stringify(items).toLowerCase();
    expect(blob).not.toMatch(/li_at|jsessionid|password|session_key/);
  });
});

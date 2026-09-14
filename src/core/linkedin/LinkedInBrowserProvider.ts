/// <reference lib="dom" />
// The DOM lib is needed only for the in-page signal collector passed to page.evaluate().
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { BrowserError, PhaseNotAvailableError, describeError } from '../errors';
import type {
  LinkedInConnection,
  LinkedInConversation,
  LinkedInInboundMessage,
  LinkedInProfile,
  LinkedInProvider,
  LinkedInSendResult
} from '../providers';
import type { LinkedInAccountStateResult, LinkedInBrowserChannel } from '../../shared/types/linkedin';
import { classifyAccountState, disconnectedState, isLinkedInHost, type PageSignals } from './account-state';
import { ensureWritableDirectory, looksLikeEverydayBrowserProfile } from './browser-paths';

export interface LinkedInBrowserLaunchConfig {
  /** Installed browser channel to use. 'auto' tries Chrome then Edge. */
  channel: LinkedInBrowserChannel;
  navigationTimeoutMs: number;
}

export interface LinkedInBrowserProviderOptions {
  /** Dedicated, LinkProspect-owned persistent profile directory. */
  profileDir: string;
  /** Read at every launch so Settings changes apply without a restart. */
  getLaunchConfig: () => LinkedInBrowserLaunchConfig;
  /** Called when the browser context closes for any reason (user closed the window, crash). */
  onBrowserClosed?: (reason: string) => void;
}

const LINKEDIN_HOME = 'https://www.linkedin.com/';
const LINKEDIN_FEED = 'https://www.linkedin.com/feed/';
const LINKEDIN_LOGIN = 'https://www.linkedin.com/login';

/**
 * The ONLY file that touches Playwright. Everything LinkedIn-specific about
 * browsers (launching, profile, page inspection) is encapsulated here.
 *
 * Safety properties:
 * - Always `launchPersistentContext` on a dedicated profile directory; refuses
 *   to run on an everyday Chrome/Edge "User Data" profile.
 * - Headed only. The user signs in and resolves any challenge by hand.
 * - Reads a handful of boolean signals + a short text sample from the page
 *   for classification. Never exports cookies, storage or raw HTML.
 * - No messaging / posting / scraping: those methods throw PhaseNotAvailableError.
 * - Never solves captchas, never bypasses 2FA, never retries around a challenge.
 */
export class LinkedInBrowserProvider implements LinkedInProvider {
  readonly name = 'LinkedInBrowserProvider';

  private context: BrowserContext | null = null;
  private launching: Promise<BrowserContext> | null = null;
  private resolvedChannel: 'chrome' | 'msedge' | null = null;
  private navigationTimeoutMs = 45_000;

  constructor(private readonly options: LinkedInBrowserProviderOptions) {
    if (looksLikeEverydayBrowserProfile(options.profileDir)) {
      throw new BrowserError('Refusing to use an everyday Chrome/Edge profile. LinkProspect requires its own dedicated profile directory.');
    }
  }

  get profileDir(): string {
    return this.options.profileDir;
  }

  get activeChannel(): 'chrome' | 'msedge' | null {
    return this.resolvedChannel;
  }

  isBrowserOpen(): boolean {
    return this.context !== null;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async initialize(): Promise<void> {
    await this.ensureContext();
  }

  async openLogin(): Promise<LinkedInAccountStateResult> {
    const page = await this.ensurePage();
    // Start at the home page: an existing session lands on the feed, a missing
    // one shows the sign-in page. Either way the user sees the real LinkedIn UI.
    await this.navigate(page, LINKEDIN_HOME);
    let result = await this.inspect(page);
    if (result.state === 'UNKNOWN' || (result.state === 'LOGIN_REQUIRED' && !(await this.hasLoginForm(page)))) {
      // Make the sign-in form explicit for the user.
      await this.navigate(page, LINKEDIN_LOGIN);
      result = await this.inspect(page);
    }
    await page.bringToFront().catch(() => undefined);
    return result;
  }

  async getAccountState(options: { navigate?: boolean } = {}): Promise<LinkedInAccountStateResult> {
    if (!this.context) return disconnectedState();
    const page = await this.ensurePage();
    if (options.navigate ?? !isLinkedInHost(page.url())) {
      await this.navigate(page, LINKEDIN_FEED);
    }
    return this.inspect(page);
  }

  async isLoggedIn(): Promise<boolean> {
    return (await this.getAccountState()).isAuthenticated;
  }

  async close(): Promise<void> {
    const ctx = this.context;
    this.context = null;
    if (!ctx) return;
    try {
      await ctx.close();
    } catch {
      // Already closed by the user or crashed; nothing to do. The profile on disk is untouched.
    }
  }

  // ---------------------------------------------------------------------------
  // Later phases - intentionally unimplemented
  // ---------------------------------------------------------------------------

  async getNewConnections(_since: string | null): Promise<LinkedInConnection[]> {
    throw new PhaseNotAvailableError('Reading new connections', 'Phase 3');
  }
  async getNewReplies(_since: string | null): Promise<LinkedInInboundMessage[]> {
    throw new PhaseNotAvailableError('Reply detection', 'Phase 3');
  }
  async getConversation(_threadId: string): Promise<LinkedInConversation> {
    throw new PhaseNotAvailableError('Conversation reading', 'Phase 3');
  }
  async sendMessage(_threadOrProfileUrl: string, _body: string, _fingerprint: string): Promise<LinkedInSendResult> {
    throw new PhaseNotAvailableError('Message sending', 'Phase 3');
  }
  async createPost(_body: string): Promise<{ draftId: string }> {
    throw new PhaseNotAvailableError('Post creation', 'a later phase');
  }
  async publishPost(_draftId: string): Promise<{ status: 'published' | 'uncertain' | 'failed'; postUrl?: string | null }> {
    throw new PhaseNotAvailableError('Post publishing', 'a later phase');
  }
  async getProfile(_profileUrl: string): Promise<LinkedInProfile> {
    throw new PhaseNotAvailableError('Profile reading', 'Phase 3');
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async ensureContext(): Promise<BrowserContext> {
    if (this.context) return this.context;
    if (this.launching) return this.launching;
    this.launching = this.launch().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  private async launch(): Promise<BrowserContext> {
    try {
      ensureWritableDirectory(this.options.profileDir);
    } catch (err) {
      throw new BrowserError(`Cannot create or write the LinkedIn browser profile folder: ${this.options.profileDir}`, err);
    }

    const config = this.options.getLaunchConfig();
    this.navigationTimeoutMs = config.navigationTimeoutMs;
    const channels: ('chrome' | 'msedge')[] = config.channel === 'auto' ? ['chrome', 'msedge'] : [config.channel];
    let lastError: unknown = null;
    for (const channel of channels) {
      try {
        const ctx = await chromium.launchPersistentContext(this.options.profileDir, {
          channel,
          headless: false,
          viewport: null,
          timeout: 45_000,
          args: ['--no-first-run', '--no-default-browser-check', '--window-size=1200,900']
        });
        ctx.setDefaultNavigationTimeout(this.navigationTimeoutMs);
        ctx.setDefaultTimeout(this.navigationTimeoutMs);
        ctx.on('close', () => {
          if (this.context === ctx) {
            this.context = null;
            this.options.onBrowserClosed?.('The LinkedIn browser window was closed.');
          }
        });
        this.context = ctx;
        this.resolvedChannel = channel;
        return ctx;
      } catch (err) {
        lastError = err;
      }
    }
    const detail = describeError(lastError);
    if (/executable doesn't exist|Failed to launch|chrome-win|not found/i.test(detail)) {
      throw new BrowserError(
        'No supported browser was found. Install Google Chrome or Microsoft Edge, or choose a different channel in Settings.',
        lastError
      );
    }
    if (/already running|profile.*in use|SingletonLock|ProcessSingleton/i.test(detail)) {
      throw new BrowserError('The LinkedIn browser profile is already in use by another window. Close it and try again.', lastError);
    }
    throw new BrowserError('The LinkedIn browser could not be started.', lastError);
  }

  private async ensurePage(): Promise<Page> {
    const ctx = await this.ensureContext();
    const open = ctx.pages().filter((p) => !p.isClosed());
    if (open.length > 0) return open[0];
    try {
      return await ctx.newPage();
    } catch (err) {
      throw new BrowserError('The LinkedIn browser is in an invalid state. Close it and try again.', err);
    }
  }

  private async navigate(page: Page, url: string): Promise<void> {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeoutMs });
      // Give client-side redirects (login -> feed, feed -> checkpoint) a moment to settle.
      await page.waitForLoadState('load', { timeout: Math.min(this.navigationTimeoutMs, 15_000) }).catch(() => undefined);
    } catch (err) {
      const detail = describeError(err);
      if (/Target page, context or browser has been closed/i.test(detail)) {
        this.context = null;
        throw new BrowserError('The LinkedIn browser was closed unexpectedly.', err);
      }
      if (/Timeout/i.test(detail)) {
        throw new BrowserError('LinkedIn did not load in time. Check your internet connection and try again.', err);
      }
      throw new BrowserError('Could not open LinkedIn in the browser.', err);
    }
  }

  private async hasLoginForm(page: Page): Promise<boolean> {
    return (await this.collectSignals(page)).hasLoginForm;
  }

  private async inspect(page: Page): Promise<LinkedInAccountStateResult> {
    const signals = await this.collectSignals(page);
    return classifyAccountState(signals);
  }

  /**
   * Collect the minimal, non-sensitive signals the classifier needs. Runs in
   * the page but returns only booleans, the URL, the title and a short
   * lower-cased text sample (no HTML, no cookies, no storage).
   */
  private async collectSignals(page: Page): Promise<PageSignals> {
    try {
      const raw = await page.evaluate(() => {
        const q = (sel: string): boolean => document.querySelector(sel) !== null;
        // "Any visible match": LinkedIn renders hidden duplicates of some inputs, so the first match is not enough.
        const visible = (sel: string): boolean =>
          Array.from(document.querySelectorAll(sel)).some((el) => {
            const h = el as HTMLElement;
            if (h.offsetParent === null && getComputedStyle(h).position !== 'fixed') return false;
            const r = h.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
        const hasLoginForm =
          visible('input#username') ||
          visible('input[name="session_key"]') ||
          visible('form.login__form') ||
          (visible('input[type="password"]') && visible('input[type="email"], input[type="text"][autocomplete="username"], input[type="text"][name*="user" i]'));
        const hasAuthenticatedNav =
          q('#global-nav') ||
          q('nav.global-nav') ||
          q('.global-nav__me') ||
          q('a[href*="/feed/"][data-link-to="feed"]') ||
          q('a[href^="/messaging/"].global-nav__primary-link') ||
          q('header.global-nav');
        const hasCaptchaWidget =
          q('#captcha-internal') ||
          q('iframe[src*="captcha"]') ||
          q('iframe[title*="captcha" i]') ||
          q('iframe[src*="recaptcha"]') ||
          q('iframe[src*="arkoselabs"]') ||
          q('iframe[src*="funcaptcha"]') ||
          q('.g-recaptcha');
        const hasVerificationCodeInput =
          visible('input[name="pin"]') ||
          visible('input#input__email_verification_pin') ||
          visible('input#input__phone_verification_pin') ||
          visible('input[autocomplete="one-time-code"]') ||
          visible('input[name*="verification" i]');
        const headings = Array.from(document.querySelectorAll('h1, h2, h3, [role="alert"], .alert, .error, .form__label--error'))
          .map((h) => (h as HTMLElement).innerText || '')
          .join(' ');
        const body = (document.body?.innerText || '').slice(0, 4000);
        const collapse = (t: string): string => t.replace(/\s+/g, ' ').trim().toLowerCase();
        return {
          url: location.href,
          title: (document.title || '').toLowerCase(),
          hasLoginForm,
          hasAuthenticatedNav,
          hasCaptchaWidget,
          hasVerificationCodeInput,
          alertText: collapse(headings).slice(0, 2000),
          visibleText: collapse(body).slice(0, 4000)
        };
      });
      return raw;
    } catch (err) {
      const detail = describeError(err);
      if (/closed/i.test(detail)) {
        this.context = null;
        throw new BrowserError('The LinkedIn browser was closed unexpectedly.', err);
      }
      // A navigation in flight can invalidate the evaluate; report what we know.
      return {
        url: page.url(),
        title: '',
        hasLoginForm: false,
        hasAuthenticatedNav: false,
        hasCaptchaWidget: false,
        hasVerificationCodeInput: false,
        alertText: '',
        visibleText: ''
      };
    }
  }
}

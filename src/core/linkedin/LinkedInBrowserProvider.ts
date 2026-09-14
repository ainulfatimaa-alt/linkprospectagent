/// <reference lib="dom" />
// The DOM lib is needed only for the in-page signal collector passed to page.evaluate().
import { chromium, type BrowserContext, type Locator, type Page } from 'playwright-core';
import { BrowserError, PhaseNotAvailableError, describeError } from '../errors';
import type {
  LinkedInConnection,
  LinkedInConversation,
  LinkedInInboundMessage,
  LinkedInProfile,
  LinkedInProvider,
  LinkedInSendResult,
  LinkedInSendTarget
} from '../providers';
import type { LinkedInAccountState, LinkedInAccountStateResult, LinkedInBrowserChannel } from '../../shared/types/linkedin';
import type { SendBlockReason, SendFailureCode } from '../../shared/types/outreach';
import { classifyAccountState, disconnectedState, isLinkedInHost, sanitizeUrl, type PageSignals } from './account-state';
import { ensureWritableDirectory, looksLikeEverydayBrowserProfile } from './browser-paths';
import { LINKEDIN_SELECTORS, PROFILE_MESSAGE_NAME, SEND_BUTTON_NAME, messageTextMatches, pageNameMatches, profileUrlMatches } from './linkedin-dom';
import { linkedInProfileSlug } from '../../shared/utils/linkedin-url';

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
 * - Phase 3 adds exactly one write action: `sendMessage`, which verifies the
 *   recipient before typing, submits once, and reports CONFIRMED only when
 *   the exact message is visible in the thread afterwards. Replies, posting
 *   and any scraping still throw PhaseNotAvailableError.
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
  // Phase 3 - guarded first-message send
  // ---------------------------------------------------------------------------

  /**
   * Send one message to one verified profile. Never throws. The sequence is
   * strictly linear and stops at the first doubt:
   *
   *  1. browser open + account CONNECTED
   *  2. navigate to the canonical profile URL; re-check state (redirects to
   *     checkpoint / login stop here)
   *  3. verify the top-card name matches the prospect (and the URL slug)
   *  4. one click on the profile's "Message" control; wait for the composer
   *  5. verify the conversation header names the prospect; refuse if the
   *     thread already contains messages
   *  6. type the exact message; read it back and compare
   *  7. re-verify state + header, then click Send exactly once
   *  8. wait for the exact message to appear as a thread event
   *
   * Anything after step 7 that cannot be proven is UNCERTAIN, never FAILED.
   */
  async sendMessage(target: LinkedInSendTarget, body: string, _fingerprint: string): Promise<LinkedInSendResult> {
    const slug = linkedInProfileSlug(target.profileUrl);
    if (!slug) return this.blockedResult('INVALID_PROFILE_URL', 'The profile URL is not a valid LinkedIn profile URL.', 'UNKNOWN');
    if (!this.context) return this.blockedResult('BROWSER_CLOSED', 'The LinkedIn browser is not open.', 'DISCONNECTED');

    let page: Page;
    try {
      page = await this.ensurePage();
    } catch (err) {
      return this.failedResult('BROWSER_ERROR', describeError(err), 'DISCONNECTED');
    }

    // 1. state before doing anything
    let state = await this.safeInspect(page);
    if (state.state !== 'CONNECTED') return this.blockedForState(state.state, 'before navigating to the profile');

    // 2. navigate to the profile
    try {
      await this.navigate(page, target.profileUrl);
    } catch (err) {
      return this.failedResult('NAVIGATION_FAILED', err instanceof BrowserError ? err.userMessage : describeError(err), (await this.safeInspect(page)).state);
    }
    state = await this.safeInspect(page);
    if (state.state !== 'CONNECTED') return this.blockedForState(state.state, 'after opening the profile');
    const title = (await page.title().catch(() => '')).toLowerCase();
    if (/\/in\/unavailable|\/404/i.test(page.url()) || /page not found|this page doesn.t exist/i.test(title)) {
      return this.failedResult('PROFILE_NOT_FOUND', 'LinkedIn reports this profile does not exist or is unavailable.', state.state);
    }

    // 3. verify the intended prospect
    const nameLocator = await this.firstVisible(page, LINKEDIN_SELECTORS.profileName, Math.min(this.navigationTimeoutMs, 20_000));
    if (!nameLocator) return this.failedResult('PROFILE_NOT_FOUND', 'The profile page did not show a member name.', state.state);
    const shownName = (await nameLocator.innerText().catch(() => '')).trim();
    if (!pageNameMatches(shownName, target.expectedFullName, target.expectedFirstName)) {
      return this.blockedResult('RECIPIENT_MISMATCH', `The profile page shows a different name than the prospect on record (${target.expectedFullName}).`, state.state);
    }
    if (!profileUrlMatches(page.url(), slug)) {
      return this.blockedResult('RECIPIENT_MISMATCH', 'The browser ended up on a different profile URL than requested.', state.state);
    }

    // 4. open the composer via the profile's "Message" control (exactly one click)
    const messageControl = await this.findMessageControl(page);
    if (!messageControl) {
      return this.failedResult('MESSAGE_CONTROL_UNAVAILABLE', 'No "Message" action is available on this profile (not connected or messaging is restricted).', state.state);
    }
    try {
      await messageControl.click({ timeout: 10_000 });
    } catch (err) {
      return this.failedResult('MESSAGE_CONTROL_UNAVAILABLE', `The "Message" control could not be activated: ${describeError(err)}`, (await this.safeInspect(page)).state);
    }
    const composer = await this.firstVisible(page, LINKEDIN_SELECTORS.composer, 15_000);
    if (!composer) return this.failedResult('COMPOSER_NOT_FOUND', 'The message composer did not open.', (await this.safeInspect(page)).state);

    // 5. verify the conversation belongs to the prospect and is empty
    const container = await this.conversationContainerFor(composer);
    const headerCheck = await this.verifyConversationHeader(page, container, target);
    if (!headerCheck.ok) return this.blockedResult('RECIPIENT_MISMATCH', headerCheck.message, state.state);
    const existing = await this.threadMessageBodies(page, container);
    if (existing.length > 0) {
      return this.blockedResult('EXISTING_CONVERSATION', `The LinkedIn thread already contains ${existing.length} message(s).`, state.state);
    }

    // 6. type the exact message and read it back
    const typed = await this.typeIntoComposer(page, composer, body);
    if (!typed) {
      await this.clearComposer(page, composer);
      return this.failedResult('COMPOSER_TEXT_MISMATCH', 'The composer did not contain the exact message after typing; nothing was sent.', (await this.safeInspect(page)).state);
    }

    // 7. re-verify right before submission
    state = await this.safeInspect(page);
    if (state.state !== 'CONNECTED') {
      await this.clearComposer(page, composer);
      return this.blockedForState(state.state, 'right before submission');
    }
    const recheck = await this.verifyConversationHeader(page, container, target);
    if (!recheck.ok) {
      await this.clearComposer(page, composer);
      return this.blockedResult('RECIPIENT_MISMATCH', recheck.message, state.state);
    }
    const sendButton = await this.findSendButton(composer);
    if (!sendButton) {
      await this.clearComposer(page, composer);
      return this.failedResult('SEND_CONTROL_UNAVAILABLE', 'The Send control was not available or was disabled.', state.state);
    }

    const submittedAt = new Date().toISOString();
    try {
      await sendButton.click({ timeout: 5_000 });
    } catch (err) {
      // A click that did not go through is the last moment we can call this a clean failure.
      const detail = describeError(err);
      if (/closed/i.test(detail)) return { outcome: 'UNCERTAIN', code: 'BROWSER_LOST_AFTER_SUBMIT', accountState: 'DISCONNECTED', submittedAt, message: 'The browser closed while clicking Send.' };
      await this.clearComposer(page, composer);
      return this.failedResult('SEND_CONTROL_UNAVAILABLE', `Send could not be clicked: ${detail}`, (await this.safeInspect(page)).state);
    }

    // 8. wait for outbound evidence of the exact message
    return this.awaitConfirmation(page, container, composer, body, submittedAt);
  }

  // ---------------------------------------------------------------------------
  // Later phases - intentionally unimplemented
  // ---------------------------------------------------------------------------

  async getNewConnections(_since: string | null): Promise<LinkedInConnection[]> {
    throw new PhaseNotAvailableError('Reading new connections', 'Phase 4');
  }
  async getNewReplies(_since: string | null): Promise<LinkedInInboundMessage[]> {
    throw new PhaseNotAvailableError('Reply detection', 'Phase 4');
  }
  async getConversation(_threadId: string): Promise<LinkedInConversation> {
    throw new PhaseNotAvailableError('Conversation reading', 'Phase 4');
  }
  async createPost(_body: string): Promise<{ draftId: string }> {
    throw new PhaseNotAvailableError('Post creation', 'a later phase');
  }
  async publishPost(_draftId: string): Promise<{ status: 'published' | 'uncertain' | 'failed'; postUrl?: string | null }> {
    throw new PhaseNotAvailableError('Post publishing', 'a later phase');
  }
  async getProfile(_profileUrl: string): Promise<LinkedInProfile> {
    throw new PhaseNotAvailableError('Profile reading', 'Phase 4');
  }

  // ---------------------------------------------------------------------------
  // Send helpers
  // ---------------------------------------------------------------------------

  private blockedResult(code: SendBlockReason, message: string, accountState: LinkedInAccountState): LinkedInSendResult {
    return { outcome: 'BLOCKED', code, accountState, message };
  }

  private failedResult(code: SendFailureCode, message: string, accountState: LinkedInAccountState): LinkedInSendResult {
    return { outcome: 'FAILED', code, accountState, message };
  }

  private blockedForState(state: LinkedInAccountState, when: string): LinkedInSendResult {
    const map: Partial<Record<LinkedInAccountState, SendBlockReason>> = {
      LOGIN_REQUIRED: 'LINKEDIN_LOGIN_REQUIRED',
      CHECKPOINT: 'LINKEDIN_CHECKPOINT',
      CAPTCHA: 'LINKEDIN_CAPTCHA',
      VERIFICATION_REQUIRED: 'LINKEDIN_VERIFICATION_REQUIRED',
      TEMPORARILY_RESTRICTED: 'LINKEDIN_RESTRICTED',
      SUSPICIOUS_ACTIVITY: 'LINKEDIN_SUSPICIOUS_ACTIVITY',
      DISCONNECTED: 'BROWSER_CLOSED'
    };
    return this.blockedResult(map[state] ?? 'LINKEDIN_STATE_UNKNOWN', `LinkedIn state was ${state} ${when}; the send was stopped.`, state);
  }

  private async safeInspect(page: Page): Promise<LinkedInAccountStateResult> {
    try {
      return await this.inspect(page);
    } catch {
      return { state: this.context ? 'UNKNOWN' : 'DISCONNECTED', isAuthenticated: false, currentUrl: null, reason: 'inspection failed', detectedAt: new Date().toISOString() };
    }
  }

  /** First visible element among the candidate selectors, waiting up to `timeoutMs` in total. */
  private async firstVisible(page: Page, selectors: readonly string[], timeoutMs: number): Promise<Locator | null> {
    const deadline = Date.now() + timeoutMs;
    do {
      for (const selector of selectors) {
        const loc = page.locator(selector).filter({ visible: true }).first();
        if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) return loc;
      }
      await page.waitForTimeout(400).catch(() => undefined);
    } while (Date.now() < deadline);
    return null;
  }

  /** The profile's "Message" control: a button or link whose accessible name starts with "Message", inside the top card. */
  private async findMessageControl(page: Page): Promise<Locator | null> {
    for (const container of LINKEDIN_SELECTORS.profileMessageContainer) {
      const scope = page.locator(container).first();
      if ((await scope.count().catch(() => 0)) === 0) continue;
      for (const role of ['button', 'link'] as const) {
        const control = scope.getByRole(role, { name: PROFILE_MESSAGE_NAME }).filter({ visible: true }).first();
        if ((await control.count().catch(() => 0)) > 0 && (await control.isVisible().catch(() => false))) {
          const label = ((await control.getAttribute('aria-label').catch(() => null)) ?? (await control.innerText().catch(() => ''))).trim();
          if (PROFILE_MESSAGE_NAME.test(label)) return control;
        }
      }
    }
    return null;
  }

  private async conversationContainerFor(composer: Locator): Promise<Locator | null> {
    for (const selector of LINKEDIN_SELECTORS.conversationContainer) {
      const className = selector.split(' ').pop()?.replace(/^\./, '') ?? '';
      if (!className) continue;
      const container = composer.locator(`xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' ${className} ')][1]`).first();
      if ((await container.count().catch(() => 0)) > 0) return container;
    }
    return null;
  }

  private async verifyConversationHeader(page: Page, container: Locator | null, target: LinkedInSendTarget): Promise<{ ok: boolean; message: string }> {
    const scope = container ?? page.locator('body');
    for (const selector of LINKEDIN_SELECTORS.conversationHeading) {
      const heading = scope.locator(selector).filter({ visible: true }).first();
      if ((await heading.count().catch(() => 0)) === 0) continue;
      const text = (await heading.innerText().catch(() => '')).trim();
      if (!text) continue;
      if (pageNameMatches(text, target.expectedFullName, target.expectedFirstName)) return { ok: true, message: 'Conversation header matches the prospect.' };
      return { ok: false, message: `The open conversation is with someone else ("${text.slice(0, 60)}"), not ${target.expectedFullName}.` };
    }
    return { ok: false, message: 'The conversation header naming the recipient could not be found; refusing to send unverified.' };
  }

  private async threadMessageBodies(page: Page, container: Locator | null): Promise<string[]> {
    const scope = container ?? page.locator('body');
    for (const eventSelector of LINKEDIN_SELECTORS.messageEvent) {
      const events = scope.locator(eventSelector);
      if ((await events.count().catch(() => 0)) === 0) continue;
      const bodies: string[] = [];
      for (const bodySelector of LINKEDIN_SELECTORS.messageBody) {
        const texts = await events.locator(bodySelector).allInnerTexts().catch(() => [] as string[]);
        for (const t of texts) if (t.trim()) bodies.push(t);
        if (bodies.length > 0) break;
      }
      return bodies;
    }
    return [];
  }

  /**
   * Type the exact message. First attempt: Playwright `fill` on the
   * contenteditable. If the read-back differs (e.g. paragraph breaks were
   * lost) clear and type line by line with Shift+Enter - never Enter, which
   * can submit in LinkedIn's "press Enter to send" mode.
   */
  private async typeIntoComposer(page: Page, composer: Locator, body: string): Promise<boolean> {
    const lines = body.replace(/\r\n?/g, '\n').split('\n');
    try {
      await composer.click({ timeout: 5_000 });
      await composer.fill(body, { timeout: 10_000 });
      await page.waitForTimeout(300);
      if (messageTextMatches(await composer.innerText(), body)) return true;
    } catch {
      // fall through to keyboard entry
    }
    try {
      await this.clearComposer(page, composer);
      await composer.click({ timeout: 5_000 });
      for (let i = 0; i < lines.length; i++) {
        if (i > 0) await page.keyboard.press('Shift+Enter');
        if (lines[i]) await page.keyboard.type(lines[i], { delay: 8 });
      }
      await page.waitForTimeout(300);
      return messageTextMatches(await composer.innerText(), body);
    } catch {
      return false;
    }
  }

  private async clearComposer(page: Page, composer: Locator): Promise<void> {
    try {
      await composer.click({ timeout: 3_000 });
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Delete');
    } catch {
      // best effort; nothing was sent
    }
  }

  private async findSendButton(composer: Locator): Promise<Locator | null> {
    const form = composer.locator('xpath=ancestor::form[1]').first();
    const scopes: Locator[] = (await form.count().catch(() => 0)) > 0 ? [form] : [];
    const container = await this.conversationContainerFor(composer);
    if (container) scopes.push(container);
    for (const scope of scopes) {
      const byRole = scope.getByRole('button', { name: SEND_BUTTON_NAME }).filter({ visible: true }).first();
      if ((await byRole.count().catch(() => 0)) > 0 && (await byRole.isEnabled().catch(() => false))) return byRole;
      for (const selector of LINKEDIN_SELECTORS.sendButton) {
        const btn = scope.locator(selector).filter({ visible: true }).first();
        if ((await btn.count().catch(() => 0)) > 0 && (await btn.isEnabled().catch(() => false))) {
          const label = ((await btn.getAttribute('aria-label').catch(() => null)) ?? (await btn.innerText().catch(() => ''))).trim();
          if (!label || SEND_BUTTON_NAME.test(label)) return btn;
        }
      }
    }
    return null;
  }

  /** After the single Send click: CONFIRMED only on exact evidence; explicit failure UI -> FAILED; otherwise UNCERTAIN. */
  private async awaitConfirmation(page: Page, container: Locator | null, composer: Locator, body: string, submittedAt: string): Promise<LinkedInSendResult> {
    const deadline = Date.now() + 25_000;
    let composerEmptied = false;
    try {
      while (Date.now() < deadline) {
        const bodies = await this.threadMessageBodies(page, container);
        if (bodies.some((t) => messageTextMatches(t, body))) {
          const confirmedAt = new Date().toISOString();
          const threadUrl = await this.threadUrl(page, container);
          const state = await this.safeInspect(page);
          return { outcome: 'CONFIRMED', code: 'CONFIRMED', accountState: state.state, threadUrl, submittedAt, confirmedAt, message: 'The exact message is visible in the conversation.' };
        }
        for (const selector of LINKEDIN_SELECTORS.sendFailure) {
          const failure = (container ?? page.locator('body')).locator(selector).filter({ visible: true }).first();
          if ((await failure.count().catch(() => 0)) > 0) {
            const state = await this.safeInspect(page);
            return { outcome: 'FAILED', code: 'SEND_REJECTED', accountState: state.state, message: 'LinkedIn reported the message was not sent.' };
          }
        }
        if (!composerEmptied) composerEmptied = !(await composer.innerText().catch(() => body)).trim();
        await page.waitForTimeout(500);
      }
    } catch (err) {
      if (/closed/i.test(describeError(err))) {
        this.context = null;
        return { outcome: 'UNCERTAIN', code: 'BROWSER_LOST_AFTER_SUBMIT', accountState: 'DISCONNECTED', submittedAt, message: 'The browser closed after Send was clicked; delivery could not be verified.' };
      }
    }
    const state = await this.safeInspect(page);
    if (state.state !== 'CONNECTED') {
      return { outcome: 'UNCERTAIN', code: 'STATE_CHANGED_AFTER_SUBMIT', accountState: state.state, submittedAt, message: `LinkedIn switched to ${state.state} after Send was clicked; delivery could not be verified.` };
    }
    return {
      outcome: 'UNCERTAIN',
      code: composerEmptied ? 'EVIDENCE_AMBIGUOUS' : 'CONFIRMATION_TIMEOUT',
      accountState: state.state,
      submittedAt,
      message: composerEmptied
        ? 'The composer emptied after Send but the message could not be found in the thread within 25 s. Check LinkedIn manually.'
        : 'No evidence of the message appeared in the thread within 25 s after Send. Check LinkedIn manually.'
    };
  }

  private async threadUrl(page: Page, container: Locator | null): Promise<string | null> {
    if (/\/messaging\/thread\//i.test(page.url())) return sanitizeUrl(page.url());
    const link = (container ?? page.locator('body')).locator('a[href*="/messaging/thread/"]').first();
    const href = await link.getAttribute('href').catch(() => null);
    if (!href) return null;
    try {
      return sanitizeUrl(new URL(href, 'https://www.linkedin.com').toString());
    } catch {
      return null;
    }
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

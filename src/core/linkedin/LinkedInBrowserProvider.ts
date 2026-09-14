/// <reference lib="dom" />
// The DOM lib is needed only for the in-page signal collector passed to page.evaluate().
import { chromium, type BrowserContext, type Locator, type Page } from 'playwright-core';
import { BrowserError, PhaseNotAvailableError, describeError } from '../errors';
import type {
  LinkedInConnectionRecord,
  LinkedInConnectionsCursor,
  LinkedInConnectionsPage,
  LinkedInConversation,
  LinkedInConversationHistory,
  LinkedInInboundMessage,
  LinkedInProfile,
  LinkedInProvider,
  LinkedInSendOptions,
  LinkedInSendResult,
  LinkedInSendTarget,
  LinkedInThreadMessage
} from '../providers';
import type { LinkedInAccountState, LinkedInAccountStateResult, LinkedInBrowserChannel } from '../../shared/types/linkedin';
import type { SendBlockReason, SendFailureCode } from '../../shared/types/outreach';
import { classifyAccountState, disconnectedState, isLinkedInHost, sanitizeUrl, type PageSignals } from './account-state';
import { ensureWritableDirectory, looksLikeEverydayBrowserProfile } from './browser-paths';
import {
  CONNECTIONS_URL,
  CONNECTION_SELECTORS,
  LINKEDIN_SELECTORS,
  PROFILE_MESSAGE_NAME,
  SEND_BUTTON_NAME,
  THREAD_SELECTORS,
  messageTextMatches,
  pageNameMatches,
  parseLinkedInThreadDate,
  profileUrlMatches
} from './linkedin-dom';
import { linkedInProfileSlug, normalizeLinkedInProfileUrl } from '../../shared/utils/linkedin-url';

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
 *   the exact message is visible in the thread afterwards. Phase 3.5 adds
 *   two read-only, batched flows (existing connections list, one thread at
 *   a time) that reuse the same verification steps. Replies and posting
 *   still throw PhaseNotAvailableError.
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
  // Phase 3 / 3.5 - guarded send (FIRST_MESSAGE and FOLLOW_UP)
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
   *  5. verify the conversation header names the prospect; then apply the
   *     explicit mode: FIRST_MESSAGE refuses a thread with messages,
   *     FOLLOW_UP requires one (and the expected prior outbound text)
   *  6. type the exact message; read it back and compare
   *  7. re-verify state + header, then click Send exactly once
   *  8. wait for the exact message to appear as a thread event
   *
   * Anything after step 7 that cannot be proven is UNCERTAIN, never FAILED.
   */
  async sendMessage(target: LinkedInSendTarget, body: string, _fingerprint: string, options: LinkedInSendOptions): Promise<LinkedInSendResult> {
    const opened = await this.openVerifiedConversation(target);
    if (!opened.ok) return opened.result;
    const { page, composer, container } = opened;
    let state = opened.state;

    // 5b. explicit mode check against the thread contents (never inferred from the DOM alone)
    const existing = await this.threadMessageBodies(page, container);
    if (options.mode === 'FIRST_MESSAGE' && existing.length > 0) {
      return this.blockedResult('EXISTING_CONVERSATION', `The LinkedIn thread already contains ${existing.length} message(s); a first message is not appropriate.`, state.state);
    }
    if (options.mode === 'FOLLOW_UP') {
      if (existing.length === 0) return this.blockedResult('NO_EXISTING_CONVERSATION', 'A follow-up requires an existing conversation, but the thread is empty.', state.state);
      const expected = options.expectedLastOutboundText?.trim();
      if (expected && !existing.some((t) => messageTextMatches(t, expected))) {
        return this.blockedResult('CONVERSATION_MISMATCH', 'The open thread does not contain the previous outbound message this follow-up continues.', state.state);
      }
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
  // Phase 3.5 - existing connections (read-only)
  // ---------------------------------------------------------------------------

  /**
   * One batch of the "My connections" list. LinkedIn renders it as an
   * infinite scroll, so the cursor is the number of cards already consumed:
   * the page is scrolled (with explicit waits) until at least
   * offset + batchSize cards exist or the list stops growing, and only the
   * cards beyond the offset are returned. The connections page is kept
   * open between batches; after a restart it is reloaded and scrolled back
   * to the offset (dedupe upstream makes any overlap harmless).
   */
  async getExistingConnections(cursor: LinkedInConnectionsCursor | null, batchSize: number): Promise<LinkedInConnectionsPage> {
    if (!this.context) return { ok: false, code: 'BROWSER_CLOSED', accountState: 'DISCONNECTED', message: 'The LinkedIn browser is not open.' };
    let page: Page;
    try {
      page = await this.ensurePage();
    } catch (err) {
      return { ok: false, code: 'BROWSER_ERROR', accountState: 'DISCONNECTED', message: describeError(err) };
    }
    let state = await this.safeInspect(page);
    if (state.state !== 'CONNECTED') return { ok: false, code: this.blockCodeForState(state.state), accountState: state.state, message: `LinkedIn state is ${state.state}.` };

    const offset = Math.max(0, cursor?.offset ?? 0);
    const target = offset + Math.max(1, batchSize);
    const onList = page.url().startsWith(CONNECTIONS_URL) && (await this.countConnectionCards(page)) > 0;
    if (!onList) {
      try {
        await this.navigate(page, CONNECTIONS_URL);
      } catch (err) {
        return { ok: false, code: 'NAVIGATION_FAILED', accountState: (await this.safeInspect(page)).state, message: err instanceof BrowserError ? err.userMessage : describeError(err) };
      }
      state = await this.safeInspect(page);
      if (state.state !== 'CONNECTED') return { ok: false, code: this.blockCodeForState(state.state), accountState: state.state, message: `LinkedIn state is ${state.state} on the connections page.` };
      await this.firstVisible(page, CONNECTION_SELECTORS.card, 15_000);
    }

    // Scroll gently until enough cards are loaded or the list stops growing.
    let count = await this.countConnectionCards(page);
    let stale = 0;
    while (count < target && stale < 4) {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => undefined);
      await page.waitForTimeout(1_500 + Math.floor(Math.random() * 700));
      const more = await this.firstVisible(page, CONNECTION_SELECTORS.showMore, 500);
      if (more) await more.click({ timeout: 3_000 }).catch(() => undefined);
      await page.waitForTimeout(1_000);
      const next = await this.countConnectionCards(page);
      stale = next > count ? 0 : stale + 1;
      count = next;
      const mid = await this.safeInspect(page);
      if (mid.state !== 'CONNECTED') return { ok: false, code: this.blockCodeForState(mid.state), accountState: mid.state, message: `LinkedIn state changed to ${mid.state} while reading connections.` };
    }

    const raw = await this.readConnectionCards(page, offset, target);
    const items: LinkedInConnectionRecord[] = [];
    for (const card of raw) {
      const normalised = normalizeLinkedInProfileUrl(card.href);
      if (!normalised.ok) continue;
      items.push({ profileUrl: normalised.value.url, fullName: card.name.trim(), headline: card.headline?.trim() || null });
    }
    const consumed = offset + raw.length;
    const endReached = count < target && raw.length < batchSize;
    const nextCursor = endReached ? null : { offset: consumed, lastSlug: items.length ? linkedInProfileSlug(items[items.length - 1].profileUrl) : (cursor?.lastSlug ?? null) };
    return { ok: true, items, nextCursor, accountState: (await this.safeInspect(page)).state };
  }

  /**
   * Read the thread with one connection. Opens the composer the same way a
   * send would (profile -> verified name -> Message), reads the visible
   * events, attributes each to the contact (name matches) or to us, then
   * closes the overlay. Nothing is typed.
   */
  async getConversationHistory(target: LinkedInSendTarget): Promise<LinkedInConversationHistory> {
    const opened = await this.openVerifiedConversation(target);
    if (!opened.ok) {
      const r = opened.result;
      if (r.outcome === 'FAILED' && r.code === 'MESSAGE_CONTROL_UNAVAILABLE') {
        // Not messageable from the profile: no thread we can read. Report an empty, found=false history.
        return { ok: true, found: false, threadUrl: null, participantName: null, messages: [], accountState: r.accountState };
      }
      const code: SendBlockReason | SendFailureCode = r.outcome === 'BLOCKED' || r.outcome === 'FAILED' ? r.code : 'INTERNAL_ERROR';
      return { ok: false, code, accountState: r.accountState, message: r.message };
    }
    const { page, container } = opened;
    const raw = await this.readThreadEvents(page, container);
    const now = new Date();
    const messages: LinkedInThreadMessage[] = [];
    let lastSender: string | null = null;
    for (const ev of raw) {
      const sender: string | null = ev.senderName?.trim() || lastSender;
      lastSender = sender;
      let direction: 'inbound' | 'outbound' | null = null;
      if (sender) direction = pageNameMatches(sender, target.expectedFullName, target.expectedFirstName) ? 'inbound' : 'outbound';
      messages.push({ direction, text: ev.text.trim(), sentAt: parseLinkedInThreadDate(ev.dateText, ev.timeText, now) });
    }
    const threadUrl = await this.threadUrl(page, container);
    await this.closeConversationOverlay(page, container);
    return { ok: true, found: messages.length > 0, threadUrl, participantName: opened.headerName, messages, accountState: (await this.safeInspect(page)).state };
  }

  // ---------------------------------------------------------------------------
  // Later phases - intentionally unimplemented
  // ---------------------------------------------------------------------------

  async getNewReplies(_since: string | null): Promise<LinkedInInboundMessage[]> {
    throw new PhaseNotAvailableError('Reply detection', 'Phase 4');
  }
  async getConversation(_threadId: string): Promise<LinkedInConversation> {
    throw new PhaseNotAvailableError('Conversation reading by thread id', 'Phase 4');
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
  // Shared guarded steps
  // ---------------------------------------------------------------------------

  /** Steps 1-5 shared by sending and history reading: profile -> verified name -> Message -> composer -> verified header. */
  private async openVerifiedConversation(
    target: LinkedInSendTarget
  ): Promise<{ ok: true; page: Page; composer: Locator; container: Locator | null; state: LinkedInAccountStateResult; headerName: string | null } | { ok: false; result: LinkedInSendResult }> {
    const fail = (result: LinkedInSendResult): { ok: false; result: LinkedInSendResult } => ({ ok: false, result });
    const slug = linkedInProfileSlug(target.profileUrl);
    if (!slug) return fail(this.blockedResult('INVALID_PROFILE_URL', 'The profile URL is not a valid LinkedIn profile URL.', 'UNKNOWN'));
    if (!this.context) return fail(this.blockedResult('BROWSER_CLOSED', 'The LinkedIn browser is not open.', 'DISCONNECTED'));

    let page: Page;
    try {
      page = await this.ensurePage();
    } catch (err) {
      return fail(this.failedResult('BROWSER_ERROR', describeError(err), 'DISCONNECTED'));
    }

    let state = await this.safeInspect(page);
    if (state.state !== 'CONNECTED') return fail(this.blockedForState(state.state, 'before navigating to the profile'));

    try {
      await this.navigate(page, target.profileUrl);
    } catch (err) {
      return fail(this.failedResult('NAVIGATION_FAILED', err instanceof BrowserError ? err.userMessage : describeError(err), (await this.safeInspect(page)).state));
    }
    state = await this.safeInspect(page);
    if (state.state !== 'CONNECTED') return fail(this.blockedForState(state.state, 'after opening the profile'));
    const title = (await page.title().catch(() => '')).toLowerCase();
    if (/\/in\/unavailable|\/404/i.test(page.url()) || /page not found|this page doesn.t exist/i.test(title)) {
      return fail(this.failedResult('PROFILE_NOT_FOUND', 'LinkedIn reports this profile does not exist or is unavailable.', state.state));
    }

    const nameLocator = await this.firstVisible(page, LINKEDIN_SELECTORS.profileName, Math.min(this.navigationTimeoutMs, 20_000));
    if (!nameLocator) return fail(this.failedResult('PROFILE_NOT_FOUND', 'The profile page did not show a member name.', state.state));
    const shownName = (await nameLocator.innerText().catch(() => '')).trim();
    if (!pageNameMatches(shownName, target.expectedFullName, target.expectedFirstName)) {
      return fail(this.blockedResult('RECIPIENT_MISMATCH', `The profile page shows a different name than the prospect on record (${target.expectedFullName}).`, state.state));
    }
    if (!profileUrlMatches(page.url(), slug)) {
      return fail(this.blockedResult('RECIPIENT_MISMATCH', 'The browser ended up on a different profile URL than requested.', state.state));
    }

    const messageControl = await this.findMessageControl(page);
    if (!messageControl) {
      return fail(this.failedResult('MESSAGE_CONTROL_UNAVAILABLE', 'No "Message" action is available on this profile (not connected or messaging is restricted).', state.state));
    }
    try {
      await messageControl.click({ timeout: 10_000 });
    } catch (err) {
      return fail(this.failedResult('MESSAGE_CONTROL_UNAVAILABLE', `The "Message" control could not be activated: ${describeError(err)}`, (await this.safeInspect(page)).state));
    }
    const composer = await this.firstVisible(page, LINKEDIN_SELECTORS.composer, 15_000);
    if (!composer) return fail(this.failedResult('COMPOSER_NOT_FOUND', 'The message composer did not open.', (await this.safeInspect(page)).state));

    const container = await this.conversationContainerFor(composer);
    const headerCheck = await this.verifyConversationHeader(page, container, target);
    if (!headerCheck.ok) return fail(this.blockedResult('RECIPIENT_MISMATCH', headerCheck.message, state.state));
    return { ok: true, page, composer, container, state, headerName: headerCheck.shownName };
  }

  private blockCodeForState(state: LinkedInAccountState): SendBlockReason {
    const map: Partial<Record<LinkedInAccountState, SendBlockReason>> = {
      LOGIN_REQUIRED: 'LINKEDIN_LOGIN_REQUIRED',
      CHECKPOINT: 'LINKEDIN_CHECKPOINT',
      CAPTCHA: 'LINKEDIN_CAPTCHA',
      VERIFICATION_REQUIRED: 'LINKEDIN_VERIFICATION_REQUIRED',
      TEMPORARILY_RESTRICTED: 'LINKEDIN_RESTRICTED',
      SUSPICIOUS_ACTIVITY: 'LINKEDIN_SUSPICIOUS_ACTIVITY',
      DISCONNECTED: 'BROWSER_CLOSED'
    };
    return map[state] ?? 'LINKEDIN_STATE_UNKNOWN';
  }

  private async countConnectionCards(page: Page): Promise<number> {
    for (const selector of CONNECTION_SELECTORS.card) {
      const n = await page.locator(selector).count().catch(() => 0);
      if (n > 0) return n;
    }
    return 0;
  }

  /** Read cards [from, to) as plain strings. Runs in the page; returns only href/name/headline text. */
  private async readConnectionCards(page: Page, from: number, to: number): Promise<{ href: string; name: string; headline: string | null }[]> {
    const selectors = { card: [...CONNECTION_SELECTORS.card], link: [...CONNECTION_SELECTORS.link], name: [...CONNECTION_SELECTORS.name], headline: [...CONNECTION_SELECTORS.headline] };
    try {
      return await page.evaluate(
        ({ sel, from, to }) => {
          const pick = (root: Element, list: string[]): Element | null => {
            for (const s of list) {
              const el = root.querySelector(s);
              if (el) return el;
            }
            return null;
          };
          let cards: Element[] = [];
          for (const s of sel.card) {
            cards = Array.from(document.querySelectorAll(s));
            if (cards.length > 0) break;
          }
          return cards.slice(from, to).flatMap((card) => {
            const link = pick(card, sel.link) as HTMLAnchorElement | null;
            if (!link) return [];
            const name = (pick(card, sel.name) as HTMLElement | null)?.innerText || link.innerText || '';
            const headline = (pick(card, sel.headline) as HTMLElement | null)?.innerText ?? null;
            return [{ href: link.href, name: name.replace(/\s+/g, ' ').trim(), headline }];
          });
        },
        { sel: selectors, from, to }
      );
    } catch {
      return [];
    }
  }

  /** Read thread events (sender name, date heading, time, body) as plain strings. */
  private async readThreadEvents(page: Page, container: Locator | null): Promise<{ senderName: string | null; dateText: string | null; timeText: string | null; text: string }[]> {
    const scope = container ?? page.locator('body');
    const handle = await scope.elementHandle().catch(() => null);
    if (!handle) return [];
    const selectors = { event: [...LINKEDIN_SELECTORS.messageEvent], body: [...LINKEDIN_SELECTORS.messageBody], sender: [...THREAD_SELECTORS.senderName], time: [...THREAD_SELECTORS.timestamp], date: [...THREAD_SELECTORS.dateHeading] };
    try {
      return await handle.evaluate((root, sel) => {
        const pick = (el: Element, list: string[]): HTMLElement | null => {
          for (const s of list) {
            const found = el.querySelector(s) as HTMLElement | null;
            if (found) return found;
          }
          return null;
        };
        let events: Element[] = [];
        for (const s of sel.event) {
          events = Array.from(root.querySelectorAll(s));
          if (events.length > 0) break;
        }
        const out: { senderName: string | null; dateText: string | null; timeText: string | null; text: string }[] = [];
        let currentDate: string | null = null;
        for (const ev of events) {
          // A date heading may live inside the event item (LinkedIn nests it) or precede it.
          const inner = pick(ev, sel.date);
          if (inner) currentDate = inner.innerText;
          else {
            let prev = ev.previousElementSibling;
            while (prev && !prev.matches(sel.event.join(','))) {
              const heading = prev.matches(sel.date.join(',')) ? (prev as HTMLElement) : pick(prev, sel.date);
              if (heading) {
                currentDate = heading.innerText;
                break;
              }
              prev = prev.previousElementSibling;
            }
          }
          const body = pick(ev, sel.body);
          if (!body || !body.innerText.trim()) continue;
          out.push({
            senderName: pick(ev, sel.sender)?.innerText ?? null,
            dateText: currentDate,
            timeText: pick(ev, sel.time)?.innerText ?? null,
            text: body.innerText
          });
        }
        return out;
      }, selectors);
    } catch {
      return [];
    }
  }

  private async closeConversationOverlay(page: Page, container: Locator | null): Promise<void> {
    const scope = container ?? page.locator('body');
    for (const selector of THREAD_SELECTORS.closeOverlay) {
      const btn = scope.locator(selector).filter({ visible: true }).first();
      if ((await btn.count().catch(() => 0)) > 0) {
        await btn.click({ timeout: 3_000 }).catch(() => undefined);
        return;
      }
    }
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

  private async verifyConversationHeader(page: Page, container: Locator | null, target: LinkedInSendTarget): Promise<{ ok: boolean; message: string; shownName: string | null }> {
    const scope = container ?? page.locator('body');
    for (const selector of LINKEDIN_SELECTORS.conversationHeading) {
      const heading = scope.locator(selector).filter({ visible: true }).first();
      if ((await heading.count().catch(() => 0)) === 0) continue;
      const text = (await heading.innerText().catch(() => '')).trim();
      if (!text) continue;
      if (pageNameMatches(text, target.expectedFullName, target.expectedFirstName)) return { ok: true, message: 'Conversation header matches the prospect.', shownName: text };
      return { ok: false, message: `The open conversation is with someone else ("${text.slice(0, 60)}"), not ${target.expectedFullName}.`, shownName: text };
    }
    return { ok: false, message: 'The conversation header naming the recipient could not be found; refusing to proceed unverified.', shownName: null };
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
          // Playwright passes --no-sandbox unless told otherwise. This is a normal Windows desktop
          // with a system Chrome/Edge: keep the sandbox on (no "unsupported command-line flag" bar).
          chromiumSandbox: true,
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
   *
   * Authenticated shell (verified against LinkedIn's 2026 markup, which has
   * hashed class names and no landmark roles): a VISIBLE header/nav that
   * contains visible member controls identified by stable href patterns and
   * accessible names - Messaging, Notifications, My Network, and the "Me"
   * account menu (a control wrapping the profile photo). Two independent
   * controls are required; the legacy `#global-nav` shell still counts.
   * Captcha markup only counts when it is visibly rendered.
   */
  private async collectSignals(page: Page): Promise<PageSignals> {
    try {
      const raw = await page.evaluate(() => {
        const q = (sel: string): boolean => document.querySelector(sel) !== null;
        const isVisible = (el: Element | null): boolean => {
          if (!el) return false;
          const h = el as HTMLElement;
          const cs = getComputedStyle(h);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
          if (h.getClientRects().length === 0) return false;
          const r = h.getBoundingClientRect();
          return r.width > 1 && r.height > 1;
        };
        // "Any visible match": LinkedIn renders hidden duplicates of some inputs, so the first match is not enough.
        const visible = (sel: string): boolean => Array.from(document.querySelectorAll(sel)).some(isVisible);
        const hasLoginForm =
          visible('input#username') ||
          visible('input[name="session_key"]') ||
          visible('form.login__form') ||
          (visible('input[type="password"]') && visible('input[type="email"], input[type="text"][autocomplete="username"], input[type="text"][name*="user" i]'));

        // --- authenticated shell ---
        const navRoots = Array.from(document.querySelectorAll('header, nav, #global-nav, [role="banner"], [role="navigation"]')).filter(isVisible);
        const inNav = (sel: string): boolean => navRoots.some((root) => Array.from(root.querySelectorAll(sel)).some(isVisible));
        const authenticatedSignals: string[] = [];
        if (inNav('a[href*="/messaging"], a[aria-label^="Messaging" i]')) authenticatedSignals.push('messaging');
        if (inNav('a[href*="/notifications"], a[aria-label^="Notifications" i]')) authenticatedSignals.push('notifications');
        if (inNav('a[href*="/mynetwork"], a[aria-label^="My Network" i]')) authenticatedSignals.push('mynetwork');
        const meControl = navRoots.some((root) =>
          Array.from(root.querySelectorAll('button, a')).some((el) => {
            if (!isVisible(el) || !el.querySelector('img')) return false;
            const text = ((el as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim();
            const aria = el.getAttribute('aria-label') || '';
            return /^me\b/i.test(text) || /\b(me|account|profile|you)\b/i.test(aria);
          })
        );
        if (meControl || q('.global-nav__me') || q('img.global-nav__me-photo')) authenticatedSignals.push('me');
        // Supportive only (logged-out pages also link to /jobs): never enough on their own.
        if (inNav('a[href*="/jobs"], a[aria-label^="Jobs" i]')) authenticatedSignals.push('jobs');
        if (inNav('button[aria-label^="Home" i], a[aria-label^="Home" i], a[href*="/feed/"][data-link-to="feed"]')) authenticatedSignals.push('home');
        const legacyShell = q('#global-nav') || q('nav.global-nav') || q('header.global-nav');
        if (legacyShell) authenticatedSignals.push('legacy-global-nav');
        const strong = ['messaging', 'notifications', 'mynetwork', 'me'].filter((s) => authenticatedSignals.includes(s)).length;
        const hasAuthenticatedNav = legacyShell || strong >= 2;

        // --- captcha: only when visibly presented ---
        const captchaSelector =
          '#captcha-internal, iframe[src*="captcha"], iframe[title*="captcha" i], iframe[src*="recaptcha"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], .g-recaptcha, [role="dialog"][id*="captcha" i]';
        const captchaNodes = Array.from(document.querySelectorAll(captchaSelector));
        const hasCaptchaWidget = captchaNodes.some(isVisible);
        const hasDormantCaptchaMarkup = captchaNodes.length > 0 && !hasCaptchaWidget;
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
          authenticatedSignals,
          hasCaptchaWidget,
          hasDormantCaptchaMarkup,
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

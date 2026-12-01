/// <reference lib="dom" />
// The DOM lib is needed only for the in-page signal collector passed to page.evaluate().
import { type BrowserContext, type Frame, type Locator, type Page } from 'playwright-core';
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
  LinkedInSendTraceEntry,
  LinkedInSendTarget
} from '../providers';
import type { LinkedInAccountState, LinkedInAccountStateResult, LinkedInBrowserChannel } from '../../shared/types/linkedin';
import type { SendBlockReason, SendFailureCode } from '../../shared/types/outreach';
import { classifyAccountState, disconnectedState, isLinkedInHost, sanitizeUrl, type PageSignals } from './account-state';
import { looksLikeEverydayBrowserProfile } from './browser-paths';
import { launchDedicatedBrowser } from '../browser/dedicated-browser';
import {
  CONNECTIONS_URL,
  CONNECTION_SELECTORS,
  LINKEDIN_SELECTORS,
  PROFILE_2026,
  PROFILE_MESSAGE_NAME,
  SEND_BUTTON_NAME,
  THREAD_SELECTORS,
  attributeThreadMessages,
  composeUrlFromControl,
  isUsableComposerFrame,
  decideEndOfList,
  pageNameMatches,
  parseConnectionCards,
  readThreadUrl,
  selectMessageControl,
  verifyProfileIdentity,
  type MessageControlCandidate,
  type RawConnectionAnchor,
  type RawThreadEvent
} from './linkedin-dom';
import { linkedInProfileSlug } from '../../shared/utils/linkedin-url';
import { isValidTimeZone } from '../../shared/utils/time';
import { settleThreadHistory, type EmptyVerification, type SettledThreadHistory, type ThreadReadOutcome } from './thread-settle';
import { ComposeEvidenceRecorder, composeRecipientId, type ResponseSource } from './compose-evidence';
import { checkFollowUpThread } from './followup-thread-check';
import { checkReplyThread } from './reply-thread-check';
import { runComposerSend, type ComposerSurface } from './outbound-composer';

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
  /** Emergency stop, checked before typing and immediately before the Send click. */
  isEmergencyStopOn?: () => boolean;
}

/** A page or an iframe (the 2026 messaging overlay is an iframe). */
type Scope = Page | Frame;

/** Strip query strings and mask member ids so a trace never carries recipient identifiers or tokens. */
function traceUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`.replace(/ACoAA[\w-]+/g, 'ACoAA…').slice(0, 160);
  } catch {
    return url.split('?')[0].slice(0, 160);
  }
}

/** Per-send trace collector (see LinkedInSendTraceEntry). Cheap, bounded, secret-free. */
export class SendTracer {
  readonly entries: LinkedInSendTraceEntry[] = [];
  private readonly startedAt = Date.now();
  constructor(private readonly pages: () => Page[]) {}
  record(step: string, page: Page | null, detail?: Record<string, unknown>): void {
    if (this.entries.length >= 60) return;
    const all = this.pages();
    const url = page && !page.isClosed() ? page.url() : null;
    const frames = page && !page.isClosed() ? page.frames().filter((f) => f !== page.mainFrame() && /linkedin\.com/i.test(f.url())).map((f) => traceUrl(f.url()) ?? '') : undefined;
    this.entries.push({
      step,
      at: new Date().toISOString(),
      elapsedMs: Date.now() - this.startedAt,
      url: traceUrl(url),
      pageIndex: page ? all.indexOf(page) : -1,
      pageCount: all.length,
      pageClosed: page ? page.isClosed() : true,
      ...(frames && frames.length ? { frames } : {}),
      ...(detail ? { detail } : {})
    });
  }
  stateDetail(state: LinkedInAccountStateResult, signals?: PageSignals | null): Record<string, unknown> {
    return {
      state: state.state,
      reason: state.reason,
      ...(signals
        ? {
            authenticatedSignals: signals.authenticatedSignals ?? [],
            hasAuthenticatedNav: signals.hasAuthenticatedNav,
            hasCaptchaWidget: signals.hasCaptchaWidget,
            hasVerificationCodeInput: signals.hasVerificationCodeInput,
            hasLoginForm: signals.hasLoginForm,
            title: (signals.title || '').slice(0, 60)
          }
        : {})
    };
  }
}

interface OpenedConversation {
  ok: true;
  page: Page;
  /** Where the composer lives (main page or the overlay frame). */
  scope: Scope;
  composer: Locator;
  container: Locator | null;
  state: LinkedInAccountStateResult;
  headerName: string | null;
  /** The "New message" heading was shown. NOT evidence of an empty thread: the compose route shows it with history too. */
  isNewConversation: boolean;
  /** Profile hrefs LinkedIn used for the verified counterpart in the conversation header (may be URN ids). */
  participantHrefs: string[];
  /**
   * Recipient-bound compose evidence (compose-evidence.ts), recording since just before the compose route was
   * opened. Null on the legacy click path (no compose URL / recipient): such a thread can never be EMPTY_VERIFIED.
   * The caller MUST detach it when the operation ends.
   */
  evidence: ComposeEvidenceRecorder | null;
}

function isOverlayFrame(scope: Scope): boolean {
  return 'url' in scope && typeof scope.url === 'function' && scope.url().includes(PROFILE_2026.overlayFramePath);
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
    return this.inspectSettled(page);
  }

  /**
   * The 2026 shell renders its header after `load`; an UNKNOWN on a member
   * URL right after navigation is usually "not hydrated yet". Re-inspect for
   * a few seconds before reporting UNKNOWN. Challenge/login states are
   * returned immediately (they never improve by waiting).
   */
  private async inspectSettled(page: Page, maxWaitMs = 8_000, onPoll?: (poll: number, result: LinkedInAccountStateResult, signals: PageSignals) => void): Promise<LinkedInAccountStateResult> {
    const deadline = Date.now() + maxWaitMs;
    let poll = 0;
    let signals = await this.collectSignals(page);
    let result = classifyAccountState(signals);
    onPoll?.(poll, result, signals);
    while (result.state === 'UNKNOWN' && isLinkedInHost(page.url()) && Date.now() < deadline) {
      await this.pause(1_000);
      poll++;
      signals = await this.collectSignals(page);
      result = classifyAccountState(signals);
      onPoll?.(poll, result, signals);
    }
    return result;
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
    const tracer = new SendTracer(() => this.context?.pages() ?? []);
    const result = await this.sendMessageTraced(target, body, options, tracer);
    return { ...result, trace: tracer.entries };
  }

  private async sendMessageTraced(target: LinkedInSendTarget, body: string, options: LinkedInSendOptions, tracer: SendTracer): Promise<LinkedInSendResult> {
    const opened = await this.openVerifiedConversation(target, tracer);
    if (!opened.ok) return opened.result;
    try {
      return await this.sendOnOpenedConversation(opened, target, body, options, tracer);
    } finally {
      opened.evidence?.detach();
    }
  }

  private async sendOnOpenedConversation(opened: OpenedConversation, target: LinkedInSendTarget, body: string, options: LinkedInSendOptions, tracer: SendTracer): Promise<LinkedInSendResult> {
    const { page, scope, composer, container } = opened;
    const state = opened.state;
    tracer.record('5b:thread-check', page, { scope: scope === page ? 'page' : `frame:${traceUrl((scope as Frame).url())}`, mode: options.mode, composeEvidence: opened.evidence !== null });

    // 5b. explicit mode check against the SETTLED thread contents (never inferred from a single, possibly-racy read;
    // see thread-settle.ts). FIRST_MESSAGE submission is not reachable until this has confirmed the thread is empty.
    const settled = await this.settleThreadHistoryFor(page, scope, container, target, linkedInProfileSlug(target.profileUrl) ?? '', tracer, '5b:history', opened.evidence);
    if (settled.blockedState) {
      tracer.record('5b:blocked-during-settle', page, { state: settled.blockedState.state });
      await this.clearComposer(page, composer);
      return this.blockedForState(settled.blockedState, 'while settling the conversation history before sending');
    }
    if (settled.recipientMismatch) {
      await this.clearComposer(page, composer);
      return this.blockedResult('RECIPIENT_MISMATCH', settled.recipientMismatch, state.state);
    }
    tracer.record('5b:outcome', page, { outcome: settled.outcome, pollsUsed: settled.pollsUsed, messages: settled.messages.length });
    if (settled.outcome === 'UNKNOWN') {
      await this.clearComposer(page, composer);
      return this.blockedResult('CONVERSATION_HISTORY_UNCLEAR', 'The conversation history did not settle to a stable result in time; it will not be treated as empty. Try again shortly.', state.state);
    }
    if (options.mode === 'FIRST_MESSAGE') {
      const existing = settled.messages.map((m) => m.text).filter((t) => t.trim().length > 0);
      if (settled.outcome === 'EXISTING_CONVERSATION' || existing.length > 0) {
        return this.blockedResult('EXISTING_CONVERSATION', `The LinkedIn thread already contains ${existing.length} message(s); a first message is not appropriate.`, state.state);
      }
      // Only a POSITIVELY verified empty thread authorizes a first message. An empty observation - however long and
      // stable - is not proof (live 2026-09-23: a thread with history read empty twice, 1.6 s apart).
      if (settled.outcome !== 'EMPTY_VERIFIED') {
        await this.clearComposer(page, composer);
        return this.blockedResult('CONVERSATION_EMPTY_UNVERIFIED', `The thread showed no messages, but an empty thread could not be positively verified; no first message was sent. ${settled.emptyEvidence ?? ''}`.trim(), state.state);
      }
    }
    if (options.mode === 'FOLLOW_UP') {
      // The live settled thread is authoritative: it must still END with the outbound message this follow-up continues.
      const check = checkFollowUpThread(settled.messages, options.expectedLastOutboundText);
      if (!check.ok) {
        tracer.record('5b:followup-thread-block', page, { code: check.code, messages: settled.messages.length, lastDirection: settled.messages[settled.messages.length - 1]?.direction ?? null });
        await this.clearComposer(page, composer);
        return { outcome: 'BLOCKED', code: check.code, accountState: state.state, message: check.message, observedThread: settled.messages, threadUrl: settled.threadUrl };
      }
    }
    if (options.mode === 'REPLY') {
      // Same authority for a reply: the inbound it answers must still be the LAST message. This is what makes a
      // conversation the operator already answered on LinkedIn come back as INBOUND_ALREADY_ANSWERED instead of
      // receiving a second answer.
      const check = checkReplyThread(settled.messages, options.expectedLastInboundText);
      if (!check.ok) {
        tracer.record('5b:reply-thread-block', page, { code: check.code, messages: settled.messages.length, lastDirection: settled.messages[settled.messages.length - 1]?.direction ?? null });
        await this.clearComposer(page, composer);
        return { outcome: 'BLOCKED', code: check.code, accountState: state.state, message: check.message, observedThread: settled.messages, threadUrl: settled.threadUrl };
      }
    }

    // 6-8. LinkedIn hydrates the compose route AFTER the thread attaches and may replace the composer and the Send
    // control (live defect 2026-09-17: a Send click hung on a pre-hydration button; the next attempt typed into a
    // composer that had just been replaced). From here on nothing captured above is trusted: the sequence settles
    // the composer on the live DOM, re-resolves it before filling, verifies the exact text on whatever composer
    // exists after filling, re-resolves the Send control right before the single click, and treats a click that
    // may have reached LinkedIn as something to CONFIRM or leave UNCERTAIN - never as a clean failure.
    const slug = linkedInProfileSlug(target.profileUrl) ?? '';
    const surface = this.composerSurface(page, target, slug, tracer);
    const sent = await runComposerSend(surface, body, { wait: (ms) => this.pause(ms), isEmergencyStopOn: this.options.isEmergencyStopOn });
    switch (sent.outcome) {
      case 'CONFIRMED': {
        const current = surface.current();
        const threadUrl = current ? await this.threadUrl(page, current.scope, current.container) : null;
        return { outcome: 'CONFIRMED', code: 'CONFIRMED', accountState: sent.accountState.state, threadUrl, submittedAt: sent.submittedAt, confirmedAt: sent.confirmedAt, message: sent.message };
      }
      case 'UNCERTAIN':
        if (sent.code === 'BROWSER_LOST_AFTER_SUBMIT') this.context = null;
        return { outcome: 'UNCERTAIN', code: sent.code, accountState: sent.accountState.state, submittedAt: sent.submittedAt, message: sent.message };
      case 'FAILED':
        return this.failedResult(sent.code, sent.message, sent.accountState.state);
      case 'BLOCKED':
      default:
        return this.blockedResult(sent.code, sent.message, sent.accountState.state);
    }
  }

  /**
   * Binds the pure send sequence (outbound-composer.ts) to Playwright. Every
   * call re-resolves the composer with the semantic selectors in
   * LINKEDIN_SELECTORS.composer and identifies the node with a token stamped
   * on the element itself, so a replacement by LinkedIn's hydration shows up
   * as a new identity. Locators resolved by the latest `resolveComposer()` /
   * `resolveSendButton()` are used by the immediately following action and
   * nothing else; no ElementHandle is held across reads.
   */
  private composerSurface(page: Page, target: LinkedInSendTarget, slug: string, tracer: SendTracer): ComposerSurface & { current(): { scope: Scope; composer: Locator; container: Locator | null } | null } {
    let current: { scope: Scope; composer: Locator; container: Locator | null } | null = null;
    let sendButton: Locator | null = null;
    // Arrow properties throughout: each one closes over this provider instance, so the surface needs no `this` of
    // its own and cannot be broken by being passed around as a plain object.
    return {
      current: () => current,
      trace: (step, detail) => tracer.record(step, page, detail),
      accountState: () => this.safeInspect(page),
      resolveComposer: async () => {
        const found = await this.findComposerOnce(page);
        if (!found) {
          current = null;
          return null;
        }
        const container = await this.conversationContainerFor(found.composer);
        current = { scope: found.scope, composer: found.composer, container };
        const identity = await this.composerIdentity(page, found.scope, found.composer);
        const editable = await found.composer.isEditable().catch(() => false);
        const text = await found.composer.innerText().catch(() => '');
        return { identity, editable, text };
      },
      verifyRecipient: async () => {
        if (!current) return { ok: false as const, message: 'No conversation is open.' };
        const header = await this.verifyConversationHeader(current.scope, current.container, target, slug);
        return header.ok ? { ok: true as const } : { ok: false as const, message: header.message };
      },
      fill: async (text) => {
        if (!current) throw new Error('composer not resolved');
        await current.composer.focus({ timeout: 5_000 });
        await current.composer.fill(text, { timeout: 10_000 });
        await this.pause(300);
      },
      typeFallback: async (text) => {
        if (!current) throw new Error('composer not resolved');
        await current.composer.focus({ timeout: 5_000 });
        const lines = text.replace(/\r\n?/g, '\n').split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (i > 0) await page.keyboard.press('Shift+Enter');
          if (lines[i]) await page.keyboard.type(lines[i], { delay: 8 });
        }
        await this.pause(300);
      },
      clear: async () => {
        if (current) await this.clearComposer(page, current.composer);
      },
      resolveSendButton: async () => {
        if (!current) return null;
        sendButton = await this.findSendButton(current.composer);
        if (!sendButton) return null;
        return { visible: await sendButton.isVisible().catch(() => false), enabled: await sendButton.isEnabled().catch(() => false) };
      },
      clickSend: async () => {
        if (!sendButton) throw new Error('send button not resolved');
        await sendButton.click({ timeout: 5_000 });
      },
      threadBodies: async () => {
        if (!current) return [];
        return this.threadMessageBodies(current.scope, current.container);
      },
      sendFailureVisible: async () => {
        const root = current ? (current.container ?? current.scope.locator('body')) : page.locator('body');
        for (const selector of LINKEDIN_SELECTORS.sendFailure) {
          if ((await root.locator(selector).filter({ visible: true }).first().count().catch(() => 0)) > 0) return true;
        }
        return false;
      }
    };
  }

  /**
   * Identity of the composer node currently resolved by a locator. A token is
   * stamped on the element the first time it is seen; a node LinkedIn
   * replaced has no stamp and therefore gets a new token, so the settler sees
   * the replacement. The stamp is a harmless data attribute; the element
   * handle used to write it is released immediately.
   */
  private async composerIdentity(page: Page, scope: Scope, composer: Locator): Promise<string> {
    const scopeKey = scope === page ? 'page' : `frame:${traceUrl((scope as Frame).url()) ?? '?'}`;
    const token = await composer
      .evaluate((el) => {
        const node = el as HTMLElement;
        if (!node.dataset.lpComposerToken) node.dataset.lpComposerToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        return node.dataset.lpComposerToken;
      })
      .catch(() => null);
    return `${scopeKey}#${token ?? `unresolved-${Date.now()}`}`;
  }

  // ---------------------------------------------------------------------------
  // Phase 3.5 - existing connections (read-only)
  // ---------------------------------------------------------------------------

  /**
   * One batch of the "My connections" list. LinkedIn (2026 markup) renders
   * the list inside a scrollable `<main>` container - the window itself does
   * not scroll - and appends ~10 cards per scroll. The cursor is the number
   * of distinct cards already consumed: the largest scrollable container is
   * scrolled gently (one scroll, then an explicit wait, repeated) until at
   * least offset + batchSize distinct profiles exist or the list stops
   * growing across several waits. Cards are identified by their profile
   * href, never by class names. Zero recognisable cards is a typed
   * LIST_UNRECOGNISED failure (the sync pauses, cursor untouched), never
   * "end of list"; end of list requires positive evidence (see
   * decideEndOfList). The page is kept open between batches; after a
   * restart it is reloaded and scrolled back to the offset (dedupe upstream
   * makes any overlap harmless).
   */
  async getExistingConnections(cursor: LinkedInConnectionsCursor | null, batchSize: number): Promise<LinkedInConnectionsPage> {
    if (!this.context) return { ok: false, code: 'BROWSER_CLOSED', accountState: 'DISCONNECTED', message: 'The LinkedIn browser is not open.' };
    let page: Page;
    try {
      page = await this.ensurePage();
    } catch (err) {
      return { ok: false, code: 'BROWSER_ERROR', accountState: 'DISCONNECTED', message: describeError(err) };
    }
    let state = await this.safeInspectSettled(page);
    if (state.state !== 'CONNECTED') return { ok: false, code: this.blockCodeForState(state.state), accountState: state.state, message: `LinkedIn state is ${state.state}.` };

    const offset = Math.max(0, cursor?.offset ?? 0);
    const target = offset + Math.max(1, batchSize);
    const onList = page.url().startsWith(CONNECTIONS_URL) && (await this.countDistinctConnections(page)) > 0;
    if (!onList) {
      try {
        await this.navigate(page, CONNECTIONS_URL);
      } catch (err) {
        return { ok: false, code: 'NAVIGATION_FAILED', accountState: (await this.safeInspect(page)).state, message: err instanceof BrowserError ? err.userMessage : describeError(err) };
      }
      state = await this.safeInspectSettled(page);
      if (state.state !== 'CONNECTED') return { ok: false, code: this.blockCodeForState(state.state), accountState: state.state, message: `LinkedIn state is ${state.state} on the connections page.` };
    }

    // The list must be recognisable before anything else: wait (explicitly) for the first profile anchor.
    const deadline = Date.now() + 15_000;
    let count = await this.countDistinctConnections(page);
    while (count === 0 && Date.now() < deadline) {
      await page.waitForTimeout(1_000);
      count = await this.countDistinctConnections(page);
    }
    if (count === 0) {
      const state = await this.safeInspect(page);
      if (state.state !== 'CONNECTED') return { ok: false, code: this.blockCodeForState(state.state), accountState: state.state, message: `LinkedIn state is ${state.state} on the connections page.` };
      return { ok: false, code: 'LIST_UNRECOGNISED', accountState: state.state, message: 'No connection cards were recognised on the connections page (LinkedIn markup may have changed). Nothing was read; the cursor is unchanged.' };
    }

    // Scroll gently (one container scroll, then an explicit wait) until enough distinct cards
    // exist or the list stops growing across several increasingly long waits.
    let stalled = 0;
    const waits = [3_500, 5_000, 6_000, 6_000];
    while (count < target && stalled < waits.length) {
      await this.scrollConnectionsList(page);
      await page.waitForTimeout(waits[stalled] + Math.floor(Math.random() * 500));
      const next = await this.countDistinctConnections(page);
      stalled = next > count ? 0 : stalled + 1;
      count = next;
      const mid = await this.safeInspect(page);
      if (mid.state !== 'CONNECTED') return { ok: false, code: this.blockCodeForState(mid.state), accountState: mid.state, message: `LinkedIn state changed to ${mid.state} while reading connections.` };
    }

    const anchors = await this.readConnectionAnchors(page);
    const cards = parseConnectionCards(anchors);
    const items: LinkedInConnectionRecord[] = cards.slice(offset, target).map((c) => ({ profileUrl: c.profileUrl, fullName: c.fullName, headline: c.headline, connectedOn: c.connectedOn }));
    const consumed = offset + items.length;
    const endTextSeen = await page.evaluate((re) => new RegExp(re, 'i').test((document.querySelector('main') as HTMLElement | null)?.innerText || ''), CONNECTION_SELECTORS.endText.source).catch(() => false);
    const moreControlPresent = (await this.firstVisible(page, CONNECTION_SELECTORS.showMore, 300)) !== null;
    const end = decideEndOfList({ cardsRendered: cards.length, consumed, stalled: stalled >= waits.length, endTextSeen, moreControlPresent });
    const nextCursor = end ? null : { offset: consumed, lastSlug: items.length ? linkedInProfileSlug(items[items.length - 1].profileUrl) : (cursor?.lastSlug ?? null) };
    return { ok: true, items, nextCursor, accountState: (await this.safeInspect(page)).state };
  }

  /**
   * Read the SETTLED thread with one connection (see thread-settle.ts - the
   * same algorithm and stability rules used at FIRST_MESSAGE send time).
   * Opens the composer the same way a send would (profile -> verified name
   * -> Message), then polls the visible events for the settle window (or
   * until messages are seen), attributes each message to the contact (name
   * matches) or to us, then closes the overlay. Nothing is typed. Only
   * `emptiness === 'EMPTY_VERIFIED'` may be classified NEVER_CONTACTED; an
   * EMPTY_OBSERVED or UNKNOWN read is UNCLEAR (review).
   */
  async getConversationHistory(target: LinkedInSendTarget): Promise<LinkedInConversationHistory> {
    // Diagnostic step trace (same bounded, secret-free collector the send path uses). Recording never changes the read.
    const tracer = new SendTracer(() => this.context?.pages() ?? []);
    const result = await this.getConversationHistoryTraced(target, tracer);
    tracer.record(
      'history:result',
      null,
      result.ok
        ? { ok: true, found: result.found, settled: result.settled, pollsUsed: result.pollsUsed, messageCount: result.messages.length, accountState: result.accountState }
        : { ok: false, code: result.code, accountState: result.accountState, message: result.message.slice(0, 200) }
    );
    return { ...result, trace: tracer.entries };
  }

  private async getConversationHistoryTraced(target: LinkedInSendTarget, tracer: SendTracer): Promise<LinkedInConversationHistory> {
    const opened = await this.openVerifiedConversation(target, tracer);
    if (!opened.ok) {
      const r = opened.result;
      if (r.outcome === 'FAILED' && r.code === 'MESSAGE_CONTROL_UNAVAILABLE') {
        // Not messageable from the profile: no thread could be read, so nothing is proven either way.
        return { ok: true, found: false, settled: false, emptiness: 'UNKNOWN', pollsUsed: 0, threadUrl: null, participantName: null, messages: [], displayTimeZone: null, accountState: r.accountState };
      }
      const code: SendBlockReason | SendFailureCode = r.outcome === 'BLOCKED' || r.outcome === 'FAILED' ? r.code : 'INTERNAL_ERROR';
      return { ok: false, code, accountState: r.accountState, message: r.message };
    }
    try {
      return await this.readOpenedConversation(opened, target, tracer);
    } finally {
      opened.evidence?.detach();
    }
  }

  private async readOpenedConversation(opened: OpenedConversation, target: LinkedInSendTarget, tracer: SendTracer): Promise<LinkedInConversationHistory> {
    const { page, scope, container } = opened;
    const slug = linkedInProfileSlug(target.profileUrl) ?? '';
    const settled = await this.settleThreadHistoryFor(page, scope, container, target, slug, tracer, 'history', opened.evidence);
    tracer.record('history:settled', page, { outcome: settled.outcome, settled: settled.settled, pollsUsed: settled.pollsUsed, messageCount: settled.messages.length, blockedState: settled.blockedState?.state ?? null, recipientMismatch: settled.recipientMismatch !== null });
    const displayTimeZone = await this.detectDisplayTimeZone(scope);
    await this.closeConversationOverlay(scope, container, page);
    tracer.record('history:closed', page);
    if (settled.blockedState) return { ok: false, code: this.blockCodeForState(settled.blockedState.state), accountState: settled.blockedState.state, message: `LinkedIn state was ${settled.blockedState.state} while reading the conversation history.` };
    if (settled.recipientMismatch) return { ok: false, code: 'RECIPIENT_MISMATCH', accountState: (await this.safeInspect(page)).state, message: settled.recipientMismatch };
    return {
      ok: true,
      found: settled.messages.length > 0,
      settled: settled.settled,
      emptiness: settled.outcome,
      pollsUsed: settled.pollsUsed,
      threadUrl: settled.threadUrl,
      participantName: settled.shownName ?? opened.headerName,
      messages: settled.messages,
      displayTimeZone,
      accountState: (await this.safeInspect(page)).state
    };
  }

  /**
   * Shared entry point into settleThreadHistory (thread-settle.ts) for both
   * FIRST_MESSAGE send-time verification and existing-connection history
   * classification. Binds the pure algorithm to a live read of the page:
   * re-checks account state and recipient identity on every poll (so a
   * challenge or a recipient change is caught mid-settle, not just at the
   * start), and attributes messages the same way for both callers.
   */
  private async settleThreadHistoryFor(page: Page, scope: Scope, container: Locator | null, target: LinkedInSendTarget, slug: string, tracer?: SendTracer, step = 'settle', evidence: ComposeEvidenceRecorder | null = null): Promise<SettledThreadHistory> {
    let poll = 0;
    const readOnce = async (): Promise<ThreadReadOutcome> => {
      const pollIndex = poll++;
      const state = await this.safeInspect(page);
      if (state.state !== 'CONNECTED') return { kind: 'blocked', state };
      const header = await this.verifyConversationHeader(scope, container, target, slug);
      if (!header.ok) return { kind: 'recipient_mismatch', message: header.message };
      const raw = await this.readThreadEvents(scope, container);
      const threadUrl = await this.threadUrl(page, scope, container);
      tracer?.record(`${step}:poll${pollIndex}`, page, { count: raw.length, isNew: header.isNew, shownName: header.shownName });
      if (raw.length === 0) return { kind: 'empty', shownName: header.shownName, isNew: header.isNew, threadUrl };
      const displayTimeZone = await this.detectDisplayTimeZone(scope);
      const messages = attributeThreadMessages(raw, { expectedFullName: target.expectedFullName, expectedFirstName: target.expectedFirstName, slug, contactHrefs: header.participantHrefs }, new Date(), displayTimeZone);
      return { kind: 'messages', messages, shownName: header.shownName, isNew: header.isNew, threadUrl };
    };
    // The page alone never proves emptiness. Only recipient-bound compose evidence (LinkedIn's own responses for this
    // compose, compose-evidence.ts) can turn a whole window of empty reads into EMPTY_VERIFIED - or overrule it as an
    // existing conversation. Without evidence (legacy click path) an empty thread is at most EMPTY_OBSERVED.
    const verifyEmpty = evidence
      ? async (): Promise<EmptyVerification> => {
          const result = await evidence.evaluate();
          tracer?.record(`${step}:compose-evidence`, page, { verdict: result.verdict, responses: evidence.snapshot().length, reason: result.reason.slice(0, 160) });
          if (result.verdict === 'NEW') return { verified: true, evidence: result.reason };
          if (result.verdict === 'EXISTING') return { verified: false, existing: true, reason: result.reason };
          return { verified: false, reason: result.reason };
        }
      : undefined;
    return settleThreadHistory(readOnce, (ms) => this.pause(ms), undefined, verifyEmpty);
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

  /**
   * Steps 1-5 shared by sending and history reading, verified against the
   * 2026 markup: profile -> identity (first visible h2 in main + document
   * title + URL slug must all agree; first-name-only never matches) -> the
   * profile's own exact-text "Message" control (scoped to the top card, not
   * the "More profiles for you" rail) -> composer, which LinkedIn now serves
   * inside a messaging-overlay iframe -> conversation header/recipient must
   * identify the same member (profile-slug link, recipient pill or heading).
   */
  /**
   * Opens and verifies the conversation (see openVerifiedConversationSteps). Owns the compose-evidence recorder
   * until it is handed to the caller: on any failure - or an exception - it is detached here, so no listener
   * outlives a failed open.
   */
  private async openVerifiedConversation(target: LinkedInSendTarget, tracer?: SendTracer): Promise<OpenedConversation | { ok: false; result: LinkedInSendResult }> {
    const holder: { recorder: ComposeEvidenceRecorder | null } = { recorder: null };
    try {
      const opened = await this.openVerifiedConversationSteps(target, tracer, holder);
      if (!opened.ok) holder.recorder?.detach();
      return opened;
    } catch (err) {
      holder.recorder?.detach();
      throw err;
    }
  }

  private async openVerifiedConversationSteps(target: LinkedInSendTarget, tracer: SendTracer | undefined, holder: { recorder: ComposeEvidenceRecorder | null }): Promise<OpenedConversation | { ok: false; result: LinkedInSendResult }> {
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

    let state = await this.safeInspectSettled(page, tracer, '1:initial-state');
    if (state.state !== 'CONNECTED') return fail(this.blockedForState(state, 'before navigating to the profile'));

    try {
      await this.navigate(page, target.profileUrl);
    } catch (err) {
      tracer?.record('2:navigate-failed', page, { error: describeError(err).slice(0, 160) });
      return fail(this.failedResult('NAVIGATION_FAILED', err instanceof BrowserError ? err.userMessage : describeError(err), (await this.safeInspect(page)).state));
    }
    state = await this.safeInspectSettled(page, tracer, '2:profile-state');
    if (state.state !== 'CONNECTED') return fail(this.blockedForState(state, 'after opening the profile'));
    const title = await page.title().catch(() => '');
    if (/\/in\/unavailable|\/404/i.test(page.url()) || /page not found|this page doesn.t exist/i.test(title.toLowerCase())) {
      return fail(this.failedResult('PROFILE_NOT_FOUND', 'LinkedIn reports this profile does not exist or is unavailable.', state.state));
    }

    // Identity: first visible name heading (h2 in 2026 markup; h1 legacy), cross-checked with the title and the slug.
    const heading = await this.firstVisible(page, PROFILE_2026.nameHeading, Math.min(this.navigationTimeoutMs, 20_000));
    const headingName = heading ? (await heading.innerText().catch(() => '')).replace(/\s+/g, ' ').trim() : null;
    const identity = verifyProfileIdentity({ headingName, title, currentUrl: page.url(), expectedSlug: slug, expectedFullName: target.expectedFullName, expectedFirstName: target.expectedFirstName });
    tracer?.record('3:identity', page, { ok: identity.ok, headingPresent: !!headingName });
    if (!identity.ok) {
      const notFound = !headingName;
      return fail(notFound ? this.failedResult('PROFILE_NOT_FOUND', identity.reason, state.state) : this.blockedResult('RECIPIENT_MISMATCH', identity.reason, state.state));
    }

    // The profile's own "Message" control, chosen by exact visible text and proximity to the name heading.
    const messageControl = await this.findMessageControl(page, heading, target);
    if (!messageControl) {
      return fail(this.failedResult('MESSAGE_CONTROL_UNAVAILABLE', 'No "Message" action is available on this profile (not connected or messaging is restricted).', state.state));
    }
    // Re-verify the member right before the click (the page may have re-rendered).
    const recheckName = heading ? (await heading.innerText().catch(() => '')).replace(/\s+/g, ' ').trim() : null;
    const recheck = verifyProfileIdentity({ headingName: recheckName, title: await page.title().catch(() => ''), currentUrl: page.url(), expectedSlug: slug, expectedFullName: target.expectedFullName, expectedFirstName: target.expectedFirstName });
    if (!recheck.ok) return fail(this.blockedResult('RECIPIENT_MISMATCH', `Before clicking Message: ${recheck.reason}`, state.state));
    // The 2026 "Message" control is an anchor to the messaging compose route. Loading that href as a top-level
    // navigation is deterministic: the composer renders in the visible top document. Clicking it instead may be
    // handled by the page script, which opens the composer inside a hidden preload frame (opacity 0, z-index -1)
    // where nothing is visible or pointer-reachable. Buttons without an href are still clicked (legacy markup).
    const controlHref = await messageControl.getAttribute('href').catch(() => null);
    const composeUrl = composeUrlFromControl(controlHref, page.url());
    let navigatedToCompose = false;
    if (composeUrl) {
      tracer?.record('4:message-control', page, { controlHref: traceUrl(controlHref), method: 'navigate' });
      // Start observing BEFORE the compose route loads: LinkedIn answers the compose option for this recipient before
      // the composer renders. Passive only - responses the session already receives, bound to this recipient.
      const recipientId = composeRecipientId(composeUrl);
      if (recipientId) holder.recorder = this.createComposeEvidence(page, recipientId);
      try {
        await this.navigate(page, composeUrl);
      } catch (err) {
        tracer?.record('4:navigate-failed', page, { error: describeError(err).slice(0, 160) });
        return fail(this.failedResult('NAVIGATION_FAILED', err instanceof BrowserError ? err.userMessage : describeError(err), (await this.safeInspect(page)).state));
      }
      navigatedToCompose = true;
      state = await this.safeInspectSettled(page, tracer, '4:compose-state');
      if (state.state !== 'CONNECTED') return fail(this.blockedForState(state, 'after opening the message composer'));
    } else {
      const overlayWaitStarted = Date.now();
      await this.waitForOverlayReady(page, 8_000);
      tracer?.record('4:message-control', page, { overlayWaitMs: Date.now() - overlayWaitStarted, controlHref: null, method: 'click' });
      try {
        await messageControl.click({ timeout: 10_000 });
      } catch (err) {
        tracer?.record('4:click-failed', page, { error: describeError(err).slice(0, 160) });
        return fail(this.failedResult('MESSAGE_CONTROL_UNAVAILABLE', `The "Message" control could not be activated: ${describeError(err)}`, (await this.safeInspect(page)).state));
      }
      tracer?.record('4:after-click', page);
    }

    // Find the composer in the visible document / visible frames. If nothing appears within 12 s: after a navigation
    // simply wait longer; after a click, click the same (idempotent) compose control once more - it only opens or
    // focuses the compose window and can never send - then wait longer.
    let found = await this.findComposer(page, 12_000);
    if (!found) {
      if (!navigatedToCompose) {
        const stillVerified = verifyProfileIdentity({ headingName: heading ? (await heading.innerText().catch(() => '')).replace(/\s+/g, ' ').trim() : null, title: await page.title().catch(() => ''), currentUrl: page.url(), expectedSlug: slug, expectedFullName: target.expectedFullName, expectedFirstName: target.expectedFirstName });
        if (!stillVerified.ok) return fail(this.blockedResult('RECIPIENT_MISMATCH', `Before retrying Message: ${stillVerified.reason}`, state.state));
        await messageControl.click({ timeout: 10_000 }).catch(() => undefined);
      }
      found = await this.findComposer(page, 18_000);
    }
    if (!found) {
      tracer?.record('4:composer-not-found', page);
      return fail(this.failedResult('COMPOSER_NOT_FOUND', 'The message composer did not open.', (await this.safeInspect(page)).state));
    }
    const { scope, composer } = found;
    tracer?.record('4:composer-found', page, { composerScope: scope === page ? 'page' : `frame:${traceUrl((scope as Frame).url())}` });
    const container = await this.conversationContainerFor(composer);
    const headerCheck = await this.verifyConversationHeader(scope, container, target, slug);
    tracer?.record('5:recipient-check', page, { ok: headerCheck.ok, shownName: headerCheck.shownName, isNew: headerCheck.isNew });
    if (!headerCheck.ok) {
      await this.closeConversationOverlay(scope, container, page);
      return fail(this.blockedResult('RECIPIENT_MISMATCH', headerCheck.message, state.state));
    }
    return { ok: true, page, scope, composer, container, state, headerName: headerCheck.shownName, isNewConversation: headerCheck.isNew, participantHrefs: headerCheck.participantHrefs, evidence: holder.recorder };
  }

  /** Passive compose-evidence listener on the page (seam for tests). */
  protected createComposeEvidence(page: Page, recipientId: string): ComposeEvidenceRecorder {
    return new ComposeEvidenceRecorder(page as unknown as ResponseSource, recipientId);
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

  /** Distinct profile URLs currently rendered in the list (2026 markup), falling back to legacy cards. */
  private async countDistinctConnections(page: Page): Promise<number> {
    const modern = await page
      .evaluate((sel) => new Set(Array.from(document.querySelectorAll<HTMLAnchorElement>(sel)).map((a) => a.href.split('?')[0].replace(/\/+$/, '').toLowerCase())).size, CONNECTION_SELECTORS.profileAnchor)
      .catch(() => 0);
    if (modern > 0) return modern;
    for (const selector of CONNECTION_SELECTORS.card) {
      const n = await page.locator(selector).count().catch(() => 0);
      if (n > 0) return n;
    }
    return 0;
  }

  /** Scroll the list's real scroll container (the largest scrollable element; the window as a last resort) by one viewport-ish step to the bottom. */
  private async scrollConnectionsList(page: Page): Promise<void> {
    await page
      .evaluate(() => {
        const scrollables = Array.from(document.querySelectorAll<HTMLElement>('main, div, section')).filter((e) => {
          const cs = getComputedStyle(e);
          return /(auto|scroll)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 50;
        });
        const el = scrollables.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
        if (el) el.scrollTop = el.scrollHeight;
        else window.scrollTo(0, document.documentElement.scrollHeight);
      })
      .catch(() => undefined);
  }

  /** Read every profile anchor in the list as plain data (href, text, photo alt, enclosing card text). Runs in the page. */
  private async readConnectionAnchors(page: Page): Promise<RawConnectionAnchor[]> {
    const modern = await page
      .evaluate((sel) => {
        const clean = (t: string): string => (t || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
        return Array.from(document.querySelectorAll<HTMLAnchorElement>(sel)).map((a) => {
          let card: HTMLElement | null = a;
          for (let i = 0; i < 8 && card; i++) {
            if (/connected on/i.test(card.innerText || '')) break;
            card = card.parentElement;
          }
          const img = a.querySelector('img');
          return { href: a.href, text: clean(a.innerText), hasImg: img !== null, imgAlt: img ? img.getAttribute('alt') : null, cardText: card ? clean(card.innerText).slice(0, 400) : null };
        });
      }, CONNECTION_SELECTORS.profileAnchor)
      .catch(() => [] as RawConnectionAnchor[]);
    if (modern.length > 0) return modern;
    // Legacy markup fallback.
    const selectors = { card: [...CONNECTION_SELECTORS.card], link: [...CONNECTION_SELECTORS.link], name: [...CONNECTION_SELECTORS.name], headline: [...CONNECTION_SELECTORS.headline] };
    return page
      .evaluate((sel) => {
        const pick = (root: Element, list: string[]): HTMLElement | null => {
          for (const s of list) {
            const el = root.querySelector(s) as HTMLElement | null;
            if (el) return el;
          }
          return null;
        };
        let cards: Element[] = [];
        for (const s of sel.card) {
          cards = Array.from(document.querySelectorAll(s));
          if (cards.length > 0) break;
        }
        return cards.flatMap((card) => {
          const link = pick(card, sel.link) as HTMLAnchorElement | null;
          if (!link) return [];
          const name = pick(card, sel.name)?.innerText || link.innerText || '';
          const headline = pick(card, sel.headline)?.innerText ?? '';
          return [{ href: link.href, text: `${name}\n${headline}`, hasImg: false, imgAlt: null, cardText: (card as HTMLElement).innerText.slice(0, 400) }];
        });
      }, selectors)
      .catch(() => [] as RawConnectionAnchor[]);
  }

  /**
   * Read thread events as plain data. Works on the legacy `msg-s-*` markup
   * that the overlay iframe still uses, and falls back to structure: list
   * items that contain a paragraph, with the nearest sender link/name and
   * <time> (datetime attribute preferred; text otherwise, never guessed).
   */
  private async readThreadEvents(scope: Scope, container: Locator | null): Promise<RawThreadEvent[]> {
    const root = container ?? scope.locator('body');
    const handle = await root.elementHandle().catch(() => null);
    if (!handle) return [];
    const selectors = {
      event: [...LINKEDIN_SELECTORS.messageEvent, '[role="list"] > li', 'ul > li'],
      body: [...LINKEDIN_SELECTORS.messageBody, 'p'],
      sender: [...THREAD_SELECTORS.senderName, 'a[href*="/in/"]'],
      senderLink: ['a.msg-s-message-group__profile-link', '.msg-s-message-group__meta a[href*="/in/"]', 'a.msg-s-event-listitem__link[href*="/in/"]', 'a[href*="/in/"]'],
      time: [...THREAD_SELECTORS.timestamp, 'time'],
      date: [...THREAD_SELECTORS.dateHeading]
    };
    try {
      return await handle.evaluate((rootEl, sel) => {
        const pick = (el: Element, list: string[]): HTMLElement | null => {
          for (const s of list) {
            const found = el.querySelector(s) as HTMLElement | null;
            if (found) return found;
          }
          return null;
        };
        let events: Element[] = [];
        for (const s of sel.event) {
          events = Array.from(rootEl.querySelectorAll(s)).filter((e) => pick(e, sel.body) !== null);
          if (events.length > 0) break;
        }
        const out: { senderName: string | null; senderHref: string | null; dateText: string | null; timeText: string | null; datetime: string | null; text: string }[] = [];
        let currentDate: string | null = null;
        for (const ev of events) {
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
          const sender = pick(ev, sel.sender);
          const senderLink = pick(ev, sel.senderLink);
          const time = pick(ev, sel.time);
          out.push({
            senderName: sender?.innerText ?? null,
            senderHref: senderLink?.getAttribute('href') ?? sender?.getAttribute('href') ?? null,
            dateText: currentDate,
            timeText: time?.innerText ?? null,
            datetime: time?.getAttribute('datetime') ?? null,
            text: body.innerText
          });
        }
        return out;
      }, selectors);
    } catch {
      return [];
    }
  }

  /**
   * The IANA timezone the page (and therefore LinkedIn's rendered times) is
   * using. Read from the same document/frame the thread was read from; null
   * when it cannot be determined confidently, in which case displayed times
   * are never interpreted at all.
   */
  private async detectDisplayTimeZone(scope: Scope): Promise<string | null> {
    try {
      const tz = await scope.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone');
      return typeof tz === 'string' && tz.trim() && isValidTimeZone(tz.trim()) ? tz.trim() : null;
    } catch {
      return null;
    }
  }

  /**
   * Best-effort tidy-up after a read-only inspection so the next profile
   * starts clean: legacy bubbles have a close control; the 2026 overlay is a
   * full messaging app in an iframe, where an unsent "New message" draft is
   * discarded by removing its recipient pill, after which the overlay is
   * collapsed from the main page. Nothing here can send anything.
   */
  private async closeConversationOverlay(scope: Scope, container: Locator | null, page?: Page): Promise<void> {
    const root = container ?? scope.locator('body');
    for (const selector of PROFILE_2026.closeOverlay) {
      const btn = root.locator(selector).filter({ visible: true }).first();
      if ((await btn.count().catch(() => 0)) > 0) {
        await btn.click({ timeout: 3_000 }).catch(() => undefined);
        return;
      }
    }
    const pill = scope.locator('button[aria-label^="Remove " i]').filter({ visible: true }).first();
    if ((await pill.count().catch(() => 0)) > 0) await pill.click({ timeout: 3_000 }).catch(() => undefined);
    if (page) {
      const bubble = page.locator('[class*="msg-overlay-bubble-header__button"]').filter({ visible: true }).first();
      if ((await bubble.count().catch(() => 0)) > 0) await bubble.click({ timeout: 3_000 }).catch(() => undefined);
    }
  }

  /** Wait until the messaging overlay (iframe or legacy bubble bar) exists; the compose link needs it to be there. */
  private async waitForOverlayReady(page: Page, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (page.frames().some((f) => isOverlayFrame(f))) return;
      if ((await page.locator('[class*="msg-overlay-bubble-header"]').count().catch(() => 0)) > 0) return;
      await this.pause(500);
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

  private blockedForState(state: LinkedInAccountStateResult, when: string): LinkedInSendResult {
    return this.blockedResult(this.blockCodeForState(state.state), `LinkedIn state was ${state.state} ${when}; the send was stopped. (${state.reason}${state.currentUrl ? ` at ${traceUrl(state.currentUrl)}` : ''})`, state.state);
  }

  private async safeInspect(page: Page): Promise<LinkedInAccountStateResult> {
    try {
      return await this.inspect(page);
    } catch {
      return { state: this.context ? 'UNKNOWN' : 'DISCONNECTED', isAuthenticated: false, currentUrl: null, reason: 'inspection failed', detectedAt: new Date().toISOString() };
    }
  }

  /**
   * Gating inspection: like safeInspect but gives a member page that is
   * still hydrating time to show its header (the messaging app renders the
   * composer before its global nav). UNKNOWN after the settle window still
   * blocks; challenge / login states return immediately. Never infers
   * CONNECTED from the URL.
   */
  private async safeInspectSettled(page: Page, tracer?: SendTracer, step = 'inspect'): Promise<LinkedInAccountStateResult> {
    try {
      return await this.inspectSettled(page, 8_000, (poll, result, signals) => tracer?.record(`${step}:poll${poll}`, page, tracer.stateDetail(result, signals)));
    } catch (err) {
      tracer?.record(`${step}:threw`, page, { error: describeError(err).slice(0, 160) });
      return { state: this.context ? 'UNKNOWN' : 'DISCONNECTED', isAuthenticated: false, currentUrl: null, reason: 'inspection failed', detectedAt: new Date().toISOString() };
    }
  }

  /** First visible element among the candidate selectors (in a page or frame), waiting up to `timeoutMs` in total. */
  private async firstVisible(scope: Scope, selectors: readonly string[], timeoutMs: number): Promise<Locator | null> {
    const deadline = Date.now() + timeoutMs;
    do {
      for (const selector of selectors) {
        const loc = scope.locator(selector).filter({ visible: true }).first();
        if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) return loc;
      }
      await this.pause(400);
    } while (Date.now() < deadline);
    return null;
  }

  protected pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * The profile's own "Message" control: an `a` or `button` in main whose
   * visible text is exactly "Message" (2026: an anchor to /messaging/compose
   * with no aria-label; legacy: a button "Message <Name>"), chosen by
   * `selectMessageControl` - never a generic "contains Message" match.
   */
  private async findMessageControl(page: Page, heading: Locator | null, target: LinkedInSendTarget): Promise<Locator | null> {
    const candidates = page.locator('main a, main button').filter({ hasText: /^\s*Message\s*$/i });
    const n = await candidates.count().catch(() => 0);
    const headingTop = heading ? ((await heading.boundingBox().catch(() => null))?.y ?? null) : null;
    const described: MessageControlCandidate[] = [];
    const locators: Locator[] = [];
    for (let i = 0; i < n; i++) {
      const loc = candidates.nth(i);
      if (!(await loc.isVisible().catch(() => false))) continue;
      const box = await loc.boundingBox().catch(() => null);
      described.push({
        text: (await loc.innerText().catch(() => '')).replace(/\s+/g, ' ').trim(),
        ariaLabel: await loc.getAttribute('aria-label').catch(() => null),
        href: await loc.getAttribute('href').catch(() => null),
        offsetFromHeading: box && headingTop !== null ? box.y - headingTop : null
      });
      locators.push(loc);
    }
    let chosen = selectMessageControl(described, target.expectedFullName, target.expectedFirstName);
    if (chosen === null) {
      // Legacy top card: aria-labelled "Message <Name>" buttons/links.
      for (const container of LINKEDIN_SELECTORS.profileMessageContainer) {
        const scope = page.locator(container).first();
        if ((await scope.count().catch(() => 0)) === 0) continue;
        for (const role of ['button', 'link'] as const) {
          const control = scope.getByRole(role, { name: PROFILE_MESSAGE_NAME }).filter({ visible: true }).first();
          if ((await control.count().catch(() => 0)) > 0) {
            const label = ((await control.getAttribute('aria-label').catch(() => null)) ?? (await control.innerText().catch(() => ''))).trim();
            const named = label.replace(/^message\s*/i, '').trim();
            if (!named || pageNameMatches(named, target.expectedFullName, target.expectedFirstName)) return control;
          }
        }
      }
      chosen = null;
    }
    return chosen === null ? null : locators[chosen];
  }

  /** Locate the composer in the main document or any frame (the 2026 overlay is an iframe under /preload/). */
  private async findComposer(page: Page, timeoutMs: number): Promise<{ scope: Scope; composer: Locator } | null> {
    const deadline = Date.now() + timeoutMs;
    do {
      const found = await this.findComposerOnce(page);
      if (found) return found;
      await this.pause(500);
    } while (Date.now() < deadline);
    return null;
  }

  /** One pass over the visible document and usable frames: the composer as it exists RIGHT NOW, or null. Never waits. */
  private async findComposerOnce(page: Page): Promise<{ scope: Scope; composer: Locator } | null> {
    const frames: Frame[] = [];
    for (const f of page.frames()) {
      if (f === page.mainFrame() || !/linkedin\.com/i.test(f.url())) continue;
      // Only frames a person could see and click. LinkedIn's hidden /preload/ backing frame (opacity 0, z-index -1)
      // hosts a working messaging app, but nothing typed there is visible or pointer-reachable.
      if (await this.isFrameUsable(f)) frames.push(f);
    }
    const scopes: Scope[] = [page, ...frames];
    // Prefer a (visible) messaging overlay frame when present.
    scopes.sort((a, b) => Number(isOverlayFrame(b)) - Number(isOverlayFrame(a)));
    for (const scope of scopes) {
      for (const selector of LINKEDIN_SELECTORS.composer) {
        const loc = scope.locator(selector).filter({ visible: true }).first();
        if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) return { scope, composer: loc };
      }
    }
    return null;
  }

  private async isFrameUsable(frame: Frame): Promise<boolean> {
    try {
      const el = await frame.frameElement();
      const facts = await el.evaluate((node) => {
        const f = node as HTMLIFrameElement;
        const cs = getComputedStyle(f);
        const r = f.getBoundingClientRect();
        return { display: cs.display, visibility: cs.visibility, opacity: cs.opacity, zIndex: cs.zIndex, width: r.width, height: r.height };
      });
      return isUsableComposerFrame(facts);
    } catch {
      return false;
    }
  }

  private async conversationContainerFor(composer: Locator): Promise<Locator | null> {
    for (const selector of LINKEDIN_SELECTORS.conversationContainer) {
      const className = selector.split(' ').pop()?.replace(/^\./, '') ?? '';
      if (!className) continue;
      const container = composer.locator(`xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' ${className} ')][1]`).first();
      if ((await container.count().catch(() => 0)) > 0) return container;
    }
    // Structural fallback: the nearest ancestor that also holds a heading (the overlay bubble / compose window).
    const structural = composer.locator('xpath=ancestor::*[.//h2 or .//h3 or .//*[@role="heading"]][1]').first();
    return (await structural.count().catch(() => 0)) > 0 ? structural : null;
  }

  /**
   * The open conversation must identify the intended member: a profile link
   * with the expected slug (strongest), the recipient pill of a new-message
   * compose, or a heading/title naming them. A compose window ("New
   * message") is a valid, empty conversation.
   */
  private async verifyConversationHeader(scope: Scope, container: Locator | null, target: LinkedInSendTarget, slug: string): Promise<{ ok: boolean; message: string; shownName: string | null; isNew: boolean; participantHrefs: string[] }> {
    const root = container ?? scope.locator('body');
    const isNew = (await root.locator('h2, h3, [role="heading"]').filter({ hasText: /^\s*New message\s*$/i }).count().catch(() => 0)) > 0;
    const no = (message: string, shownName: string | null, isNewFlag = isNew): { ok: false; message: string; shownName: string | null; isNew: boolean; participantHrefs: string[] } => ({ ok: false, message, shownName, isNew: isNewFlag, participantHrefs: [] });
    const slugLink = root.locator(`a[href*="/in/${slug}"]`).filter({ visible: true }).first();
    if ((await slugLink.count().catch(() => 0)) > 0) {
      const text = (await slugLink.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      const href = (await slugLink.getAttribute('href').catch(() => null)) ?? '';
      return { ok: true, message: 'Conversation identifies the member by profile link.', shownName: text || target.expectedFullName, isNew, participantHrefs: [href] };
    }
    const pill = root.locator(`button[aria-label^="Remove " i]`).filter({ visible: true }).first();
    if ((await pill.count().catch(() => 0)) > 0) {
      const named = ((await pill.getAttribute('aria-label').catch(() => '')) ?? '').replace(/^remove\s*/i, '').trim();
      if (pageNameMatches(named, target.expectedFullName, target.expectedFirstName)) return { ok: true, message: 'Compose recipient matches the member.', shownName: named, isNew: true, participantHrefs: [] };
      return no(`The compose window is addressed to "${named.slice(0, 60)}", not ${target.expectedFullName}.`, named, true);
    }
    // Existing thread: the header links the counterpart, often by URN id rather than vanity slug. The name must agree.
    for (const selector of [...LINKEDIN_SELECTORS.conversationHeading, 'h2', 'h3', '[role="heading"]']) {
      const heading = root.locator(selector).filter({ visible: true }).first();
      if ((await heading.count().catch(() => 0)) === 0) continue;
      const text = (await heading.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
      if (!text || /^new message$/i.test(text) || /^conversation list$/i.test(text)) continue;
      if (pageNameMatches(text, target.expectedFullName, target.expectedFirstName)) {
        const hrefs: string[] = [];
        const links = root.locator('a[href*="/in/"]');
        const n = await links.count().catch(() => 0);
        for (let i = 0; i < Math.min(n, 12); i++) {
          const l = links.nth(i);
          const ltext = (await l.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
          const href = await l.getAttribute('href').catch(() => null);
          if (href && ltext && pageNameMatches(ltext, target.expectedFullName, target.expectedFirstName)) hrefs.push(href);
        }
        return { ok: true, message: 'Conversation header matches the member.', shownName: text, isNew, participantHrefs: hrefs };
      }
      return no(`The open conversation is with someone else ("${text.slice(0, 60)}"), not ${target.expectedFullName}.`, text);
    }
    return no('The conversation could not be tied to the intended member; refusing to proceed unverified.', null);
  }

  private async threadMessageBodies(scope: Scope, container: Locator | null): Promise<string[]> {
    const events = await this.readThreadEvents(scope, container);
    return events.map((e) => e.text).filter((t) => t.trim().length > 0);
  }

  private async clearComposer(page: Page, composer: Locator): Promise<void> {
    try {
      await composer.fill('', { timeout: 3_000 });
      if (!(await composer.innerText().catch(() => '')).trim()) return;
    } catch {
      // fall through to keyboard clearing
    }
    try {
      await composer.focus({ timeout: 3_000 });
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

  /**
   * Runs inside the settled reader's per-poll read, so the optional thread
   * anchor is inspected with count() and a bounded read (readThreadUrl):
   * on a "New message" composer the anchor does not exist and an unbounded
   * getAttribute() would wait the context default (45s) - longer than the
   * whole settle window. Absence is a fast, ordinary result here.
   */
  private async threadUrl(page: Page, scope: Scope, container: Locator | null): Promise<string | null> {
    const anchor = (container ?? scope.locator('body')).locator('a[href*="/messaging/thread/"]').first();
    return readThreadUrl(page.url(), anchor, sanitizeUrl);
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
    const config = this.options.getLaunchConfig();
    this.navigationTimeoutMs = config.navigationTimeoutMs;
    const { context: ctx, channel } = await launchDedicatedBrowser({ profileDir: this.options.profileDir, label: 'LinkedIn', channel: config.channel, navigationTimeoutMs: this.navigationTimeoutMs });
    ctx.on('close', () => {
      if (this.context === ctx) {
        this.context = null;
        this.options.onBrowserClosed?.('The LinkedIn browser window was closed.');
      }
    });
    this.context = ctx;
    this.resolvedChannel = channel;
    return ctx;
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
  protected async collectSignals(page: Page): Promise<PageSignals> {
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

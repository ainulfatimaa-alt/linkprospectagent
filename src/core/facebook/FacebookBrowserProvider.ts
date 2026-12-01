import type { BrowserContext, Page } from 'playwright-core';
import { BrowserError, describeError } from '../errors';
import type { FacebookGroupReadOptions, FacebookGroupReadResult, FacebookProvider, SourceDiscoveryOptions, SourceDiscoveryRead } from '../providers';
import type { ResearchPlan, ResearchSourceCandidate } from '../../shared/types/research';
import type { SourceReadOutcome } from '../../shared/types/social';
import { extractFacebookGroupSearchInPage, normalizeFacebookGroupResults } from '../research/source-discovery';
import type { FacebookStateResult } from '../../shared/types/facebook';
import { launchDedicatedBrowser, type BrowserChannelSetting } from '../browser/dedicated-browser';
import { looksLikeEverydayBrowserProfile } from '../linkedin/browser-paths';
import {
  FACEBOOK_HOME,
  FACEBOOK_LOGIN,
  classifyFacebookState,
  classifyGroupPage,
  collectFacebookSignalsInPage,
  disconnectedFacebookState,
  extractGroupArticlesInPage,
  groupFeedUrl,
  isFacebookChallenge,
  isFacebookHost,
  postIdFromLinks,
  type FacebookPageSignals,
  type RawFacebookArticle
} from './facebook-page';

export interface FacebookBrowserProviderOptions {
  profileDir: string;
  getLaunchConfig: () => { channel: BrowserChannelSetting; navigationTimeoutMs: number };
  onBrowserClosed?: (reason: string) => void;
  /** Test seam: supply the browser context (tests use a headless context whose network is served from local fixtures). */
  launchContext?: () => Promise<BrowserContext>;
}

/** Feed scrolls in a row that add no new post before the read ends (end of feed / nothing more loads). */
const IDLE_SCROLL_LIMIT = 2;
/** "See more" expansions per pass (keeps one pass short). */
const SEE_MORE_PER_PASS = 15;
/** A page that keeps navigating is re-read at most this many times before the error is reported. */
const READ_ATTEMPTS = 4;
const NAVIGATION_SETTLE_MS = 5_000;

/** The page navigated while it was being read (a redirect, a security check): the read changed nothing and can be repeated. */
export function isNavigationInterruption(err: unknown): boolean {
  return /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated|most likely because of a navigation/i.test(describeError(err));
}

/**
 * The ONLY file that drives a browser for Facebook. Same model as the
 * LinkedIn provider: a dedicated persistent profile, a VISIBLE window, the
 * operator signs in by hand, and challenges (checkpoint, CAPTCHA, login code,
 * restriction) stop everything - they are never solved or worked around.
 *
 * Read-only by construction: it navigates to Facebook's home/login page and
 * to the configured groups' feeds, scrolls the feed, expands "See more" on
 * posts and reads the text the page shows. There is no code path that
 * posts, comments, reacts, messages, joins a group or sends a friend
 * request. No stealth flags, no fingerprint changes, no randomized
 * "human-like" behaviour: pacing is a fixed, documented pause.
 */
export class FacebookBrowserProvider implements FacebookProvider {
  readonly name = 'FacebookBrowserProvider';

  private context: BrowserContext | null = null;
  private launching: Promise<BrowserContext> | null = null;
  private navigationTimeoutMs = 45_000;

  constructor(private readonly options: FacebookBrowserProviderOptions) {
    if (looksLikeEverydayBrowserProfile(options.profileDir)) {
      throw new BrowserError('Refusing to use an everyday Chrome/Edge profile. LinkProspect requires its own dedicated Facebook profile directory.');
    }
  }

  isBrowserOpen(): boolean {
    return this.context !== null;
  }

  async openLogin(): Promise<FacebookStateResult> {
    const page = await this.ensurePage();
    // Home first: an existing session lands on the feed, a missing one shows the sign-in form.
    await this.navigate(page, FACEBOOK_HOME);
    let state = await this.inspectSettled(page);
    if (state.state === 'UNKNOWN' || (state.state === 'LOGIN_REQUIRED' && !(await this.signals(page)).hasLoginForm)) {
      await this.navigate(page, FACEBOOK_LOGIN);
      state = await this.inspectSettled(page);
    }
    await page.bringToFront().catch(() => undefined);
    return state;
  }

  async getAccountState(options: { navigate?: boolean } = {}): Promise<FacebookStateResult> {
    if (!this.context) return disconnectedFacebookState();
    const page = await this.ensurePage();
    if (options.navigate ?? !isFacebookHost(page.url())) await this.navigate(page, FACEBOOK_HOME);
    return this.inspectSettled(page);
  }

  async readGroupPosts(groupId: string, o: FacebookGroupReadOptions): Promise<FacebookGroupReadResult> {
    if (!this.context) return { outcome: 'LOGIN_REQUIRED', state: disconnectedFacebookState(), articles: [], detail: 'The Facebook browser is not open.' };
    const page = await this.ensurePage();
    try {
      await this.navigate(page, groupFeedUrl(groupId));
    } catch (err) {
      return { outcome: 'ERROR', state: await this.safeInspect(page), articles: [], detail: err instanceof BrowserError ? err.userMessage : describeError(err) };
    }
    const first = await this.inspectSettled(page);
    const blocked = this.stateOutcome(first, []);
    if (blocked) return blocked;

    await page.waitForSelector('[role="feed"]', { timeout: 10_000 }).catch(() => undefined);
    const signals = await this.signals(page);
    // The page may have moved to a security check or sign-in page since the first look.
    const moved = this.stateOutcome(classifyFacebookState(signals), []);
    if (moved) return moved;
    const access = classifyGroupPage(signals);
    if (access.outcome !== 'OK') return { outcome: access.outcome, state: first, articles: [], detail: access.detail };

    const seen = new Map<string, RawFacebookArticle>();
    let idle = 0;
    for (let scroll = 0; ; scroll++) {
      if (o.shouldStop()) return { outcome: 'STOPPED', state: first, articles: [...seen.values()], detail: 'Stopped by the operator.' };
      await this.expandSeeMore(page);
      if (!this.onGroupPage(page, groupId)) {
        // A security check or sign-in page that replaced the group is reported as such, not as a layout problem.
        const now = await this.settledOrUnknown(page);
        return this.stateOutcome(now, [...seen.values()]) ?? { outcome: 'LAYOUT_UNRECOGNIZED', state: now, articles: [...seen.values()], detail: 'The Facebook window left the group page unexpectedly; reading stopped.' };
      }
      const { feed, articles } = await this.read(page, extractGroupArticlesInPage);
      if (!feed) {
        const now = await this.settledOrUnknown(page);
        return this.stateOutcome(now, [...seen.values()]) ?? { outcome: 'LAYOUT_UNRECOGNIZED', state: now, articles: [...seen.values()], detail: 'The group feed disappeared while reading; nothing more was read.' };
      }
      let added = 0;
      for (const a of articles) {
        const key = postIdFromLinks(a.permalinks) ?? a.text.trim().slice(0, 200);
        if (!key) continue;
        const prev = seen.get(key);
        if (!prev) {
          seen.set(key, a);
          added++;
        } else if (a.text.length > prev.text.length) {
          seen.set(key, a);
        }
      }
      o.onProgress?.(Math.min(seen.size, o.maxPosts));
      if (seen.size >= o.maxPosts || scroll >= o.maxScrolls) break;
      idle = added === 0 ? idle + 1 : 0;
      if (idle >= IDLE_SCROLL_LIMIT) break;

      await page.evaluate(() => window.scrollBy(0, Math.round(window.innerHeight * 0.9))).catch((err: unknown) => {
        if (!isNavigationInterruption(err)) throw err; // a scroll is never repeated; the page is classified below
      });
      await new Promise((r) => setTimeout(r, o.scrollPauseMs));
      const after = await this.inspectSettled(page);
      const stop = this.stateOutcome(after, [...seen.values()]);
      if (stop) return stop;
    }
    return { outcome: 'OK', state: first, articles: [...seen.values()].slice(0, o.maxPosts), detail: null };
  }

  async close(): Promise<void> {
    const ctx = this.context;
    this.context = null;
    if (!ctx) return;
    try {
      await ctx.close();
    } catch {
      // Already closed by the operator; the profile on disk (and the sign-in) is untouched.
    }
  }

  /**
   * Find groups for a plan with Facebook's own group search (the normal
   * search page, read-only: nothing is clicked, no group is joined). Private
   * groups the account is not in are listed as private and never read.
   */
  async discoverSources(plan: ResearchPlan, o: SourceDiscoveryOptions): Promise<SourceDiscoveryRead> {
    if (!this.context) return { outcome: 'LOGIN_REQUIRED', state: disconnectedFacebookState(), candidates: [], detail: 'The Facebook browser is not open.' };
    const page = await this.ensurePage();
    const terms = plan.searchTerms.facebookGroups.slice(0, plan.maxSourcesPerPlatform);
    if (terms.length === 0) return { outcome: 'OK', state: await this.safeInspect(page), candidates: [], detail: 'The plan has no Facebook group searches.' };
    const found = new Map<string, ResearchSourceCandidate>();
    let state = disconnectedFacebookState();
    for (let i = 0; i < terms.length; i++) {
      if (o.shouldStop()) break;
      if (i > 0) await new Promise((r) => setTimeout(r, o.pauseMs));
      try {
        await this.navigate(page, `${FACEBOOK_HOME}search/groups/?q=${encodeURIComponent(terms[i])}`);
      } catch (err) {
        return { outcome: 'ERROR', state: await this.safeInspect(page), candidates: [...found.values()], detail: err instanceof BrowserError ? err.userMessage : describeError(err) };
      }
      state = await this.inspectSettled(page);
      const stop = this.stateOutcome(state, []);
      if (stop) return { outcome: stop.outcome as SourceReadOutcome, state, candidates: [...found.values()], detail: stop.detail };
      await page.waitForSelector('[role="main"] a[href*="/groups/"]', { timeout: 8_000 }).catch(() => undefined);
      const raw = await this.read(page, extractFacebookGroupSearchInPage);
      for (const c of normalizeFacebookGroupResults(raw.groups, plan)) if (!found.has(c.target)) found.set(c.target, c);
    }
    return { outcome: 'OK', state, candidates: [...found.values()], detail: found.size === 0 ? 'Facebook search showed no groups for these searches.' : null };
  }

  // ---------------------------------------------------------------------------

  /** BLOCKED / LOGIN_REQUIRED / unrecognized results for a non-connected state, or null when connected. */
  private stateOutcome(state: FacebookStateResult, articles: RawFacebookArticle[]): FacebookGroupReadResult | null {
    if (state.state === 'CONNECTED') return null;
    if (isFacebookChallenge(state.state)) return { outcome: 'BLOCKED', state, articles, detail: state.reason };
    if (state.state === 'LOGIN_REQUIRED' || state.state === 'DISCONNECTED') return { outcome: 'LOGIN_REQUIRED', state, articles, detail: state.reason };
    return { outcome: 'LAYOUT_UNRECOGNIZED', state, articles, detail: state.reason };
  }

  private onGroupPage(page: Page, groupId: string): boolean {
    try {
      const u = new URL(page.url());
      return isFacebookHost(u.toString()) && u.pathname.toLowerCase().startsWith(`/groups/${groupId.toLowerCase()}`);
    } catch {
      return false;
    }
  }

  /** Expand truncated posts in place (Facebook's own "See more" control inside the feed). Failures are ignored: the visible text is still read. */
  private async expandSeeMore(page: Page): Promise<void> {
    const buttons = page.locator('[role="feed"]').getByRole('button', { name: 'See more', exact: true });
    for (let i = 0; i < SEE_MORE_PER_PASS; i++) {
      const count = await buttons.count().catch(() => 0);
      if (count === 0) return;
      try {
        await buttons.first().click({ timeout: 2_000 });
      } catch {
        return;
      }
    }
  }

  /** Runs a read-only function in the page; when a navigation interrupts it, waits for the new page and reads that instead. */
  private async read<T>(page: Page, fn: () => T): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return (await page.evaluate(fn)) as T;
      } catch (err) {
        if (attempt >= READ_ATTEMPTS || !isNavigationInterruption(err)) throw err;
        await page.waitForLoadState('domcontentloaded', { timeout: NAVIGATION_SETTLE_MS }).catch(() => undefined);
      }
    }
  }

  private async settledOrUnknown(page: Page): Promise<FacebookStateResult> {
    return this.inspectSettled(page).catch(() => this.safeInspect(page));
  }

  private async signals(page: Page): Promise<FacebookPageSignals> {
    const s = await this.read(page, collectFacebookSignalsInPage);
    const cookies = await this.context!.cookies(FACEBOOK_HOME).catch(() => []);
    return { ...s, hasSessionCookie: cookies.some((c) => c.name === 'c_user' && c.value.length > 0) };
  }

  private async inspect(page: Page): Promise<FacebookStateResult> {
    return classifyFacebookState(await this.signals(page));
  }

  private async safeInspect(page: Page): Promise<FacebookStateResult> {
    try {
      return await this.inspect(page);
    } catch {
      return this.context ? classifyFacebookState({ url: page.url(), title: '', hasLoginForm: false, hasCaptcha: false, hasFeed: false, hasSessionCookie: false, textSample: '' }) : disconnectedFacebookState();
    }
  }

  /** Facebook renders after `load`; give an UNKNOWN page a few seconds before reporting it. */
  private async inspectSettled(page: Page, maxWaitMs = 6_000): Promise<FacebookStateResult> {
    const deadline = Date.now() + maxWaitMs;
    let state = await this.inspect(page);
    while (state.state === 'UNKNOWN' && isFacebookHost(page.url()) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1_000));
      state = await this.inspect(page);
    }
    return state;
  }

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
    const ctx = this.options.launchContext
      ? await this.options.launchContext()
      : (await launchDedicatedBrowser({ profileDir: this.options.profileDir, label: 'Facebook', channel: config.channel, navigationTimeoutMs: this.navigationTimeoutMs })).context;
    ctx.on('close', () => {
      if (this.context === ctx) {
        this.context = null;
        this.options.onBrowserClosed?.('The Facebook browser window was closed.');
      }
    });
    this.context = ctx;
    return ctx;
  }

  private async ensurePage(): Promise<Page> {
    const ctx = await this.ensureContext();
    const open = ctx.pages().filter((p) => !p.isClosed());
    if (open.length > 0) return open[0];
    try {
      return await ctx.newPage();
    } catch (err) {
      throw new BrowserError('The Facebook browser is in an invalid state. Close it and try again.', err);
    }
  }

  private async navigate(page: Page, url: string): Promise<void> {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeoutMs });
      await page.waitForLoadState('load', { timeout: Math.min(this.navigationTimeoutMs, 15_000) }).catch(() => undefined);
    } catch (err) {
      const detail = describeError(err);
      if (/Target page, context or browser has been closed/i.test(detail)) {
        this.context = null;
        throw new BrowserError('The Facebook browser was closed unexpectedly.', err);
      }
      if (/Timeout/i.test(detail)) throw new BrowserError('Facebook did not load in time. Check your internet connection and try again.', err);
      throw new BrowserError('Could not open Facebook in the browser.', err);
    }
  }
}

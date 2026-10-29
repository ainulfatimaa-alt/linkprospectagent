import type { BrowserContext, Page } from 'playwright-core';
import { BrowserError, describeError } from '../errors';
import { launchDedicatedBrowser, type BrowserChannelSetting } from './dedicated-browser';
import { looksLikeEverydayBrowserProfile } from '../linkedin/browser-paths';
import { isSocialChallenge, type SocialStateResult, type SourceReadOutcome } from '../../shared/types/social';

export interface SocialBrowserOptions {
  profileDir: string;
  getLaunchConfig: () => { channel: BrowserChannelSetting; navigationTimeoutMs: number };
  onBrowserClosed?: (reason: string) => void;
  /** Test seam: supply the browser context (tests use a headless context whose network is served from local fixtures). */
  launchContext?: () => Promise<BrowserContext>;
}

/**
 * Browser plumbing shared by the Instagram and Reddit research providers,
 * same model as LinkedIn and Facebook: a dedicated persistent profile, a
 * VISIBLE window, the operator signs in by hand, and challenges stop
 * everything - they are never solved or worked around. No stealth flags, no
 * fingerprint changes, no randomized "human-like" behaviour: pacing is a
 * fixed, documented pause. Subclasses only navigate and read.
 */
export abstract class SocialBrowserBase {
  protected context: BrowserContext | null = null;
  private launching: Promise<BrowserContext> | null = null;
  protected navigationTimeoutMs = 45_000;

  protected constructor(
    protected readonly label: string,
    protected readonly options: SocialBrowserOptions
  ) {
    if (looksLikeEverydayBrowserProfile(options.profileDir)) {
      throw new BrowserError(`Refusing to use an everyday Chrome/Edge profile. LinkProspect requires its own dedicated ${label} profile directory.`);
    }
  }

  /** The page's account state (from its signals and the presence of the session cookie). */
  protected abstract inspect(page: Page): Promise<SocialStateResult>;
  protected abstract isOwnHost(url: string): boolean;
  protected abstract disconnectedState(): SocialStateResult;
  /** True when the last inspected page says requests are being rate-limited. */
  protected abstract lastPageRateLimited(): boolean;

  isBrowserOpen(): boolean {
    return this.context !== null;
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

  /** BLOCKED / RATE_LIMITED / LOGIN_REQUIRED / unrecognized for a non-connected state, or null when connected. */
  protected stateOutcome(state: SocialStateResult): { outcome: SourceReadOutcome; state: SocialStateResult; detail: string } | null {
    if (state.state === 'CONNECTED') return null;
    if (state.state === 'RESTRICTED' && this.lastPageRateLimited()) return { outcome: 'RATE_LIMITED', state, detail: state.reason };
    if (isSocialChallenge(state.state)) return { outcome: 'BLOCKED', state, detail: state.reason };
    if (state.state === 'LOGIN_REQUIRED' || state.state === 'DISCONNECTED') return { outcome: 'LOGIN_REQUIRED', state, detail: state.reason };
    return { outcome: 'LAYOUT_UNRECOGNIZED', state, detail: state.reason };
  }

  protected async safeInspect(page: Page): Promise<SocialStateResult> {
    try {
      return await this.inspect(page);
    } catch {
      return this.context ? { ...this.disconnectedState(), state: 'UNKNOWN', reason: `Could not read the ${this.label} page.` } : this.disconnectedState();
    }
  }

  /** Pages render after `load`; give an UNKNOWN page a few seconds before reporting it. */
  protected async inspectSettled(page: Page, maxWaitMs = 6_000): Promise<SocialStateResult> {
    const deadline = Date.now() + maxWaitMs;
    let state = await this.inspect(page);
    while (state.state === 'UNKNOWN' && this.isOwnHost(page.url()) && Date.now() < deadline) {
      await this.pause(1_000);
      state = await this.inspect(page);
    }
    return state;
  }

  protected pause(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  protected async ensurePage(): Promise<Page> {
    const ctx = await this.ensureContext();
    const open = ctx.pages().filter((p) => !p.isClosed());
    if (open.length > 0) return open[0];
    try {
      return await ctx.newPage();
    } catch (err) {
      throw new BrowserError(`The ${this.label} browser is in an invalid state. Close it and try again.`, err);
    }
  }

  protected async navigate(page: Page, url: string): Promise<void> {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeoutMs });
      await page.waitForLoadState('load', { timeout: Math.min(this.navigationTimeoutMs, 15_000) }).catch(() => undefined);
    } catch (err) {
      const detail = describeError(err);
      if (/Target page, context or browser has been closed/i.test(detail)) {
        this.context = null;
        throw new BrowserError(`The ${this.label} browser was closed unexpectedly.`, err);
      }
      if (/Timeout/i.test(detail)) throw new BrowserError(`${this.label} did not load in time. Check your internet connection and try again.`, err);
      throw new BrowserError(`Could not open ${this.label} in the browser.`, err);
    }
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
      : (await launchDedicatedBrowser({ profileDir: this.options.profileDir, label: this.label, channel: config.channel, navigationTimeoutMs: this.navigationTimeoutMs })).context;
    ctx.on('close', () => {
      if (this.context === ctx) {
        this.context = null;
        this.options.onBrowserClosed?.(`The ${this.label} browser window was closed.`);
      }
    });
    this.context = ctx;
    return ctx;
  }
}

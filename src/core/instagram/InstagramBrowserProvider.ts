import type { Page } from 'playwright-core';
import type { SocialReadOptions, SocialReadResult, SocialResearchProvider, SourceDiscoveryOptions, SourceDiscoveryRead } from '../providers';
import type { ResearchPlan, ResearchSourceCandidate } from '../../shared/types/research';
import { extractInstagramSearchPanelInPage, normalizeInstagramAccounts, scoreSource } from '../research/source-discovery';
import type { DiscoverySource } from '../../shared/types/discovery';
import type { SocialStateResult } from '../../shared/types/social';
import type { NormalizedPost } from '../discovery/lead-classifier';
import { BrowserError, describeError } from '../errors';
import { SocialBrowserBase, type SocialBrowserOptions } from '../browser/social-browser-base';
import {
  INSTAGRAM_HOME,
  INSTAGRAM_LOGIN,
  classifyInstagramSourcePage,
  classifyInstagramState,
  collectInstagramSignalsInPage,
  disconnectedInstagramState,
  extractInstagramGridInPage,
  extractInstagramPostInPage,
  instagramAccountUrl,
  instagramHashtagUrl,
  instagramPostUrl,
  isInstagramHost,
  isInstagramRateLimitText,
  normalizeInstagramPost,
  shortcodeFromHref,
  type InstagramPageSignals
} from './instagram-page';

/** Grid scrolls in a row that add no new post before collecting ends. */
const IDLE_SCROLL_LIMIT = 2;
/** Account grids are newest first, but up to three pinned posts may be older: stop after this many old posts in a row. */
const OLD_POSTS_IN_A_ROW = 3;

/**
 * The ONLY file that drives a browser for Instagram. Read-only by
 * construction: it opens Instagram's home / login page, the configured
 * accounts' and hashtags' pages and the posts they list, scrolls the grid and
 * reads the text the page shows. There is no code path that posts, comments,
 * likes, follows, sends a message or a follow request, or opens stories.
 */
export class InstagramBrowserProvider extends SocialBrowserBase implements SocialResearchProvider {
  readonly name = 'InstagramBrowserProvider';
  private lastText = '';

  constructor(options: SocialBrowserOptions) {
    super('Instagram', options);
  }

  async openLogin(): Promise<SocialStateResult> {
    const page = await this.ensurePage();
    // Home first: an existing session lands on the feed, a missing one shows the sign-in form.
    await this.navigate(page, INSTAGRAM_HOME);
    let state = await this.inspectSettled(page);
    if (state.state === 'UNKNOWN' || (state.state === 'LOGIN_REQUIRED' && !(await this.signals(page)).hasLoginForm)) {
      await this.navigate(page, INSTAGRAM_LOGIN);
      state = await this.inspectSettled(page);
    }
    await page.bringToFront().catch(() => undefined);
    return state;
  }

  async getAccountState(options: { navigate?: boolean } = {}): Promise<SocialStateResult> {
    if (!this.context) return disconnectedInstagramState();
    const page = await this.ensurePage();
    if (options.navigate ?? !isInstagramHost(page.url())) await this.navigate(page, INSTAGRAM_HOME);
    return this.inspectSettled(page);
  }

  async readSource(source: Pick<DiscoverySource, 'kind' | 'target' | 'query'>, o: SocialReadOptions): Promise<SocialReadResult> {
    if (!this.context) return { outcome: 'LOGIN_REQUIRED', state: disconnectedInstagramState(), posts: [], seen: 0, detail: 'The Instagram browser is not open.' };
    let url: string;
    try {
      if (source.kind === 'instagram_account') url = instagramAccountUrl(source.target);
      else if (source.kind === 'instagram_hashtag') url = instagramHashtagUrl(source.target);
      else return { outcome: 'ERROR', state: disconnectedInstagramState(), posts: [], seen: 0, detail: `Not an Instagram source (${source.kind}).` };
    } catch (err) {
      return { outcome: 'ERROR', state: disconnectedInstagramState(), posts: [], seen: 0, detail: describeError(err) };
    }
    const page = await this.ensurePage();
    try {
      await this.navigate(page, url);
    } catch (err) {
      return { outcome: 'ERROR', state: await this.safeInspect(page), posts: [], seen: 0, detail: err instanceof BrowserError ? err.userMessage : describeError(err) };
    }
    const first = await this.inspectSettled(page);
    const blocked = this.stateOutcome(first);
    if (blocked) return { ...blocked, posts: [], seen: 0 };

    await page.waitForSelector('main a[href*="/p/"], main a[href*="/reel/"]', { timeout: 10_000 }).catch(() => undefined);
    let grid = await page.evaluate(extractInstagramGridInPage);
    const access = classifyInstagramSourcePage({ textSample: grid.textSample, postLinks: grid.links.length });
    if (access.outcome !== 'OK') return { outcome: access.outcome, state: first, posts: [], seen: 0, detail: access.detail };

    // 1. Collect post links from the grid (bounded scrolls, fixed pause).
    const codes: string[] = [];
    const add = (links: string[]): number => {
      let added = 0;
      for (const href of links) {
        const code = shortcodeFromHref(href);
        if (code && !codes.includes(code)) {
          codes.push(code);
          added++;
        }
      }
      return added;
    };
    add(grid.links);
    const maxScrolls = Math.ceil(o.maxPosts / 9) + 3;
    for (let scroll = 0, idle = 0; codes.length < o.maxPosts && scroll < maxScrolls && idle < IDLE_SCROLL_LIMIT; scroll++) {
      if (o.shouldStop()) return { outcome: 'STOPPED', state: first, posts: [], seen: 0, detail: 'Stopped by the operator.' };
      await page.evaluate(() => window.scrollBy(0, Math.round(window.innerHeight * 0.9)));
      await this.pause(o.pauseMs);
      const stop = this.stateOutcome(await this.inspect(page));
      if (stop) return { ...stop, posts: [], seen: 0 };
      grid = await page.evaluate(extractInstagramGridInPage);
      idle = add(grid.links) === 0 ? idle + 1 : 0;
    }

    // 2. Open each post (one page load each, fixed pause between them) and read its caption, time and location.
    const posts: NormalizedPost[] = [];
    const since = Date.parse(o.sinceIso);
    let seen = 0;
    let oldInARow = 0;
    for (const code of codes.slice(0, o.maxPosts)) {
      if (o.shouldStop()) return { outcome: 'STOPPED', state: first, posts, seen, detail: 'Stopped by the operator.' };
      await this.pause(o.pauseMs);
      try {
        await this.navigate(page, instagramPostUrl(code));
      } catch (err) {
        return { outcome: 'ERROR', state: await this.safeInspect(page), posts, seen, detail: err instanceof BrowserError ? err.userMessage : describeError(err) };
      }
      const state = await this.inspectSettled(page, 4_000);
      const stop = this.stateOutcome(state);
      if (stop) return { ...stop, posts, seen };
      await page.waitForSelector('main time[datetime], main h1', { timeout: 5_000 }).catch(() => undefined);
      const raw = await page.evaluate(extractInstagramPostInPage, code);
      if (!raw.isPostPage) return { outcome: 'LAYOUT_UNRECOGNIZED', state, posts, seen, detail: 'An Instagram post did not open as expected; reading stopped.' };
      seen++;
      o.onProgress?.(seen);
      const post = normalizeInstagramPost(raw, code, { timeZone: o.timeZone });
      if (post) posts.push(post);
      if (source.kind === 'instagram_account') {
        const t = post?.postedAt ? Date.parse(post.postedAt) : NaN;
        oldInARow = Number.isFinite(t) && t < since ? oldInARow + 1 : 0;
        if (oldInARow >= OLD_POSTS_IN_A_ROW) break;
      }
    }
    return { outcome: 'OK', state: first, posts, seen, detail: codes.length === 0 ? access.detail : null };
  }

  // ---------------------------------------------------------------------------

  /**
   * Check the plan's hashtags on their own pages (how many posts the page
   * shows; nothing is opened) and look for accounts on Instagram's keyword
   * search page. Read-only; a security check stops the search. Instagram's
   * search page markup is not verified live: when it is not recognized,
   * accounts are simply not suggested.
   */
  async discoverSources(plan: ResearchPlan, o: SourceDiscoveryOptions): Promise<SourceDiscoveryRead> {
    if (!this.context) return { outcome: 'LOGIN_REQUIRED', state: disconnectedInstagramState(), candidates: [], detail: 'The Instagram browser is not open.' };
    const page = await this.ensurePage();
    const found: ResearchSourceCandidate[] = [];
    let state = disconnectedInstagramState();
    const steps: { kind: 'tag' | 'search'; value: string }[] = [
      ...plan.searchTerms.instagramHashtags.slice(0, plan.maxSourcesPerPlatform).map((value) => ({ kind: 'tag' as const, value })),
      ...plan.searchTerms.instagramAccounts.slice(0, 3).map((value) => ({ kind: 'search' as const, value }))
    ];
    for (let i = 0; i < steps.length; i++) {
      if (o.shouldStop()) break;
      if (i > 0) await this.pause(o.pauseMs);
      const step = steps[i];
      try {
        await this.navigate(page, step.kind === 'tag' ? instagramHashtagUrl(step.value) : `${INSTAGRAM_HOME}explore/search/keyword/?q=${encodeURIComponent(step.value)}`);
      } catch (err) {
        return { outcome: 'ERROR', state: await this.safeInspect(page), candidates: found, detail: err instanceof BrowserError ? err.userMessage : describeError(err) };
      }
      state = await this.inspectSettled(page, 4_000);
      const stop = this.stateOutcome(state);
      if (stop) return { outcome: stop.outcome, state, candidates: found, detail: stop.detail };
      if (step.kind === 'tag') {
        await page.waitForSelector('a[href*="/p/"], a[href*="/reel/"]', { timeout: 8_000 }).catch(() => undefined);
        const grid = await page.evaluate(extractInstagramGridInPage);
        const access = classifyInstagramSourcePage({ textSample: grid.textSample, postLinks: grid.links.length });
        const scored = scoreSource(plan, step.value, null);
        found.push({
          platform: 'instagram',
          kind: 'instagram_hashtag',
          target: step.value,
          query: '',
          name: `#${step.value}`,
          url: instagramHashtagUrl(step.value),
          description: access.outcome === 'OK' ? `${grid.links.length} post(s) visible on the tag page` : access.detail,
          access: access.outcome === 'OK' ? 'PUBLIC' : 'NOT_ACCESSIBLE',
          audience: null,
          relevance: access.outcome === 'OK' ? scored.relevance : 0,
          reason: access.outcome === 'OK' ? `${scored.reason}. Hashtags are mostly promotions - each post is still checked` : 'the tag page showed no readable posts',
          origin: 'discovered'
        });
      } else {
        await page.waitForTimeout(1_500);
        const panel = await page.evaluate(extractInstagramSearchPanelInPage);
        found.push(...normalizeInstagramAccounts(panel.accounts, plan));
      }
    }
    const unique = new Map(found.map((c) => [`${c.kind}|${c.target.toLowerCase()}`, c]));
    return { outcome: 'OK', state, candidates: [...unique.values()], detail: null };
  }

  protected isOwnHost(url: string): boolean {
    return isInstagramHost(url);
  }

  protected disconnectedState(): SocialStateResult {
    return disconnectedInstagramState();
  }

  protected lastPageRateLimited(): boolean {
    return isInstagramRateLimitText(this.lastText);
  }

  protected async inspect(page: Page): Promise<SocialStateResult> {
    return classifyInstagramState(await this.signals(page));
  }

  private async signals(page: Page): Promise<InstagramPageSignals> {
    const s = await page.evaluate(collectInstagramSignalsInPage);
    this.lastText = s.textSample;
    const cookies = await this.context!.cookies(INSTAGRAM_HOME).catch(() => []);
    return { ...s, hasSessionCookie: cookies.some((c) => c.name === 'sessionid' && c.value.length > 0) };
  }
}

import type { Page } from 'playwright-core';
import type { SocialReadOptions, SocialReadResult, SocialResearchProvider, SourceDiscoveryOptions, SourceDiscoveryRead } from '../providers';
import type { ResearchPlan, ResearchSourceCandidate } from '../../shared/types/research';
import { extractRedditCommunitySearchInPage, normalizeRedditCommunities } from '../research/source-discovery';
import type { DiscoverySource } from '../../shared/types/discovery';
import type { SocialStateResult } from '../../shared/types/social';
import type { NormalizedPost } from '../discovery/lead-classifier';
import { BrowserError, describeError } from '../errors';
import { SocialBrowserBase, type SocialBrowserOptions } from '../browser/social-browser-base';
import {
  REDDIT_READ_ORIGIN,
  REDDIT_HOME,
  REDDIT_LOGIN,
  classifyRedditListingPage,
  classifyRedditState,
  collectRedditSignalsInPage,
  disconnectedRedditState,
  extractRedditListingInPage,
  extractRedditPostInPage,
  isRedditHost,
  isRedditRateLimitText,
  normalizeRedditPost,
  redditListingUrl,
  redditReadUrl,
  type RawRedditListItem,
  type RedditPageSignals
} from './reddit-page';

/** Posts per Reddit listing page (used to bound how many pages are read). */
const LISTING_PAGE_SIZE = 25;

/**
 * The ONLY file that drives a browser for Reddit. Read-only by construction:
 * it opens Reddit's home / login page, the configured communities' "new"
 * listings or search results, follows the listing's own "next" link and opens
 * the posts it lists to read their text. There is no code path that posts,
 * comments, votes, sends a message or chat, joins a community, or confirms an
 * adult-content or quarantine gate.
 */
export class RedditBrowserProvider extends SocialBrowserBase implements SocialResearchProvider {
  readonly name = 'RedditBrowserProvider';
  private lastText = '';

  constructor(options: SocialBrowserOptions) {
    super('Reddit', options);
  }

  async openLogin(): Promise<SocialStateResult> {
    const page = await this.ensurePage();
    await this.navigate(page, REDDIT_HOME);
    let state = await this.inspectSettled(page);
    if (state.state === 'UNKNOWN' || (state.state === 'LOGIN_REQUIRED' && !(await this.signals(page)).hasLoginForm)) {
      await this.navigate(page, REDDIT_LOGIN);
      state = await this.inspectSettled(page);
    }
    await page.bringToFront().catch(() => undefined);
    return state;
  }

  async getAccountState(options: { navigate?: boolean } = {}): Promise<SocialStateResult> {
    if (!this.context) return disconnectedRedditState();
    const page = await this.ensurePage();
    if (options.navigate ?? !isRedditHost(page.url())) await this.navigate(page, REDDIT_HOME);
    return this.inspectSettled(page);
  }

  async readSource(source: Pick<DiscoverySource, 'kind' | 'target' | 'query'>, o: SocialReadOptions): Promise<SocialReadResult> {
    if (!this.context) return { outcome: 'LOGIN_REQUIRED', state: disconnectedRedditState(), posts: [], seen: 0, detail: 'The Reddit browser is not open.' };
    if (source.kind !== 'reddit_subreddit' && source.kind !== 'reddit_search') return { outcome: 'ERROR', state: disconnectedRedditState(), posts: [], seen: 0, detail: `Not a Reddit source (${source.kind}).` };
    const since = Date.parse(o.sinceIso);
    let url: string;
    try {
      url = redditListingUrl(source, Math.max(1, Math.ceil((o.now.getTime() - since) / 86_400_000)));
    } catch (err) {
      return { outcome: 'ERROR', state: disconnectedRedditState(), posts: [], seen: 0, detail: describeError(err) };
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

    await page.waitForSelector('#siteTable, .search-result-listing, shreddit-post, shreddit-feed', { timeout: 10_000 }).catch(() => undefined);
    let listing = await page.evaluate(extractRedditListingInPage);
    const access = classifyRedditListingPage({ url: page.url(), textSample: (await this.signals(page)).textSample, hasListing: listing.hasListing, items: listing.items.length }, Boolean(source.query));
    if (access.outcome !== 'OK') return { outcome: access.outcome, state: first, posts: [], seen: 0, detail: access.detail };

    // 1. Newest-first listing pages until the date window or the post limit is reached (fixed pause between pages).
    const candidates: RawRedditListItem[] = [];
    const ids = new Set<string>();
    const maxPages = Math.ceil(o.maxPosts / LISTING_PAGE_SIZE) + 1;
    for (let pageNo = 1; ; pageNo++) {
      let reachedOld = false;
      for (const item of listing.items) {
        if (item.promoted || !item.fullname || ids.has(item.fullname)) continue;
        ids.add(item.fullname);
        const t = item.createdIso ? Date.parse(item.createdIso) : NaN;
        if (Number.isFinite(t) && t < since) {
          if (!item.stickied) reachedOld = true;
          continue;
        }
        if (candidates.length < o.maxPosts) candidates.push(item);
      }
      if (candidates.length >= o.maxPosts || reachedOld || pageNo >= maxPages) break;
      const next = this.sameSiteUrl(listing.nextHref, page.url());
      if (!next) break;
      if (o.shouldStop()) return { outcome: 'STOPPED', state: first, posts: [], seen: 0, detail: 'Stopped by the operator.' };
      await this.pause(o.pauseMs);
      try {
        await this.navigate(page, next);
      } catch (err) {
        return { outcome: 'ERROR', state: await this.safeInspect(page), posts: [], seen: 0, detail: err instanceof BrowserError ? err.userMessage : describeError(err) };
      }
      const stop = this.stateOutcome(await this.inspectSettled(page, 4_000));
      if (stop) return { ...stop, posts: [], seen: 0 };
      listing = await page.evaluate(extractRedditListingInPage);
    }

    // 2. Open each post (one page load each, fixed pause between them) and read its title and text.
    const posts: NormalizedPost[] = [];
    let seen = 0;
    for (const item of candidates) {
      if (o.shouldStop()) return { outcome: 'STOPPED', state: first, posts, seen, detail: 'Stopped by the operator.' };
      const postUrl = redditReadUrl(item.permalink ?? '');
      if (!postUrl) continue;
      await this.pause(o.pauseMs);
      try {
        await this.navigate(page, postUrl);
      } catch (err) {
        return { outcome: 'ERROR', state: await this.safeInspect(page), posts, seen, detail: err instanceof BrowserError ? err.userMessage : describeError(err) };
      }
      const state = await this.inspectSettled(page, 4_000);
      const stop = this.stateOutcome(state);
      if (stop) return { ...stop, posts, seen };
      const raw = await page.evaluate(extractRedditPostInPage);
      if (!raw.isPostPage) return { outcome: 'LAYOUT_UNRECOGNIZED', state, posts, seen, detail: 'A Reddit post did not open as expected; reading stopped.' };
      seen++;
      o.onProgress?.(seen);
      const post = normalizeRedditPost(raw, item);
      if (post) posts.push(post);
    }
    return { outcome: 'OK', state: first, posts, seen, detail: candidates.length === 0 ? access.detail ?? 'No posts in the date window.' : null };
  }

  /**
   * Find communities for a plan with Reddit's own community search (the
   * old.reddit.com page, read-only). Adult-content communities are listed as
   * not accessible and never opened. A security check stops the search.
   */
  async discoverSources(plan: ResearchPlan, o: SourceDiscoveryOptions): Promise<SourceDiscoveryRead> {
    if (!this.context) return { outcome: 'LOGIN_REQUIRED', state: disconnectedRedditState(), candidates: [], detail: 'The Reddit browser is not open.' };
    const page = await this.ensurePage();
    const terms = [...new Set([...plan.locations.slice(0, 3), ...plan.searchTerms.redditSearches.slice(0, 3)].map((t) => t.trim()).filter(Boolean))];
    if (terms.length === 0) terms.push('UAE');
    const found: ResearchSourceCandidate[] = [];
    let state = disconnectedRedditState();
    for (let i = 0; i < terms.length; i++) {
      if (o.shouldStop()) break;
      if (i > 0) await this.pause(o.pauseMs);
      try {
        await this.navigate(page, `${REDDIT_READ_ORIGIN}/subreddits/search?q=${encodeURIComponent(terms[i])}`);
      } catch (err) {
        return { outcome: 'ERROR', state: await this.safeInspect(page), candidates: found, detail: err instanceof BrowserError ? err.userMessage : describeError(err) };
      }
      state = await this.inspectSettled(page, 4_000);
      const stop = this.stateOutcome(state);
      if (stop) return { outcome: stop.outcome, state, candidates: found, detail: stop.detail };
      const raw = await page.evaluate(extractRedditCommunitySearchInPage);
      if (!raw.hasResults && i === 0) return { outcome: 'LAYOUT_UNRECOGNIZED', state, candidates: found, detail: 'The Reddit community search did not show a recognizable result list.' };
      found.push(...normalizeRedditCommunities(raw.communities, plan));
    }
    const unique = new Map(found.map((c) => [c.target.toLowerCase(), c]));
    return { outcome: 'OK', state, candidates: [...unique.values()], detail: null };
  }

  // ---------------------------------------------------------------------------

  /** A listing's own "next" link, only when it stays on Reddit. */
  private sameSiteUrl(href: string | null, base: string): string | null {
    if (!href) return null;
    try {
      const u = new URL(href, base);
      return isRedditHost(u.toString()) ? u.toString() : null;
    } catch {
      return null;
    }
  }

  protected isOwnHost(url: string): boolean {
    return isRedditHost(url);
  }

  protected disconnectedState(): SocialStateResult {
    return disconnectedRedditState();
  }

  protected lastPageRateLimited(): boolean {
    return isRedditRateLimitText(this.lastText);
  }

  protected async inspect(page: Page): Promise<SocialStateResult> {
    return classifyRedditState(await this.signals(page));
  }

  private async signals(page: Page): Promise<RedditPageSignals> {
    const s = await page.evaluate(collectRedditSignalsInPage);
    this.lastText = s.textSample;
    const cookies = await this.context!.cookies(REDDIT_HOME).catch(() => []);
    return { ...s, hasSessionCookie: cookies.some((c) => c.name === 'reddit_session' && c.value.length > 0) };
  }
}

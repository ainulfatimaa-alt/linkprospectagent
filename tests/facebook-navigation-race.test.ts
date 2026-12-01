import { describe, expect, it } from 'vitest';
import type { BrowserContext } from 'playwright-core';
import { FacebookBrowserProvider } from '../src/core/facebook/FacebookBrowserProvider';
import { collectFacebookSignalsInPage, extractGroupArticlesInPage } from '../src/core/facebook/facebook-page';

/**
 * The page navigates on its own at an exact step of the read. A scripted page
 * replaces the browser, so every interleaving is deterministic (no timers).
 */

const GROUP = 'https://www.facebook.com/groups/dubairentals/';
const CHECKPOINT = 'https://www.facebook.com/checkpoint/42/';
const DESTROYED = 'page.evaluate: Execution context was destroyed, most likely because of a navigation';
const ARTICLE = { text: 'Need an office in Business Bay, Dubai', author: 'Member 1', timeLabel: '1h', permalinks: ['/groups/dubairentals/posts/1000000000001/'] };
const read = { maxPosts: 50, maxScrolls: 10, scrollPauseMs: 0, shouldStop: () => false };

type Step = 'signals' | 'articles' | 'scroll';

/** `on` runs before every page read; it may move the page and/or throw like Playwright does. */
function harness(on: (step: Step, nth: number, page: { url: string }) => void): { provider: FacebookBrowserProvider; counts: Record<Step, number>; loads: () => number } {
  const at = { url: 'https://www.facebook.com/' };
  const counts: Record<Step, number> = { signals: 0, articles: 0, scroll: 0 };
  let loads = 0;
  const page = {
    isClosed: () => false,
    url: () => at.url,
    goto: async (u: string) => void (at.url = u),
    waitForLoadState: async (state: string) => void (state === 'domcontentloaded' && loads++),
    waitForSelector: async () => undefined,
    bringToFront: async () => undefined,
    locator: () => ({ getByRole: () => ({ count: async () => 0, first: () => ({ click: async () => undefined }) }) }),
    evaluate: async (fn: unknown) => {
      const step: Step = fn === collectFacebookSignalsInPage ? 'signals' : fn === extractGroupArticlesInPage ? 'articles' : 'scroll';
      on(step, ++counts[step], at);
      const onGroup = at.url.startsWith(GROUP); // the app adds a sort order to the address
      if (step === 'signals') return { url: at.url, title: '', hasLoginForm: false, hasCaptcha: false, hasFeed: onGroup, textSample: at.url === CHECKPOINT ? 'Security check' : '' };
      if (step === 'articles') return { feed: onGroup, articles: onGroup ? [ARTICLE] : [] };
      return undefined;
    }
  };
  const context = { on: () => undefined, pages: () => [page], cookies: async () => [{ name: 'c_user', value: '1' }], close: async () => undefined };
  const provider = new FacebookBrowserProvider({
    profileDir: 'C:/tmp/linkprospect-facebook-race/profile',
    getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 1_000 }),
    launchContext: async () => context as unknown as BrowserContext
  });
  return { provider, counts, loads: () => loads };
}

const interrupt = (page: { url: string }, to: string): never => {
  page.url = to;
  throw new Error(DESTROYED);
};

async function groupRead(on: (step: Step, nth: number, page: { url: string }) => void) {
  const h = harness((step, nth, page) => page.url !== 'https://www.facebook.com/' && on(step, nth, page));
  expect((await h.provider.openLogin()).state).toBe('CONNECTED'); // signals call 1, on the home page
  return { ...h, result: await h.provider.readGroupPosts('dubairentals', read) };
}

describe('Facebook reading while the page navigates', () => {
  it('control: no navigation reads the group', async () => {
    const { result } = await groupRead(() => undefined);
    expect(result).toMatchObject({ outcome: 'OK' });
    expect(result.articles).toHaveLength(1);
  });

  it('a security check that interrupts the first look is reported as BLOCKED, not thrown', async () => {
    const { result, loads } = await groupRead((step, nth, page) => step === 'signals' && nth === 2 && interrupt(page, CHECKPOINT));
    expect(result).toMatchObject({ outcome: 'BLOCKED', articles: [], state: { state: 'CHECKPOINT' } });
    expect(loads()).toBeGreaterThan(0); // it waited for the new page instead of reading at once
  });

  it('a security check between the first look and the group check is BLOCKED (interrupted or already committed)', async () => {
    const interrupted = await groupRead((step, nth, page) => step === 'signals' && nth === 3 && interrupt(page, CHECKPOINT));
    expect(interrupted.result).toMatchObject({ outcome: 'BLOCKED', state: { state: 'CHECKPOINT' } });
    const committed = await groupRead((step, nth, page) => {
      if (step === 'signals' && nth === 3) page.url = CHECKPOINT;
    });
    expect(committed.result).toMatchObject({ outcome: 'BLOCKED', state: { state: 'CHECKPOINT' } });
  });

  it('a security check while posts are being extracted is BLOCKED', async () => {
    const { result } = await groupRead((step, nth, page) => step === 'articles' && nth === 1 && interrupt(page, CHECKPOINT));
    expect(result).toMatchObject({ outcome: 'BLOCKED', state: { state: 'CHECKPOINT' } });
  });

  it('a security check during or right after the scroll is BLOCKED and keeps the posts already seen; the scroll is not repeated', async () => {
    const during = await groupRead((step, nth, page) => step === 'scroll' && nth === 1 && interrupt(page, CHECKPOINT));
    expect(during.result).toMatchObject({ outcome: 'BLOCKED', state: { state: 'CHECKPOINT' } });
    expect(during.result.articles).toHaveLength(1);
    expect(during.counts.scroll).toBe(1);
    // Committed after the post-scroll check: the next pass finds the page has left the group.
    const later = await groupRead((step, nth, page) => {
      if (step === 'signals' && nth === 4) queueMicrotask(() => (page.url = CHECKPOINT));
    });
    expect(later.result).toMatchObject({ outcome: 'BLOCKED', state: { state: 'CHECKPOINT' } });
    expect(later.result.articles).toHaveLength(1);
  });

  it('a reload that interrupts a read is read again', async () => {
    const { result } = await groupRead((step, nth, page) => step === 'articles' && nth === 1 && interrupt(page, GROUP));
    expect(result.outcome).toBe('OK');
    expect(result.articles).toHaveLength(1);
  });

  it('retries are bounded, and any other error is not retried', async () => {
    const endless = harness((step, _n, page) => step === 'signals' && interrupt(page, page.url));
    await expect(endless.provider.openLogin()).rejects.toThrow(/Execution context was destroyed/);
    expect(endless.counts.signals).toBe(4);
    const other = harness((step) => {
      if (step === 'signals') throw new Error('ReferenceError: x is not defined');
    });
    await expect(other.provider.openLogin()).rejects.toThrow(/not defined/);
    expect(other.counts.signals).toBe(1);
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Request } from 'playwright-core';
import { FacebookBrowserProvider } from '../src/core/facebook/FacebookBrowserProvider';
import { normalizeFacebookArticle } from '../src/core/facebook/facebook-page';

/**
 * The real FacebookBrowserProvider in a real (headless, system Chrome/Edge)
 * browser, against LOCAL FIXTURE PAGES. Every request is intercepted: pages
 * on www.facebook.com are answered from the fixtures below, anything else is
 * aborted. Facebook is never contacted and no real account is used.
 */

const SIGNED_IN_COOKIE = { name: 'c_user', value: '100000000000001', domain: '.facebook.com', path: '/', secure: true, sameSite: 'None' as const, expires: Math.floor(Date.now() / 1000) + 86_400 };

const shell = (body: string, script = ''): string => `<!doctype html><html><head><title>Facebook</title><style>[role=article]{min-height:420px;border:1px solid #ccc}</style></head><body>${body}<script>${script}</script></body></html>`;
const LOGIN_PAGE = shell('<form><input name="email"><input name="pass" type="password"><button>Log in</button></form>');
const HOME_PAGE = shell('<div role="banner"><div role="navigation"><a href="/friends/">Friends</a></div></div><div role="feed"></div>');
const CHECKPOINT_PAGE = shell('<h1>Security check</h1><p>Confirm your identity to continue.</p>');
const PRIVATE_GROUP = shell('<h1>Dubai Insiders</h1><p>Private group · 12K members</p><button>Join group</button><p>Only members can see who is in the group and what they post.</p>');

function post(n: number, text: string, opts: { truncated?: string; comment?: boolean } = {}): string {
  const body = opts.truncated
    ? `<div dir="auto">${opts.truncated}… <div role="button" tabindex="0" onclick="this.parentElement.textContent=${JSON.stringify(text).replace(/"/g, '&quot;')}">See more</div></div>`
    : `<div dir="auto">${text}</div>`;
  return `<div role="article" aria-posinset="${n}">
    <h3><a href="/groups/dubairentals/user/${n}/">Member ${n}</a></h3>
    <a href="/groups/dubairentals/posts/10000000000${n.toString().padStart(2, '0')}/?__cft__[0]=abc" aria-label="${n}h">${n}h</a>
    <div data-ad-preview="message">${body}</div>
    ${opts.comment ? '<div role="article" aria-label="Comment by Someone"><div dir="auto">I have one, DM me</div></div>' : ''}
  </div>`;
}

const POSTS = [
  post(1, 'Looking for a 2BR apartment to rent in JVC, Dubai. Budget AED 90k, moving in December.', { truncated: 'Looking for a 2BR apartment to rent in JVC', comment: true }),
  post(2, 'Bloom Cafe is now open in Al Barsha, Dubai!'),
  post(3, 'Need an office for 5 people in Business Bay, Dubai'),
  post(4, 'Anyone know a good plumber in Deira?'),
  post(5, 'Looking for a villa to rent in Arabian Ranches, Dubai'),
  post(6, 'New salon opening soon in Khalifa City, Abu Dhabi'),
  post(7, 'Family looking for a 3BR townhouse in Mirdif, Dubai')
];
/** A feed that loads 3 posts, then 2 more on each scroll (like an infinite feed). */
const FEED_PAGE = shell(
  '<div role="banner"><div role="navigation"></div></div><div role="feed" id="feed"></div>',
  `const posts = ${JSON.stringify(POSTS)}; const feed = document.getElementById('feed'); let shown = 0;
   const more = (n) => { for (let i = 0; i < n && shown < posts.length; i++) feed.insertAdjacentHTML('beforeend', posts[shown++]); };
   more(3); window.addEventListener('scroll', () => more(2));`
);
/** A feed that turns into a security check after the first scroll. */
const MIDBLOCK_PAGE = shell('<div role="feed" id="feed"></div>', `document.getElementById('feed').innerHTML = ${JSON.stringify(POSTS.slice(0, 3).join(''))}; window.addEventListener('scroll', () => { location.href = '/checkpoint/42/'; }, { once: true });`);

let channel: 'chrome' | 'msedge' | null = null;
const dirs: string[] = [];
const requests: Request[] = [];

async function headless(profileDir: string): Promise<BrowserContext> {
  // Defense in depth: every host name resolves to "not found" and the proxy is a dead local port, so a request that
  // escaped the route handler would fail instead of reaching the internet. Routed requests are answered locally.
  const ctx = await chromium.launchPersistentContext(profileDir, {
    channel: channel!,
    headless: true,
    proxy: { server: 'http://127.0.0.1:9' },
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND']
  });
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.hostname !== 'www.facebook.com') return route.abort();
    requests.push(req);
    const signedIn = /(?:^|;\s*)c_user=/.test((await req.allHeaders()).cookie ?? '');
    const html = (s: string): Promise<void> => route.fulfill({ status: 200, contentType: 'text/html', body: s });
    if (u.pathname.startsWith('/checkpoint/')) return html(CHECKPOINT_PAGE);
    if (u.pathname.startsWith('/login')) return html(LOGIN_PAGE);
    if (!signedIn) return html(LOGIN_PAGE);
    if (u.pathname === '/') return html(HOME_PAGE);
    if (u.pathname === '/groups/dubairentals/') return html(FEED_PAGE);
    if (u.pathname === '/groups/privategroup/') return html(PRIVATE_GROUP);
    if (u.pathname === '/groups/midblock/') return html(MIDBLOCK_PAGE);
    // Client-side redirect: a server redirect (302) is followed by the browser WITHOUT passing through this handler.
    if (u.pathname === '/groups/blocked/') return html(shell('', "location.replace('/checkpoint/123/')"));
    return route.fulfill({ status: 404, contentType: 'text/html', body: shell("<p>This content isn't available right now</p>") });
  });
  return ctx;
}

function provider(profileDir: string, opts: { signedIn: boolean }): FacebookBrowserProvider {
  return new FacebookBrowserProvider({
    profileDir,
    getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 20_000 }),
    launchContext: async () => {
      const ctx = await headless(profileDir);
      if (opts.signedIn) await ctx.addCookies([SIGNED_IN_COOKIE]);
      return ctx;
    }
  });
}

const tempProfile = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'lp-fb-'));
  dirs.push(d);
  return join(d, 'facebook-profile');
};
const read = { maxPosts: 50, maxScrolls: 10, scrollPauseMs: 150, shouldStop: () => false };

beforeAll(async () => {
  for (const c of ['chrome', 'msedge'] as const) {
    try {
      const b = await chromium.launch({ channel: c, headless: true });
      await b.close();
      channel = c;
      break;
    } catch {
      // try the next installed browser
    }
  }
}, 60_000);

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe.sequential('FacebookBrowserProvider in a real browser (local fixtures, no network)', () => {
  it('a system Chrome or Edge is available for this test', () => {
    expect(channel, 'Install Google Chrome or Microsoft Edge to run the browser tests').not.toBeNull();
  });

  it('signed out: Connect shows the normal sign-in form; group reading reports LOGIN_REQUIRED', async () => {
    const p = provider(tempProfile(), { signedIn: false });
    try {
      expect((await p.openLogin()).state).toBe('LOGIN_REQUIRED');
      const r = await p.readGroupPosts('dubairentals', read);
      expect(r).toMatchObject({ outcome: 'LOGIN_REQUIRED', articles: [] });
    } finally {
      await p.close();
    }
  }, 60_000);

  it('signed in: scrolls the feed, expands "See more", skips comments and returns every top-level post', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      expect((await p.getAccountState()).state).toBe('DISCONNECTED'); // not opened yet
      expect((await p.openLogin()).state).toBe('CONNECTED');
      const progress: number[] = [];
      const r = await p.readGroupPosts('dubairentals', { ...read, onProgress: (n) => progress.push(n) });
      expect(r.outcome).toBe('OK');
      expect(r.articles).toHaveLength(7);
      expect(r.articles[0].text).toContain('Budget AED 90k, moving in December.'); // expanded in place
      expect(r.articles.map((a) => a.text).join('\n')).not.toContain('I have one'); // the comment is not a post
      expect(r.articles[0]).toMatchObject({ author: 'Member 1', timeLabel: '1h' });
      expect(Math.max(...progress)).toBe(7);
      const p1 = normalizeFacebookArticle(r.articles[0], 'dubairentals', { now: new Date(), timeZone: 'Asia/Dubai' })!;
      expect(p1.url).toBe('https://www.facebook.com/groups/dubairentals/posts/1000000000001/');

      const limited = await p.readGroupPosts('dubairentals', { ...read, maxPosts: 4 });
      expect(limited.articles).toHaveLength(4);
    } finally {
      await p.close();
    }
  }, 120_000);

  it('a private group, a missing group, a checkpoint and a mid-read security check are reported, never read as success', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      await p.openLogin();
      expect((await p.readGroupPosts('privategroup', read)).outcome).toBe('NOT_ACCESSIBLE');
      expect((await p.readGroupPosts('nosuchgroup', read)).outcome).toBe('NOT_ACCESSIBLE');
      const blocked = await p.readGroupPosts('blocked', read);
      expect(blocked).toMatchObject({ outcome: 'BLOCKED' });
      expect(blocked.state.state).toBe('CHECKPOINT');
      const mid = await p.readGroupPosts('midblock', { ...read, scrollPauseMs: 1_500 }); // enough for the fixture's own redirect to commit; the exact interleavings are in facebook-navigation-race.test.ts
      expect(mid.outcome).toBe('BLOCKED');
      expect(mid.articles).toHaveLength(3); // what was visible before the check is returned, flagged by the outcome
    } finally {
      await p.close();
    }
  }, 120_000);

  it('Stop is honoured between steps', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      await p.openLogin();
      let calls = 0;
      const r = await p.readGroupPosts('dubairentals', { ...read, shouldStop: () => ++calls > 1 });
      expect(r.outcome).toBe('STOPPED');
      expect(r.articles.length).toBeGreaterThan(0);
      expect(r.articles.length).toBeLessThan(7);
    } finally {
      await p.close();
    }
  }, 60_000);

  it('the sign-in persists in the dedicated profile across a browser restart', async () => {
    const dir = tempProfile();
    const first = provider(dir, { signedIn: true });
    expect((await first.openLogin()).state).toBe('CONNECTED');
    await first.close();
    const second = provider(dir, { signedIn: false }); // nothing added: only what the profile kept on disk
    try {
      expect((await second.openLogin()).state).toBe('CONNECTED');
    } finally {
      await second.close();
    }
  }, 90_000);

  it('read-only: every request the provider made was a GET to www.facebook.com, all answered by the fixtures', () => {
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.some((r) => new URL(r.url()).pathname === '/checkpoint/123/')).toBe(true); // the redirect target was intercepted too
    expect(requests.every((r) => r.method() === 'GET')).toBe(true);
    expect(new Set(requests.map((r) => new URL(r.url()).hostname))).toEqual(new Set(['www.facebook.com']));
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Request } from 'playwright-core';
import { RedditBrowserProvider } from '../src/core/reddit/RedditBrowserProvider';
import type { SocialReadOptions } from '../src/core/providers';

/**
 * The real RedditBrowserProvider in a real (headless, system Chrome/Edge)
 * browser, against LOCAL FIXTURE PAGES. Every request is intercepted: pages
 * on old.reddit.com / www.reddit.com are answered from the fixtures below,
 * anything else is aborted, every host name resolves to "not found" and the
 * proxy is a dead local port. Reddit is never contacted and no real account
 * is used.
 */

const NOW = Date.now();
const SIGNED_IN_COOKIE = { name: 'reddit_session', value: 'fixture-session', domain: '.reddit.com', path: '/', secure: true, sameSite: 'None' as const, expires: Math.floor(NOW / 1000) + 86_400 };
const READ_HOSTS = new Set(['old.reddit.com', 'www.reddit.com']);

const shell = (body: string, script = ''): string => `<!doctype html><html><head><title>reddit</title></head><body>${body}<script>${script}</script></body></html>`;
const LOGIN_PAGE = shell('<form id="login-form" class="login-form"><input name="username"><input name="password" type="password"><button>Log in</button></form>');
/** www.reddit.com embeds an INVISIBLE reCAPTCHA (and its corner badge) on ordinary pages; it must never read as a security check. */
const INVISIBLE_RECAPTCHA = '<div class="grecaptcha-badge" style="width:256px;height:60px;position:fixed;bottom:14px;right:-186px"><iframe src="https://www.google.com/recaptcha/enterprise/anchor?k=fixture&size=invisible" width="256" height="60"></iframe></div><iframe src="https://www.google.com/recaptcha/enterprise/bframe?k=fixture" style="visibility:hidden;width:400px;height:580px"></iframe>';
const HOME_PAGE = shell(`<shreddit-app><main><shreddit-feed></shreddit-feed></main></shreddit-app>${INVISIBLE_RECAPTCHA}`);
const CHALLENGE_PAGE = shell('<h2>Prove you are human</h2><iframe src="https://www.google.com/recaptcha/api2/anchor?k=fixture" style="width:304px;height:78px"></iframe>');
const COMMUNITY_SEARCH_PAGE = shell(`<div class="content"><div class="search-result-listing">
  <div class="search-result search-result-subreddit"><a class="search-title" href="https://old.reddit.com/r/dubai/">r/dubai: Dubai</a><span class="search-subscribers">512k subscribers</span><div class="search-result-body"><div class="md">Everything about living in Dubai: housing, rentals, jobs.</div></div></div>
  <div class="search-result search-result-subreddit"><a class="search-title" href="https://old.reddit.com/r/DubaiRentals/">r/DubaiRentals</a><span class="search-subscribers">9k subscribers</span><div class="search-result-body"><div class="md">Apartments and rooms for rent in Dubai.</div></div></div>
  <div class="search-result search-result-subreddit over18"><a class="search-title" href="https://old.reddit.com/r/dubainsfw/">r/dubainsfw</a><span class="nsfw-stamp">nsfw</span></div>
</div></div>`);
const BLOCKED_PAGE = shell('<h1>whoa there, pardner!</h1><p>Your request has been blocked due to a network policy.</p>');
const RATE_PAGE = shell('<h1>Too Many Requests</h1>');
const PRIVATE_PAGE = shell('<div class="interstitial"><h3>r/secretsub is a private community</h3><p>You must be invited to visit this community.</p></div>');
const NSFW_PAGE = shell('<div class="interstitial"><h3>You must be at least eighteen years old to view this community</h3><button>continue</button></div>');
const NO_SUB_PAGE = shell('<div class="content"><p>there are no communities with that name</p></div>');

interface Fixture {
  id: string;
  sub: string;
  title: string;
  body: string;
  hoursAgo: number;
  stickied?: boolean;
  promoted?: boolean;
}
const at = (h: number): number => NOW - h * 3_600_000;
const NEW_PAGE_1: Fixture[] = [
  { id: 'pin001', sub: 'dubai', title: 'Weekly megathread (pinned)', body: 'Ask anything about living in Dubai here.', hoursAgo: 24 * 40, stickied: true },
  { id: 'ad0001', sub: 'dubai', title: 'Buy now: luxury villas', body: 'Ad', hoursAgo: 1, promoted: true },
  { id: 'rent01', sub: 'dubai', title: 'Looking for a 2BR apartment to rent in JLT, Dubai', body: 'Budget AED 95k, moving in December. Family of four.', hoursAgo: 2 },
  { id: 'cafe01', sub: 'dubai', title: 'Bloom Cafe opening soon in Al Barsha', body: 'Opening on 15 November.', hoursAgo: 5 },
  { id: 'link01', sub: 'dubai', title: 'Need office space in Business Bay for 6 people', body: '', hoursAgo: 8 }
];
const NEW_PAGE_2: Fixture[] = [
  { id: 'beach1', sub: 'dubai', title: 'Best beach in Dubai?', body: 'Weekend plans', hoursAgo: 30 },
  { id: 'old001', sub: 'dubai', title: 'Looking for a studio in Deira', body: 'Older than the window: never opened', hoursAgo: 24 * 20 },
  { id: 'old002', sub: 'dubai', title: 'Another old post', body: 'Never opened', hoursAgo: 24 * 21 }
];
const ALL = new Map([...NEW_PAGE_1, ...NEW_PAGE_2, { id: 'busy01', sub: 'busysub', title: 'Looking for a villa in Arabian Ranches, Dubai', body: 'Family of five', hoursAgo: 1 }, { id: 'busy02', sub: 'busysub', title: 'unused', body: 'unused', hoursAgo: 2 }].map((f) => [f.id, f]));

const permalink = (f: Fixture): string => `/r/${f.sub}/comments/${f.id}/${f.title.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 30)}/`;
function thing(f: Fixture): string {
  const cls = ['thing', 'link', f.stickied ? 'stickied' : '', f.promoted ? 'promoted' : ''].join(' ');
  return `<div class="${cls}" data-fullname="t3_${f.id}" data-permalink="${permalink(f)}" data-author="user_${f.id}" data-timestamp="${at(f.hoursAgo)}" ${f.promoted ? 'data-promoted="true"' : ''}>
    <p class="title"><a class="title" href="${permalink(f)}">${f.title}</a></p></div>`;
}
const listing = (items: Fixture[], next: string | null): string => shell(`<div class="content"><div id="siteTable">${items.map(thing).join('')}</div>${next ? `<span class="next-button"><a href="${next}">next ›</a></span>` : ''}</div>`);
const postPage = (f: Fixture): string =>
  shell(`<div class="content"><div id="siteTable">${thing(f).replace('</div>', `<div class="expando"><div class="usertext-body"><div class="md"><p>${f.body}</p></div></div></div></div>`)}</div>
   <div class="commentarea"><div class="usertext-body"><div class="md"><p>I have a 2BR for you, DM me</p></div></div></div></div>`);
const searchPage = (items: Fixture[]): string =>
  shell(`<div class="content"><div class="search-result-listing">${items
    .map((f) => `<div class="search-result search-result-link" data-fullname="t3_${f.id}"><a class="search-title" href="https://old.reddit.com${permalink(f)}">${f.title}</a><a class="author">user_${f.id}</a><time datetime="${new Date(at(f.hoursAgo)).toISOString()}">x</time></div>`)
    .join('')}</div></div>`);

let channel: 'chrome' | 'msedge' | null = null;
const dirs: string[] = [];
const requests: Request[] = [];

async function headless(profileDir: string): Promise<BrowserContext> {
  const ctx = await chromium.launchPersistentContext(profileDir, {
    channel: channel!,
    headless: true,
    proxy: { server: 'http://127.0.0.1:9' },
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND']
  });
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (!READ_HOSTS.has(u.hostname)) return route.abort();
    requests.push(req);
    const signedIn = /(?:^|;\s*)reddit_session=/.test((await req.allHeaders()).cookie ?? '');
    const html = (s: string, status = 200): Promise<void> => route.fulfill({ status, contentType: 'text/html', body: s });
    const path = u.pathname;
    if (path.startsWith('/login')) return html(LOGIN_PAGE);
    if (!signedIn) return html(LOGIN_PAGE);
    if (path === '/') return html(HOME_PAGE);
    if (path === '/r/dubai/new/') return html(u.searchParams.get('after') ? listing(NEW_PAGE_2, null) : listing(NEW_PAGE_1, '/r/dubai/new/?count=25&after=t3_link01'));
    if (path === '/r/dubai/search/') return html(searchPage([NEW_PAGE_1[2], NEW_PAGE_1[4]]));
    if (path === '/search/') return html(searchPage([]).replace('</div></div>', "</div><p>there doesn't seem to be anything here</p></div>"));
    if (path === '/r/secretsub/new/') return html(PRIVATE_PAGE, 403);
    if (path === '/r/adultsub/new/') return html(NSFW_PAGE);
    if (path === '/r/blockedsub/new/') return html(BLOCKED_PAGE, 403);
    if (path === '/r/busysub/new/') return html(listing([ALL.get('busy01')!, ALL.get('busy02')!], null));
    // Client-side redirect: a server redirect (302) is followed by the browser WITHOUT passing through this handler.
    if (path === '/r/nosuchsub/new/') return html(shell('', "location.replace('/subreddits/search?q=nosuchsub')"));
    if (path === '/subreddits/search') return html(u.searchParams.get('q') === 'nosuchsub' ? NO_SUB_PAGE : COMMUNITY_SEARCH_PAGE);
    if (path === '/r/captchasub/new/') return html(CHALLENGE_PAGE);
    const m = /^\/r\/[A-Za-z0-9_]+\/comments\/([a-z0-9]+)\//.exec(path);
    if (m && m[1] === 'busy02') return html(RATE_PAGE, 429);
    if (m && ALL.has(m[1])) return html(postPage(ALL.get(m[1])!));
    return html(shell('<p>page not found</p>'), 404);
  });
  return ctx;
}

function provider(profileDir: string, opts: { signedIn: boolean }): RedditBrowserProvider {
  return new RedditBrowserProvider({
    profileDir,
    getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 20_000 }),
    launchContext: async () => {
      const ctx = await headless(profileDir);
      if (opts.signedIn) await ctx.addCookies([SIGNED_IN_COOKIE]);
      return ctx;
    }
  });
}

const tempProfile = (name = 'reddit-profile'): string => {
  const d = mkdtempSync(join(tmpdir(), 'lp-rd-'));
  dirs.push(d);
  return join(d, name);
};
const read = (over: Partial<SocialReadOptions> = {}): SocialReadOptions => ({ maxPosts: 25, pauseMs: 100, sinceIso: new Date(NOW - 7 * 86_400_000).toISOString(), now: new Date(NOW), timeZone: 'Asia/Dubai', shouldStop: () => false, ...over });
const sub = (target: string, query: string | null = null) => ({ kind: 'reddit_subreddit' as const, target, query });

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
}, 600_000);

afterAll(() => {
  // A browser that is slow to exit may still hold its profile files for a moment.
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
});

describe.sequential('RedditBrowserProvider in a real browser (local fixtures, no network)', () => {
  it('a system Chrome or Edge is available for this test', () => {
    expect(channel, 'Install Google Chrome or Microsoft Edge to run the browser tests').not.toBeNull();
  });

  it('signed out: Connect shows the normal sign-in form; reading reports LOGIN_REQUIRED', async () => {
    const p = provider(tempProfile(), { signedIn: false });
    try {
      expect((await p.getAccountState()).state).toBe('DISCONNECTED');
      expect((await p.openLogin()).state).toBe('LOGIN_REQUIRED');
      expect(await p.readSource(sub('dubai'), read())).toMatchObject({ outcome: 'LOGIN_REQUIRED', posts: [] });
    } finally {
      await p.close();
    }
  }, 600_000);

  it('signed in: follows the newest-first listing until the date window, skips ads, opens each post and reads its text', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      expect((await p.openLogin()).state).toBe('CONNECTED');
      const r = await p.readSource(sub('dubai'), read());
      expect(r.outcome).toBe('OK');
      // The pinned old megathread and the ad are skipped; page 2 is followed; the old posts end the listing and are never opened.
      expect(r.posts.map((x) => x.externalId)).toEqual(['t3_rent01', 't3_cafe01', 't3_link01', 't3_beach1']);
      expect(r.seen).toBe(4);
      expect(r.posts[0]).toEqual({
        platform: 'reddit',
        externalId: 't3_rent01',
        url: `https://www.reddit.com${permalink(NEW_PAGE_1[2])}`,
        author: 'u/user_rent01',
        title: 'Looking for a 2BR apartment to rent in JLT, Dubai',
        body: 'Budget AED 95k, moving in December. Family of four.',
        postedAt: new Date(at(2)).toISOString()
      });
      expect(r.posts[2]).toMatchObject({ title: 'Need office space in Business Bay for 6 people', body: '' }); // a link post keeps its title
      expect(r.posts.map((x) => x.body).join('\n')).not.toContain('DM me'); // comments are not read

      const search = await p.readSource(sub('dubai', 'looking for'), read());
      expect(search.posts.map((x) => x.externalId)).toEqual(['t3_rent01', 't3_link01']);
      expect(await p.readSource({ kind: 'reddit_search', target: 'all', query: 'nothing matches' }, read())).toMatchObject({ outcome: 'OK', posts: [], detail: 'No matching posts.' });
      expect((await p.readSource(sub('dubai'), read({ maxPosts: 2 }))).seen).toBe(2);
    } finally {
      await p.close();
    }
  }, 600_000);

  it('private, adult-gated and missing communities, a network block and a mid-read rate limit are reported, never read as success', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      await p.openLogin();
      expect(await p.readSource(sub('secretsub'), read())).toMatchObject({ outcome: 'NOT_ACCESSIBLE', detail: expect.stringMatching(/never requests access/) });
      expect(await p.readSource(sub('adultsub'), read())).toMatchObject({ outcome: 'NOT_ACCESSIBLE', detail: expect.stringMatching(/never confirms/) });
      expect(await p.readSource(sub('nosuchsub'), read())).toMatchObject({ outcome: 'NOT_ACCESSIBLE', detail: expect.stringMatching(/no community/) });
      const blocked = await p.readSource(sub('blockedsub'), read());
      expect(blocked).toMatchObject({ outcome: 'BLOCKED' });
      expect(blocked.state.state).toBe('RESTRICTED');
      const limited = await p.readSource(sub('busysub'), read());
      expect(limited.outcome).toBe('RATE_LIMITED');
      expect(limited.posts.map((x) => x.externalId)).toEqual(['t3_busy01']); // read before the limit, flagged by the outcome
    } finally {
      await p.close();
    }
  }, 600_000);

  it('Stop is honoured between posts', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      await p.openLogin();
      let opened = 0;
      const r = await p.readSource(sub('dubai'), read({ onProgress: (n) => (opened = n), shouldStop: () => opened >= 1 }));
      expect(r).toMatchObject({ outcome: 'STOPPED', seen: 1 });
    } finally {
      await p.close();
    }
  }, 600_000);

  it('the sign-in persists in the dedicated profile across a browser restart, and is not visible to another platform profile', async () => {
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
    const other = await headless(tempProfile('instagram-profile')); // a different platform's profile
    try {
      expect((await other.cookies('https://www.reddit.com/')).some((c) => c.name === 'reddit_session')).toBe(false);
    } finally {
      await other.close();
    }
  }, 600_000);

  it('read-only: every request was a GET to Reddit, all answered by the fixtures', () => {
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.some((r) => new URL(r.url()).pathname === '/subreddits/search')).toBe(true); // the redirect target was intercepted too
    expect(requests.every((r) => r.method() === 'GET')).toBe(true);
    expect([...new Set(requests.map((r) => new URL(r.url()).hostname))].every((host) => READ_HOSTS.has(host))).toBe(true);
  });

  it('the invisible reCAPTCHA on ordinary pages is NOT a security check (live false positive); a visible challenge still stops the read', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      expect((await p.openLogin()).state).toBe('CONNECTED');
      const home = await p.getAccountState({ navigate: true });
      expect(home.state).toBe('CONNECTED'); // the home fixture carries the invisible badge + hidden challenge frame
      const blocked = await p.readSource(sub('captchasub'), read());
      expect(blocked).toMatchObject({ outcome: 'BLOCKED', posts: [] });
      expect(blocked.state.state).toBe('CAPTCHA');
    } finally {
      await p.close();
    }
  }, 600_000);

  it('community discovery reads the Reddit community search; adult communities are listed as not accessible', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      expect((await p.openLogin()).state).toBe('CONNECTED');
      const plan = { categories: ['apartment_rent'], locations: ['Dubai'], lookbackDays: 7, searchTerms: { facebookGroups: [], instagramHashtags: [], instagramAccounts: [], redditCommunities: ['dubai'], redditSearches: ['apartment rent'] } } as never;
      const r = await p.discoverSources(plan, { pauseMs: 50, shouldStop: () => false });
      expect(r.outcome).toBe('OK');
      const byName = Object.fromEntries(r.candidates.map((c) => [c.target, c]));
      expect(Object.keys(byName).sort()).toEqual(['DubaiRentals', 'dubai', 'dubainsfw']);
      expect(byName.DubaiRentals).toMatchObject({ platform: 'reddit', kind: 'reddit_search', access: 'PUBLIC', audience: '9k subscribers', origin: 'discovered' });
      expect(byName.DubaiRentals.relevance).toBeGreaterThan(60);
      expect(byName.dubainsfw).toMatchObject({ access: 'NOT_ACCESSIBLE', relevance: 0 });
      expect(requests.every((q) => READ_HOSTS.has(new URL(q.url()).hostname))).toBe(true);
    } finally {
      await p.close();
    }
  }, 600_000);
});

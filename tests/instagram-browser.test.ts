import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Request } from 'playwright-core';
import { InstagramBrowserProvider } from '../src/core/instagram/InstagramBrowserProvider';
import type { SocialReadOptions } from '../src/core/providers';

/**
 * The real InstagramBrowserProvider in a real (headless, system Chrome/Edge)
 * browser, against LOCAL FIXTURE PAGES. Every request is intercepted: pages
 * on www.instagram.com are answered from the fixtures below, anything else is
 * aborted, every host name resolves to "not found" and the proxy is a dead
 * local port. Instagram is never contacted and no real account is used.
 */

const NOW = Date.now();
const iso = (daysAgo: number): string => new Date(NOW - daysAgo * 86_400_000).toISOString();
const SIGNED_IN_COOKIE = { name: 'sessionid', value: 'fixture-session', domain: '.instagram.com', path: '/', secure: true, sameSite: 'None' as const, expires: Math.floor(NOW / 1000) + 86_400 };

const shell = (body: string, script = '', head = ''): string => `<!doctype html><html><head><title>Instagram</title>${head}<style>.tile{display:block;height:300px;border:1px solid #ccc}</style></head><body>${body}<script>${script}</script></body></html>`;
const LOGIN_PAGE = shell('<main><form><input name="username"><input name="password" type="password"><button>Log in</button></form></main>');
const HOME_PAGE = shell('<nav><a href="/">Home</a></nav><main><div>Feed</div></main>');
const CHALLENGE_PAGE = shell('<h1>Help us confirm it’s you</h1><p>We detected an unusual login attempt.</p>');
const RATE_PAGE = shell('<main><p>Please wait a few minutes before you try again.</p></main>');
const PRIVATE_PAGE = shell('<main><header><h2>secretcafe</h2></header><h2>This account is private</h2><p>Follow to see their photos and videos.</p></main>');
const MISSING_PAGE = shell("<main><h2>Sorry, this page isn't available.</h2><p>The link you followed may be broken.</p></main>");

interface FixturePost {
  code: string;
  author: string;
  caption: string;
  at: string;
  location?: string;
  /** Only Instagram's og:description (no caption heading), to exercise the fallback. */
  metaOnly?: boolean;
}
const POSTS: FixturePost[] = [
  { code: 'Cafe00001', author: 'bloomcafe', caption: 'Bloom Cafe is NOW OPEN in Al Barsha, Dubai! Come try our specialty coffee.', at: iso(1), location: 'Al Barsha, Dubai' },
  { code: 'Spa000002', author: 'bloomcafe', caption: 'Our sister brand Velvet Spa is coming soon to JVC, Dubai.', at: iso(2) },
  { code: 'Promo0003', author: 'bloomcafe', caption: 'Weekend brunch: 20% off all pancakes', at: iso(3) },
  { code: 'Meta00004', author: 'bloomcafe', caption: 'New branch opening in Khalifa City, Abu Dhabi next month!', at: iso(4), metaOnly: true },
  { code: 'Short0005', author: 'bloomcafe', caption: '☕', at: iso(4) },
  { code: 'Tag000006', author: 'dxbfoodie', caption: 'Just tried the new Nori Sushi in JLT, Dubai - opened this week', at: iso(1) },
  { code: 'Old000007', author: 'oldbrand', caption: 'Throwback: our grand opening in Deira, Dubai', at: iso(200) },
  { code: 'Old000008', author: 'oldbrand', caption: 'Another old post about our Deira, Dubai store', at: iso(210) },
  { code: 'Old000009', author: 'oldbrand', caption: 'Even older post from our Dubai shop', at: iso(220) },
  { code: 'Old000010', author: 'oldbrand', caption: 'Never opened: older than three in a row', at: iso(230) },
  { code: 'Rate00011', author: 'busyshop', caption: 'unused', at: iso(1) }
];
const byCode = new Map(POSTS.map((p) => [p.code, p]));

const tiles = (codes: string[], author?: string): string => codes.map((c) => `<a class="tile" href="${author ? `/${author}` : ''}/p/${c}/">post</a>`).join('');
/** A profile grid that shows 3 posts, then 2 more on each scroll (like Instagram's infinite grid). */
function gridPage(author: string, codes: string[]): string {
  return shell(
    `<main><header><h2>${author}</h2></header><div id="grid"></div></main>`,
    `const all = ${JSON.stringify(tiles(codes, author).split('</a>').filter(Boolean).map((t) => `${t}</a>`))}; const g = document.getElementById('grid'); let n = 0;
     const more = (k) => { for (let i = 0; i < k && n < all.length; i++) g.insertAdjacentHTML('beforeend', all[n++]); };
     more(3); window.addEventListener('scroll', () => more(2));`
  );
}
function postPage(p: FixturePost): string {
  const og = `<meta property="og:url" content="https://www.instagram.com/p/${p.code}/"><meta property="og:description" content="12 likes, 1 comment - ${p.author} on ${new Date(p.at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'Asia/Dubai' })}: &quot;${p.caption}&quot;">`;
  if (p.metaOnly) return shell('<main><article><div>Post</div></article></main>', '', og);
  return shell(
    `<main><article><header><a href="/${p.author}/">${p.author}</a>${p.location ? `<a href="/explore/locations/123/x/">${p.location}</a>` : ''}</header>
     <ul><li><h1>${p.caption}</h1></li><li><span>Love this place!</span> <time datetime="${iso(0)}">now</time></li></ul>
     <a href="/p/${p.code}/"><time datetime="${p.at}">date</time></a></article></main>`,
    '',
    og
  );
}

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
    if (u.hostname !== 'www.instagram.com') return route.abort();
    requests.push(req);
    const signedIn = /(?:^|;\s*)sessionid=/.test((await req.allHeaders()).cookie ?? '');
    const html = (s: string, status = 200): Promise<void> => route.fulfill({ status, contentType: 'text/html', body: s });
    const path = u.pathname;
    if (path.startsWith('/challenge/')) return html(CHALLENGE_PAGE);
    if (path.startsWith('/accounts/login')) return html(LOGIN_PAGE);
    if (!signedIn) return html(LOGIN_PAGE);
    if (path === '/') return html(HOME_PAGE);
    if (path === '/bloomcafe/') return html(gridPage('bloomcafe', ['Cafe00001', 'Spa000002', 'Promo0003', 'Meta00004', 'Short0005']));
    if (path === '/explore/tags/dubaicafe/') return html(gridPage('dubaicafe', ['Tag000006', 'Cafe00001']).replace(/\/dubaicafe\/p\//g, '/p/'));
    if (path === '/oldbrand/') return html(gridPage('oldbrand', ['Old000007', 'Old000008', 'Old000009', 'Old000010']));
    if (path === '/busyshop/') return html(gridPage('busyshop', ['Cafe00001', 'Rate00011']));
    if (path === '/secretcafe/') return html(PRIVATE_PAGE);
    // Client-side redirect: a server redirect (302) is followed by the browser WITHOUT passing through this handler.
    if (path === '/challenged/') return html(shell('', "location.replace('/challenge/?next=/')"));
    const m = /^\/(?:[a-z_.]+\/)?p\/([A-Za-z0-9_-]+)\/$/.exec(path);
    if (m && m[1] === 'Rate00011') return html(RATE_PAGE, 429);
    if (m && byCode.has(m[1])) return html(postPage(byCode.get(m[1])!));
    return html(MISSING_PAGE, 404);
  });
  return ctx;
}

function provider(profileDir: string, opts: { signedIn: boolean }): InstagramBrowserProvider {
  return new InstagramBrowserProvider({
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
  const d = mkdtempSync(join(tmpdir(), 'lp-ig-'));
  dirs.push(d);
  return join(d, 'instagram-profile');
};
const read = (over: Partial<SocialReadOptions> = {}): SocialReadOptions => ({ maxPosts: 20, pauseMs: 100, sinceIso: iso(14), now: new Date(NOW), timeZone: 'Asia/Dubai', shouldStop: () => false, ...over });
const account = (target: string) => ({ kind: 'instagram_account' as const, target, query: null });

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

describe.sequential('InstagramBrowserProvider in a real browser (local fixtures, no network)', () => {
  it('a system Chrome or Edge is available for this test', () => {
    expect(channel, 'Install Google Chrome or Microsoft Edge to run the browser tests').not.toBeNull();
  });

  it('signed out: Connect shows the normal sign-in form; reading reports LOGIN_REQUIRED', async () => {
    const p = provider(tempProfile(), { signedIn: false });
    try {
      expect((await p.getAccountState()).state).toBe('DISCONNECTED'); // not opened yet
      expect((await p.openLogin()).state).toBe('LOGIN_REQUIRED');
      expect(await p.readSource(account('bloomcafe'), read())).toMatchObject({ outcome: 'LOGIN_REQUIRED', posts: [] });
    } finally {
      await p.close();
    }
  }, 600_000);

  it('signed in: collects the grid (scrolling), opens each post and reads caption, time, author and location', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      expect((await p.openLogin()).state).toBe('CONNECTED');
      const progress: number[] = [];
      const r = await p.readSource(account('bloomcafe'), read({ onProgress: (n) => progress.push(n) }));
      expect(r.outcome).toBe('OK');
      expect(r.seen).toBe(5);
      expect(Math.max(...progress)).toBe(5);
      expect(r.posts.map((x) => x.externalId)).toEqual(['igp:Cafe00001', 'igp:Spa000002', 'igp:Promo0003', 'igp:Meta00004']); // the emoji-only post is too short
      expect(r.posts[0]).toEqual({ platform: 'instagram', externalId: 'igp:Cafe00001', url: 'https://www.instagram.com/p/Cafe00001/', author: '@bloomcafe', title: null, body: 'Bloom Cafe is NOW OPEN in Al Barsha, Dubai! Come try our specialty coffee.\nLocation: Al Barsha, Dubai', postedAt: POSTS[0].at });
      expect(r.posts.map((x) => x.body).join('\n')).not.toContain('Love this place'); // comments are not read
      expect(r.posts[3]).toMatchObject({ author: '@bloomcafe', body: 'New branch opening in Khalifa City, Abu Dhabi next month!' }); // og:description fallback
      expect(r.posts[3].postedAt).not.toBeNull();

      const limited = await p.readSource(account('bloomcafe'), read({ maxPosts: 2 }));
      expect(limited.seen).toBe(2);
      const tag = await p.readSource({ kind: 'instagram_hashtag', target: 'dubaicafe', query: null }, read());
      expect(tag.posts.map((x) => x.externalId)).toEqual(['igp:Tag000006', 'igp:Cafe00001']);
    } finally {
      await p.close();
    }
  }, 600_000);

  it('an account grid is newest first: reading stops after three old posts in a row', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      await p.openLogin();
      const r = await p.readSource(account('oldbrand'), read());
      expect(r).toMatchObject({ outcome: 'OK', seen: 3 }); // the fourth (older) post is never opened
    } finally {
      await p.close();
    }
  }, 600_000);

  it('private and missing accounts, a challenge and a mid-read rate limit are reported, never read as success', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      await p.openLogin();
      expect(await p.readSource(account('secretcafe'), read())).toMatchObject({ outcome: 'NOT_ACCESSIBLE', detail: expect.stringMatching(/never sends follow requests/) });
      expect((await p.readSource(account('nosuchacct'), read())).outcome).toBe('NOT_ACCESSIBLE');
      const challenged = await p.readSource(account('challenged'), read());
      expect(challenged).toMatchObject({ outcome: 'BLOCKED' });
      expect(challenged.state.state).toBe('CHECKPOINT');
      const limited = await p.readSource(account('busyshop'), read());
      expect(limited.outcome).toBe('RATE_LIMITED');
      expect(limited.posts.map((x) => x.externalId)).toEqual(['igp:Cafe00001']); // what was read before the limit is returned, flagged by the outcome
    } finally {
      await p.close();
    }
  }, 600_000);

  it('Stop is honoured between posts', async () => {
    const p = provider(tempProfile(), { signedIn: true });
    try {
      await p.openLogin();
      let opened = 0;
      const r = await p.readSource(account('bloomcafe'), read({ onProgress: (n) => (opened = n), shouldStop: () => opened >= 2 }));
      expect(r).toMatchObject({ outcome: 'STOPPED', seen: 2 });
      expect(r.posts).toHaveLength(2);
    } finally {
      await p.close();
    }
  }, 600_000);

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
  }, 600_000);

  it('read-only: every request was a GET to www.instagram.com, all answered by the fixtures', () => {
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.some((r) => new URL(r.url()).pathname === '/challenge/')).toBe(true); // the redirect target was intercepted too
    expect(requests.every((r) => r.method() === 'GET')).toBe(true);
    expect(new Set(requests.map((r) => new URL(r.url()).hostname))).toEqual(new Set(['www.instagram.com']));
  });
});

import type { DiscoverySource } from '../../shared/types/discovery';
import type { SocialAccountState, SocialStateResult, SourceReadOutcome } from '../../shared/types/social';
import type { NormalizedPost } from '../discovery/lead-classifier';

/**
 * Pure Reddit page logic: account-state classification, source input
 * parsing, listing / post URLs, the in-page read-only extractors and post
 * normalization.
 *
 * Research reads Reddit's own "old" web interface (old.reddit.com: plain
 * server-rendered pages, the same sign-in cookie as www.reddit.com). The
 * extractors also understand the current interface in case Reddit redirects.
 * Everything here FAILS CLOSED: an unrecognized page is UNKNOWN /
 * LAYOUT_UNRECOGNIZED and stops the read.
 */

export const REDDIT_HOME = 'https://www.reddit.com/';
export const REDDIT_LOGIN = 'https://www.reddit.com/login/';
export const REDDIT_READ_ORIGIN = 'https://old.reddit.com';

export const SUBREDDIT_RE = /^[A-Za-z0-9_]{2,21}$/;

export function isRedditHost(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /^(www\.|old\.|new\.|np\.)?reddit\.com$/i.test(u.hostname);
  } catch {
    return false;
  }
}

/** URL without query string or fragment (never log tokens or tracking parameters). */
export function sanitizeRedditUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// account state

export interface RedditPageSignals {
  url: string;
  title: string;
  hasLoginForm: boolean;
  /**
   * A VISIBLE security-check widget (challenge frame or checkbox). The
   * invisible reCAPTCHA that www.reddit.com embeds on ordinary pages (and its
   * corner badge) does not count: live 2026-10-27 it made a normal, readable
   * post page report CAPTCHA 266 times in 20 minutes.
   */
  hasCaptcha: boolean;
  /** Reddit content (a listing, a post or the app shell) is rendered. */
  hasContent: boolean;
  /** Reddit's session cookie (reddit_session) exists in the dedicated profile. Only its presence is read, never its value. */
  hasSessionCookie: boolean;
  /** Lower-cased visible text sample (bounded). */
  textSample: string;
}

const BLOCKED_TEXT = /whoa there,? pardner|your request has been blocked|you(?:'|’)ve been blocked by network security|blocked due to a network policy/;
const SUSPENDED_TEXT = /your account has been (?:permanently )?suspended|your account has been locked|this account has been locked/;
const RATE_TEXT = /too many requests|you(?:'|’)re doing that too much/;
const CAPTCHA_TEXT = /prove (?:that )?you(?:'|’)re (?:a )?human|are you a robot/;
const TWO_FACTOR_TEXT = /enter the 6-digit (?:verification )?code|two-factor authentication|verification code from your authenticator/;

export function isRedditRateLimitText(text: string): boolean {
  return RATE_TEXT.test(text.toLowerCase());
}

function result(state: SocialAccountState, reason: string, url: string | null, now: Date): SocialStateResult {
  return { state, isAuthenticated: state === 'CONNECTED', reason, currentUrl: sanitizeRedditUrl(url), detectedAt: now.toISOString() };
}

export function disconnectedRedditState(now = new Date()): SocialStateResult {
  return result('DISCONNECTED', 'The Reddit browser is not open.', null, now);
}

/**
 * Classify what the operator's Reddit window shows. Blocks and challenges win
 * over everything; CONNECTED needs the session cookie AND no login form.
 */
export function classifyRedditState(s: RedditPageSignals, now = new Date()): SocialStateResult {
  if (!isRedditHost(s.url)) return result('UNKNOWN', 'The Reddit window is not showing a Reddit page.', s.url, now);
  const path = new URL(s.url).pathname.toLowerCase();
  const text = s.textSample.toLowerCase();
  if (BLOCKED_TEXT.test(text)) return result('RESTRICTED', 'Reddit has blocked requests from this browser or network. Research is stopped; nothing is retried.', s.url, now);
  if (SUSPENDED_TEXT.test(text)) return result('RESTRICTED', 'Reddit reports that this account is suspended or locked. Research is stopped.', s.url, now);
  if (RATE_TEXT.test(text)) return result('RESTRICTED', 'Reddit is limiting requests from this account ("too many requests"). Research is stopped; wait before trying again.', s.url, now);
  // hasCaptcha is a VISIBLE widget only; challenge wording counts only when no Reddit content rendered.
  if (s.hasCaptcha || (!s.hasContent && CAPTCHA_TEXT.test(text))) {
    return result('CAPTCHA', 'Reddit is showing a security check (CAPTCHA). LinkProspect never solves these; complete it yourself.', s.url, now);
  }
  if (!s.hasContent && TWO_FACTOR_TEXT.test(text)) return result('TWO_FACTOR', 'Reddit is asking for a login code. Enter it yourself in the Reddit window.', s.url, now);
  if (s.hasLoginForm || /^\/login\b|^\/account\/login\b/.test(path)) return result('LOGIN_REQUIRED', 'Sign in to Reddit in the Reddit window.', s.url, now);
  if (s.hasSessionCookie) return result('CONNECTED', 'Signed in to Reddit.', s.url, now);
  return result('UNKNOWN', 'Could not confirm a Reddit sign-in on this page.', s.url, now);
}

// ---------------------------------------------------------------------------
// sources

/** Accept "dubai", "r/dubai", "/r/dubai/" or a community link. Returns the subreddit name, or null. */
export function parseRedditSourceInput(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  let candidate: string | null = null;
  if (/reddit\.com/i.test(raw)) {
    try {
      const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      if (!/^(www\.|old\.|new\.|np\.|m\.)?reddit\.com$/i.test(u.hostname)) return null;
      const m = /^\/r\/([^/?#]+)/i.exec(u.pathname);
      candidate = m ? decodeURIComponent(m[1]) : null;
    } catch {
      return null;
    }
  } else {
    candidate = raw.replace(/^\/?r\//i, '').replace(/\/$/, '');
  }
  return candidate && SUBREDDIT_RE.test(candidate) && candidate.toLowerCase() !== 'all' ? candidate : null;
}

/** Reddit's search time window covering the lookback. */
export function redditTimeWindow(lookbackDays: number): 'day' | 'week' | 'month' | 'year' {
  return lookbackDays <= 1 ? 'day' : lookbackDays <= 7 ? 'week' : lookbackDays <= 31 ? 'month' : 'year';
}

/** Newest-first listing for a source: a community's new posts, a search inside it, or a Reddit-wide search. */
export function redditListingUrl(source: Pick<DiscoverySource, 'kind' | 'target' | 'query'>, lookbackDays: number): string {
  const t = redditTimeWindow(lookbackDays);
  const sub = source.target && source.target !== 'all' ? source.target : null;
  if (sub && !SUBREDDIT_RE.test(sub)) throw new Error('Invalid subreddit name.');
  if (source.query) {
    const q = encodeURIComponent(source.query);
    return sub ? `${REDDIT_READ_ORIGIN}/r/${sub}/search/?q=${q}&restrict_sr=on&sort=new&t=${t}` : `${REDDIT_READ_ORIGIN}/search/?q=${q}&sort=new&t=${t}`;
  }
  if (!sub) throw new Error('A Reddit-wide source needs search keywords.');
  return `${REDDIT_READ_ORIGIN}/r/${sub}/new/`;
}

/** A post's comments page on the read interface (permalink "/r/dubai/comments/abc123/title/"). */
export function redditReadUrl(permalink: string): string | null {
  const p = redditPermalinkPath(permalink);
  return p ? `${REDDIT_READ_ORIGIN}${p}` : null;
}

/** "/r/<sub>/comments/<id>/<slug>/" from a relative or absolute Reddit permalink; null for anything else. */
export function redditPermalinkPath(permalink: string): string | null {
  try {
    const u = new URL(permalink, REDDIT_HOME);
    if (!isRedditHost(u.toString())) return null;
    const m = /^\/r\/[A-Za-z0-9_]{2,21}\/comments\/[a-z0-9]{3,12}(?:\/[^/?#]*)?\/?/i.exec(u.pathname);
    if (!m) return null;
    return m[0].endsWith('/') ? m[0] : `${m[0]}/`;
  } catch {
    return null;
  }
}

/** Is a listing page readable? A recognized listing (even an empty search result) is OK; refusals are NOT_ACCESSIBLE. */
export function classifyRedditListingPage(signals: { url: string; textSample: string; hasListing: boolean; items: number }, isSearch: boolean): { outcome: Extract<SourceReadOutcome, 'OK' | 'NOT_ACCESSIBLE' | 'LAYOUT_UNRECOGNIZED'>; detail: string | null } {
  const text = signals.textSample.toLowerCase();
  let path = '';
  try {
    path = new URL(signals.url).pathname.toLowerCase();
  } catch {
    // keep empty
  }
  if (/^\/subreddits\/search\b/.test(path)) return { outcome: 'NOT_ACCESSIBLE', detail: 'Reddit has no community with this name.' };
  if (signals.items > 0) return { outcome: 'OK', detail: null };
  if (/this community is private|you must be invited to visit this community|is a private community/.test(text)) {
    return { outcome: 'NOT_ACCESSIBLE', detail: 'This is a private community and this account is not approved. LinkProspect never requests access; ask the moderators yourself if appropriate.' };
  }
  if (/has been banned from reddit|this subreddit was banned|community has been banned/.test(text)) return { outcome: 'NOT_ACCESSIBLE', detail: 'This community has been banned by Reddit.' };
  if (/quarantined/.test(text)) return { outcome: 'NOT_ACCESSIBLE', detail: 'This community is quarantined. LinkProspect never opts in to quarantined communities.' };
  if (/you must be (?:at least )?(?:eighteen|18)|are you over eighteen|mature content|over18/.test(text)) {
    return { outcome: 'NOT_ACCESSIBLE', detail: 'This community is behind an adult-content gate, which LinkProspect never confirms.' };
  }
  if (signals.hasListing || (isSearch && /there doesn(?:'|’)t seem to be anything here|no results/.test(text))) return { outcome: 'OK', detail: 'No matching posts.' };
  if (/page not found|there doesn(?:'|’)t seem to be anything here/.test(text)) return { outcome: 'NOT_ACCESSIBLE', detail: 'Reddit says this page does not exist.' };
  return { outcome: 'LAYOUT_UNRECOGNIZED', detail: 'The Reddit page did not show a recognizable list of posts. Nothing was read; check it in the Reddit window.' };
}

// ---------------------------------------------------------------------------
// in-page extractors (self-contained: they are serialized into the page by page.evaluate)

/** Read-only page signals. Returns booleans, the URL, the title and a bounded text sample - no HTML, no storage. */
export function collectRedditSignalsInPage(): Omit<RedditPageSignals, 'hasSessionCookie'> {
  const body = document.body;
  const text = (body ? body.innerText || '' : '').slice(0, 4000).toLowerCase();
  const oldLogin = Boolean(document.querySelector('form#login-form, form.login-form')) && Boolean(document.querySelector('input[name="passwd"], input[name="password"]'));
  const newLogin = Boolean(document.querySelector('input[name="username"]')) && Boolean(document.querySelector('input[name="password"]'));
  return {
    url: location.href,
    title: document.title,
    hasLoginForm: oldLogin || newLogin,
    hasCaptcha: Array.from(document.querySelectorAll<HTMLElement>('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="arkoselabs"], #captcha')).some((el) => {
      const src = el.getAttribute('src') || '';
      if (/size=invisible/.test(src) || el.closest('.grecaptcha-badge')) return false;
      const r = el.getBoundingClientRect();
      const st = window.getComputedStyle(el);
      return r.width >= 60 && r.height >= 60 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || '1') > 0.1;
    }),
    hasContent: Boolean(document.querySelector('#siteTable, .search-result-listing, shreddit-post, shreddit-feed, shreddit-app main')),
    textSample: text.slice(0, 2000)
  };
}

export interface RawRedditListItem {
  /** Reddit's own post id ("t3_abc123"). */
  fullname: string | null;
  permalink: string | null;
  title: string;
  author: string | null;
  createdIso: string | null;
  stickied: boolean;
  promoted: boolean;
}

/** The posts a listing page shows (old listing, old search results, or the current interface), and the next-page link. */
export function extractRedditListingInPage(): { hasListing: boolean; items: RawRedditListItem[]; nextHref: string | null } {
  const items: RawRedditListItem[] = [];
  const iso = (ms: string | null): string | null => {
    const n = ms ? Number(ms) : NaN;
    return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
  };
  const oldTable = document.querySelector('#siteTable');
  const searchList = document.querySelector('.search-result-listing');
  for (const el of Array.from(document.querySelectorAll('#siteTable > .thing'))) {
    const fullname = el.getAttribute('data-fullname');
    if (!fullname || fullname.indexOf('t3_') !== 0) continue;
    const titleEl = el.querySelector('a.title');
    const time = el.querySelector('time[datetime]');
    items.push({
      fullname,
      permalink: el.getAttribute('data-permalink'),
      title: titleEl ? (titleEl as HTMLElement).innerText || '' : '',
      author: el.getAttribute('data-author'),
      createdIso: iso(el.getAttribute('data-timestamp')) || (time ? time.getAttribute('datetime') : null),
      stickied: el.classList.contains('stickied'),
      promoted: el.classList.contains('promoted') || el.classList.contains('promotedlink') || el.getAttribute('data-promoted') === 'true'
    });
  }
  for (const el of Array.from(document.querySelectorAll('.search-result-link'))) {
    const fullname = el.getAttribute('data-fullname');
    if (!fullname || fullname.indexOf('t3_') !== 0) continue;
    const titleEl = el.querySelector('a.search-title');
    const author = el.querySelector('a.author');
    const time = el.querySelector('time[datetime]');
    items.push({
      fullname,
      permalink: titleEl ? titleEl.getAttribute('href') : null,
      title: titleEl ? (titleEl as HTMLElement).innerText || '' : '',
      author: author ? ((author as HTMLElement).innerText || '').trim() || null : null,
      createdIso: time ? time.getAttribute('datetime') : null,
      stickied: false,
      promoted: false
    });
  }
  const posts = Array.from(document.querySelectorAll('shreddit-post'));
  for (const el of posts) {
    const id = el.getAttribute('id');
    items.push({
      fullname: id && id.indexOf('t3_') === 0 ? id : null,
      permalink: el.getAttribute('permalink'),
      title: el.getAttribute('post-title') || '',
      author: el.getAttribute('author'),
      createdIso: el.getAttribute('created-timestamp'),
      stickied: el.hasAttribute('stickied'),
      promoted: el.hasAttribute('promoted')
    });
  }
  const next = document.querySelector('span.next-button a[href]');
  return { hasListing: Boolean(oldTable || searchList || posts.length > 0 || document.querySelector('shreddit-feed')), items, nextHref: next ? next.getAttribute('href') : null };
}

export interface RawRedditPost {
  isPostPage: boolean;
  fullname: string | null;
  title: string;
  body: string;
  author: string | null;
  createdIso: string | null;
}

/** One post page as the operator sees it: title, text, author and time. Comments are not read. */
export function extractRedditPostInPage(): RawRedditPost {
  const thing = document.querySelector('#siteTable > .thing.link, #siteTable > .thing[data-fullname^="t3_"]');
  if (thing) {
    const titleEl = thing.querySelector('a.title');
    const md = thing.querySelector('.expando .usertext-body .md, .usertext-body .md');
    const time = thing.querySelector('time[datetime]');
    const ts = Number(thing.getAttribute('data-timestamp'));
    return {
      isPostPage: true,
      fullname: thing.getAttribute('data-fullname'),
      title: titleEl ? (titleEl as HTMLElement).innerText || '' : '',
      body: md ? (md as HTMLElement).innerText || '' : '',
      author: thing.getAttribute('data-author'),
      createdIso: Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : time ? time.getAttribute('datetime') : null
    };
  }
  const post = document.querySelector('shreddit-post');
  if (post) {
    const id = post.getAttribute('id');
    const textBody = post.querySelector('[slot="text-body"]');
    return {
      isPostPage: true,
      fullname: id && id.indexOf('t3_') === 0 ? id : null,
      title: post.getAttribute('post-title') || '',
      body: textBody ? (textBody as HTMLElement).innerText || '' : '',
      author: post.getAttribute('author'),
      createdIso: post.getAttribute('created-timestamp')
    };
  }
  return { isPostPage: false, fullname: null, title: '', body: '', author: null, createdIso: null };
}

// ---------------------------------------------------------------------------
// normalization

const FULLNAME_RE = /^t3_[a-z0-9]{3,12}$/i;

function cleanText(text: string, max: number): string {
  return text
    .replace(/[\u00a0\u202f]/g, ' ')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .join('\n')
    .trim()
    .slice(0, max);
}

export const MIN_REDDIT_CHARS = 15;

/**
 * One post -> a stored post. The id is Reddit's own (t3_...), the same id the
 * former API source used, so a post is never stored twice. Null when the
 * post cannot be identified or has too little text to classify.
 */
export function normalizeRedditPost(raw: RawRedditPost, item: RawRedditListItem): NormalizedPost | null {
  const fullname = raw.fullname ?? item.fullname;
  const permalink = redditPermalinkPath(item.permalink ?? '');
  if (!fullname || !FULLNAME_RE.test(fullname) || !permalink) return null;
  const title = cleanText(raw.title || item.title, 300);
  const body = cleanText(raw.body, 5000);
  if ((title + body).length < MIN_REDDIT_CHARS) return null;
  const created = raw.createdIso ?? item.createdIso;
  const author = (raw.author ?? item.author ?? '').replace(/^u\//, '');
  return {
    platform: 'reddit',
    externalId: fullname.toLowerCase(),
    url: `https://www.reddit.com${permalink}`,
    author: author && author !== '[deleted]' ? `u/${author}` : null,
    title: title || null,
    body,
    postedAt: created && Number.isFinite(Date.parse(created)) ? new Date(created).toISOString() : null
  };
}

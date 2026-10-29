import type { SocialAccountState, SocialStateResult, SourceReadOutcome } from '../../shared/types/social';
import { zonedWallClockToUtc } from '../../shared/utils/time';
import type { NormalizedPost } from '../discovery/lead-classifier';

/**
 * Pure Instagram page logic: account-state classification, source input
 * parsing, the in-page read-only extractors and post normalization.
 *
 * Instagram's markup is undocumented and changes often. Everything here is
 * written to FAIL CLOSED: an unrecognized page is UNKNOWN / LAYOUT_UNRECOGNIZED
 * and stops the read, it is never guessed into a success.
 */

export const INSTAGRAM_HOME = 'https://www.instagram.com/';
export const INSTAGRAM_LOGIN = 'https://www.instagram.com/accounts/login/';

export function isInstagramHost(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /^(www\.)?instagram\.com$/i.test(u.hostname);
  } catch {
    return false;
  }
}

/** URL without query string or fragment (never log tokens or tracking parameters). */
export function sanitizeInstagramUrl(url: string | null | undefined): string | null {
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

export interface InstagramPageSignals {
  url: string;
  title: string;
  hasLoginForm: boolean;
  hasCaptcha: boolean;
  /** The signed-in app shell or content area is rendered. */
  hasMain: boolean;
  /** Instagram's session cookie (sessionid) exists in the dedicated profile. Only its presence is read, never its value. */
  hasSessionCookie: boolean;
  /** Lower-cased visible text sample (bounded). */
  textSample: string;
}

const SUSPENDED_TEXT = /your account has been (?:suspended|disabled|locked)|we suspended your account|we(?:'|’)ve suspended your account/;
const RATE_TEXT = /please wait a few minutes before you try again|we restrict certain activity to protect our community|try again later\. we limit how often/;
const TWO_FACTOR_TEXT = /enter the (?:6-digit )?(?:security |login )?code|two-factor authentication|we sent a code to|check your (?:sms|text messages|authentication app)/;
const CONFIRM_TEXT = /help us confirm it(?:'|’)s you|confirm it(?:'|’)s you|suspicious login attempt|we detected an unusual login attempt/;

export function isInstagramRateLimitText(text: string): boolean {
  return RATE_TEXT.test(text.toLowerCase());
}

function result(state: SocialAccountState, reason: string, url: string | null, now: Date): SocialStateResult {
  return { state, isAuthenticated: state === 'CONNECTED', reason, currentUrl: sanitizeInstagramUrl(url), detectedAt: now.toISOString() };
}

export function disconnectedInstagramState(now = new Date()): SocialStateResult {
  return result('DISCONNECTED', 'The Instagram browser is not open.', null, now);
}

/**
 * Classify what the operator's Instagram window shows. Challenges win over
 * everything (a challenge page with a session cookie is still a challenge);
 * CONNECTED needs the session cookie AND no login form.
 */
export function classifyInstagramState(s: InstagramPageSignals, now = new Date()): SocialStateResult {
  if (!isInstagramHost(s.url)) return result('UNKNOWN', 'The Instagram window is not showing an Instagram page.', s.url, now);
  const path = new URL(s.url).pathname.toLowerCase();
  const text = s.textSample.toLowerCase();
  if (/^\/accounts\/suspended\b/.test(path) || SUSPENDED_TEXT.test(text)) {
    return result('RESTRICTED', 'Instagram reports that this account is suspended or disabled. Research is stopped; resolve it in the Instagram window.', s.url, now);
  }
  if (/^\/challenge\b/.test(path) || (!s.hasMain && CONFIRM_TEXT.test(text))) {
    return result('CHECKPOINT', 'Instagram is asking you to confirm it is you. Complete it yourself in the Instagram window.', s.url, now);
  }
  if (/^\/accounts\/login\/two_factor\b/.test(path) || (!s.hasMain && TWO_FACTOR_TEXT.test(text))) {
    return result('TWO_FACTOR', 'Instagram is asking for a login code. Enter it yourself in the Instagram window.', s.url, now);
  }
  if (s.hasCaptcha || /captcha/.test(path)) {
    return result('CAPTCHA', 'Instagram is showing a security check (CAPTCHA). LinkProspect never solves these; complete it yourself.', s.url, now);
  }
  if (RATE_TEXT.test(text)) {
    return result('RESTRICTED', 'Instagram is limiting activity from this account ("try again later"). Research is stopped; wait before trying again.', s.url, now);
  }
  if (s.hasLoginForm || /^\/accounts\/login\b/.test(path)) return result('LOGIN_REQUIRED', 'Sign in to Instagram in the Instagram window.', s.url, now);
  if (s.hasSessionCookie) return result('CONNECTED', 'Signed in to Instagram.', s.url, now);
  return result('UNKNOWN', 'Could not confirm an Instagram sign-in on this page.', s.url, now);
}

// ---------------------------------------------------------------------------
// sources

const USERNAME_RE = /^[A-Za-z0-9._]{1,30}$/;
const HASHTAG_RE = /^[\p{L}\p{N}_]{2,100}$/u;
const RESERVED_PATHS = new Set(['explore', 'accounts', 'p', 'reel', 'reels', 'stories', 'direct', 'tv', 'about', 'legal', 'developer', 'web', 'challenge', 'emails', 'session', 'graphql', 'api', 'privacy', 'login', 'signup']);

/**
 * Accept "bloomcafe_dubai", "@bloomcafe_dubai" or a profile link for an
 * account; "dubaicafe", "#dubaicafe" or a hashtag link for a hashtag.
 * Returns the username / tag, or null when the input is not that kind.
 */
export function parseInstagramSourceInput(input: string, kind: 'instagram_account' | 'instagram_hashtag'): string | null {
  const raw = input.trim();
  if (!raw) return null;
  let candidate: string | null = null;
  if (/instagram\.com/i.test(raw)) {
    try {
      const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      if (!/^(www\.|m\.)?instagram\.com$/i.test(u.hostname)) return null;
      const parts = u.pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
      if (kind === 'instagram_hashtag') {
        if (parts[0] === 'explore' && parts[1] === 'tags' && parts[2]) candidate = parts[2];
        else if (parts[0] === 'explore' && parts[1] === 'search') candidate = (u.searchParams.get('q') ?? '').replace(/^#/, '');
      } else if (parts.length >= 1 && !RESERVED_PATHS.has(parts[0].toLowerCase())) {
        candidate = parts[0];
      }
    } catch {
      return null;
    }
  } else {
    candidate = kind === 'instagram_hashtag' ? raw.replace(/^#/, '') : raw.replace(/^@/, '');
  }
  if (!candidate) return null;
  if (kind === 'instagram_hashtag') return HASHTAG_RE.test(candidate) ? candidate.toLowerCase() : null;
  return USERNAME_RE.test(candidate) && !RESERVED_PATHS.has(candidate.toLowerCase()) ? candidate.toLowerCase() : null;
}

export function instagramAccountUrl(username: string): string {
  if (!USERNAME_RE.test(username)) throw new Error('Invalid Instagram username.');
  return `${INSTAGRAM_HOME}${username}/`;
}

export function instagramHashtagUrl(tag: string): string {
  if (!HASHTAG_RE.test(tag)) throw new Error('Invalid Instagram hashtag.');
  return `${INSTAGRAM_HOME}explore/tags/${encodeURIComponent(tag)}/`;
}

export function instagramPostUrl(code: string): string {
  return `${INSTAGRAM_HOME}p/${code}/`;
}

const SHORTCODE_RE = /^[A-Za-z0-9_-]{5,40}$/;

/** The post shortcode from a grid or post link ("/p/Cx1Ab2/", "/bloomcafe/p/Cx1Ab2/", "/reel/Cx1Ab2/"). */
export function shortcodeFromHref(href: string): string | null {
  let path: string;
  try {
    const u = new URL(href, INSTAGRAM_HOME);
    if (!/^(www\.)?instagram\.com$/i.test(u.hostname)) return null;
    path = u.pathname;
  } catch {
    return null;
  }
  const m = /\/(?:p|reel|tv)\/([^/?#]+)/.exec(path);
  return m && SHORTCODE_RE.test(m[1]) ? m[1] : null;
}

/** Is an account / hashtag page readable? Only a rendered post grid (or an explicit "no posts yet") counts. */
export function classifyInstagramSourcePage(signals: { textSample: string; postLinks: number }): { outcome: Extract<SourceReadOutcome, 'OK' | 'NOT_ACCESSIBLE' | 'LAYOUT_UNRECOGNIZED'>; detail: string | null } {
  const text = signals.textSample.toLowerCase();
  if (/sorry, this page isn(?:'|’)t available|the link you followed may be broken|page may have been removed/.test(text)) {
    return { outcome: 'NOT_ACCESSIBLE', detail: 'Instagram says this page is not available (wrong name, removed, or not visible to this account).' };
  }
  if (/this account is private/.test(text) && signals.postLinks === 0) {
    return { outcome: 'NOT_ACCESSIBLE', detail: 'This account is private. LinkProspect never sends follow requests; follow it yourself in Instagram if appropriate.' };
  }
  if (signals.postLinks > 0) return { outcome: 'OK', detail: null };
  if (/no posts yet/.test(text)) return { outcome: 'OK', detail: 'No posts yet.' };
  return { outcome: 'LAYOUT_UNRECOGNIZED', detail: 'The page did not show a recognizable post grid. Nothing was read; check it in the Instagram window.' };
}

// ---------------------------------------------------------------------------
// in-page extractors (self-contained: they are serialized into the page by page.evaluate)

/** Read-only page signals. Returns booleans, the URL, the title and a bounded text sample - no HTML, no storage. */
export function collectInstagramSignalsInPage(): Omit<InstagramPageSignals, 'hasSessionCookie'> {
  const body = document.body;
  const text = (body ? body.innerText || '' : '').slice(0, 4000).toLowerCase();
  return {
    url: location.href,
    title: document.title,
    hasLoginForm: Boolean(document.querySelector('input[name="username"]')) && Boolean(document.querySelector('input[name="password"]')),
    hasCaptcha: Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], #captcha')),
    hasMain: Boolean(document.querySelector('main, [role="main"]')),
    textSample: text.slice(0, 2000)
  };
}

/** Post links currently shown in the page's grid (in page order) and a text sample. */
export function extractInstagramGridInPage(): { links: string[]; textSample: string } {
  const root = document.querySelector('main, [role="main"]') || document.body;
  const links: string[] = [];
  for (const a of Array.from(root.querySelectorAll('a[href]'))) {
    const href = a.getAttribute('href') || '';
    if (/\/(?:p|reel|tv)\/[A-Za-z0-9_-]{5,40}\/?/.test(href) && !links.includes(href)) links.push(href);
  }
  const text = (document.body ? document.body.innerText || '' : '').slice(0, 2000).toLowerCase();
  return { links, textSample: text };
}

export interface RawInstagramPost {
  url: string;
  /** The post is shown (its own link or Instagram's post metadata is on the page). */
  isPostPage: boolean;
  caption: string;
  datetime: string | null;
  author: string | null;
  location: string | null;
  /** Instagram's own og:description ("12 likes, 1 comment - user on October 24, 2025: "caption""). */
  metaDescription: string | null;
}

/** One post page as the operator sees it: caption, time, author and location tag. Comments are not read. */
export function extractInstagramPostInPage(code: string): RawInstagramPost {
  const meta = (sel: string): string | null => {
    const el = document.querySelector(sel);
    const v = el ? el.getAttribute('content') : null;
    return v && v.trim() ? v.trim() : null;
  };
  const root = document.querySelector('main, [role="main"]') || document.body;
  const ownLinks = Array.from(root.querySelectorAll('a[href]')).filter((a) => (a.getAttribute('href') || '').indexOf(code) >= 0);
  let datetime: string | null = null;
  for (const a of ownLinks) {
    const t = a.querySelector('time[datetime]');
    if (t) {
      datetime = t.getAttribute('datetime');
      break;
    }
  }
  if (!datetime) {
    const t = root.querySelector('time[datetime]');
    datetime = t ? t.getAttribute('datetime') : null;
  }
  const h1 = root.querySelector('h1');
  const caption = h1 ? (h1 as HTMLElement).innerText || '' : '';
  let author: string | null = null;
  const header = root.querySelector('header');
  if (header) {
    for (const a of Array.from(header.querySelectorAll('a[href]'))) {
      const href = a.getAttribute('href') || '';
      const m = /^\/([A-Za-z0-9._]{1,30})\/?$/.exec(href);
      if (m) {
        author = m[1];
        break;
      }
    }
  }
  const loc = root.querySelector('a[href*="/explore/locations/"]');
  const ogUrl = meta('meta[property="og:url"]') || '';
  return {
    url: location.href,
    isPostPage: ownLinks.length > 0 || ogUrl.indexOf(code) >= 0 || location.pathname.indexOf(code) >= 0,
    caption,
    datetime,
    author,
    location: loc ? ((loc as HTMLElement).innerText || '').trim() || null : null,
    metaDescription: meta('meta[property="og:description"]') || meta('meta[name="description"]')
  };
}

// ---------------------------------------------------------------------------
// normalization

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** Instagram's og:description: '12 likes, 1 comment - bloomcafe on October 24, 2025: "Now open ..."'. */
export function parseInstagramMetaDescription(desc: string | null | undefined): { author: string | null; date: { year: number; month: number; day: number } | null; caption: string | null } {
  const none = { author: null, date: null, caption: null };
  if (!desc) return none;
  const m = /(?:^|- )([A-Za-z0-9._]{1,30}) on ([A-Za-z]+) (\d{1,2}), (\d{4}):\s*[“"]([\s\S]*?)[”"]\.?\s*$/.exec(desc.trim());
  if (!m) return none;
  const month = MONTHS.indexOf(m[2].toLowerCase()) + 1;
  return { author: m[1], date: month > 0 ? { year: Number(m[4]), month, day: Number(m[3]) } : null, caption: m[5] };
}

/** Caption text without "more" controls, hashtag runs kept (they often carry the location), collapsed blank lines. */
export function cleanCaption(text: string): string {
  return text
    .replace(/[\u00a0\u202f]/g, ' ')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0 && !/^(more|… ?more|\.\.\. ?more|see translation)$/i.test(l))
    .join('\n')
    .trim()
    .slice(0, 5000);
}

export const MIN_INSTAGRAM_CHARS = 15;

/** One post page -> a stored post (null when there is no caption worth classifying). */
export function normalizeInstagramPost(raw: RawInstagramPost, code: string, ctx: { timeZone: string }): NormalizedPost | null {
  const meta = parseInstagramMetaDescription(raw.metaDescription);
  const caption = cleanCaption(raw.caption || meta.caption || '');
  const body = raw.location ? `${caption}\nLocation: ${raw.location.slice(0, 120)}` : caption;
  if (caption.length < MIN_INSTAGRAM_CHARS) return null;
  let postedAt: string | null = null;
  if (raw.datetime && Number.isFinite(Date.parse(raw.datetime))) postedAt = new Date(raw.datetime).toISOString();
  else if (meta.date) postedAt = zonedWallClockToUtc({ ...meta.date, hour: 12, minute: 0 }, ctx.timeZone).toISOString();
  const author = raw.author ?? meta.author;
  return {
    platform: 'instagram',
    externalId: `igp:${code}`,
    url: instagramPostUrl(code),
    author: author ? `@${author}` : null,
    title: null,
    body,
    postedAt
  };
}

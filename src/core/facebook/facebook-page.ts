import type { FacebookAccountState, FacebookGroupOutcome, FacebookStateResult } from '../../shared/types/facebook';
import { toBusinessDate, zonedWallClockToUtc } from '../../shared/utils/time';
import type { NormalizedPost } from '../discovery/lead-classifier';
import { contentHash } from '../discovery/sources';

/**
 * Pure Facebook page logic: account-state classification, group URL
 * handling, the in-page read-only extractors and post normalization.
 *
 * Facebook's markup is undocumented and changes often. Everything here is
 * written to FAIL CLOSED: an unrecognized page is UNKNOWN / LAYOUT_UNRECOGNIZED
 * and stops the research run, it is never guessed into a success.
 */

export const FACEBOOK_HOME = 'https://www.facebook.com/';
export const FACEBOOK_LOGIN = 'https://www.facebook.com/login/';

export function isFacebookHost(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /^(www\.|web\.|m\.)?facebook\.com$/i.test(u.hostname);
  } catch {
    return false;
  }
}

/** URL without query string or fragment (never log tokens or tracking parameters). */
export function sanitizeFacebookUrl(url: string | null | undefined): string | null {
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

export interface FacebookPageSignals {
  url: string;
  title: string;
  hasLoginForm: boolean;
  hasCaptcha: boolean;
  hasFeed: boolean;
  /** Facebook's session cookie (c_user) exists in the dedicated profile. Only its presence is read, never its value. */
  hasSessionCookie: boolean;
  /** Lower-cased visible text sample (bounded). */
  textSample: string;
}

const RESTRICTED_TEXT = /you(?:'|’)re temporarily blocked|you can(?:'|’)t use this feature right now|your account has been (?:locked|restricted|suspended|disabled)|we suspended your account/;
const TWO_FACTOR_TEXT = /enter (?:the|your) (?:login |security )?code|approve (?:this|your) login|check your notifications on another device|two-factor authentication required/;
const CAPTCHA_TEXT = /security check|confirm (?:that )?you(?:'|’)re (?:not a robot|human)|enter the characters you see/;

function result(state: FacebookAccountState, reason: string, url: string | null, now: Date): FacebookStateResult {
  return { state, isAuthenticated: state === 'CONNECTED', reason, currentUrl: sanitizeFacebookUrl(url), detectedAt: now.toISOString() };
}

export function disconnectedFacebookState(now = new Date()): FacebookStateResult {
  return result('DISCONNECTED', 'The Facebook browser is not open.', null, now);
}

/**
 * Classify what the operator's Facebook window shows. Challenges win over
 * everything (a checkpoint with a session cookie is still a checkpoint);
 * CONNECTED needs the session cookie AND no login form.
 */
export function classifyFacebookState(s: FacebookPageSignals, now = new Date()): FacebookStateResult {
  if (!isFacebookHost(s.url)) return result('UNKNOWN', 'The Facebook window is not showing a Facebook page.', s.url, now);
  const path = new URL(s.url).pathname.toLowerCase();
  const text = s.textSample.toLowerCase();
  if (/^\/checkpoint\b/.test(path)) {
    return RESTRICTED_TEXT.test(text)
      ? result('RESTRICTED', 'Facebook reports a restriction on this account. Research is stopped; resolve it in the Facebook window.', s.url, now)
      : result('CHECKPOINT', 'Facebook is asking for a security check. Complete it yourself in the Facebook window.', s.url, now);
  }
  if (/two_step_verification|two_factor|^\/login\/approvals/.test(path) || (!s.hasFeed && TWO_FACTOR_TEXT.test(text))) {
    return result('TWO_FACTOR', 'Facebook is asking for a login code. Enter it yourself in the Facebook window.', s.url, now);
  }
  if (s.hasCaptcha || /captcha/.test(path) || (!s.hasFeed && CAPTCHA_TEXT.test(text))) {
    return result('CAPTCHA', 'Facebook is showing a security check (CAPTCHA). LinkProspect never solves these; complete it yourself.', s.url, now);
  }
  if (RESTRICTED_TEXT.test(text)) {
    return result('RESTRICTED', 'Facebook reports that this account is temporarily blocked or restricted. Research is stopped.', s.url, now);
  }
  if (s.hasLoginForm || /^\/login\b/.test(path)) return result('LOGIN_REQUIRED', 'Sign in to Facebook in the Facebook window.', s.url, now);
  if (s.hasSessionCookie) return result('CONNECTED', 'Signed in to Facebook.', s.url, now);
  return result('UNKNOWN', 'Could not confirm a Facebook sign-in on this page.', s.url, now);
}

export function isFacebookChallenge(state: FacebookAccountState): boolean {
  return state === 'CHECKPOINT' || state === 'CAPTCHA' || state === 'TWO_FACTOR' || state === 'RESTRICTED';
}

// ---------------------------------------------------------------------------
// groups

const GROUP_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * Accept a group link ("https://www.facebook.com/groups/dubairentals/?ref=share")
 * or a bare id/slug. Returns the id/slug, or null when it is not a group.
 */
export function parseFacebookGroupInput(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  if (GROUP_ID_RE.test(raw) && !raw.includes('.com')) return raw;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!/^(www\.|web\.|m\.)?facebook\.com$/i.test(u.hostname)) return null;
    const m = /^\/groups\/([^/?#]+)/i.exec(u.pathname);
    if (!m) return null;
    const id = decodeURIComponent(m[1]);
    return GROUP_ID_RE.test(id) && !/^(feed|discover|joins|create|search)$/i.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function groupUrl(groupId: string): string {
  if (!GROUP_ID_RE.test(groupId)) throw new Error('Invalid Facebook group id.');
  return `https://www.facebook.com/groups/${encodeURIComponent(groupId)}/`;
}

/** The group feed, newest posts first (Facebook's own "new posts" sorting). */
export function groupFeedUrl(groupId: string): string {
  return `${groupUrl(groupId)}?sorting_setting=CHRONOLOGICAL`;
}

/** Is this group page readable? Only a rendered feed counts; a page that is neither a feed nor a known refusal is unrecognized. */
export function classifyGroupPage(signals: Pick<FacebookPageSignals, 'hasFeed' | 'textSample'>): { outcome: Extract<FacebookGroupOutcome, 'OK' | 'NOT_ACCESSIBLE' | 'LAYOUT_UNRECOGNIZED'>; detail: string | null } {
  if (signals.hasFeed) return { outcome: 'OK', detail: null };
  const text = signals.textSample.toLowerCase();
  if (/join group/.test(text) && /private group|only members can see|join this group to see/.test(text)) {
    return { outcome: 'NOT_ACCESSIBLE', detail: 'This is a private group and this account is not a member. LinkProspect never joins groups; join it yourself in Facebook if appropriate.' };
  }
  if (/content isn(?:'|’)t available|this page isn(?:'|’)t available|link you followed may be broken|group (?:is|was) (?:removed|deleted)/.test(text)) {
    return { outcome: 'NOT_ACCESSIBLE', detail: 'Facebook says this group is not available to this account (wrong link, removed group, or no access).' };
  }
  return { outcome: 'LAYOUT_UNRECOGNIZED', detail: 'The group page did not show a recognizable post feed. Nothing was read; check the group in the Facebook window.' };
}

// ---------------------------------------------------------------------------
// in-page extractors (self-contained: they are serialized into the page by page.evaluate)

/** Read-only page signals. Returns booleans, the URL, the title and a bounded text sample - no HTML, no storage. */
export function collectFacebookSignalsInPage(): Omit<FacebookPageSignals, 'hasSessionCookie'> {
  const body = document.body;
  const text = (body ? body.innerText || '' : '').slice(0, 4000).toLowerCase();
  return {
    url: location.href,
    title: document.title,
    hasLoginForm: Boolean(document.querySelector('input[name="email"]')) && Boolean(document.querySelector('input[name="pass"]')),
    hasCaptcha: Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], #captcha')),
    hasFeed: Boolean(document.querySelector('[role="feed"]')),
    textSample: text.slice(0, 2000)
  };
}

export interface RawFacebookArticle {
  text: string;
  permalinks: string[];
  author: string | null;
  timeLabel: string | null;
}

/**
 * Top-level posts currently rendered in the group feed (comments are nested
 * articles and are skipped). Reads only what the page already shows the
 * operator.
 */
export function extractGroupArticlesInPage(): { feed: boolean; articles: RawFacebookArticle[] } {
  const feed = document.querySelector('[role="feed"]');
  if (!feed) return { feed: false, articles: [] };
  const own = (el: Element, article: Element): boolean => el.closest('[role="article"]') === article;
  const POST_LINK = /\/groups\/[^/]+\/(?:posts|permalink)\/|[?&](?:story_fbid|multi_permalinks)=|\/permalink\.php/;
  const articles: RawFacebookArticle[] = [];
  const all = Array.from(feed.querySelectorAll('[role="article"]'));
  for (const article of all) {
    const parent = article.parentElement;
    if (parent && parent.closest('[role="article"]')) continue;
    const messages = Array.from(article.querySelectorAll('[data-ad-preview="message"], [data-ad-comet-preview="message"]')).filter((e) => own(e, article));
    let text = '';
    if (messages.length > 0) {
      text = messages.map((e) => (e as HTMLElement).innerText || '').join('\n');
    } else {
      for (const d of Array.from(article.querySelectorAll('div[dir="auto"]'))) {
        if (!own(d, article)) continue;
        const t = (d as HTMLElement).innerText || '';
        if (t.length > text.length) text = t;
      }
    }
    const links = Array.from(article.querySelectorAll('a[href]')).filter((a) => own(a, article));
    const permalinks: string[] = [];
    let timeLabel: string | null = null;
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      if (!POST_LINK.test(href)) continue;
      if (permalinks.length < 10) permalinks.push(href);
      if (!timeLabel) {
        const label = (a.getAttribute('aria-label') || (a as HTMLElement).innerText || '').trim();
        if (label && label.length <= 60) timeLabel = label;
      }
    }
    let author: string | null = null;
    for (const el of Array.from(article.querySelectorAll('h2, h3, h4, strong'))) {
      if (!own(el, article)) continue;
      const t = ((el as HTMLElement).innerText || '').trim();
      if (t) {
        author = t.split('\n')[0].slice(0, 120);
        break;
      }
    }
    articles.push({ text, permalinks, author, timeLabel });
  }
  return { feed: true, articles };
}

// ---------------------------------------------------------------------------
// normalization

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000, y: 365 * 86_400_000 };

function unitOf(word: string): string | null {
  const w = word.toLowerCase();
  if (/^(m|min|mins|minute|minutes)$/.test(w)) return 'm';
  if (/^(h|hr|hrs|hour|hours)$/.test(w)) return 'h';
  if (/^(d|day|days)$/.test(w)) return 'd';
  if (/^(w|wk|wks|week|weeks)$/.test(w)) return 'w';
  if (/^(y|yr|yrs|year|years)$/.test(w)) return 'y';
  return null;
}

function to24h(hour: number, ampm: string | undefined): number {
  if (!ampm) return hour;
  const pm = ampm.toLowerCase() === 'pm';
  if (hour === 12) return pm ? 12 : 0;
  return pm ? hour + 12 : hour;
}

/**
 * Facebook's post time label ("3h", "Yesterday at 9:15 PM", "October 24 at
 * 3:15 PM", "24 October 2025") as an ISO instant, read in the business
 * timezone. Anything unrecognized is null (unknown), never guessed.
 */
export function parseFacebookTime(label: string | null | undefined, now: Date, timeZone: string): string | null {
  if (!label) return null;
  const s = label.trim().replace(/\s+/g, ' ');
  if (/^just now$/i.test(s)) return now.toISOString();
  let m = /^(\d{1,3}) ?([a-z]+)(?: ago)?$/i.exec(s);
  if (m) {
    const unit = unitOf(m[2]);
    return unit ? new Date(now.getTime() - Number(m[1]) * UNIT_MS[unit]).toISOString() : null;
  }
  const today = toBusinessDate(now, timeZone);
  const [ty, tm, td] = today.split('-').map(Number);
  const timeOf = (h?: string, min?: string, ampm?: string): { hour: number; minute: number } => (h ? { hour: to24h(Number(h), ampm), minute: Number(min ?? 0) } : { hour: 12, minute: 0 });
  m = /^yesterday(?: at (\d{1,2}):(\d{2}) ?(am|pm)?)?$/i.exec(s);
  if (m) {
    const y = new Date(Date.UTC(ty, tm - 1, td - 1));
    return zonedWallClockToUtc({ year: y.getUTCFullYear(), month: y.getUTCMonth() + 1, day: y.getUTCDate(), ...timeOf(m[1], m[2], m[3]) }, timeZone).toISOString();
  }
  const month = (name: string): number => MONTHS.findIndex((x) => x.startsWith(name.toLowerCase().slice(0, 3)) && name.length >= 3) + 1;
  // "October 24 at 3:15 PM", "October 24, 2025", "24 October at 15:30", "24 October 2025"
  m = /^([a-z]+) (\d{1,2})(?:,? (\d{4}))?(?: at (\d{1,2}):(\d{2}) ?(am|pm)?)?$/i.exec(s) ?? null;
  let parts: { mon: number; day: number; year: number | null; h?: string; min?: string; ampm?: string } | null = m ? { mon: month(m[1]), day: Number(m[2]), year: m[3] ? Number(m[3]) : null, h: m[4], min: m[5], ampm: m[6] } : null;
  if (!parts) {
    const n = /^(\d{1,2}) ([a-z]+)(?:,? (\d{4}))?(?: at (\d{1,2}):(\d{2}) ?(am|pm)?)?$/i.exec(s);
    if (n) parts = { mon: month(n[2]), day: Number(n[1]), year: n[3] ? Number(n[3]) : null, h: n[4], min: n[5], ampm: n[6] };
  }
  if (!parts || parts.mon < 1 || parts.day < 1 || parts.day > 31) return null;
  const build = (year: number): Date => zonedWallClockToUtc({ year, month: parts!.mon, day: parts!.day, ...timeOf(parts!.h, parts!.min, parts!.ampm) }, timeZone);
  let at = build(parts.year ?? ty);
  // No year shown means "this year"; a date that would lie in the future belongs to last year.
  if (parts.year === null && at.getTime() > now.getTime() + 86_400_000) at = build(ty - 1);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
}

const POST_ID_RE = /^(?:\d{5,25}|pfbid[A-Za-z0-9]{10,80})$/;

/** The post id from Facebook's own permalink(s): /groups/<g>/posts/<id>, /permalink/<id>, story_fbid or multi_permalinks. */
export function postIdFromLinks(links: string[]): string | null {
  for (const href of links) {
    let u: URL;
    try {
      u = new URL(href, FACEBOOK_HOME);
    } catch {
      continue;
    }
    if (!/^(www\.|web\.|m\.)?facebook\.com$/i.test(u.hostname)) continue;
    const path = /\/groups\/[^/]+\/(?:posts|permalink)\/([^/?#]+)/i.exec(u.pathname);
    const candidate = path?.[1] ?? u.searchParams.get('story_fbid') ?? u.searchParams.get('multi_permalinks')?.split(',')[0] ?? null;
    if (candidate && POST_ID_RE.test(candidate)) return candidate;
  }
  return null;
}

/** Visible post text without Facebook's "See more / See less" controls and with collapsed blank lines. */
export function cleanPostText(text: string): string {
  return text
    .replace(/[\u00a0\u202f]/g, ' ')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0 && !/^(see more|see less|… ?see more|\.\.\. ?see more)$/i.test(l))
    .join('\n')
    .replace(/(?:…|\.\.\.)\s*see more$/i, '')
    .trim()
    .slice(0, 5000);
}

export const MIN_POST_CHARS = 15;

/** One feed article -> a stored post. Posts too short to classify are dropped. */
export function normalizeFacebookArticle(raw: RawFacebookArticle, groupId: string, ctx: { now: Date; timeZone: string }): NormalizedPost | null {
  const body = cleanPostText(raw.text ?? '');
  if (body.length < MIN_POST_CHARS) return null;
  const postId = postIdFromLinks(raw.permalinks ?? []);
  const externalId = postId ? `fbg:${groupId}:${postId}` : `fbg:${groupId}:h:${contentHash(body).slice(0, 32)}`;
  return {
    platform: 'facebook',
    externalId,
    url: postId ? `${groupUrl(groupId)}posts/${postId}/` : null,
    author: raw.author?.trim().slice(0, 120) || null,
    title: null,
    body,
    postedAt: parseFacebookTime(raw.timeLabel, ctx.now, ctx.timeZone)
  };
}

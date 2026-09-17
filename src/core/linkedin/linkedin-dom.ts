import { linkedInProfileSlug, normalizeLinkedInProfileUrl } from '../../shared/utils/linkedin-url';
import { getZonedParts, isValidTimeZone, zonedWallClockToUtc } from '../../shared/utils/time';

/**
 * Semantic locators and pure helpers for the LinkedIn messaging surface.
 * Kept in one place so a LinkedIn markup change is a one-file fix. Nothing
 * here uses screen coordinates or positional indexes; every locator is a
 * role, an accessible name, an ARIA attribute or a stable semantic class.
 */

export const LINKEDIN_SELECTORS = {
  /** Profile top card heading that carries the member's name. */
  profileName: ['main h1', 'main .pv-top-card h1', 'main [data-view-name="profile-top-card"] h1', 'h1.text-heading-xlarge'],
  /** "Message" primary action on a profile (button or link). Matched by accessible name, see PROFILE_MESSAGE_NAME. */
  profileMessageContainer: ['main .pv-top-card', 'main [data-view-name="profile-top-card"]', 'main section:has(h1)', 'main'],
  /** Composer: contenteditable textbox inside the messaging overlay / page. */
  composer: [
    'div.msg-form__contenteditable[contenteditable="true"]',
    'form.msg-form [contenteditable="true"][role="textbox"]',
    '.msg-overlay-conversation-bubble [contenteditable="true"][role="textbox"]',
    '[aria-label="Write a message…"][contenteditable="true"]',
    '[aria-label="Write a message"][contenteditable="true"]'
  ],
  /** Container of the open conversation (overlay bubble or full messaging page). */
  conversationContainer: ['.msg-overlay-conversation-bubble', '.msg-convo-wrapper', '.msg-thread', 'main .scaffold-layout__detail'],
  /** Heading in the conversation container naming the counterpart. */
  conversationHeading: ['.msg-overlay-bubble-header__title', '.msg-overlay-bubble-header h2', '.msg-thread__link-to-profile', '.msg-entity-lockup__entity-title', 'h2.msg-entity-lockup__entity-title', 'a.msg-thread__link-to-profile'],
  /** Individual message events in the open thread. */
  messageEvent: ['li.msg-s-message-list__event', '.msg-s-message-list__event', '[data-event-urn]', '.msg-s-event-listitem'],
  /** Body text inside a message event. */
  messageBody: ['.msg-s-event-listitem__body', 'p.msg-s-event-listitem__body', '.msg-s-event__content p'],
  /** Send control inside the composer form. Matched by type=submit + accessible name. */
  sendButton: ['form.msg-form button.msg-form__send-button[type="submit"]', 'form.msg-form button[type="submit"]', '.msg-form__send-btn', 'button.msg-form__send-button'],
  /** Explicit send-failure indicators shown near the composer. */
  sendFailure: ['.msg-s-event-listitem--failed', '.msg-s-event-listitem__failed-message', '[data-test-msg-failure]', '.msg-form__error']
} as const;

export const PROFILE_MESSAGE_NAME = /^\s*message\b/i;
export const SEND_BUTTON_NAME = /^\s*send\s*$/i;

/** Lower-case, diacritic-insensitive, whitespace-collapsed text for name matching. */
export function normalizeName(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Does the text shown on the page identify the intended prospect?
 * - full name: every token of the expected full name appears in the heading
 *   (LinkedIn may append pronouns, degree suffixes, "(He/Him)", badges).
 * - fallback: first AND last name tokens present.
 * Never matches on first name alone.
 */
export function pageNameMatches(shownName: string, expectedFullName: string, expectedFirstName: string): boolean {
  const shown = normalizeName(shownName);
  if (!shown) return false;
  const full = normalizeName(expectedFullName);
  const tokens = full.split(' ').filter((t) => t.length > 1);
  if (tokens.length >= 2) {
    const shownTokens = new Set(shown.split(' '));
    if (tokens.every((t) => shownTokens.has(t))) return true;
    // Allow initials / middle names on either side: first + last must match.
    const first = tokens[0];
    const last = tokens[tokens.length - 1];
    return shownTokens.has(first) && shownTokens.has(last);
  }
  if (tokens.length === 1) {
    // Only a single-token name on record: require an exact single-token page name (rare, be strict).
    return shown === tokens[0] && !!expectedFirstName;
  }
  return false;
}

/** Whitespace-insensitive equality used to match the message we typed against what the page shows. */
/**
 * What to do with text already sitting in the composer before we type. A
 * blocked or interrupted attempt can leave the exact draft populated; typing
 * again would produce a duplicate copy. Exact match = already prepared (do
 * not type); anything else that is non-empty = block, never append.
 */
export function decideComposerPrefill(existing: string, expected: string): 'empty' | 'prepared' | 'mismatch' {
  const current = existing.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!current) return 'empty';
  return messageTextMatches(current, expected) ? 'prepared' : 'mismatch';
}

/**
 * Canonical form of a message for comparison. Removes only representation
 * differences that carry no meaning: Unicode normalisation form, zero-width
 * and BOM characters, NBSP variants, line-break / whitespace runs, and the
 * typographic-vs-ASCII spelling of the same apostrophe or quotation mark.
 * Content differences (any missing, extra, duplicated or changed word or
 * punctuation) survive canonicalisation, so they still compare unequal.
 */
export function canonicalMessageText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\u200B|\u200C|\u200D|\u2060|\uFEFF/g, '')
    .replace(/[\u00A0\u202F\u2007]/g, ' ')
    .replace(/[\u2018\u2019\u02BC\u2032]/g, "'")
    .replace(/[\u201C\u201D\u2033]/g, '"')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
}

export function messageTextMatches(shown: string, expected: string): boolean {
  return canonicalMessageText(shown) === canonicalMessageText(expected);
}

/** Redacted read-back diagnostics: lengths, first differing index and the code points around it - never the text itself. */
export interface ComposerReadbackDiff {
  matches: boolean;
  expectedLength: number;
  actualLength: number;
  canonicalExpectedLength: number;
  canonicalActualLength: number;
  firstDiffIndex: number;
  expectedAround: string | null;
  actualAround: string | null;
  category: 'match' | 'empty' | 'truncated' | 'extra' | 'duplicate' | 'different';
}

export function composerReadbackDiff(actual: string, expected: string): ComposerReadbackDiff {
  const e = canonicalMessageText(expected);
  const a = canonicalMessageText(actual);
  const cp = (s: string): string => [...s].map((ch) => 'U+' + (ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')).join(' ');
  let i = 0;
  while (i < e.length && i < a.length && e[i] === a[i]) i++;
  const matches = e === a;
  let category: ComposerReadbackDiff['category'] = 'different';
  if (matches) category = 'match';
  else if (!a) category = 'empty';
  else if (a === `${e} ${e}` || a === e + e) category = 'duplicate';
  else if (i === a.length && a.length < e.length) category = 'truncated';
  else if (i === e.length && a.length > e.length) category = 'extra';
  return {
    matches,
    expectedLength: expected.length,
    actualLength: actual.length,
    canonicalExpectedLength: e.length,
    canonicalActualLength: a.length,
    firstDiffIndex: matches ? -1 : i,
    expectedAround: matches ? null : cp(e.slice(Math.max(0, i - 3), i + 4)),
    actualAround: matches ? null : cp(a.slice(Math.max(0, i - 3), i + 4)),
    category
  };
}

/**
 * The compose destination of a profile "Message" control. LinkedIn's 2026
 * control is an anchor whose href is the messaging compose route; loading
 * it as a top-level navigation is deterministic, whereas clicking it may
 * be handled by the page script and open the composer inside a hidden
 * preload frame. Only same-host messaging URLs qualify; anything else
 * returns null (the caller clicks instead).
 */
export function composeUrlFromControl(href: string | null | undefined, currentUrl: string): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, currentUrl);
    const host = u.hostname.toLowerCase();
    if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return null;
    if (!/^\/messaging\//.test(u.pathname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Computed facts about an <iframe> element, gathered in the parent document. */
export interface FrameElementFacts {
  display: string;
  visibility: string;
  opacity: string;
  zIndex: string;
  width: number;
  height: number;
}

/**
 * A frame is only a usable composer scope when a person could see and
 * click it: rendered, opaque, not stacked beneath the page and non-empty.
 * LinkedIn's /preload/ backing frame (opacity 0, z-index -1, full viewport)
 * fails this even though it contains a working messaging app.
 */
export function isUsableComposerFrame(f: FrameElementFacts): boolean {
  if (f.display === 'none' || f.visibility === 'hidden') return false;
  if (Number(f.opacity) === 0) return false;
  if (f.zIndex !== 'auto' && f.zIndex !== '' && Number(f.zIndex) < 0) return false;
  return f.width > 1 && f.height > 1;
}

/** Does the profile URL the browser ended up on still point at the requested slug? */
/**
 * The subset of a Playwright Locator needed to read an element that may
 * legitimately be ABSENT (a thread anchor on a "New message" composer, a
 * failure banner that has not appeared). Kept minimal so the bounded-read
 * rule below can be unit-tested without a browser.
 */
export interface OptionalElementLocator {
  count(): Promise<number>;
  getAttribute(name: string, options: { timeout: number }): Promise<string | null>;
}

/**
 * Hard bound for reading an optional element that was present a moment ago
 * (a re-render can remove it between `count()` and the read). Deliberately
 * far below the settler's 10s window (thread-settle.ts) and below one
 * poll interval, so no optional lookup can consume a settle poll.
 */
export const OPTIONAL_ELEMENT_TIMEOUT_MS = 1_000;

/**
 * Read an attribute of an element that may not exist WITHOUT inheriting
 * Playwright's context default timeout. `locator.getAttribute()` auto-waits
 * for the element to appear (default: the context timeout - 45s here); on a
 * legitimately absent element that wait is pure dead time. Live defect
 * (2026-09-17): the thread-anchor lookup inside the settled history reader's
 * per-poll read waited 45s on every empty composer, so a single poll exceeded
 * the 10s settle window and every genuinely empty thread was reported
 * unsettled (UNCLEAR; FIRST_MESSAGE blocked with CONVERSATION_HISTORY_UNCLEAR).
 * `count()` inspects the current DOM and never waits: absence is an
 * observable state, not a timeout.
 */
export async function readOptionalAttribute(locator: OptionalElementLocator, name: string, timeoutMs: number = OPTIONAL_ELEMENT_TIMEOUT_MS): Promise<string | null> {
  if ((await locator.count().catch(() => 0)) === 0) return null;
  return locator.getAttribute(name, { timeout: timeoutMs }).catch(() => null);
}

/**
 * The URL of the open conversation thread, if LinkedIn exposes one: the page
 * URL on the full-page messaging app, otherwise an optional thread anchor
 * inside the overlay/bubble. A "New message" composer, or an overlay before
 * LinkedIn attaches the existing thread, has neither - that is a normal,
 * fast `null`, never a wait. Callers must not read `null` as "no history":
 * only the settled reader decides that.
 */
export async function readThreadUrl(currentUrl: string, anchor: OptionalElementLocator, sanitize: (url: string) => string | null): Promise<string | null> {
  if (/\/messaging\/thread\//i.test(currentUrl)) return sanitize(currentUrl);
  const href = await readOptionalAttribute(anchor, 'href');
  if (!href) return null;
  try {
    return sanitize(new URL(href, 'https://www.linkedin.com').toString());
  } catch {
    return null;
  }
}

export function profileUrlMatches(currentUrl: string, expectedSlug: string): boolean {
  try {
    const u = new URL(currentUrl);
    const segments = u.pathname.split('/').filter(Boolean);
    const i = segments.findIndex((s) => s.toLowerCase() === 'in');
    if (i === -1 || !segments[i + 1]) return false;
    let slug = segments[i + 1];
    try {
      slug = decodeURIComponent(slug);
    } catch {
      // keep raw
    }
    return slug.toLowerCase() === expectedSlug.toLowerCase();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Phase 3.5: existing connections list + thread reading
// ---------------------------------------------------------------------------

export const CONNECTIONS_URL = 'https://www.linkedin.com/mynetwork/invite-connect/connections/';

export const CONNECTION_SELECTORS = {
  /** 2026 markup: every card holds anchors to the member's profile; identity comes from the href. */
  profileAnchor: 'main a[href*="/in/"]',
  /** Explicit end-of-list wording LinkedIn may render. */
  endText: /(?:^|\s)(no more (results|connections)|you.ve reached the end|that.s all|end of (the )?list)(?:\s|$)/i,
  /** Legacy (pre-2026) card markup, fallback only. */
  card: ['li.mn-connection-card', '[data-view-name="connections-list"] li', 'section.mn-connections ul > li'],
  /** Profile link inside a card. */
  link: ['a.mn-connection-card__link[href*="/in/"]', 'a[href*="/in/"]'],
  name: ['.mn-connection-card__name', 'span[aria-hidden="true"]', '.entity-result__title-text'],
  headline: ['.mn-connection-card__occupation', '.entity-result__primary-subtitle'],
  /** "Show more results" control at the bottom of the list (when LinkedIn stops auto-loading). */
  showMore: ['button.scaffold-finite-scroll__load-button', 'button[aria-label*="more results" i]']
} as const;

export const THREAD_SELECTORS = {
  /** Sender name shown on the first message of a group. */
  senderName: ['.msg-s-message-group__name', '.msg-s-message-group__profile-link'],
  /** Time shown on a message group. */
  timestamp: ['time.msg-s-message-group__timestamp', '.msg-s-message-group__timestamp'],
  /** Date separators between groups. */
  dateHeading: ['time.msg-s-message-list__time-heading', '.msg-s-message-list__time-heading'],
  /** Close control of the overlay conversation bubble. */
  closeOverlay: ['.msg-overlay-bubble-header__control--close', 'button[data-control-name="overlay.close_conversation_window"]', 'button[aria-label*="Close your conversation" i]']
} as const;

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };

/**
 * Convert LinkedIn's date heading ("Today", "Yesterday", "AUG 11", "Mar 3,
 * 2025") plus a group time ("1:46 AM") into a UTC instant. LinkedIn renders
 * these as wall-clock readings in the browser's own timezone, so the caller
 * must pass the timezone the page reported (`displayTimeZone`); without a
 * usable one nothing is guessed and null is returned. A month/day without a
 * year is the most recent such date not after today *in the display
 * timezone* (a future month/day rolls to last year). Missing time text means
 * "some time that day" and resolves to local noon; any text that is not
 * understood yields null, which the classifier treats as "timing uncertain".
 */
export function parseLinkedInThreadDate(dateText: string | null, timeText: string | null, now: Date, displayTimeZone: string | null): string | null {
  if (!displayTimeZone || !isValidTimeZone(displayTimeZone)) return null;
  const d = (dateText ?? '').trim().toLowerCase();
  const t = (timeText ?? '').trim().toLowerCase();
  if (!d && !t) return null;
  const today = getZonedParts(now, displayTimeZone);
  let year = today.year;
  let month = today.month; // 1-based
  let day = today.day;
  if (d === 'today' || d === '') {
    // keep today
  } else if (d === 'yesterday') {
    const y = new Date(Date.UTC(year, month - 1, day) - 86_400_000);
    year = y.getUTCFullYear();
    month = y.getUTCMonth() + 1;
    day = y.getUTCDate();
  } else {
    const m = d.match(/^([a-z]{3,4})\s+(\d{1,2})(?:,\s*(\d{4}))?$/);
    if (!m || MONTHS[m[1]] === undefined) return null; // weekday names ("Monday"), "last week", ... stay uncertain
    month = MONTHS[m[1]] + 1;
    day = Number(m[2]);
    year = m[3] ? Number(m[3]) : year;
    // No year shown and the month/day is after today's display-timezone date -> it was last year.
    if (!m[3] && Date.UTC(year, month - 1, day) > Date.UTC(today.year, today.month - 1, today.day)) year -= 1;
    if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return null; // e.g. Feb 29 in a non-leap year
  }
  let hour = 12;
  let minute = 0;
  const tm = t.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (tm) {
    hour = Number(tm[1]);
    minute = Number(tm[2] ?? '0');
    if (tm[3]) hour = (hour % 12) + (tm[3] === 'pm' ? 12 : 0);
    if (hour > 23 || minute > 59) return null;
  } else if (t) {
    return null;
  }
  const instant = zonedWallClockToUtc({ year, month, day, hour, minute }, displayTimeZone);
  return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
}

// ---------------------------------------------------------------------------
// 2026 connections list: semantic card parsing (no class names)
// ---------------------------------------------------------------------------

/** One profile anchor as read from the connections page (plain data only). */
export interface RawConnectionAnchor {
  href: string;
  /** innerText of the anchor, may be empty for photo-only anchors. */
  text: string;
  hasImg: boolean;
  imgAlt: string | null;
  /** innerText of the enclosing card (the nearest ancestor mentioning "Connected on"), if found. */
  cardText: string | null;
}

export interface ParsedConnectionCard {
  profileUrl: string;
  slug: string;
  fullName: string;
  headline: string | null;
  /** YYYY-MM-DD parsed from "Connected on <Month D, YYYY>", or null when absent/unparseable. */
  connectedOn: string | null;
}

const NOISE_LINE = /^(message|connect|follow|pending|more actions.*|connected on .*|\d+\s+mutual.*|·|•)$/i;

function meaningfulLines(text: string): string[] {
  return text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0 && !NOISE_LINE.test(l));
}

/** "Connected on August 31, 2026" -> "2026-08-31"; null when absent or not understood. Never throws. */
export function parseConnectedOn(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = text.match(/connected on\s+([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/i);
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase().slice(0, 3)];
  if (month === undefined) return null;
  const day = Number(m[2]);
  const year = Number(m[3]);
  if (day < 1 || day > 31) return null;
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Turn the anchors of the connections page into distinct connection cards.
 * - identity = canonical profile URL (dedupes the photo anchor + text anchor of one card)
 * - name = first meaningful text line of an anchor with visible text; falls back to the
 *   photo alt "<Name>'s profile picture" when only a photo anchor exists
 * - headline = the next meaningful line, if any
 * - order = first appearance (LinkedIn lists newest connections first)
 */
export function parseConnectionCards(anchors: RawConnectionAnchor[]): ParsedConnectionCard[] {
  const byUrl = new Map<string, ParsedConnectionCard>();
  /** URLs whose name so far came only from a photo alt (visible text wins when it appears later). */
  const nameFromAlt = new Set<string>();
  for (const a of anchors) {
    const normalised = normalizeLinkedInProfileUrl(a.href);
    if (!normalised.ok) continue;
    const { url, slug } = normalised.value;
    const lines = meaningfulLines(a.text);
    const altName = a.imgAlt?.match(/^(.+?)['’]s profile (picture|photo)/i)?.[1]?.trim() ?? null;
    const existing = byUrl.get(url);
    const card: ParsedConnectionCard = existing ?? { profileUrl: url, slug, fullName: '', headline: null, connectedOn: null };
    if (lines.length > 0 && (!card.fullName || nameFromAlt.has(url))) {
      card.fullName = lines[0];
      card.headline = lines[1] ?? card.headline;
      nameFromAlt.delete(url);
    } else if (!card.fullName && altName) {
      card.fullName = altName;
      nameFromAlt.add(url);
    }
    if (!card.connectedOn) card.connectedOn = parseConnectedOn(a.cardText) ?? parseConnectedOn(a.text);
    if (!existing) byUrl.set(url, card);
  }
  return Array.from(byUrl.values()).filter((c) => c.fullName.length > 0);
}

export interface EndOfListInput {
  /** Distinct cards currently rendered. */
  cardsRendered: number;
  /** Cards consumed after this batch (offset + items returned). */
  consumed: number;
  /** The list stopped growing across the configured number of gentle scroll attempts. */
  stalled: boolean;
  /** LinkedIn rendered an explicit "no more results" style message. */
  endTextSeen: boolean;
  /** A "show more results" control is still present. */
  moreControlPresent: boolean;
}

/**
 * End of list needs POSITIVE evidence: cards were rendered, everything rendered has
 * been consumed, no "more" control remains, and either LinkedIn said so or the list
 * stopped growing after repeated waits. Zero rendered cards is never "the end".
 */
export function decideEndOfList(i: EndOfListInput): boolean {
  if (i.cardsRendered === 0) return false;
  if (i.consumed < i.cardsRendered) return false;
  if (i.moreControlPresent) return false;
  return i.endTextSeen || i.stalled;
}

// ---------------------------------------------------------------------------
// 2026 profile page + messaging overlay: pure verification helpers
// ---------------------------------------------------------------------------

export const PROFILE_2026 = {
  /** The member name is the first visible h2 inside main (there is no h1); legacy h1 selectors remain as fallback. */
  nameHeading: ['main h2', 'main h1', 'main .pv-top-card h1', 'h1.text-heading-xlarge'],
  /** The messaging overlay is served inside an iframe whose URL contains this path. */
  overlayFramePath: '/preload/',
  /** Overlay close controls (legacy class + accessible names). */
  closeOverlay: ['.msg-overlay-bubble-header__control--close', 'button[aria-label^="Close your conversation" i]', 'button[aria-label^="Close" i]', 'button[aria-label*="Dismiss" i]']
} as const;

/** Name segment of a LinkedIn document title ("Alex Morgan | LinkedIn" -> "Alex Morgan"). */
export function nameFromTitle(title: string | null | undefined): string | null {
  const t = (title ?? '').trim();
  if (!t) return null;
  const m = t.match(/^(.*?)\s*[|\-–]\s*linkedin\b/i);
  // "(3) Alex Morgan | LinkedIn": the leading "(n)" is the unread badge, not part of the name.
  const name = (m ? m[1] : t).replace(/^\(\d+\)\s*/, '').trim();
  return name.length > 0 && !/^linkedin$/i.test(name) ? name : null;
}

export interface ProfileIdentityInput {
  /** Text of the name heading (first visible h2/h1 in main). */
  headingName: string | null;
  /** document.title */
  title: string | null;
  currentUrl: string;
  expectedSlug: string;
  expectedFullName: string;
  expectedFirstName: string;
}

/**
 * Strong agreement required before a profile counts as verified:
 *  - the URL slug must match,
 *  - the heading must match the expected full name (first + last; never first name only),
 *  - when the title carries a name, it must match too (cross-check).
 */
export function verifyProfileIdentity(i: ProfileIdentityInput): { ok: boolean; reason: string } {
  if (!profileUrlMatches(i.currentUrl, i.expectedSlug)) return { ok: false, reason: 'The browser is on a different profile URL than requested.' };
  const heading = (i.headingName ?? '').trim();
  if (!heading) return { ok: false, reason: 'The profile page did not show a member name.' };
  if (!pageNameMatches(heading, i.expectedFullName, i.expectedFirstName)) {
    return { ok: false, reason: `The profile page shows "${heading.slice(0, 60)}", not ${i.expectedFullName}.` };
  }
  const titleName = nameFromTitle(i.title);
  if (titleName && !pageNameMatches(titleName, i.expectedFullName, i.expectedFirstName)) {
    return { ok: false, reason: `The page title ("${titleName.slice(0, 60)}") does not agree with the expected member ${i.expectedFullName}.` };
  }
  return { ok: true, reason: titleName ? 'Heading, title and URL slug agree.' : 'Heading and URL slug agree (title carried no name).' };
}

export interface MessageControlCandidate {
  /** Visible text, whitespace-collapsed. */
  text: string;
  ariaLabel: string | null;
  href: string | null;
  /** Vertical position relative to the name heading (positive = below it). */
  offsetFromHeading: number | null;
}

/**
 * Pick the profile's own "Message" action among candidates found in main:
 * exact text "Message"; an aria-label, if present, must name the expected
 * member (the "More profiles for you" rail has "Message <someone else>");
 * an href, if present, must be a messaging compose/thread link; prefer the
 * control closest below the name heading. Returns the index or null.
 */
export function selectMessageControl(candidates: MessageControlCandidate[], expectedFullName: string, expectedFirstName: string): number | null {
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  candidates.forEach((c, index) => {
    if (c.text.trim().toLowerCase() !== 'message') return;
    const aria = (c.ariaLabel ?? '').trim();
    if (aria) {
      const named = aria.replace(/^message\s*/i, '').trim();
      if (named && !pageNameMatches(named, expectedFullName, expectedFirstName)) return;
    }
    if (c.href && !/\/messaging\//i.test(c.href)) return;
    const distance = c.offsetFromHeading === null ? Number.MAX_SAFE_INTEGER / 2 : c.offsetFromHeading;
    if (distance < -20) return; // above the name heading = some other module
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  });
  return bestIndex >= 0 ? bestIndex : null;
}

/** One thread event as read from the overlay (plain data). */
export interface RawThreadEvent {
  senderName: string | null;
  /** Link to the sender's profile, when the event carries one. */
  senderHref: string | null;
  dateText: string | null;
  timeText: string | null;
  /** <time datetime="..."> when present - preferred over text. */
  datetime: string | null;
  text: string;
}

/**
 * How a thread message's instant was obtained, kept alongside `sentAt` so
 * the raw LinkedIn text, the timezone it was displayed in and the parsed UTC
 * instant can be told apart when debugging.
 */
export interface ThreadTiming {
  rawDateText: string | null;
  rawTimeText: string | null;
  rawDatetime: string | null;
  /** IANA timezone the browser rendered the thread in, or null when it could not be determined. */
  displayTimeZone: string | null;
  /** 'datetime' = ISO attribute; 'display' = text converted in displayTimeZone; 'none' = no instant (timing uncertain). */
  source: 'datetime' | 'display' | 'none';
}

/** LinkedIn sometimes links members by their URN id ("/in/ACoAAB...") instead of the vanity slug. */
export function isUrnSlug(slug: string | null): boolean {
  return !!slug && /^acoa[a-z0-9_-]{10,}$/i.test(slug);
}

/**
 * Attribute thread events to the contact (inbound) or us (outbound).
 * Sender identity = the sender profile href (vanity slug OR urn id), else the
 * sender name; consecutive events without a sender inherit the previous one.
 * The contact is recognised by the target slug, by any href LinkedIn used
 * for the contact in the thread header (`contactHrefs`), or - for URN-style
 * links - by name. Two or more different non-contact identities mean a group
 * thread: those events get direction null (-> UNCLEAR upstream). Timestamps:
 * ISO datetime attribute first, then LinkedIn's displayed text interpreted
 * in `displayTimeZone` (the browser's zone); anything ambiguous, or any text
 * without a known display timezone, stays null.
 */
export function attributeThreadMessages(
  raw: RawThreadEvent[],
  target: { expectedFullName: string; expectedFirstName: string; slug: string; contactHrefs?: string[] },
  now: Date,
  displayTimeZone: string | null
): { direction: 'inbound' | 'outbound' | null; text: string; sentAt: string | null; timing: ThreadTiming }[] {
  const contactSlugs = new Set<string>([target.slug.toLowerCase(), ...(target.contactHrefs ?? []).map((h) => linkedInProfileSlug(h) ?? '').filter(Boolean)]);
  // First pass: resolve each event's sender identity, inheriting from the previous event.
  const resolved: { identity: string | null; isContact: boolean; ev: RawThreadEvent }[] = [];
  let last: { identity: string | null; isContact: boolean } = { identity: null, isContact: false };
  for (const ev of raw) {
    const name = ev.senderName?.trim() || null;
    const href = ev.senderHref?.trim() || null;
    const slug = href ? linkedInProfileSlug(href) : null;
    if (slug) {
      const byName = name ? pageNameMatches(name, target.expectedFullName, target.expectedFirstName) : false;
      last = { identity: `slug:${slug}`, isContact: contactSlugs.has(slug) || (isUrnSlug(slug) && byName) };
    } else if (name) {
      last = { identity: `name:${normalizeName(name)}`, isContact: pageNameMatches(name, target.expectedFullName, target.expectedFirstName) };
    }
    resolved.push({ ...last, ev });
  }
  // A 1:1 thread has exactly one non-contact identity (us). Two or more = group chat = ambiguous.
  const others = new Set(resolved.filter((r) => r.identity && !r.isContact).map((r) => r.identity as string));
  const ambiguous = others.size > 1;
  return resolved.map(({ identity, isContact, ev }) => {
    let direction: 'inbound' | 'outbound' | null = null;
    if (identity) direction = isContact ? 'inbound' : ambiguous ? null : 'outbound';
    // An ISO datetime attribute is authoritative; otherwise the displayed text is converted in the display timezone.
    let sentAt: string | null = null;
    let source: ThreadTiming['source'] = 'none';
    if (ev.datetime) {
      const parsed = Date.parse(ev.datetime);
      if (!Number.isNaN(parsed)) {
        sentAt = new Date(parsed).toISOString();
        source = 'datetime';
      }
    }
    if (!sentAt) {
      sentAt = parseLinkedInThreadDate(ev.dateText, ev.timeText, now, displayTimeZone);
      if (sentAt) source = 'display';
    }
    const timing: ThreadTiming = { rawDateText: ev.dateText?.trim() || null, rawTimeText: ev.timeText?.trim() || null, rawDatetime: ev.datetime?.trim() || null, displayTimeZone, source };
    return { direction, text: ev.text.trim(), sentAt, timing };
  });
}

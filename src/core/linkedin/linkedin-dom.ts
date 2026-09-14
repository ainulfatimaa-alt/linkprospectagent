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
export function messageTextMatches(shown: string, expected: string): boolean {
  const norm = (t: string): string => t.replace(/\s+/g, ' ').trim();
  return norm(shown) === norm(expected);
}

/** Does the profile URL the browser ended up on still point at the requested slug? */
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

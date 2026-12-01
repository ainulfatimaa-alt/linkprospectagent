import type { LinkedInAccountState, LinkedInAccountStateResult } from '../../shared/types/linkedin';

/**
 * Pure account-state classification. No Playwright here: the provider
 * collects a small set of signals from the page and this module turns them
 * into a state. Being pure, it is fully unit-testable with URL/HTML fixtures.
 *
 * Precedence (highest first):
 *   restriction / suspicious activity > captcha > verification > checkpoint
 *   > login required > connected > unknown
 * Challenge signals always win over "looks logged in" signals, so the app
 * errs on the side of stopping.
 */

export interface PageSignals {
  /** Full URL of the current page. */
  url: string;
  /** A LinkedIn sign-in form (username/password inputs) is present. */
  hasLoginForm: boolean;
  /**
   * Credible authenticated shell: either LinkedIn's legacy `#global-nav`, or at
   * least two independent, VISIBLE member controls inside a visible header/nav
   * (Messaging, Notifications, My Network, the "Me" account menu). Never true
   * from the URL alone; never true from hidden markup.
   */
  hasAuthenticatedNav: boolean;
  /** Which authenticated controls were seen (for reasons/diagnostics). */
  authenticatedSignals?: string[];
  /** A captcha widget/iframe is VISIBLY presented to the user (rendered with a size). */
  hasCaptchaWidget: boolean;
  /** Captcha-related markup exists but is hidden/dormant (common on normal pages). Never a challenge by itself. */
  hasDormantCaptchaMarkup?: boolean;
  /** An input for a one-time / verification code is present. */
  hasVerificationCodeInput: boolean;
  /** Lower-cased text of headings, alerts and error labels. Always scanned. Never logged. */
  alertText: string;
  /** Lower-cased sample of the body text. Only scanned off member pages (feed posts must not trigger false pauses). Never logged. */
  visibleText: string;
  /** Page <title>, lower-cased. */
  title: string;
}

/** Strip query string and fragment; never leak tokens embedded in URLs. */
export function sanitizeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function isLinkedInHost(url: string): boolean {
  const host = hostOf(url);
  return host === 'linkedin.com' || host.endsWith('.linkedin.com');
}

// ---------------------------------------------------------------------------
// URL-based signals
// ---------------------------------------------------------------------------

const LOGIN_PATHS = [/^\/login/, /^\/uas\/login/, /^\/flagship-web\/login/, /^\/checkpoint\/lg\/login/, /^\/checkpoint\/lg\/sign-in/, /^\/authwall/, /^\/signup/, /^\/checkpoint\/rm\/sign-in/];
const CHECKPOINT_PATHS = [/^\/checkpoint\//, /^\/uas\/consumer-email-challenge/, /^\/uas\/request-password-reset/];
const CHALLENGE_PATHS = [/^\/checkpoint\/challenge/, /^\/checkpoint\/challengesv2/];
const AUTHENTICATED_PATHS = [/^\/feed/, /^\/messaging/, /^\/mynetwork/, /^\/notifications/, /^\/jobs/, /^\/in\//, /^\/company\//, /^\/search\//];

export type UrlSignal = 'login' | 'challenge' | 'checkpoint' | 'authenticated-area' | 'other';

/** Classify a LinkedIn URL on its own. Used by the classifier and directly testable. */
export function classifyUrl(url: string): UrlSignal {
  const path = pathOf(url);
  if (LOGIN_PATHS.some((re) => re.test(path))) return 'login';
  if (CHALLENGE_PATHS.some((re) => re.test(path))) return 'challenge';
  if (CHECKPOINT_PATHS.some((re) => re.test(path))) return 'checkpoint';
  if (AUTHENTICATED_PATHS.some((re) => re.test(path))) return 'authenticated-area';
  return 'other';
}

// ---------------------------------------------------------------------------
// Text-based signals
// ---------------------------------------------------------------------------

const RESTRICTION_PATTERNS = [
  /temporarily restricted/,
  /account has been restricted/,
  /we've restricted your account/,
  /we have restricted your account/,
  /we restricted your account/,
  /your restriction will be lifted/,
  /your account is restricted/,
  /access to your account has been temporarily restricted/,
  /you've reached the limit/,
  /you have reached the (?:weekly|daily) limit/
];
const SUSPICIOUS_PATTERNS = [/unusual activity/, /suspicious activity/, /unusual sign-in activity/, /we noticed some unusual/];
const CAPTCHA_PATTERNS = [/quick security check/, /security check/, /captcha/, /verify you're human/, /verify that you're human/, /i'm not a robot/, /solve this puzzle/];
const VERIFICATION_PATTERNS = [
  /verification code/,
  /enter the code/,
  /enter the pin/,
  /two-step verification/,
  /two-factor/,
  /verify your identity/,
  /confirm it's you/,
  /confirm your identity/,
  /we sent a code/,
  /sent a verification/,
  /check your email/,
  /check your phone/,
  /authenticator app/,
  /verify your email/,
  /verify your phone/
];
const CHECKPOINT_PATTERNS = [/let's do a quick/, /security verification/, /help us protect/, /protect your account/, /before you continue/];
const LOGIN_PATTERNS = [/sign in to linkedin/, /linkedin login/, /sign in \| linkedin/, /welcome back/, /join linkedin/, /sign in with/, /forgot password/];

function matches(text: string, patterns: RegExp[]): RegExp | null {
  for (const re of patterns) if (re.test(text)) return re;
  return null;
}

// ---------------------------------------------------------------------------
// Classifier
// ---------------------------------------------------------------------------

export function classifyAccountState(signals: PageSignals, now: Date = new Date()): LinkedInAccountStateResult {
  const urlSignal = classifyUrl(signals.url);
  // On member pages (feed, messaging, profiles) user-generated content fills the body, so only
  // headings/alerts/title are trusted there. Everywhere else the body sample is included too.
  const onMemberPage = urlSignal === 'authenticated-area';
  const text = `${signals.title} ${signals.alertText} ${onMemberPage ? '' : signals.visibleText}`.toLowerCase();
  const onLinkedIn = isLinkedInHost(signals.url);
  const currentUrl = sanitizeUrl(signals.url);
  const detectedAt = now.toISOString();

  const result = (state: LinkedInAccountState, reason: string): LinkedInAccountStateResult => ({
    state,
    isAuthenticated: state === 'CONNECTED',
    currentUrl,
    reason,
    detectedAt
  });

  if (!onLinkedIn) {
    return result('UNKNOWN', 'Browser is not on a LinkedIn page.');
  }

  // 1. Restrictions and warnings - always stop, regardless of anything else on the page.
  const restriction = matches(text, RESTRICTION_PATTERNS);
  if (restriction) return result('TEMPORARILY_RESTRICTED', `Restriction notice detected (${restriction.source}).`);
  const suspicious = matches(text, SUSPICIOUS_PATTERNS);
  if (suspicious) return result('SUSPICIOUS_ACTIVITY', `Unusual/suspicious activity warning detected (${suspicious.source}).`);

  // 2. Captcha - only a VISIBLE widget counts. Hidden/dormant captcha markup on an otherwise normal
  //    page is ignored (LinkedIn ships such markup on ordinary pages); a challenge URL still counts.
  if (signals.hasCaptchaWidget) return result('CAPTCHA', 'A captcha widget is visibly presented on the page.');
  const captchaText = urlSignal === 'challenge' || urlSignal === 'checkpoint' ? matches(text, CAPTCHA_PATTERNS) : null;
  if (captchaText) return result('CAPTCHA', `Captcha prompt detected (${captchaText.source}).`);

  // 3. Identity / 2FA verification.
  if (signals.hasVerificationCodeInput) return result('VERIFICATION_REQUIRED', 'Verification code input detected.');
  const verification = matches(text, VERIFICATION_PATTERNS);
  if (verification && (urlSignal === 'challenge' || urlSignal === 'checkpoint' || urlSignal === 'login')) {
    return result('VERIFICATION_REQUIRED', `Verification prompt detected (${verification.source}).`);
  }
  // Only the code input (not text) counts elsewhere; verification prompts on non-checkpoint URLs are handled below.

  // 4. Generic checkpoint pages.
  if (urlSignal === 'challenge') return result('CHECKPOINT', 'LinkedIn challenge URL detected.');
  if (urlSignal === 'checkpoint') {
    const cp = matches(text, CHECKPOINT_PATTERNS);
    return result('CHECKPOINT', cp ? `Checkpoint page detected (${cp.source}).` : 'LinkedIn checkpoint URL detected.');
  }
  if (verification && !signals.hasAuthenticatedNav) {
    return result('VERIFICATION_REQUIRED', `Verification prompt detected (${verification.source}).`);
  }

  // 5. Login required: form present, or a login URL without the authenticated shell.
  if (signals.hasLoginForm) return result('LOGIN_REQUIRED', 'Sign-in form is present.');
  if (urlSignal === 'login') return result('LOGIN_REQUIRED', 'Sign-in URL without authenticated navigation.');
  if (!signals.hasAuthenticatedNav && matches(text, LOGIN_PATTERNS)) {
    return result('LOGIN_REQUIRED', 'Sign-in prompt text without authenticated navigation.');
  }

  // 6. Connected: credible authenticated shell (multiple visible member controls) - never the URL alone.
  const seen = signals.authenticatedSignals && signals.authenticatedSignals.length > 0 ? ` (${signals.authenticatedSignals.join(', ')})` : '';
  if (signals.hasAuthenticatedNav) {
    return result('CONNECTED', urlSignal === 'authenticated-area' ? `Authenticated navigation on a member page${seen}.` : `Authenticated navigation present${seen}.`);
  }
  if (urlSignal === 'authenticated-area') {
    return result('UNKNOWN', `Member URL but no credible authenticated navigation was found${seen ? ` - only${seen}` : ''} (page may still be loading).`);
  }

  return result('UNKNOWN', 'No recognisable LinkedIn signals on this page.');
}

export function disconnectedState(reason = 'LinkedIn browser is not open.', now: Date = new Date()): LinkedInAccountStateResult {
  return { state: 'DISCONNECTED', isAuthenticated: false, currentUrl: null, reason, detectedAt: now.toISOString() };
}

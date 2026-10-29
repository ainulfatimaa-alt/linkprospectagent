/**
 * LinkedIn account/session state model shared by main and renderer.
 * The renderer only ever displays these values.
 */
export const LINKEDIN_ACCOUNT_STATES = [
  'DISCONNECTED',
  'LOGIN_REQUIRED',
  'CONNECTED',
  'CHECKPOINT',
  'CAPTCHA',
  'VERIFICATION_REQUIRED',
  'TEMPORARILY_RESTRICTED',
  'SUSPICIOUS_ACTIVITY',
  'UNKNOWN'
] as const;

export type LinkedInAccountState = (typeof LINKEDIN_ACCOUNT_STATES)[number];

/** States in which the user must resolve something in the browser and automation must not run. */
export const LINKEDIN_CHALLENGE_STATES: readonly LinkedInAccountState[] = [
  'CHECKPOINT',
  'CAPTCHA',
  'VERIFICATION_REQUIRED',
  'TEMPORARILY_RESTRICTED',
  'SUSPICIOUS_ACTIVITY'
];

/** Subset of challenge states that indicate LinkedIn has limited the account itself. */
export const LINKEDIN_RESTRICTION_STATES: readonly LinkedInAccountState[] = ['TEMPORARILY_RESTRICTED', 'SUSPICIOUS_ACTIVITY'];

export interface LinkedInAccountStateResult {
  state: LinkedInAccountState;
  isAuthenticated: boolean;
  /** Sanitised URL (origin + path only; query strings and fragments removed). */
  currentUrl: string | null;
  /** Short human-readable explanation of which signals produced the state. */
  reason: string;
  detectedAt: string;
}

export type LinkedInBrowserChannel = 'auto' | 'chrome' | 'msedge';

/** Full runtime status shown in Settings and on the Dashboard. */
export interface LinkedInSessionStatus {
  state: LinkedInAccountState;
  isAuthenticated: boolean;
  currentUrl: string | null;
  reason: string;
  detectedAt: string | null;
  lastCheckedAt: string | null;
  browserOpen: boolean;
  /** True while the app is watching the visible browser for the user to finish logging in. */
  loginInProgress: boolean;
  profilePath: string;
  browserChannel: LinkedInBrowserChannel;
  /** Runtime safety pause set by challenge detection; cleared only by a user-initiated successful check. */
  sessionPaused: boolean;
  sessionPausedReason: string | null;
  /** Mirrors the persisted `pauseAutomation` setting. */
  automationPausedSetting: boolean;
  /** Last user-facing error from a browser operation, if any. */
  lastError: string | null;
  /** Set when a browser operation timed out (the page did not respond); cleared by the next successful check. */
  unresponsiveSince?: string | null;
  /** A browser operation (check / pre-send verify / login) is running right now. */
  operationInProgress?: boolean;
}

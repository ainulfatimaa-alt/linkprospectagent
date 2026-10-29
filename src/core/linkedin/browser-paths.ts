import { existsSync, mkdirSync, accessSync, constants } from 'node:fs';
import { resolve } from 'node:path';

export const LINKEDIN_PROFILE_DIR_NAME = 'linkedin-profile';

export interface BrowserProfilePathOptions {
  /** Explicit override (LINKPROSPECT_BROWSER_PROFILE_DIR). */
  override?: string | null;
  /** Electron `app.getPath('userData')` when running inside Electron. */
  userDataDir?: string | null;
  /** Packaged builds must never write inside the install directory. */
  isPackaged: boolean;
  /** Project root used for the development location `data/browser/linkedin-profile`. */
  projectRoot: string;
}

/**
 * Resolve the DEDICATED LinkedIn browser profile directory. This is always a
 * LinkProspect-owned folder - never the user's everyday Chrome/Edge profile.
 *
 * - Override wins (tests, custom installs).
 * - Packaged: <userData>/browser/linkedin-profile
 * - Development: <project>/data/browser/linkedin-profile (git-ignored)
 */
export function resolveLinkedInProfileDir(options: BrowserProfilePathOptions): string {
  return resolveDedicatedProfileDir(LINKEDIN_PROFILE_DIR_NAME, options);
}

export const FACEBOOK_PROFILE_DIR_NAME = 'facebook-profile';

/** Dedicated Facebook research profile: <userData>/browser/facebook-profile (override: LINKPROSPECT_FACEBOOK_PROFILE_DIR). */
export function resolveFacebookProfileDir(options: BrowserProfilePathOptions): string {
  return resolveDedicatedProfileDir(FACEBOOK_PROFILE_DIR_NAME, options);
}

export const INSTAGRAM_PROFILE_DIR_NAME = 'instagram-profile';
export const REDDIT_PROFILE_DIR_NAME = 'reddit-profile';

/** Dedicated Instagram research profile: <userData>/browser/instagram-profile (override: LINKPROSPECT_INSTAGRAM_PROFILE_DIR). */
export function resolveInstagramProfileDir(options: BrowserProfilePathOptions): string {
  return resolveDedicatedProfileDir(INSTAGRAM_PROFILE_DIR_NAME, options);
}

/** Dedicated Reddit research profile: <userData>/browser/reddit-profile (override: LINKPROSPECT_REDDIT_PROFILE_DIR). */
export function resolveRedditProfileDir(options: BrowserProfilePathOptions): string {
  return resolveDedicatedProfileDir(REDDIT_PROFILE_DIR_NAME, options);
}

function resolveDedicatedProfileDir(name: string, options: BrowserProfilePathOptions): string {
  if (options.override && options.override.trim().length > 0) {
    return resolve(options.override);
  }
  if (options.isPackaged) {
    if (!options.userDataDir) {
      throw new Error('Packaged app requires a userData directory for the browser profile.');
    }
    return resolve(options.userDataDir, 'browser', name);
  }
  return resolve(options.projectRoot, 'data', 'browser', name);
}

/**
 * Guard against ever pointing the automation at a real user profile.
 * Chrome/Edge keep their profiles under `.../User Data`; we refuse those.
 */
export function looksLikeEverydayBrowserProfile(dir: string): boolean {
  const normalised = dir.replace(/\\/g, '/').toLowerCase();
  return (
    /\/google\/chrome\/user data(\/|$)/.test(normalised) ||
    /\/microsoft\/edge\/user data(\/|$)/.test(normalised) ||
    /\/chromium\/user data(\/|$)/.test(normalised) ||
    /\/brave-browser\/user data(\/|$)/.test(normalised)
  );
}

/** Create the directory (recursively) and verify it is writable. */
export function ensureWritableDirectory(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  accessSync(dir, constants.W_OK);
}

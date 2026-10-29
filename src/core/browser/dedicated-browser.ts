import { chromium, type BrowserContext } from 'playwright-core';
import { BrowserError, describeError } from '../errors';
import { ensureWritableDirectory, looksLikeEverydayBrowserProfile } from '../linkedin/browser-paths';

export type BrowserChannelSetting = 'auto' | 'chrome' | 'msedge';

export interface DedicatedBrowserLaunch {
  /** LinkProspect-owned persistent profile folder (never an everyday Chrome/Edge profile). */
  profileDir: string;
  /** Platform name used in operator-facing errors, e.g. "LinkedIn" or "Facebook". */
  label: string;
  channel: BrowserChannelSetting;
  navigationTimeoutMs: number;
}

/**
 * Launch the system Chrome/Edge on a dedicated persistent profile. Shared by
 * every browser-based provider so they all behave the same way:
 *  - headed only (the operator sees everything and signs in by hand),
 *  - persistent profile, so a sign-in survives restarts (the browser stores
 *    its cookies encrypted with the Windows user's DPAPI key),
 *  - the browser sandbox stays on, no automation-hiding flags, no
 *    fingerprint changes.
 */
export async function launchDedicatedBrowser(opts: DedicatedBrowserLaunch): Promise<{ context: BrowserContext; channel: 'chrome' | 'msedge' }> {
  if (looksLikeEverydayBrowserProfile(opts.profileDir)) {
    throw new BrowserError(`Refusing to use an everyday Chrome/Edge profile. LinkProspect requires its own dedicated ${opts.label} profile directory.`);
  }
  try {
    ensureWritableDirectory(opts.profileDir);
  } catch (err) {
    throw new BrowserError(`Cannot create or write the ${opts.label} browser profile folder: ${opts.profileDir}`, err);
  }

  const channels: ('chrome' | 'msedge')[] = opts.channel === 'auto' ? ['chrome', 'msedge'] : [opts.channel];
  let lastError: unknown = null;
  for (const channel of channels) {
    try {
      const context = await chromium.launchPersistentContext(opts.profileDir, {
        channel,
        headless: false,
        viewport: null,
        timeout: 45_000,
        // Playwright passes --no-sandbox unless told otherwise. This is a normal Windows desktop
        // with a system Chrome/Edge: keep the sandbox on (no "unsupported command-line flag" bar).
        chromiumSandbox: true,
        args: ['--no-first-run', '--no-default-browser-check', '--window-size=1200,900']
      });
      context.setDefaultNavigationTimeout(opts.navigationTimeoutMs);
      context.setDefaultTimeout(opts.navigationTimeoutMs);
      return { context, channel };
    } catch (err) {
      lastError = err;
    }
  }
  const detail = describeError(lastError);
  if (/executable doesn't exist|Failed to launch|chrome-win|not found/i.test(detail)) {
    throw new BrowserError('No supported browser was found. Install Google Chrome or Microsoft Edge, or choose a different channel in Settings.', lastError);
  }
  if (/already running|profile.*in use|SingletonLock|ProcessSingleton/i.test(detail)) {
    throw new BrowserError(`The ${opts.label} browser profile is already in use by another window. Close it and try again.`, lastError);
  }
  throw new BrowserError(`The ${opts.label} browser could not be started.`, lastError);
}

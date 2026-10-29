import type { SocialSessionProvider } from '../providers';
import type { ActivityService } from '../activity/activity.service';
import { SOCIAL_PLATFORM_LABEL, isSocialChallenge, type SocialPlatform, type SocialSessionStatus, type SocialStateResult } from '../../shared/types/social';
import { AppError, BrowserError, describeError } from '../errors';
import { OperationTimeoutError, withTimeout } from '../../shared/utils/with-timeout';

/** A repeated challenge state is logged again at most this often (the login watcher polls every few seconds). */
const REPEAT_LOG_MS = 10 * 60_000;
/** Upper bound for one browser operation (open / check / verify / close). */
const OPERATION_TIMEOUT_MS = 90_000;

export interface SocialSessionServiceOptions {
  profilePath: string;
  loginPollMs: number;
  /** How long the login watcher waits for the operator to finish signing in. */
  loginWatchMinutes: number;
  /**
   * Disconnect: delete the dedicated profile folder (and with it the saved
   * sign-in). Runs only after the window is closed. Never touches any other
   * platform's profile or the operator's everyday browser.
   */
  clearProfile?: () => Promise<void>;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  now?: () => Date;
}

/**
 * One platform's research session from the app's point of view: open the
 * dedicated window for a manual sign-in, watch until signed in, check, close,
 * disconnect. The sign-in itself lives in the dedicated browser profile on
 * disk (the browser encrypts its cookies with the Windows user's key); this
 * service never reads, copies or exports credentials or cookies, and never
 * reports CONNECTED without the window showing a signed-in page.
 */
export class SocialSessionService {
  private last: SocialStateResult | null = null;
  private lastCheckedAt: string | null = null;
  private lastConnectedAt: string | null = null;
  private lastError: string | null = null;
  private loginInProgress = false;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private watchDeadline = 0;
  private busy: Promise<unknown> | null = null;
  private lastLogged: { state: string; at: number } | null = null;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly now: () => Date;
  private readonly label: string;
  private readonly action: string;

  constructor(
    readonly platform: SocialPlatform,
    private readonly provider: SocialSessionProvider,
    private readonly activity: ActivityService,
    private readonly options: SocialSessionServiceOptions
  ) {
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
    this.now = options.now ?? (() => new Date());
    this.label = SOCIAL_PLATFORM_LABEL[platform];
    this.action = platform.toUpperCase();
  }

  getStatus(): SocialSessionStatus {
    const browserOpen = this.provider.isBrowserOpen();
    const last = browserOpen ? this.last : null;
    return {
      platform: this.platform,
      state: last?.state ?? 'DISCONNECTED',
      isAuthenticated: last?.isAuthenticated ?? false,
      reason: last?.reason ?? (browserOpen ? 'Not checked yet.' : `The ${this.label} window is not open. Use "Connect ${this.label}" (a saved sign-in is reused).`),
      browserOpen,
      loginInProgress: this.loginInProgress,
      lastCheckedAt: this.lastCheckedAt,
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
      profilePath: this.options.profilePath
    };
  }

  /** Open the dedicated window on the platform's normal sign-in page and wait for the operator to sign in. */
  async openLogin(): Promise<SocialSessionStatus> {
    return this.exclusive(async () => {
      this.stopWatching();
      this.lastError = null;
      const wasOpen = this.provider.isBrowserOpen();
      try {
        const result = await this.provider.openLogin();
        if (!wasOpen) this.activity.info('intelligence', `${this.action}_BROWSER_OPENED`, `Dedicated ${this.label} browser opened for manual sign-in.`, { metadata: { profilePath: this.options.profilePath } });
        this.apply(result);
        // Keep watching through sign-in forms and challenges: the operator completes them by hand.
        if (result.state !== 'CONNECTED') this.startWatching();
      } catch (err) {
        this.recordError(err, `Could not open the ${this.label} browser.`);
        throw err;
      }
      return this.getStatus();
    });
  }

  /** Re-check the signed-in state (navigates the dedicated window to the platform's home page). */
  async checkConnection(): Promise<SocialSessionStatus> {
    return this.exclusive(async () => {
      this.lastError = null;
      try {
        const result = this.provider.isBrowserOpen() ? await this.provider.getAccountState({ navigate: true }) : await this.provider.openLogin();
        this.apply(result);
        if (result.state === 'CONNECTED') this.stopWatching();
      } catch (err) {
        this.recordError(err, `${this.label} connection check failed.`);
        throw err;
      }
      return this.getStatus();
    });
  }

  /** Live state for the research runner; never opens a closed browser. */
  async verifyForResearch(): Promise<SocialStateResult | null> {
    return this.exclusive(async () => {
      if (!this.provider.isBrowserOpen()) {
        this.last = null;
        return null;
      }
      const result = await this.provider.getAccountState({ navigate: true });
      this.apply(result);
      return result;
    });
  }

  /** A state the runner observed while reading a source. */
  recordObservedState(result: SocialStateResult): void {
    if (this.provider.isBrowserOpen()) this.apply(result);
  }

  /** Close the window; the sign-in stays in the dedicated profile for next time. */
  async closeBrowser(): Promise<SocialSessionStatus> {
    return this.exclusive(async () => {
      this.stopWatching();
      const wasOpen = this.provider.isBrowserOpen();
      await this.provider.close();
      this.last = null;
      if (wasOpen) this.activity.info('intelligence', `${this.action}_BROWSER_CLOSED`, `${this.label} browser closed. The sign-in stays in the dedicated profile.`);
      return this.getStatus();
    });
  }

  /**
   * Disconnect: close the window and delete LinkProspect's dedicated profile
   * for this platform, so the saved sign-in is gone. The account itself is
   * not changed (nothing is done on the platform).
   */
  async disconnect(): Promise<SocialSessionStatus> {
    return this.exclusive(async () => {
      this.stopWatching();
      await this.provider.close();
      this.last = null;
      this.lastConnectedAt = null;
      if (!this.options.clearProfile) throw new AppError('INTERNAL', `Disconnect is not available for ${this.label}.`);
      try {
        await this.options.clearProfile();
      } catch (err) {
        this.recordError(err, `Could not remove the ${this.label} profile folder; close any ${this.label} window and try again.`);
        throw err;
      }
      this.lastError = null;
      this.activity.info('intelligence', `${this.action}_DISCONNECTED`, `Disconnected ${this.label}: the dedicated profile (and its saved sign-in) was removed from this computer. Your ${this.label} account itself was not changed.`, {
        metadata: { profilePath: this.options.profilePath }
      });
      return this.getStatus();
    });
  }

  handleBrowserClosedExternally(reason: string): void {
    this.stopWatching();
    this.last = null;
    this.activity.warning('intelligence', `${this.action}_BROWSER_CLOSED`, reason);
  }

  async shutdown(): Promise<void> {
    this.stopWatching();
    await this.provider.close().catch(() => undefined);
  }

  /** One login-watcher iteration (exposed for tests). Never navigates: the operator may be mid-way through a form. */
  async tick(): Promise<void> {
    if (!this.loginInProgress) return;
    if (this.busy) {
      this.scheduleTick();
      return;
    }
    if (!this.provider.isBrowserOpen()) {
      this.stopWatching();
      return;
    }
    if (this.now().getTime() > this.watchDeadline) {
      this.stopWatching();
      this.activity.warning('intelligence', `${this.action}_LOGIN_TIMEOUT`, `Stopped waiting for the ${this.label} sign-in. Use "Check connection" once you have signed in.`);
      return;
    }
    try {
      const result = await this.provider.getAccountState({ navigate: false });
      this.apply(result);
      if (result.state === 'CONNECTED') {
        this.stopWatching();
        return;
      }
    } catch (err) {
      this.recordError(err, `Lost contact with the ${this.label} browser while waiting for sign-in.`);
      this.stopWatching();
      return;
    }
    this.scheduleTick();
  }

  // ---------------------------------------------------------------------------

  private apply(result: SocialStateResult): void {
    const previous = this.last?.state ?? 'DISCONNECTED';
    this.last = result;
    this.lastCheckedAt = this.now().toISOString();
    if (result.state === 'CONNECTED') this.lastConnectedAt = this.lastCheckedAt;
    const nowMs = this.now().getTime();
    const repeatDue = isSocialChallenge(result.state) && (!this.lastLogged || this.lastLogged.state !== result.state || nowMs - this.lastLogged.at >= REPEAT_LOG_MS);
    if (previous !== result.state || repeatDue) {
      this.lastLogged = { state: result.state, at: nowMs };
      const severity = isSocialChallenge(result.state) || result.state === 'UNKNOWN' ? 'warning' : 'info';
      this.activity.log({ category: 'intelligence', action: `${this.action}_${result.state}`, severity, summary: `${this.label} state: ${result.state}. ${result.reason}`, metadata: { previous, state: result.state, url: result.currentUrl } });
    }
  }

  private startWatching(): void {
    this.loginInProgress = true;
    this.watchDeadline = this.now().getTime() + this.options.loginWatchMinutes * 60_000;
    this.scheduleTick();
  }

  private stopWatching(): void {
    if (this.watchTimer) {
      this.clearTimeoutFn(this.watchTimer);
      this.watchTimer = null;
    }
    this.loginInProgress = false;
  }

  private scheduleTick(): void {
    this.watchTimer = this.setTimeoutFn(() => {
      this.watchTimer = null;
      void this.tick();
    }, this.options.loginPollMs);
  }

  private recordError(err: unknown, summary: string): void {
    const message = err instanceof AppError ? err.userMessage : summary;
    this.lastError = message;
    this.activity.error('intelligence', `${this.action}_BROWSER_ERROR`, `${summary} ${message}`, { cause: err, metadata: { detail: describeError(err) } });
    if (!this.provider.isBrowserOpen()) {
      this.last = null;
      this.stopWatching();
    }
  }

  /** Serialised and bounded: a frozen page never holds the session forever; the state becomes UNKNOWN and the caller is told. */
  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    while (this.busy) await this.busy.catch(() => undefined);
    const run = withTimeout(fn(), OPERATION_TIMEOUT_MS, `The ${this.label} browser`).catch((err: unknown) => {
      if (!(err instanceof OperationTimeoutError)) throw err;
      const at = this.now().toISOString();
      const reason = `${err.message} The page may be frozen or the computer overloaded; check the ${this.label} window, then use "Check connection".`;
      this.last = { state: 'UNKNOWN', isAuthenticated: false, reason, currentUrl: null, detectedAt: at };
      this.lastCheckedAt = at;
      this.lastError = reason;
      this.activity.warning('intelligence', `${this.action}_OPERATION_TIMEOUT`, reason);
      throw new BrowserError(reason, err);
    });
    this.busy = run;
    try {
      return await run;
    } finally {
      if (this.busy === run) this.busy = null;
    }
  }
}

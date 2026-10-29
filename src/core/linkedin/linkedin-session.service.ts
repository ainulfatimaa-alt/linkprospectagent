import type { LinkedInProvider } from '../providers';
import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { LinkedInAccountState, LinkedInAccountStateResult, LinkedInSessionStatus } from '../../shared/types/linkedin';
import { AppError, BrowserError, describeError } from '../errors';
import { OperationTimeoutError, withTimeout } from '../../shared/utils/with-timeout';
import { decidePause, isChallengeState, type DetectionContext } from './pause-policy';

export interface LinkedInSessionServiceOptions {
  profilePath: string;
  /** Poll interval of the login watcher. */
  loginPollMs: number;
  /** Injectable timers for tests. */
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  now?: () => Date;
  /**
   * Upper bounds for one browser operation. A hung page (renderer frozen,
   * machine out of memory) must never hold the session lock forever: the
   * operation is abandoned, the state becomes UNKNOWN (automation stops) and
   * the caller gets a clear error. Defaults: check 90 s, pre-send verify 60 s.
   */
  operationTimeoutMs?: { check?: number; verify?: number };
}

const DEFAULT_CHECK_TIMEOUT_MS = 90_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;

const ACTIVITY_ACTION: Record<LinkedInAccountState, string> = {
  DISCONNECTED: 'LINKEDIN_BROWSER_CLOSED',
  LOGIN_REQUIRED: 'LINKEDIN_LOGIN_REQUIRED',
  CONNECTED: 'LINKEDIN_CONNECTED',
  CHECKPOINT: 'LINKEDIN_CHECKPOINT_DETECTED',
  CAPTCHA: 'LINKEDIN_CAPTCHA_DETECTED',
  VERIFICATION_REQUIRED: 'LINKEDIN_VERIFICATION_REQUIRED',
  TEMPORARILY_RESTRICTED: 'LINKEDIN_RESTRICTION_DETECTED',
  SUSPICIOUS_ACTIVITY: 'LINKEDIN_RESTRICTION_DETECTED',
  UNKNOWN: 'LINKEDIN_UNKNOWN_STATE'
};

/**
 * Owns the LinkedIn session lifecycle from the application's point of view:
 * user-initiated login, connection checks, closing, the login watcher and
 * the safety pause. It knows nothing about Playwright - that lives entirely
 * in the provider.
 *
 * Nothing in this service sends messages, reads conversations or navigates
 * beyond the feed/login pages. Phase 2 = session infrastructure only.
 */
export class LinkedInSessionService {
  private last: LinkedInAccountStateResult | null = null;
  private lastCheckedAt: string | null = null;
  private lastError: string | null = null;
  private sessionPaused = false;
  private sessionPausedReason: string | null = null;
  private loginInProgress = false;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private watchDeadline = 0;
  private busy: Promise<unknown> | null = null;
  /** Incremented when an operation is abandoned after a timeout, so its late result is ignored. */
  private opToken = 0;
  private unresponsiveSince: string | null = null;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly now: () => Date;

  constructor(
    private readonly provider: LinkedInProvider,
    private readonly settings: SettingsService,
    private readonly activity: ActivityService,
    private readonly options: LinkedInSessionServiceOptions
  ) {
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
    this.now = options.now ?? (() => new Date());
  }

  // ---------------------------------------------------------------------------
  // Status
  // ---------------------------------------------------------------------------

  getStatus(): LinkedInSessionStatus {
    const browserOpen = this.provider.isBrowserOpen();
    const last = browserOpen ? this.last : null;
    return {
      state: last?.state ?? 'DISCONNECTED',
      isAuthenticated: last?.isAuthenticated ?? false,
      currentUrl: last?.currentUrl ?? null,
      reason: last?.reason ?? (browserOpen ? 'Not checked yet.' : 'LinkedIn browser is not open.'),
      detectedAt: last?.detectedAt ?? null,
      lastCheckedAt: this.lastCheckedAt,
      browserOpen,
      loginInProgress: this.loginInProgress,
      profilePath: this.options.profilePath,
      browserChannel: this.settings.get('linkedinBrowserChannel'),
      sessionPaused: this.sessionPaused,
      sessionPausedReason: this.sessionPausedReason,
      automationPausedSetting: this.settings.get('pauseAutomation'),
      lastError: this.lastError,
      unresponsiveSince: this.unresponsiveSince,
      operationInProgress: this.busy !== null
    };
  }

  /** True when future automation may proceed as far as the session is concerned. */
  isAutomationAllowed(): boolean {
    return !this.sessionPaused && !this.settings.get('pauseAutomation') && this.last?.state === 'CONNECTED' && this.provider.isBrowserOpen();
  }

  // ---------------------------------------------------------------------------
  // User-initiated operations
  // ---------------------------------------------------------------------------

  /** Open the dedicated browser on LinkedIn and watch until the user is signed in. */
  async openLogin(): Promise<LinkedInSessionStatus> {
    return this.exclusive('Opening the LinkedIn login browser', this.options.operationTimeoutMs?.check ?? DEFAULT_CHECK_TIMEOUT_MS, async () => {
      this.stopWatching();
      this.lastError = null;
      const wasOpen = this.provider.isBrowserOpen();
      try {
        const result = await this.provider.openLogin();
        if (!wasOpen) {
          this.activity.info('linkedin', 'LINKEDIN_BROWSER_OPENED', 'Dedicated LinkedIn browser opened for manual sign-in.', {
            metadata: { profilePath: this.options.profilePath, channel: this.settings.get('linkedinBrowserChannel') }
          });
        }
        const keepWaiting = this.applyResult(result, 'login-flow');
        if (keepWaiting) {
          this.startWatching();
        }
      } catch (err) {
        this.recordError(err, 'LINKEDIN_BROWSER_ERROR', 'Could not open the LinkedIn login browser.');
        throw err;
      }
      return this.getStatus();
    });
  }

  /** Re-inspect the current page (opening the browser if needed). */
  async checkConnection(): Promise<LinkedInSessionStatus> {
    return this.exclusive('LinkedIn connection check', this.options.operationTimeoutMs?.check ?? DEFAULT_CHECK_TIMEOUT_MS, async (isCurrent) => {
      this.lastError = null;
      const wasOpen = this.provider.isBrowserOpen();
      try {
        if (!wasOpen) {
          await this.provider.initialize();
          if (!isCurrent()) return this.getStatus();
          this.activity.info('linkedin', 'LINKEDIN_BROWSER_OPENED', 'Dedicated LinkedIn browser opened for a connection check.', {
            metadata: { profilePath: this.options.profilePath }
          });
        }
        const result = await this.provider.getAccountState({ navigate: true });
        // Abandoned after a timeout: a late answer must not overwrite what happened since.
        if (!isCurrent()) return this.getStatus();
        this.unresponsiveSince = null;
        const keepWaiting = this.applyResult(result, this.loginInProgress ? 'login-flow' : 'check');
        // A user-initiated check that resolves the state (CONNECTED, or a stop condition) ends the login watcher.
        if (this.loginInProgress && (result.state === 'CONNECTED' || !keepWaiting)) this.stopWatching();
      } catch (err) {
        if (!isCurrent()) return this.getStatus();
        this.recordError(err, 'LINKEDIN_BROWSER_ERROR', 'Connection check failed.');
        throw err;
      }
      return this.getStatus();
    });
  }

  /** Close the browser. The persistent profile stays on disk. */
  async closeBrowser(): Promise<LinkedInSessionStatus> {
    return this.exclusive('Closing the LinkedIn browser', this.options.operationTimeoutMs?.check ?? DEFAULT_CHECK_TIMEOUT_MS, async () => {
      this.stopWatching();
      const wasOpen = this.provider.isBrowserOpen();
      await this.provider.close();
      this.last = null;
      if (wasOpen) {
        this.activity.info('linkedin', 'LINKEDIN_BROWSER_CLOSED', 'LinkedIn browser closed by the user. Profile kept.');
      }
      return this.getStatus();
    });
  }

  /**
   * Live re-inspection used by the guarded send path right before a send.
   * Only navigates (to the feed) when the browser has left linkedin.com and
   * never opens the browser: if it is closed the result is DISCONNECTED.
   * Any challenge state goes through the normal pause policy.
   */
  async verifyForAutomation(): Promise<LinkedInSessionStatus> {
    try {
      return await this.exclusive('Pre-send LinkedIn check', this.options.operationTimeoutMs?.verify ?? DEFAULT_VERIFY_TIMEOUT_MS, async (isCurrent) => {
        if (!this.provider.isBrowserOpen()) {
          this.last = null;
          return this.getStatus();
        }
        try {
          const result = await this.provider.getAccountState({});
          if (!isCurrent()) return this.getStatus();
          this.unresponsiveSince = null;
          this.applyResult(result, 'check');
        } catch (err) {
          if (isCurrent()) this.recordError(err, 'LINKEDIN_BROWSER_ERROR', 'Pre-send connection check failed.');
        }
        return this.getStatus();
      });
    } catch (err) {
      // Timed out (already recorded as UNKNOWN): the caller sees a state that blocks sending.
      if (err instanceof BrowserError) return this.getStatus();
      throw err;
    }
  }

  /** The provider observed a state during a send; feed it through the pause policy. */
  recordObservedState(result: LinkedInAccountStateResult): void {
    if (!this.provider.isBrowserOpen()) return;
    this.applyResult(result, 'check');
  }

  /** Called by the provider when the browser disappears without the app closing it. */
  handleBrowserClosedExternally(reason: string): void {
    this.stopWatching();
    this.last = null;
    this.activity.warning('linkedin', 'LINKEDIN_BROWSER_CLOSED', reason);
  }

  /** Shutdown hook: close the context, keep the profile. */
  async shutdown(): Promise<void> {
    this.stopWatching();
    try {
      await this.provider.close();
    } catch {
      // ignore during shutdown
    }
  }

  // ---------------------------------------------------------------------------
  // Login watcher
  // ---------------------------------------------------------------------------

  private startWatching(): void {
    this.loginInProgress = true;
    this.watchDeadline = this.now().getTime() + this.settings.get('linkedinLoginWatchMinutes') * 60_000;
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

  /** One watcher iteration; exposed for tests. */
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
      this.activity.warning('linkedin', 'LINKEDIN_LOGIN_TIMEOUT', 'Stopped waiting for the LinkedIn sign-in. Use "Check Connection" once you have signed in.');
      return;
    }
    try {
      // Do not navigate: the user may be mid-way through a form or challenge.
      const result = await this.provider.getAccountState({ navigate: false });
      const keepWaiting = this.applyResult(result, 'login-flow');
      if (result.state === 'CONNECTED' || !keepWaiting) {
        this.stopWatching();
        return;
      }
    } catch (err) {
      this.recordError(err, 'LINKEDIN_BROWSER_ERROR', 'Lost contact with the LinkedIn browser while waiting for sign-in.');
      this.stopWatching();
      return;
    }
    this.scheduleTick();
  }

  // ---------------------------------------------------------------------------
  // State transitions
  // ---------------------------------------------------------------------------

  /**
   * Record a detection result, log transitions and apply the pause policy.
   * Returns whether a login watcher should keep waiting for the user.
   */
  private applyResult(result: LinkedInAccountStateResult, context: DetectionContext): boolean {
    const previous = this.last?.state ?? 'DISCONNECTED';
    this.last = result;
    this.lastCheckedAt = this.now().toISOString();

    const decision = decidePause(result.state, context);
    const changed = previous !== result.state;

    if (changed || isChallengeState(result.state)) {
      const severity = isChallengeState(result.state) ? 'warning' : result.state === 'UNKNOWN' ? 'warning' : 'info';
      this.activity.log({
        category: 'linkedin',
        action: ACTIVITY_ACTION[result.state],
        severity,
        summary: `LinkedIn state: ${result.state}. ${result.reason}`,
        metadata: { previous, state: result.state, url: result.currentUrl, context }
      });
    }

    if (decision.pauseSession) {
      if (!this.sessionPaused || this.sessionPausedReason !== decision.reason) {
        this.sessionPaused = true;
        this.sessionPausedReason = decision.reason;
      }
      if (decision.persistPauseSetting && !this.settings.get('pauseAutomation')) {
        this.settings.update({ pauseAutomation: true });
        this.activity.warning('linkedin', 'LINKEDIN_AUTOMATION_PAUSED', 'pauseAutomation was set to true because LinkedIn requires manual attention.', {
          metadata: { state: result.state }
        });
      }
    } else if (result.state === 'CONNECTED' && this.sessionPaused) {
      // Only a user-initiated check that sees CONNECTED lifts the runtime pause. The
      // persisted pauseAutomation setting is never cleared automatically.
      this.sessionPaused = false;
      this.sessionPausedReason = null;
      this.activity.info('linkedin', 'LINKEDIN_SESSION_RESUMED', 'LinkedIn session is connected again; runtime pause lifted. Check the pauseAutomation setting before resuming automation.');
    }

    return decision.keepWaitingForUser || result.state === 'LOGIN_REQUIRED' || result.state === 'UNKNOWN';
  }

  private recordError(err: unknown, action: string, summary: string): void {
    const message = err instanceof AppError ? err.userMessage : summary;
    this.lastError = message;
    this.activity.error('linkedin', action, `${summary} ${message}`, { cause: err, metadata: { detail: describeError(err) } });
    if (!this.provider.isBrowserOpen()) {
      this.last = null;
      this.stopWatching();
    }
  }

  /**
   * Serialise browser operations so two UI clicks cannot race the same
   * context, and bound each one. On timeout the operation is abandoned (its
   * late result is ignored via `isCurrent`), the lock is released, the state
   * becomes UNKNOWN so nothing is sent on a stale CONNECTED, and a
   * BrowserError explains what happened. A timeout is not proof that the page
   * is broken - the next check re-establishes the real state.
   */
  private async exclusive<T>(label: string, timeoutMs: number, fn: (isCurrent: () => boolean) => Promise<T>): Promise<T> {
    while (this.busy) {
      await this.busy.catch(() => undefined);
    }
    const token = this.opToken;
    const isCurrent = (): boolean => this.opToken === token;
    const run = withTimeout(fn(isCurrent), timeoutMs, label).catch((err: unknown) => {
      if (!(err instanceof OperationTimeoutError)) throw err;
      this.opToken++;
      const at = this.now().toISOString();
      this.unresponsiveSince ??= at;
      const reason = `${err.message} The LinkedIn page may be frozen or the computer overloaded; automation is stopped until a connection check succeeds.`;
      this.last = { state: 'UNKNOWN', isAuthenticated: false, currentUrl: this.last?.currentUrl ?? null, reason, detectedAt: at };
      this.lastCheckedAt = at;
      this.lastError = reason;
      this.activity.warning('linkedin', 'LINKEDIN_OPERATION_TIMEOUT', reason, { metadata: { label, timeoutMs } });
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

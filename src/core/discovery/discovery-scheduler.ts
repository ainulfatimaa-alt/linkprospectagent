import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { DiscoveryRepository } from '../database/repositories/discovery.repository';
import type { DiscoveryService } from './discovery.service';
import { toBusinessDate, zonedDateTime } from '../../shared/utils/time';
import { describeError } from '../errors';

/**
 * Once-a-day discovery, completely separate from the LinkedIn outreach
 * scheduler (it never touches LinkedIn, the send lock or the campaign). It
 * runs while the app is open: at the configured business-timezone time, if
 * no scheduled job exists for that business date yet. Restart-safe because
 * "already ran today" is read from the job history, not from memory.
 */
export class DiscoveryScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly deps: {
      discovery: DiscoveryService;
      repo: DiscoveryRepository;
      settings: SettingsService;
      activity: ActivityService;
      /** Queue (never run) the day's supervised research tasks, e.g. Facebook groups. Idempotent per business date. */
      queueSupervised?: (businessDate: string) => void;
      /**
       * Prepare (never run) the day's saved one-prompt research. Called once the daily time has passed, whether or not
       * automatic discovery is enabled: a saved daily research is its own opt-in. Idempotent per business date.
       */
      prepareResearch?: (businessDate: string) => void;
      now?: () => Date;
      setTimeoutFn?: typeof setTimeout;
      clearTimeoutFn?: typeof clearTimeout;
      pollMs?: number;
    }
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(30_000);
  }

  stop(): void {
    this.running = false;
    if (this.timer) (this.deps.clearTimeoutFn ?? clearTimeout)(this.timer);
    this.timer = null;
  }

  /** Next due instant (today's time if not yet run, else tomorrow's), or null when disabled. */
  nextRunAt(): string | null {
    const s = this.deps.settings.getAll();
    if (!s.discoveryEnabled) return null;
    const today = toBusinessDate(this.now(), s.businessTimezone);
    const todayAt = zonedDateTime(today, s.discoveryDailyTime, s.businessTimezone);
    if (!this.deps.repo.hasJobFor(today, 'scheduled')) return (todayAt.getTime() > this.now().getTime() ? todayAt : this.now()).toISOString();
    const [y, m, d] = today.split('-').map(Number);
    const tomorrow = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    return zonedDateTime(tomorrow, s.discoveryDailyTime, s.businessTimezone).toISOString();
  }

  /** One check: run today's job when it is due. Safe to call at any time (no overlap, no double run). */
  async tick(): Promise<'disabled' | 'not_due' | 'already_ran' | 'busy' | 'ran'> {
    const s = this.deps.settings.getAll();
    const now = this.now();
    const today = toBusinessDate(now, s.businessTimezone);
    const due = now.getTime() >= zonedDateTime(today, s.discoveryDailyTime, s.businessTimezone).getTime();
    // Saved daily research has its own preparation time (checked inside), so it is offered on every tick.
    if (this.deps.prepareResearch) {
      try {
        this.deps.prepareResearch(today);
      } catch (err) {
        this.deps.activity.error('intelligence', 'DISCOVERY_SCHEDULE_FAILED', `Could not prepare today's saved research: ${describeError(err)}`);
      }
    }
    if (!s.discoveryEnabled) return 'disabled';
    if (!due) return 'not_due';
    try {
      this.deps.queueSupervised?.(today);
    } catch (err) {
      this.deps.activity.error('intelligence', 'DISCOVERY_SCHEDULE_FAILED', `Could not queue today's supervised research: ${describeError(err)}`);
    }
    if (this.deps.repo.hasJobFor(today, 'scheduled')) return 'already_ran';
    if (this.deps.repo.runningJob() || this.inFlight) return 'busy';
    this.inFlight = this.deps.discovery
      .runJob('scheduled')
      .then(() => undefined)
      .catch((err) => {
        this.deps.activity.error('intelligence', 'DISCOVERY_SCHEDULE_FAILED', `Scheduled discovery could not run: ${describeError(err)}`);
      })
      .finally(() => {
        this.inFlight = null;
      });
    await this.inFlight;
    return 'ran';
  }

  private schedule(delayMs: number): void {
    if (!this.running) return;
    this.timer = (this.deps.setTimeoutFn ?? setTimeout)(() => {
      void this.tick().finally(() => this.schedule(this.deps.pollMs ?? 5 * 60_000));
    }, delayMs);
  }
}

import type { SettingsService } from '../settings/settings.service';
import type { DailyCounterRepository } from '../database/repositories/daily-counter.repository';
import type { DashboardRepository } from '../database/repositories/dashboard.repository';
import type { DailyRampStatus } from '../../shared/types/ramp';
import { daysBetweenDates, minutesOfDay, parseHHMM, toBusinessDate } from '../../shared/utils/time';
import { LINKEDIN_HARD_DAILY_CEILING } from '../../shared/constants/app';
import { computePacing, dailyLimitForRampDay, rampDayFor } from './ramp';

/**
 * Computes the daily LinkedIn ramp/counter view. It NEVER sends anything; it
 * only reads settings + persisted counters and derives today's permitted
 * maximum and pacing. The send service and scheduler consult it before
 * every send; only CONFIRMED sends ever raise `messagesSentToday`.
 */
export class DailyCounterService {
  constructor(
    private readonly settings: SettingsService,
    private readonly counters: DailyCounterRepository,
    private readonly dashboard: DashboardRepository,
    /** Live count of prospects with a sendable draft (Phase 3); optional so Phase 1 callers keep working. */
    private readonly countEligible: () => number = () => 0
  ) {}

  getStatus(now: Date = new Date()): DailyRampStatus {
    const s = this.settings.getAll();
    const tz = s.businessTimezone;
    const businessDate = toBusinessDate(now, tz);

    // Persist the ramp start date on first evaluation so restarts do not reset to Day 1.
    const rampStartDate = s.messageRampEnabled ? this.settings.ensureRampStartDate(businessDate) : s.messageRampStartDate;

    const daysSinceStart = rampStartDate ? Math.max(0, daysBetweenDates(rampStartDate, businessDate)) : 0;
    const currentRampDay = rampDayFor(daysSinceStart);
    const dailyMessageLimit = dailyLimitForRampDay(currentRampDay, {
      enabled: s.messageRampEnabled,
      startLimit: s.messageRampStartLimit,
      dailyIncrement: s.messageRampDailyIncrement,
      maximum: s.messageRampMaximum,
      hardCeiling: Math.min(s.maxFirstMessagesPerDay, LINKEDIN_HARD_DAILY_CEILING)
    });

    const counter = this.counters.ensure(businessDate, currentRampDay, dailyMessageLimit);
    // Confirmed sends are derived from the messages table (source of truth), the counter row caches pacing state.
    // GLOBAL cap: every confirmed outbound message (first messages + follow-ups + future replies) counts.
    const messagesSentToday = Math.max(counter.messages_sent, this.dashboard.outboundSentOn(businessDate));
    const messagesUncertainToday = Math.max(counter.messages_uncertain, this.dashboard.uncertainSendsOn(businessDate));
    const messagesEligibleToday = this.countEligible();
    if (messagesEligibleToday !== counter.messages_eligible) this.counters.setEligible(businessDate, messagesEligibleToday);
    // Pacing spaces from the last ATTEMPT (confirmed or uncertain), never only from confirmed sends.
    const lastAttemptAt = latest(counter.last_message_sent_at, counter.last_send_attempt_at);

    const pacing = computePacing({
      dailyLimit: dailyMessageLimit,
      messagesSentToday,
      nowMinutes: minutesOfDay(now, tz),
      activeStartMinutes: parseHHMM(s.activeHoursStart),
      activeEndMinutes: parseHHMM(s.activeHoursEnd),
      minimumDelaySeconds: s.minimumDelayBetweenMessages,
      paused: s.pauseAutomation,
      lastMessageSentAt: lastAttemptAt,
      now
    });

    return {
      businessDate,
      businessTimezone: tz,
      currentRampDay,
      rampEnabled: s.messageRampEnabled,
      rampStartDate,
      dailyMessageLimit,
      hardDailyCeiling: LINKEDIN_HARD_DAILY_CEILING,
      messagesEligibleToday,
      messagesSentToday,
      firstMessagesSentToday: this.dashboard.firstMessagesSentOn(businessDate),
      followUpsSentToday: this.dashboard.followUpsSentOn(businessDate),
      messagesUncertainToday,
      remainingMessagesToday: pacing.remainingMessages,
      nextEligibleSendAt: pacing.nextEligibleSendAt ? pacing.nextEligibleSendAt.toISOString() : null,
      lastMessageSentAt: counter.last_message_sent_at,
      pacingIntervalSeconds: pacing.pacingIntervalSeconds,
      withinActiveHours: pacing.withinActiveHours,
      automationPaused: s.pauseAutomation
    };
  }
}

function latest(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

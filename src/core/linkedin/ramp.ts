/**
 * Pure functions for the LinkedIn daily message ramp and all-day pacing.
 * No I/O, no side effects — the scheduler in Phase 2 will call these.
 *
 * IMPORTANT: the daily limit is a MAXIMUM, never a target. Pacing only
 * spreads sends across the active window; it never accelerates to "catch up".
 */

export interface RampConfig {
  enabled: boolean;
  startLimit: number;
  dailyIncrement: number;
  maximum: number;
  /** Hard ceiling (maxFirstMessagesPerDay). The computed limit can never exceed this. */
  hardCeiling: number;
}

/**
 * Compute the permitted maximum for a given ramp day (1-based).
 *   day 1 -> startLimit, day 2 -> startLimit + increment, ... capped at maximum.
 * Default config yields 50, 60, 70, 80, 90, 100, 100, ...
 */
export function dailyLimitForRampDay(rampDay: number, config: RampConfig): number {
  const ceiling = Math.max(0, Math.min(config.maximum, config.hardCeiling));
  if (!config.enabled) return ceiling;
  const day = Math.max(1, Math.floor(rampDay));
  const raw = config.startLimit + (day - 1) * config.dailyIncrement;
  return Math.max(0, Math.min(raw, ceiling));
}

/** 1-based ramp day given the persisted start date and today's business date. */
export function rampDayFor(daysSinceStart: number): number {
  return Math.max(1, daysSinceStart + 1);
}

export interface PacingInput {
  dailyLimit: number;
  messagesSentToday: number;
  /** Minutes since midnight (business timezone). */
  nowMinutes: number;
  activeStartMinutes: number;
  activeEndMinutes: number;
  minimumDelaySeconds: number;
  paused: boolean;
  /** ISO timestamp of the last confirmed send, if any. */
  lastMessageSentAt: string | null;
  /** Current instant; injected for testability. */
  now: Date;
}

export interface PacingResult {
  remainingMessages: number;
  withinActiveHours: boolean;
  remainingActiveSeconds: number;
  /** Seconds between sends needed to spread remaining messages over the remaining window (>= minimumDelay). */
  pacingIntervalSeconds: number | null;
  /** Earliest instant a send may be considered, or null if sending is not possible today. */
  nextEligibleSendAt: Date | null;
  /** Human-readable reason when nextEligibleSendAt is null. */
  blockedReason: string | null;
}

/**
 * Compute how the remaining allowance should be spread across the rest of the
 * active window. The interval is never below the minimum delay, and a
 * shortfall at the end of the day is simply left unsent.
 */
export function computePacing(input: PacingInput): PacingResult {
  const remainingMessages = Math.max(0, input.dailyLimit - input.messagesSentToday);
  const withinActiveHours = input.nowMinutes >= input.activeStartMinutes && input.nowMinutes < input.activeEndMinutes;
  const remainingActiveSeconds = withinActiveHours ? (input.activeEndMinutes - input.nowMinutes) * 60 : 0;

  const base: PacingResult = {
    remainingMessages,
    withinActiveHours,
    remainingActiveSeconds,
    pacingIntervalSeconds: null,
    nextEligibleSendAt: null,
    blockedReason: null
  };

  if (input.paused) return { ...base, blockedReason: 'Automation is paused.' };
  if (remainingMessages === 0) return { ...base, blockedReason: 'Daily limit reached.' };
  if (!withinActiveHours) return { ...base, blockedReason: 'Outside active hours.' };

  // Spread remaining messages evenly over the remaining window; never faster than the minimum delay.
  const evenInterval = Math.floor(remainingActiveSeconds / remainingMessages);
  const pacingIntervalSeconds = Math.max(input.minimumDelaySeconds, evenInterval);

  let nextEligible = input.now;
  if (input.lastMessageSentAt) {
    const last = new Date(input.lastMessageSentAt).getTime();
    if (!Number.isNaN(last)) {
      const earliest = last + pacingIntervalSeconds * 1000;
      if (earliest > nextEligible.getTime()) nextEligible = new Date(earliest);
    }
  }

  return { ...base, pacingIntervalSeconds, nextEligibleSendAt: nextEligible };
}

/**
 * Apply natural jitter around a pacing interval (+/- fraction). This only
 * humanises timing around the chosen cadence; it must never be used to
 * shorten the minimum delay.
 */
export function jitterInterval(intervalSeconds: number, minimumDelaySeconds: number, fraction = 0.2, random = Math.random): number {
  const delta = intervalSeconds * fraction * (random() * 2 - 1);
  return Math.max(minimumDelaySeconds, Math.round(intervalSeconds + delta));
}

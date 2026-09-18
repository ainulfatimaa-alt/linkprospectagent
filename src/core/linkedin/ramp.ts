import { isWithinActiveWindow, nextWindowOpening, remainingActiveMinutes } from '../../shared/utils/active-hours';
import { minutesOfDay } from '../../shared/utils/time';

/**
 * Pure functions for the LinkedIn daily message ramp and all-day pacing.
 * No I/O, no side effects.
 *
 * IMPORTANT: the daily limit is a CEILING, never a target. Normal spacing is
 * the configured minimum delay between messages and nothing else - the
 * allowance is never "spread" over the remaining window, because that made a
 * large allowance behave like a slower interval (live 2026-09-18: a 300 s
 * setting produced a 978 s wait because 79 remaining messages were divided
 * over ~21.5 h of remaining window). Pacing never accelerates to catch up
 * either: a shortfall at the end of the day is simply left unsent.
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
  /** Window bounds in minutes; start > end means an overnight window that crosses midnight. */
  activeStartMinutes: number;
  activeEndMinutes: number;
  /** Wall-clock window + timezone, used only to compute the next opening while outside the window. */
  activeWindow?: { start: string; end: string; timeZone: string };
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
  /** Informational only (shown in the ramp view); it no longer influences the interval. */
  remainingActiveSeconds: number;
  /** The authoritative interval between outbound sends: exactly the configured minimum delay. */
  pacingIntervalSeconds: number | null;
  /**
   * Earliest instant a send may be considered. Inside the window: now or the pacing floor after the last
   * attempt. Outside the window (and not paused / capped): the next opening of the window in the business
   * timezone - for an overnight window that is today's start when it is still ahead, otherwise tomorrow's.
   * Null when sending is not possible at all today (paused, daily limit reached).
   */
  nextEligibleSendAt: Date | null;
  /** Human-readable reason when nextEligibleSendAt is null. */
  blockedReason: string | null;
}

/**
 * The one outbound pacing clock, shared by every kind of outbound message
 * (first messages, no-reply follow-ups, automatic inbound replies and any
 * future approved reply): the next send is eligible exactly
 * `minimumDelaySeconds` after the last send attempt that may have reached
 * LinkedIn. Only the daily ceiling, the active window and the operator's
 * brakes can push it further out.
 */
export function computePacing(input: PacingInput): PacingResult {
  const remainingMessages = Math.max(0, input.dailyLimit - input.messagesSentToday);
  // Same-day (start < end) or overnight (start > end, crossing midnight) windows; start == end is never active.
  const withinActiveHours = isWithinActiveWindow(input.nowMinutes, input.activeStartMinutes, input.activeEndMinutes);
  const remainingActiveSeconds = remainingActiveMinutes(input.nowMinutes, input.activeStartMinutes, input.activeEndMinutes) * 60;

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
  if (!withinActiveHours) {
    const opensAt = input.activeWindow ? nextWindowOpening(input.now, input.activeWindow.start, input.activeWindow.end, input.activeWindow.timeZone) : null;
    return { ...base, nextEligibleSendAt: opensAt, blockedReason: 'Outside active hours.' };
  }

  // The configured interval IS the interval. The remaining allowance is a ceiling, not something to spread out.
  const pacingIntervalSeconds = Math.max(0, Math.floor(input.minimumDelaySeconds));

  let nextEligible = input.now;
  if (input.lastMessageSentAt) {
    const last = new Date(input.lastMessageSentAt).getTime();
    if (!Number.isNaN(last)) {
      const earliest = last + pacingIntervalSeconds * 1000;
      if (earliest > nextEligible.getTime()) nextEligible = new Date(earliest);
    }
  }

  // The eligibility point can land past the end of today's window (e.g. a send two minutes before closing with a
  // five-minute interval). Nothing may be sent outside the window, so it rolls forward to the next opening.
  if (input.activeWindow && !isWithinActiveWindow(minutesOfDay(nextEligible, input.activeWindow.timeZone), input.activeStartMinutes, input.activeEndMinutes)) {
    const opensAt = nextWindowOpening(nextEligible, input.activeWindow.start, input.activeWindow.end, input.activeWindow.timeZone);
    if (opensAt) return { ...base, pacingIntervalSeconds, nextEligibleSendAt: opensAt, blockedReason: 'Interval falls outside active hours; rolled to the next opening.' };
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

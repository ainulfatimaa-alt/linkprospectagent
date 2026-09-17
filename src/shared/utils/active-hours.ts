import { minutesOfDay, parseHHMM, toBusinessDate, zonedDateTime } from './time';

const MINUTES_PER_DAY = 24 * 60;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Active-hours windows. A window is two wall-clock times in the campaign's
 * business timezone. `start < end` is a same-day window (09:00-23:00);
 * `start > end` is an OVERNIGHT window that crosses midnight (18:00-01:00 =
 * 18:00 today until 01:00 tomorrow); `start == end` is a zero-length window
 * and is rejected everywhere. Every consumer (validation, pacing, scheduler,
 * replenishment, UI text) goes through these helpers so the rule lives once.
 */
export function isOvernightWindow(activeHoursStart: string, activeHoursEnd: string): boolean {
  return parseHHMM(activeHoursStart) > parseHHMM(activeHoursEnd);
}

/**
 * Same-day window:  active = now >= start && now < end
 * Overnight window: active = now >= start || now < end
 * start == end:     never active (invalid window)
 */
export function isWithinActiveWindow(nowMinutes: number, startMinutes: number, endMinutes: number): boolean {
  if (startMinutes === endMinutes) return false;
  if (startMinutes < endMinutes) return nowMinutes >= startMinutes && nowMinutes < endMinutes;
  return nowMinutes >= startMinutes || nowMinutes < endMinutes;
}

/** Minutes left in the current window (0 when outside). Overnight: from the evening part the remainder runs through midnight into the morning part. */
export function remainingActiveMinutes(nowMinutes: number, startMinutes: number, endMinutes: number): number {
  if (!isWithinActiveWindow(nowMinutes, startMinutes, endMinutes)) return 0;
  if (startMinutes < endMinutes) return endMinutes - nowMinutes;
  return nowMinutes >= startMinutes ? MINUTES_PER_DAY - nowMinutes + endMinutes : endMinutes - nowMinutes;
}

/**
 * The next instant the window opens, in the business timezone, when `now`
 * is OUTSIDE it: today's start if that is still ahead, otherwise tomorrow's.
 * Returns null while inside the window (it is already open).
 */
export function nextWindowOpening(now: Date, activeHoursStart: string, activeHoursEnd: string, timeZone: string): Date | null {
  const start = parseHHMM(activeHoursStart);
  const end = parseHHMM(activeHoursEnd);
  if (isWithinActiveWindow(minutesOfDay(now, timeZone), start, end)) return null;
  const today = zonedDateTime(toBusinessDate(now, timeZone), activeHoursStart, timeZone);
  if (today.getTime() > now.getTime()) return today;
  const tomorrow = new Date(now.getTime() + 24 * 3_600_000);
  return zonedDateTime(toBusinessDate(tomorrow, timeZone), activeHoursStart, timeZone);
}

/** Null when the window is valid, otherwise the problem to show the operator. */
export function validateActiveWindow(activeHoursStart: string, activeHoursEnd: string): string | null {
  if (!HHMM.test(activeHoursStart) || !HHMM.test(activeHoursEnd)) return 'Active hours must be HH:MM times.';
  if (activeHoursStart === activeHoursEnd) return 'Active hours start and end cannot be the same time (that is a zero-length window). For an overnight window, set the end earlier than the start, e.g. 18:00 to 01:00.';
  return null;
}

/** "09:00–23:00 Asia/Dubai" or "18:00–01:00 Asia/Dubai (overnight)". */
export function describeActiveWindow(activeHoursStart: string, activeHoursEnd: string, timeZone?: string): string {
  const tz = timeZone ? ` ${timeZone}` : '';
  return `${activeHoursStart}–${activeHoursEnd}${tz}${isOvernightWindow(activeHoursStart, activeHoursEnd) ? ' (overnight)' : ''}`;
}

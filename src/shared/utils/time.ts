/**
 * Timezone helpers built on Intl so no extra dependency is needed. All
 * "business day" logic in the app must go through these helpers so daily
 * counters reset by the configured business timezone, not the machine clock.
 */

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const partsCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = partsCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
    partsCache.set(timeZone, fmt);
  }
  return fmt;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

export function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = formatterFor(timeZone).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? '0');
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour') % 24,
    minute: pick('minute'),
    second: pick('second')
  };
}

/** YYYY-MM-DD for the given instant in the given timezone. */
export function toBusinessDate(date: Date, timeZone: string): string {
  const { year, month, day } = getZonedParts(date, timeZone);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Minutes since midnight in the given timezone. */
export function minutesOfDay(date: Date, timeZone: string): number {
  const { hour, minute } = getZonedParts(date, timeZone);
  return hour * 60 + minute;
}

export function parseHHMM(value: string): number {
  const [h, m] = value.split(':').map(Number);
  return h * 60 + m;
}

/** Whole calendar days between two YYYY-MM-DD strings (b - a). */
export function daysBetweenDates(a: string, b: string): number {
  const toUtc = (s: string): number => {
    const [y, m, d] = s.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtc(b) - toUtc(a)) / 86_400_000);
}

/** Offset (ms) of the timezone relative to UTC at the given instant. */
function tzOffsetMs(date: Date, timeZone: string): number {
  const p = getZonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * Convert a wall-clock reading (year, 1-based month, day, hour, minute) shown
 * in `timeZone` into the UTC instant it denotes. Two offset passes so a
 * reading near a DST transition resolves with the offset in force at that
 * instant rather than the offset of the naive guess.
 */
export function zonedWallClockToUtc(parts: { year: number; month: number; day: number; hour: number; minute: number }, timeZone: string): Date {
  const guess = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0));
  const first = new Date(guess.getTime() - tzOffsetMs(guess, timeZone));
  return new Date(guess.getTime() - tzOffsetMs(first, timeZone));
}

/** Build a Date for the given business date + HH:MM in the given timezone. */
export function zonedDateTime(businessDate: string, hhmm: string, timeZone: string): Date {
  const [y, mo, d] = businessDate.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return zonedWallClockToUtc({ year: y, month: mo, day: d, hour: h, minute: mi }, timeZone);
}

export function nowIso(): string {
  return new Date().toISOString();
}

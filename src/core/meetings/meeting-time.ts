/**
 * Wall-clock arithmetic in an IANA timezone, without a date library.
 * Instants are always UTC `Date`s / ISO strings; a "local" date or time is
 * only ever produced for one named timezone (Asia/Dubai by default, which has
 * no daylight saving, but nothing here assumes that).
 */

export interface ZonedParts {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
  /** ISO weekday: 1 = Monday ... 7 = Sunday. */
  weekday: number;
  hour: number;
  minute: number;
}

const WEEKDAY_INDEX: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

const partsFormatters = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = partsFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
    partsFormatters.set(timeZone, f);
  }
  return f;
}

export function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const map: Record<string, string> = {};
  for (const p of partsFormatter(timeZone).formatToParts(instant)) map[p.type] = p.value;
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    weekday: WEEKDAY_INDEX[map.weekday] ?? 0,
    hour: Number(map.hour) % 24,
    minute: Number(map.minute)
  };
}

/** Offset (ms) of `timeZone` from UTC at `instant` (positive east of UTC). */
function offsetMs(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(instant.getTime() / 60_000) * 60_000;
}

/** The UTC instant at which the wall clock in `timeZone` reads the given local date and time. */
export function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  // Two passes settle the offset, including around a DST change.
  let t = guess - offsetMs(new Date(guess), timeZone);
  t = guess - offsetMs(new Date(t), timeZone);
  return new Date(t);
}

/** "YYYY-MM-DD" of the instant in `timeZone`. */
export function localDateKey(instant: Date, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Calendar date `days` after the given local date (pure date arithmetic, no timezone involved). */
export function addLocalDays(date: { year: number; month: number; day: number }, days: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** ISO weekday of a local calendar date. */
export function weekdayOf(date: { year: number; month: number; day: number }): number {
  const js = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  return js === 0 ? 7 : js;
}

export function parseHHMM(value: string): { hour: number; minute: number } {
  const [h, m] = value.split(':').map(Number);
  return { hour: h, minute: m };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export function weekdayName(isoWeekday: number): string {
  return WEEKDAYS[isoWeekday - 1] ?? '';
}

export function monthName(month: number): string {
  return MONTHS[month - 1] ?? '';
}

/** "2:00 PM" */
export function clockLabel(hour: number, minute: number): string {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** Friendly name of the meeting timezone used in messages ("UAE time" for Asia/Dubai). */
export function zoneLabel(timeZone: string): string {
  if (timeZone === 'Asia/Dubai') return 'UAE time';
  return `${timeZone.split('/').pop()?.replace(/_/g, ' ') ?? timeZone} time`;
}

/**
 * Unambiguous slot wording used in every LinkedIn message: weekday, full
 * date, time and timezone, e.g. "Tuesday, 25 November 2026 at 2:00 PM UAE time".
 * The year is always included so a message read late can never be misread.
 */
export function slotLabel(startIso: string, timeZone: string, prospectTimeZone?: string | null): string {
  const p = zonedParts(new Date(startIso), timeZone);
  const base = `${weekdayName(p.weekday)}, ${p.day} ${monthName(p.month)} ${p.year} at ${clockLabel(p.hour, p.minute)} ${zoneLabel(timeZone)}`;
  if (!prospectTimeZone || prospectTimeZone === timeZone) return base;
  const q = zonedParts(new Date(startIso), prospectTimeZone);
  const sameDay = q.day === p.day && q.month === p.month;
  return `${base} (${clockLabel(q.hour, q.minute)}${sameDay ? '' : ` on ${weekdayName(q.weekday)}`} your time)`;
}

/** Short operator-facing label ("Tue 25 Nov, 14:00-14:20"). */
export function slotShortLabel(slot: { start: string; end: string }, timeZone: string): string {
  const s = zonedParts(new Date(slot.start), timeZone);
  const e = zonedParts(new Date(slot.end), timeZone);
  const hm = (p: ZonedParts): string => `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  return `${weekdayName(s.weekday).slice(0, 3)} ${s.day} ${monthName(s.month).slice(0, 3)} ${s.year}, ${hm(s)}-${hm(e)}`;
}

export function isValidTimeZoneName(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

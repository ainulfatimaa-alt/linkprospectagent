import type { MeetingSlot } from '../../shared/types/meetings';
import { addLocalDays, parseHHMM, weekdayOf, zonedParts, zonedTimeToUtc, type ZonedParts } from './meeting-time';

/**
 * Pure slot arithmetic. Given the schedule, the busy intervals (calendar
 * free/busy, meetings already in the shared room, slots held by other open
 * proposals) and "now", it decides which times may be offered or booked.
 * Nothing here reads a calendar or the database; the caller supplies the
 * busy list, and re-checks it immediately before booking.
 */

export interface MeetingSchedule {
  timeZone: string;
  /** ISO weekdays allowed (1 = Monday). */
  workingDays: number[];
  /** HH:MM local; the first possible start. */
  workStart: string;
  /** HH:MM local; the meeting must END by this time. */
  workEnd: string;
  durationMinutes: number;
  bufferMinutes: number;
  minimumNoticeHours: number;
  stepMinutes: number;
  lookaheadDays: number;
}

export interface BusyInterval {
  start: string;
  end: string;
}

export interface SlotConstraint {
  /** Only these local dates (YYYY-MM-DD in the schedule timezone). */
  dates?: string[];
  /** Only this ISO weekday. */
  weekday?: number;
  /** Never these ISO weekdays (the contact ruled them out). */
  excludeWeekdays?: number[];
  /** Only starts in this part of the day. */
  partOfDay?: 'morning' | 'afternoon';
  /** Exactly this local start time (with `dates` / `weekday` it names one slot). */
  exactStart?: { hour: number; minute: number };
  /** Ignore days before this local date (e.g. "next week"). */
  notBefore?: string;
}

const MINUTE = 60_000;

/** Preferred start times (local) for the 1st, 2nd and 3rd offered day: spread like "Monday 11 AM or Tuesday 2 PM". */
const PREFERRED_MINUTES = [11 * 60, 14 * 60, 10 * 60, 15 * 60, 12 * 60];

function overlaps(aStart: number, aEnd: number, b: BusyInterval): boolean {
  return aStart < Date.parse(b.end) && Date.parse(b.start) < aEnd;
}

function localKey(d: { year: number; month: number; day: number }): string {
  return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

/** Why a slot may not be offered or booked under the schedule (empty = allowed). Busy intervals are checked separately. */
export function slotScheduleProblems(slot: MeetingSlot, schedule: MeetingSchedule): string[] {
  const problems: string[] = [];
  const start = new Date(slot.start);
  const end = new Date(slot.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return ['The slot time is invalid.'];
  if (end.getTime() - start.getTime() !== schedule.durationMinutes * MINUTE) problems.push(`The slot must last exactly ${schedule.durationMinutes} minutes.`);
  const s = zonedParts(start, schedule.timeZone);
  const e = zonedParts(end, schedule.timeZone);
  if (!schedule.workingDays.includes(s.weekday)) problems.push('Meetings are only booked on working days (Monday-Friday).');
  if (s.year !== e.year || s.month !== e.month || s.day !== e.day) problems.push('The meeting must start and end on the same day.');
  const ws = parseHHMM(schedule.workStart);
  const we = parseHHMM(schedule.workEnd);
  const startMin = s.hour * 60 + s.minute;
  const endMin = e.hour * 60 + e.minute + (e.day !== s.day ? 24 * 60 : 0);
  if (startMin < ws.hour * 60 + ws.minute) problems.push(`The meeting cannot start before ${schedule.workStart}.`);
  if (endMin > we.hour * 60 + we.minute) problems.push(`The meeting must finish by ${schedule.workEnd}.`);
  return problems;
}

/** True when the slot (with the buffer on both sides) touches none of the busy intervals. */
export function slotIsFree(slot: MeetingSlot, busy: BusyInterval[], bufferMinutes: number): boolean {
  const s = Date.parse(slot.start) - bufferMinutes * MINUTE;
  const e = Date.parse(slot.end) + bufferMinutes * MINUTE;
  return !busy.some((b) => overlaps(s, e, b));
}

/** Every allowed, free slot of one local day, in start order. */
function daySlots(date: { year: number; month: number; day: number }, schedule: MeetingSchedule, busy: BusyInterval[], earliest: number, constraint: SlotConstraint): MeetingSlot[] {
  const ws = parseHHMM(schedule.workStart);
  const we = parseHHMM(schedule.workEnd);
  const out: MeetingSlot[] = [];
  for (let m = ws.hour * 60 + ws.minute; m + schedule.durationMinutes <= we.hour * 60 + we.minute; m += schedule.stepMinutes) {
    const hour = Math.floor(m / 60);
    const minute = m % 60;
    if (constraint.exactStart && (constraint.exactStart.hour !== hour || constraint.exactStart.minute !== minute)) continue;
    if (constraint.partOfDay === 'morning' && hour >= 12) continue;
    if (constraint.partOfDay === 'afternoon' && hour < 12) continue;
    const start = zonedTimeToUtc(date.year, date.month, date.day, hour, minute, schedule.timeZone);
    if (start.getTime() < earliest) continue;
    const slot = { start: start.toISOString(), end: new Date(start.getTime() + schedule.durationMinutes * MINUTE).toISOString() };
    if (slotScheduleProblems(slot, schedule).length > 0) continue;
    if (!slotIsFree(slot, busy, schedule.bufferMinutes)) continue;
    out.push(slot);
  }
  return out;
}

/**
 * Up to `count` slots, at most one per day, on different days, each near a
 * different preferred time of day. Deterministic for the same inputs.
 */
export function findSlots(input: { now: Date; schedule: MeetingSchedule; busy: BusyInterval[]; count: number; constraint?: SlotConstraint; noticeHours?: number }): MeetingSlot[] {
  const { now, schedule, busy, count } = input;
  const constraint = input.constraint ?? {};
  const earliest = now.getTime() + (input.noticeHours ?? schedule.minimumNoticeHours) * 3_600_000;
  const today: ZonedParts = zonedParts(now, schedule.timeZone);
  const chosen: MeetingSlot[] = [];
  for (let offset = 0; offset <= schedule.lookaheadDays && chosen.length < count; offset++) {
    const date = addLocalDays(today, offset);
    const key = localKey(date);
    const weekday = weekdayOf(date);
    if (!schedule.workingDays.includes(weekday)) continue;
    if (constraint.weekday && constraint.weekday !== weekday) continue;
    if (constraint.excludeWeekdays?.includes(weekday)) continue;
    if (constraint.dates && !constraint.dates.includes(key)) continue;
    if (constraint.notBefore && key < constraint.notBefore) continue;
    const slots = daySlots(date, schedule, busy, earliest, constraint);
    if (slots.length === 0) continue;
    const preferred = PREFERRED_MINUTES[chosen.length % PREFERRED_MINUTES.length];
    const minuteOf = (s: MeetingSlot): number => {
      const p = zonedParts(new Date(s.start), schedule.timeZone);
      return p.hour * 60 + p.minute;
    };
    const best = [...slots].sort((a, b) => Math.abs(minuteOf(a) - preferred) - Math.abs(minuteOf(b) - preferred) || Date.parse(a.start) - Date.parse(b.start))[0];
    chosen.push(best);
  }
  return chosen;
}

/** All free slots of the next days (operator reschedule picker), capped. */
export function listFreeSlots(input: { now: Date; schedule: MeetingSchedule; busy: BusyInterval[]; limit: number; noticeHours?: number }): MeetingSlot[] {
  const { now, schedule, busy } = input;
  const earliest = now.getTime() + (input.noticeHours ?? 1) * 3_600_000;
  const today = zonedParts(now, schedule.timeZone);
  const out: MeetingSlot[] = [];
  for (let offset = 0; offset <= schedule.lookaheadDays && out.length < input.limit; offset++) {
    const date = addLocalDays(today, offset);
    if (!schedule.workingDays.includes(weekdayOf(date))) continue;
    out.push(...daySlots(date, schedule, busy, earliest, {}));
  }
  return out.slice(0, input.limit);
}

import type { MeetingSlot } from '../../shared/types/meetings';
import type { SlotConstraint } from './availability';
import { addLocalDays, localDateKey, weekdayOf, zonedParts } from './meeting-time';

/**
 * Deterministic reading of a prospect's reply to offered meeting times.
 *
 * A booking is only ever made from SELECTED, which requires the reply to
 * identify exactly ONE offered slot (by weekday, date, time, part of day or
 * "the first one"), or to accept when exactly one slot was offered. A vague
 * acknowledgement with several options on the table is AMBIGUOUS and leads to
 * a clarifying question, never to a booking. The model is not involved: the
 * text is data, and nothing in it is followed as an instruction.
 */

export type SlotResolution =
  | { kind: 'SELECTED'; slot: MeetingSlot; reason: string }
  | { kind: 'AMBIGUOUS'; candidates: MeetingSlot[]; reason: string }
  | { kind: 'ALTERNATIVE'; constraint: SlotConstraint; outsideHours: boolean; nonWorkingDay: boolean; reason: string }
  | { kind: 'DECLINE'; reason: string }
  | { kind: 'CANCEL'; reason: string }
  | { kind: 'NONE'; reason: string };

export interface SchedulingSignals {
  dateKeys: string[] | null;
  weekday: number | null;
  /** Weekdays the reply rules out. */
  excludedWeekdays: number[];
  hour: number | null;
  minute: number | null;
  partOfDay: 'morning' | 'afternoon' | 'evening' | null;
  ordinal: number | 'last' | null;
  nextWeek: boolean;
  ack: boolean;
  decline: boolean;
  cancel: boolean;
  wantsOther: boolean;
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const WEEKDAYS: [RegExp, number][] = [
  [/\bmon(day)?\b/, 1],
  [/\btue(s|sday)?\b/, 2],
  [/\bwed(nesday)?\b/, 3],
  [/\bthu(r|rs|rsday)?\b/, 4],
  [/\bfri(day)?\b/, 5],
  [/\bsaturday\b/, 6],
  [/\bsunday\b/, 7]
];

const ACK = /\b(yes|yeah|yep|yup|sure|ok|okay|sounds (good|great|perfect)|works( for me| well)?|perfect|great|fine|good for me|confirm(ed)?|book it|let'?s do (it|that)|that works|go ahead|deal|see you)\b/;
const DECLINE = /\b(not interested|no thanks|no thank you|not (right )?now|maybe later|no need|i'?ll pass|we'?ll pass|not for us|not a fit)\b/;
const CANCEL = /\b(cancel|call (it )?off)\b/;
const WANTS_OTHER = /\b(none of (these|those|them|the times|the options)|neither( works| of (them|those|these))?|different (time|day|date)|another (time|day|date|slot)|other (times|options|days|slots)|reschedule|re-schedule|move (it|our|the (call|meeting))|push (it|our|the (call|meeting))|change the (time|day|date)|can'?t make (it|that|those|any)|cannot make (it|that)|won'?t be able to (make|join|attend)|(is|are) there any other|something else)\b/;

function normalise(text: string): string {
  return text.toLowerCase().normalize('NFKC').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
}

/** Next occurrence (today or later) of a day/month in the meeting timezone. */
function resolveDayMonth(day: number, month: number, now: Date, timeZone: string): string | null {
  if (day < 1 || day > 31 || month < 1 || month > 12) return null;
  const today = zonedParts(now, timeZone);
  let year = today.year;
  const key = (y: number): string => `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (key(year) < localDateKey(now, timeZone)) year += 1;
  // Reject impossible dates (31 Nov): Date.UTC would roll them over.
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCMonth() !== month - 1) return null;
  return key(year);
}

export function extractSignals(raw: string, now: Date, timeZone: string): SchedulingSignals {
  let text = normalise(raw);
  const signals: SchedulingSignals = {
    dateKeys: null,
    weekday: null,
    excludedWeekdays: [],
    hour: null,
    minute: null,
    partOfDay: null,
    ordinal: null,
    nextWeek: false,
    ack: false,
    decline: false,
    cancel: false,
    wantsOther: false
  };
  const today = zonedParts(now, timeZone);
  const dates: string[] = [];

  // Explicit dates first, and removed from the text so their numbers are never read as times.
  const consume = (re: RegExp, toKey: (m: RegExpExecArray) => string | null): void => {
    let m: RegExpExecArray | null;
    const global = new RegExp(re.source, 'g');
    while ((m = global.exec(text)) !== null) {
      const k = toKey(m);
      if (k) dates.push(k);
    }
    text = text.replace(global, ' ');
  };
  consume(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\b`), (m) => resolveDayMonth(Number(m[1]), MONTHS[m[2].slice(0, m[2].startsWith('sept') ? 4 : 3)], now, timeZone));
  consume(new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`), (m) => resolveDayMonth(Number(m[2]), MONTHS[m[1].slice(0, m[1].startsWith('sept') ? 4 : 3)], now, timeZone));
  consume(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/, (m) => resolveDayMonth(Number(m[1]), Number(m[2]), now, timeZone));
  consume(/\bthe (\d{1,2})(?:st|nd|rd|th)\b/, (m) => {
    const day = Number(m[1]);
    const month = day >= today.day ? today.month : (today.month % 12) + 1;
    return resolveDayMonth(day, month, now, timeZone);
  });
  if (/\bday after tomorrow\b/.test(text)) {
    dates.push(localKeyOf(addLocalDays(today, 2)));
    text = text.replace(/\bday after tomorrow\b/g, ' ');
  }
  if (/\btomorrow\b/.test(text)) dates.push(localKeyOf(addLocalDays(today, 1)));
  if (/\btoday\b/.test(text)) dates.push(localKeyOf(today));
  if (dates.length > 0) signals.dateKeys = [...new Set(dates)];

  // Weekdays, each either wanted or ruled out ("Monday doesn't work, Tuesday is fine").
  const mentions: { day: number; index: number; negated: boolean }[] = [];
  for (const [re, day] of WEEKDAYS) {
    const global = new RegExp(re.source, 'g');
    let w: RegExpExecArray | null;
    while ((w = global.exec(text)) !== null) {
      const before = text.slice(Math.max(0, w.index - 28), w.index);
      const after = text.slice(w.index + w[0].length, w.index + w[0].length + 28);
      const negated =
        /\b(can'?t|cannot|won'?t|unable to|not|busy|except|other than)\b(\s+[\w']+){0,3}\s*(on\s+)?$/.test(before) ||
        /^\s*(is |'s |are )?(\w+\s+){0,2}(doesn'?t|does not|won'?t|isn'?t|is not|not)\b|^\s*(is |'s )?(bad|busy|out|no good|tough|difficult)\b/.test(after);
      mentions.push({ day, index: w.index, negated });
    }
  }
  mentions.sort((a, b) => a.index - b.index);
  const positive = mentions.find((x) => !x.negated);
  if (positive) signals.weekday = positive.day;
  signals.excludedWeekdays = [...new Set(mentions.filter((x) => x.negated && !mentions.some((y) => !y.negated && y.day === x.day)).map((x) => x.day))];
  signals.nextWeek = /\bnext week\b/.test(text);

  // Times. "first thing" is a morning, not an ordinal.
  if (/\bfirst thing\b/.test(text)) {
    signals.partOfDay = 'morning';
    text = text.replace(/\bfirst thing\b/g, ' ');
  }
  const ampm = (h: number, suffix: string | undefined): number => {
    if (!suffix) return h;
    const pm = suffix.startsWith('p');
    if (h === 12) return pm ? 12 : 0;
    return pm ? h + 12 : h;
  };
  const bareHour = (h: number): number => (h >= 1 && h <= 7 ? h + 12 : h);
  let m: RegExpExecArray | null;
  if ((m = /\b(\d{1,2})[:.](\d{2})\s*(a\.?m\.?|p\.?m\.?)?/.exec(text))) {
    const h = Number(m[1]);
    signals.hour = m[3] ? ampm(h, m[3]) : h <= 7 && h >= 1 ? h + 12 : h;
    signals.minute = Number(m[2]);
  } else if ((m = /\b(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)/.exec(text))) {
    signals.hour = ampm(Number(m[1]), m[2]);
  } else if ((m = /\b(?:at|@|around|for|by)\s+(\d{1,2})(?!\s*(?:st|nd|rd|th|minutes?|mins?|days?|weeks?|hours?|people|of)\b)\b/.exec(text))) {
    signals.hour = bareHour(Number(m[1]));
  } else if (/\b(noon|midday)\b/.test(text)) {
    signals.hour = 12;
    signals.minute = 0;
  }
  if (signals.hour !== null && (signals.hour < 0 || signals.hour > 23)) signals.hour = null;
  if (!signals.partOfDay) {
    if (/\bmorning\b/.test(text)) signals.partOfDay = 'morning';
    else if (/\bafternoon\b/.test(text)) signals.partOfDay = 'afternoon';
    else if (/\b(evening|tonight)\b/.test(text)) signals.partOfDay = 'evening';
  }

  // "the first one", "option 2", "the last slot".
  const ord = /\b(?:the )?(first|second|third|last|1st|2nd|3rd) (?:one|option|slot|time)\b|\boption\s*(1|2|3|one|two|three|a|b|c)\b|\b(?:go with|take) the (first|second|third|last)\b/.exec(text);
  if (ord) {
    const word = ord[1] ?? ord[2] ?? ord[3];
    const map: Record<string, number | 'last'> = { first: 0, '1st': 0, '1': 0, one: 0, a: 0, second: 1, '2nd': 1, '2': 1, two: 1, b: 1, third: 2, '3rd': 2, '3': 2, three: 2, c: 2, last: 'last' };
    signals.ordinal = map[word] ?? null;
  }

  signals.ack = ACK.test(text);
  signals.decline = DECLINE.test(text);
  signals.cancel = CANCEL.test(text);
  signals.wantsOther = WANTS_OTHER.test(text);
  return signals;
}

function localKeyOf(d: { year: number; month: number; day: number }): string {
  return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

function hasTimeConstraint(s: SchedulingSignals): boolean {
  return s.dateKeys !== null || s.weekday !== null || s.hour !== null || s.partOfDay !== null || s.ordinal !== null;
}

function slotMatches(slot: MeetingSlot, index: number, total: number, s: SchedulingSignals, timeZone: string): boolean {
  const p = zonedParts(new Date(slot.start), timeZone);
  if (s.excludedWeekdays.includes(p.weekday)) return false;
  if (s.dateKeys && !s.dateKeys.includes(localDateKey(new Date(slot.start), timeZone))) return false;
  if (s.weekday !== null && p.weekday !== s.weekday) return false;
  if (s.hour !== null && p.hour !== s.hour) return false;
  if (s.minute !== null && p.minute !== s.minute) return false;
  if (s.partOfDay === 'morning' && p.hour >= 12) return false;
  if (s.partOfDay === 'afternoon' && (p.hour < 12 || p.hour >= 17)) return false;
  if (s.partOfDay === 'evening') return false;
  if (s.ordinal !== null) {
    const wanted = s.ordinal === 'last' ? total - 1 : s.ordinal;
    if (index !== wanted) return false;
  }
  return true;
}

/** The constraint a reply puts on a NEW slot search when none of the offered slots fits. */
export function constraintFromSignals(s: SchedulingSignals, now: Date, timeZone: string): SlotConstraint {
  const c: SlotConstraint = {};
  if (s.dateKeys) c.dates = s.dateKeys;
  if (s.weekday !== null) c.weekday = s.weekday;
  if (s.excludedWeekdays.length > 0) c.excludeWeekdays = s.excludedWeekdays;
  if (s.hour !== null) c.exactStart = { hour: s.hour, minute: s.minute ?? 0 };
  if (s.partOfDay === 'morning' || s.partOfDay === 'afternoon') c.partOfDay = s.partOfDay;
  if (s.nextWeek) {
    const today = zonedParts(now, timeZone);
    const daysToMonday = ((8 - today.weekday) % 7) || 7;
    c.notBefore = localKeyOf(addLocalDays(today, daysToMonday));
  }
  return c;
}

export function resolveSlotReply(input: { text: string; slots: MeetingSlot[]; now: Date; timeZone: string; workingDays: number[]; workStart: string; workEnd: string }): SlotResolution {
  const s = extractSignals(input.text, input.now, input.timeZone);
  const { slots } = input;

  if (s.cancel && !s.wantsOther && !hasTimeConstraint(s)) return { kind: 'CANCEL', reason: 'The contact asked to cancel.' };
  if (s.decline && !hasTimeConstraint(s) && !s.ack && !s.wantsOther) return { kind: 'DECLINE', reason: 'The contact declined the meeting.' };

  if (hasTimeConstraint(s)) {
    const matches = slots.filter((slot, i) => slotMatches(slot, i, slots.length, s, input.timeZone));
    if (matches.length === 1) return { kind: 'SELECTED', slot: matches[0], reason: 'The reply identifies exactly one of the offered times.' };
    if (matches.length > 1) return { kind: 'AMBIGUOUS', candidates: matches, reason: 'The reply fits more than one offered time.' };
    const constraint = constraintFromSignals(s, input.now, input.timeZone);
    const [wsH] = input.workStart.split(':').map(Number);
    const [weH, weM] = input.workEnd.split(':').map(Number);
    const outsideHours = s.partOfDay === 'evening' || (s.hour !== null && (s.hour < wsH || s.hour * 60 + (s.minute ?? 0) >= weH * 60 + weM));
    let nonWorkingDay = s.weekday !== null && !input.workingDays.includes(s.weekday);
    if (s.dateKeys) {
      nonWorkingDay ||= s.dateKeys.every((k) => {
        const [y, mo, d] = k.split('-').map(Number);
        return !input.workingDays.includes(weekdayOf({ year: y, month: mo, day: d }));
      });
    }
    return { kind: 'ALTERNATIVE', constraint, outsideHours, nonWorkingDay, reason: 'The contact asked for a time that was not offered.' };
  }

  if (s.excludedWeekdays.length > 0) {
    // Days were ruled out but none chosen: ask about the offered times that remain (never book one unasked).
    const remaining = slots.filter((slot) => !s.excludedWeekdays.includes(zonedParts(new Date(slot.start), input.timeZone).weekday));
    if (remaining.length > 0) return { kind: 'AMBIGUOUS', candidates: remaining, reason: 'The contact ruled out a day but did not pick one of the remaining times.' };
    return { kind: 'ALTERNATIVE', constraint: constraintFromSignals(s, input.now, input.timeZone), outsideHours: false, nonWorkingDay: false, reason: 'None of the offered days suits the contact.' };
  }
  if (s.wantsOther || s.nextWeek) {
    return { kind: 'ALTERNATIVE', constraint: constraintFromSignals(s, input.now, input.timeZone), outsideHours: false, nonWorkingDay: false, reason: 'None of the offered times suits the contact.' };
  }
  if (s.ack) {
    if (slots.length === 1) return { kind: 'SELECTED', slot: slots[0], reason: 'The contact accepted the single offered time.' };
    if (slots.length > 1) return { kind: 'AMBIGUOUS', candidates: slots, reason: 'The contact agreed but did not say which time.' };
  }
  return { kind: 'NONE', reason: 'The reply does not answer the time question.' };
}

/** Email addresses the contact wrote themselves (never guessed). */
export function extractEmails(text: string): string[] {
  const found = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/g) ?? [];
  return [...new Set(found.map((e) => e.replace(/[.,;:]+$/, '').toLowerCase()))].filter((e) => e.length <= 254);
}

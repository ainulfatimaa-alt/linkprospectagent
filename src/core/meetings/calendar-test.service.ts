import type { ActivityService } from '../activity/activity.service';
import type { MeetingRepository } from '../database/repositories/meeting.repository';
import { ValidationError } from '../errors';
import { CalendarError, type CalendarEvent, type CalendarProvider, type SendUpdates } from './calendar-provider';
import { slotIsFree, slotScheduleProblems, type BusyInterval, type MeetingSchedule } from './availability';
import { slotLabel } from './meeting-time';
import type { CalendarTestCheck, CalendarTestEvent, MeetingLinkStatus, MeetingSlot } from '../../shared/types/meetings';

/**
 * Supervised Google Calendar acceptance test, run by the operator from
 * Settings > Meeting Automation > Calendar test.
 *
 *  - check(): READ-ONLY. Connection, account, scopes, calendars, and the next
 *    free slots computed from the real free/busy data with the meeting rules
 *    (Mon-Fri, 09:00-17:00 Asia/Dubai, ends by 17:00, 20 minutes, buffer).
 *  - create / reschedule / cancel: each is ONE explicit operator click (the UI
 *    asks for confirmation). Nothing here runs automatically, from the
 *    scheduler, or from a prospect's message.
 *
 * The test event is unmistakable: summary "[LinkProspect TEST] ...", a
 * description saying it can be deleted, private property lpTest=1, and an id
 * in its own namespace (lp<install salt>t...) that can never collide with a
 * real meeting (lp<salt>m...). It is never stored as a meeting, never counted
 * in Meetings, and no LinkedIn message is drafted for it. An invitation is
 * sent only when the operator typed a test attendee address; otherwise
 * Google is told not to email anyone (sendUpdates=none).
 *
 * The same rules as real bookings apply (working days and hours, end by the
 * end of the day, free on the calendar), so the test also proves the rules.
 * State (the current test event) is kept in the activity log, so it survives
 * a restart and the event can always be cleaned up.
 */

export const TEST_EVENT_PREFIX = '[LinkProspect TEST]';
const ENTITY = 'calendar_test';
const ENTITY_ID = 'current';

export interface CalendarTestDeps {
  calendar: CalendarProvider;
  meetingRepo: Pick<MeetingRepository, 'installSalt'>;
  activity: ActivityService;
  schedule: () => MeetingSchedule;
  linkStatus: () => MeetingLinkStatus;
  /** Free slots under the meeting rules (MeetingService.availability). */
  freeSlots: (limit: number) => Promise<MeetingSlot[]>;
  now?: () => Date;
}

const EMAIL = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[A-Za-z]{2,}$/;

export class CalendarTestService {
  private readonly now: () => Date;
  private busy = false;

  constructor(private readonly deps: CalendarTestDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** The test event created by the last test step (null when none or after cancel). */
  current(): CalendarTestEvent | null {
    const last = this.deps.activity.forEntity(ENTITY, ENTITY_ID, 1)[0];
    const m = last?.metadata as Partial<CalendarTestEvent> | null | undefined;
    if (!m || !m.eventId || m.state === 'CANCELLED') return null;
    return { eventId: String(m.eventId), calendarId: String(m.calendarId), start: String(m.start), end: String(m.end), attendee: (m.attendee as string | null) ?? null, invitationSent: Boolean(m.invitationSent), htmlLink: (m.htmlLink as string | null) ?? null, state: m.state as CalendarTestEvent['state'], at: String(m.at) };
  }

  /** READ-ONLY verification of OAuth, permissions, calendars and free/busy. Creates nothing. */
  async check(): Promise<CalendarTestCheck> {
    const st = this.deps.calendar.status();
    const problems: string[] = [];
    if (st.state !== 'CONNECTED') problems.push(`Google Calendar is ${st.state}.`);
    if (st.connectedAccount && !st.accountMatches) problems.push(`Connected account ${st.connectedAccount} is not ${st.expectedAccount}.`);
    if (st.missingScopes.length) problems.push(`Missing permissions: ${st.missingScopes.join(', ')}.`);
    if (!st.calendarId) problems.push('No calendar selected.');
    const link = this.deps.linkStatus();
    if (!link.valid) problems.push(`Meeting link: ${link.problem}`);
    let calendars: CalendarTestCheck['calendars'] = [];
    let slots: MeetingSlot[] = [];
    let busyIntervals: number | null = null;
    if (st.state === 'CONNECTED') {
      try {
        calendars = (await this.deps.calendar.listCalendars()).map((c) => ({ id: c.id, name: c.name, primary: c.primary }));
      } catch (err) {
        problems.push(`Listing calendars failed: ${describe(err)}`);
      }
      if (st.calendarId) {
        try {
          const schedule = this.deps.schedule();
          const from = this.now();
          const to = new Date(from.getTime() + (schedule.lookaheadDays + 1) * 86_400_000);
          busyIntervals = (await this.deps.calendar.freeBusy(st.calendarId, from.toISOString(), to.toISOString())).length;
          if (link.valid) slots = await this.deps.freeSlots(12);
        } catch (err) {
          problems.push(`Free/busy failed: ${describe(err)}`);
        }
      }
    }
    const schedule = this.deps.schedule();
    const result: CalendarTestCheck = {
      ok: problems.length === 0,
      problems,
      state: st.state,
      connectedAccount: st.connectedAccount,
      expectedAccount: st.expectedAccount,
      calendarId: st.calendarId,
      calendarName: st.calendarName,
      calendars,
      busyIntervals,
      freeSlots: slots.map((s) => ({ ...s, label: slotLabel(s.start, schedule.timeZone) })),
      rules: `${schedule.workingDays.length} working days, ${schedule.workStart}-${schedule.workEnd} ${schedule.timeZone}, ${schedule.durationMinutes} min, buffer ${schedule.bufferMinutes} min`,
      current: this.current(),
      checkedAt: this.now().toISOString()
    };
    this.deps.activity.info('meetings', 'CALENDAR_TEST_CHECK', `Calendar test check (read-only): ${result.ok ? 'OK' : problems.join(' ')} ${busyIntervals ?? '-'} busy interval(s), ${slots.length} free slot(s) listed. Nothing was created.`, {
      metadata: { ok: result.ok, state: st.state, busyIntervals, freeSlots: slots.length }
    });
    return result;
  }

  /** Step 1/2: create the clearly-labelled test event (with an invitation only when a test attendee is given). */
  async create(input: { start: string; attendeeEmail: string | null }): Promise<CalendarTestEvent> {
    return this.exclusive(async () => {
      const existing = this.current();
      if (existing) throw new ValidationError('A test event already exists. Cancel it first (step 4) before creating another.');
      const calendarId = this.ready();
      const attendee = this.attendee(input.attendeeEmail);
      const slot = await this.checkSlot(input.start, calendarId, null);
      const link = this.deps.linkStatus();
      const eventId = `lp${this.deps.meetingRepo.installSalt()}t${this.now().getTime().toString(32)}`;
      const sendUpdates: SendUpdates = attendee ? 'all' : 'none';
      let event: CalendarEvent | null;
      try {
        event = await this.deps.calendar.insertEvent(
          calendarId,
          {
            id: eventId,
            summary: `${TEST_EVENT_PREFIX} Calendar check - safe to delete`,
            description: `Supervised LinkProspect Agent calendar test. Not a real meeting; it can be deleted. Meeting link under test: ${link.link ?? '(none)'}`,
            location: link.link ?? '',
            start: slot.start,
            end: slot.end,
            timeZone: this.deps.schedule().timeZone,
            attendees: attendee ? [{ email: attendee }] : [],
            privateProperties: { lpTest: '1' }
          },
          sendUpdates
        );
      } catch (err) {
        if (!(err instanceof CalendarError) || !(err.outcomeUnknown || err.code === 'DUPLICATE')) throw err;
        // The write may have reached Google: read the exact id back before deciding.
        event = await this.deps.calendar.getEvent(calendarId, eventId);
        if (!event) throw err;
      }
      const verified = await this.deps.calendar.getEvent(calendarId, eventId);
      if (!verified || verified.status === 'cancelled') throw new ValidationError('Google did not confirm the test event. Nothing is recorded as created; check the calendar.');
      return this.record('CREATED', { eventId, calendarId, start: slot.start, end: slot.end, attendee, invitationSent: Boolean(attendee), htmlLink: verified.htmlLink ?? event.htmlLink }, `Test event created ${slotLabel(slot.start, this.deps.schedule().timeZone)}${attendee ? `; invitation sent to ${attendee}` : '; no invitation (no attendee)'}.`);
    });
  }

  /** Step 3: move the test event (attendee notified when there is one). */
  async reschedule(start: string): Promise<CalendarTestEvent> {
    return this.exclusive(async () => {
      const cur = this.current();
      if (!cur) throw new ValidationError('No test event to move. Create one first.');
      this.ready();
      const slot = await this.checkSlot(start, cur.calendarId, cur);
      await this.deps.calendar.patchEvent(cur.calendarId, cur.eventId, { start: slot.start, end: slot.end, timeZone: this.deps.schedule().timeZone }, cur.attendee ? 'all' : 'none');
      const verified = await this.deps.calendar.getEvent(cur.calendarId, cur.eventId);
      if (!verified || !verified.start || Date.parse(verified.start) !== Date.parse(slot.start)) throw new ValidationError('Google did not confirm the new time. Check the calendar.');
      return this.record('RESCHEDULED', { ...cur, start: slot.start, end: slot.end, htmlLink: verified.htmlLink ?? cur.htmlLink }, `Test event moved to ${slotLabel(slot.start, this.deps.schedule().timeZone)}${cur.attendee ? `; ${cur.attendee} notified` : ''}.`);
    });
  }

  /** Step 4: delete the test event (attendee notified when there is one). Also the clean-up after a failed test. */
  async cancel(): Promise<CalendarTestEvent> {
    return this.exclusive(async () => {
      const cur = this.current();
      if (!cur) throw new ValidationError('No test event to cancel.');
      await this.deps.calendar.deleteEvent(cur.calendarId, cur.eventId, cur.attendee ? 'all' : 'none');
      const after = await this.deps.calendar.getEvent(cur.calendarId, cur.eventId);
      if (after && after.status !== 'cancelled') throw new ValidationError('Google still shows the test event. Delete it in Google Calendar by hand.');
      return this.record('CANCELLED', cur, `Test event cancelled${cur.attendee ? `; ${cur.attendee} notified` : ''}.`);
    });
  }

  // ---------------------------------------------------------------------------

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new ValidationError('A calendar test step is already running.');
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  private ready(): string {
    const st = this.deps.calendar.status();
    if (st.state !== 'CONNECTED' || !st.accountMatches) throw new ValidationError(`Google Calendar must be CONNECTED as ${st.expectedAccount} (now ${st.state}).`);
    if (st.missingScopes.length) throw new ValidationError('Google Calendar permissions are incomplete; reconnect.');
    if (!st.calendarId) throw new ValidationError('Choose a calendar first.');
    return st.calendarId;
  }

  private attendee(raw: string | null): string | null {
    const v = raw?.trim() ?? '';
    if (!v) return null;
    if (!EMAIL.test(v)) throw new ValidationError('The test attendee is not a valid email address.');
    return v.toLowerCase();
  }

  private async checkSlot(startIso: string, calendarId: string, own: CalendarTestEvent | null): Promise<MeetingSlot> {
    const schedule = this.deps.schedule();
    const startMs = Date.parse(startIso);
    if (!Number.isFinite(startMs)) throw new ValidationError('Invalid start time.');
    if (startMs < this.now().getTime() + 60 * 60_000) throw new ValidationError('Pick a time at least one hour from now.');
    const slot: MeetingSlot = { start: new Date(startMs).toISOString(), end: new Date(startMs + schedule.durationMinutes * 60_000).toISOString() };
    const problems = slotScheduleProblems(slot, schedule);
    if (problems.length) throw new ValidationError(`That time breaks the meeting rules: ${problems.join(' ')}`);
    const pad = schedule.bufferMinutes * 60_000;
    let busy: BusyInterval[] = await this.deps.calendar.freeBusy(calendarId, new Date(startMs - pad).toISOString(), new Date(Date.parse(slot.end) + pad).toISOString());
    if (own) busy = busy.filter((b) => !(Date.parse(b.start) === Date.parse(own.start) && Date.parse(b.end) === Date.parse(own.end)));
    if (!slotIsFree(slot, busy, schedule.bufferMinutes)) throw new ValidationError('That time is busy on the calendar (including the buffer). Pick a free slot from the check.');
    return slot;
  }

  private record(state: CalendarTestEvent['state'], ev: Omit<CalendarTestEvent, 'state' | 'at'>, summary: string): CalendarTestEvent {
    const out: CalendarTestEvent = { ...ev, state, at: this.now().toISOString() };
    this.deps.activity.info('meetings', `CALENDAR_TEST_${state}`, `${TEST_EVENT_PREFIX} ${summary}`, { entityType: ENTITY, entityId: ENTITY_ID, metadata: { ...out } });
    return out;
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

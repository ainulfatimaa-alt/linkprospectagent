import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, type Harness } from './helpers/outreach-harness';
import { FakeCalendar } from './helpers/fake-calendar';
import { CalendarError, type CalendarEventInput } from '../src/core/meetings/calendar-provider';
import { TEST_EVENT_PREFIX } from '../src/core/meetings/calendar-test.service';
import { zonedParts } from '../src/core/meetings/meeting-time';

/**
 * Supervised Google Calendar acceptance test (Settings > Meeting Automation >
 * Calendar test). The check is read-only; create / move / cancel act only on a
 * clearly-labelled test event, apply the real meeting rules, send an
 * invitation only to an explicit test attendee, and never touch meetings,
 * approvals or LinkedIn.
 */
const LINK = 'https://meet.google.com/abc-defg-hij';
let h: Harness;
let cal: FakeCalendar;

beforeEach(async () => {
  cal = new FakeCalendar();
  // Monday 23 Nov 2026, 12:00 Dubai.
  h = createHarness({ nowIso: '2026-11-23T08:00:00.000Z', extra: { calendarProviderFactory: () => cal } });
  await connect(h);
  h.ctx.settings.update({ meetingLink: LINK });
  h.ctx.meetings.markLinkVerified();
});
afterEach(async () => {
  await h.cleanup();
});

const writes = () => cal.calls.filter((c) => ['insertEvent', 'patchEvent', 'deleteEvent'].includes(c.method));
const noSideEffects = () => {
  expect(h.ctx.db.prepare('SELECT COUNT(*) c FROM meetings').get()).toEqual({ c: 0 });
  expect(h.provider.sendCalls).toHaveLength(0);
  expect(h.ctx.approvals.list({ states: ['PENDING'] }).items).toHaveLength(0);
};
const dubai = (iso: string) => zonedParts(new Date(iso), 'Asia/Dubai');

describe('calendar test: read-only check', () => {
  it('verifies the connection and lists free slots under the meeting rules; it writes nothing', async () => {
    cal.busy = [{ start: '2026-11-24T06:00:00.000Z', end: '2026-11-24T10:00:00.000Z' }]; // Tue 10:00-14:00 Dubai busy
    const r = await h.ctx.calendarTest.check();
    expect(r.ok).toBe(true);
    expect(r.connectedAccount).toBe('linkprospectsuae@gmail.com');
    expect(r.busyIntervals).toBe(1);
    expect(r.freeSlots.length).toBeGreaterThan(0);
    for (const s of r.freeSlots) {
      const p = dubai(s.start);
      const e = dubai(s.end);
      expect(p.weekday).toBeGreaterThanOrEqual(1);
      expect(p.weekday).toBeLessThanOrEqual(5);
      expect(p.hour * 60 + p.minute).toBeGreaterThanOrEqual(9 * 60);
      expect(e.hour * 60 + e.minute).toBeLessThanOrEqual(17 * 60);
      expect(Date.parse(s.end) - Date.parse(s.start)).toBe(20 * 60_000);
      // not inside the busy block (+ 10 min buffer)
      expect(Date.parse(s.end) <= Date.parse('2026-11-24T05:50:00.000Z') || Date.parse(s.start) >= Date.parse('2026-11-24T10:10:00.000Z')).toBe(true);
    }
    expect(r.freeSlots[0].label).toMatch(/UAE time/);
    expect(writes()).toHaveLength(0);
    noSideEffects();
  });

  it('reports problems (not connected / no link) and creation is refused', async () => {
    cal.connected = false;
    const r = await h.ctx.calendarTest.check();
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toMatch(/DISCONNECTED/);
    await expect(h.ctx.calendarTest.create({ start: '2026-11-24T07:00:00.000Z', attendeeEmail: null })).rejects.toThrow(/CONNECTED/);
    expect(writes()).toHaveLength(0);
  });
});

describe('calendar test: create / move / cancel (one operator click each)', () => {
  it('creates a clearly-labelled test event with no invitation when there is no attendee', async () => {
    const ev = await h.ctx.calendarTest.create({ start: '2026-11-24T07:00:00.000Z', attendeeEmail: null }); // Tue 11:00 Dubai
    const [calendarId, input, sendUpdates] = cal.callsTo('insertEvent')[0].args as [string, CalendarEventInput, string];
    expect(calendarId).toBe('primary');
    expect(sendUpdates).toBe('none');
    expect(input.summary.startsWith(TEST_EVENT_PREFIX)).toBe(true);
    expect(input.description).toMatch(/Not a real meeting/);
    expect(input.attendees).toEqual([]);
    expect(input.privateProperties).toEqual({ lpTest: '1' });
    expect(input.id).toMatch(/^lp[0-9a-f]{12}t[0-9a-v]+$/); // its own namespace: never a meeting id (lp<salt>m<id>a<n>)
    expect(input.end).toBe('2026-11-24T07:20:00.000Z');
    expect(ev).toMatchObject({ state: 'CREATED', invitationSent: false, attendee: null });
    expect(h.ctx.calendarTest.current()?.eventId).toBe(input.id);
    noSideEffects();
  });

  it('sends an invitation only to the explicit test attendee; move and cancel notify them; state survives a restart', async () => {
    const ev = await h.ctx.calendarTest.create({ start: '2026-11-24T07:00:00.000Z', attendeeEmail: ' Tester@Example.com ' });
    const [, input, sendUpdates] = cal.callsTo('insertEvent')[0].args as [string, CalendarEventInput, string];
    expect(sendUpdates).toBe('all');
    expect(input.attendees).toEqual([{ email: 'tester@example.com' }]);
    expect(ev.invitationSent).toBe(true);

    const ctx2 = h.restart();
    expect(ctx2.calendarTest.current()?.eventId).toBe(ev.eventId);
    const moved = await ctx2.calendarTest.reschedule('2026-11-25T10:00:00.000Z'); // Wed 14:00 Dubai
    expect(cal.callsTo('patchEvent')[0].args[3]).toBe('all');
    expect(moved).toMatchObject({ state: 'RESCHEDULED', start: '2026-11-25T10:00:00.000Z', end: '2026-11-25T10:20:00.000Z' });

    const cancelled = await ctx2.calendarTest.cancel();
    expect(cal.callsTo('deleteEvent')[0].args).toEqual(['primary', ev.eventId, 'all']);
    expect(cancelled.state).toBe('CANCELLED');
    expect(ctx2.calendarTest.current()).toBeNull();
  });

  it('applies the real rules: no weekend, no end after 17:00, no busy time, at least one hour ahead; nothing is written', async () => {
    cal.busy = [{ start: '2026-11-24T07:00:00.000Z', end: '2026-11-24T08:00:00.000Z' }];
    const bad = [
      ['2026-11-28T07:00:00.000Z', /rules/], // Saturday
      ['2026-11-24T12:50:00.000Z', /rules/], // Tue 16:50 Dubai -> ends 17:10
      ['2026-11-24T04:30:00.000Z', /rules/], // Tue 08:30 Dubai
      ['2026-11-24T07:30:00.000Z', /busy/], // inside the busy hour
      ['2026-11-24T08:05:00.000Z', /busy/], // inside the buffer after it
      ['2026-11-23T08:30:00.000Z', /one hour/] // 30 minutes from now
    ] as const;
    for (const [start, why] of bad) await expect(h.ctx.calendarTest.create({ start, attendeeEmail: null })).rejects.toThrow(why);
    await expect(h.ctx.calendarTest.create({ start: '2026-11-24T10:00:00.000Z', attendeeEmail: 'not-an-email' })).rejects.toThrow(/valid email/);
    expect(writes()).toHaveLength(0);
    // 16:40 Dubai is the last valid start (ends exactly 17:00).
    await expect(h.ctx.calendarTest.create({ start: '2026-11-24T12:40:00.000Z', attendeeEmail: null })).resolves.toMatchObject({ end: '2026-11-24T13:00:00.000Z' });
  });

  it('only one test event at a time; a lost answer from Google is verified by id, never duplicated', async () => {
    cal.failNext.insertEvent = { error: new CalendarError('NETWORK', 'connection reset'), afterWrite: true };
    const ev = await h.ctx.calendarTest.create({ start: '2026-11-24T07:00:00.000Z', attendeeEmail: null });
    expect(ev.state).toBe('CREATED');
    expect(cal.callsTo('insertEvent')).toHaveLength(1);
    await expect(h.ctx.calendarTest.create({ start: '2026-11-25T07:00:00.000Z', attendeeEmail: null })).rejects.toThrow(/already exists/);
    expect(cal.callsTo('insertEvent')).toHaveLength(1);
    // A write Google rejected outright is reported, nothing is recorded.
    await h.ctx.calendarTest.cancel();
    cal.failNext.insertEvent = { error: new CalendarError('AUTH_EXPIRED', 'Reconnect', 401) };
    await expect(h.ctx.calendarTest.create({ start: '2026-11-25T07:00:00.000Z', attendeeEmail: null })).rejects.toThrow(/Reconnect/);
    expect(h.ctx.calendarTest.current()).toBeNull();
  });

  it('moving onto a busy time is refused and the event keeps its time', async () => {
    await h.ctx.calendarTest.create({ start: '2026-11-24T07:00:00.000Z', attendeeEmail: null });
    cal.busy = [{ start: '2026-11-25T06:00:00.000Z', end: '2026-11-25T07:00:00.000Z' }];
    await expect(h.ctx.calendarTest.reschedule('2026-11-25T06:30:00.000Z')).rejects.toThrow(/busy/);
    expect(cal.callsTo('patchEvent')).toHaveLength(0);
    expect(h.ctx.calendarTest.current()?.start).toBe('2026-11-24T07:00:00.000Z');
  });
});

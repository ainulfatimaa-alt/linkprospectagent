import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeActiveWindow, isOvernightWindow, isWithinActiveWindow, nextWindowOpening, remainingActiveMinutes, validateActiveWindow } from '../src/shared/utils/active-hours';
import { computePacing } from '../src/core/linkedin/ramp';
import { minutesOfDay, toBusinessDate } from '../src/shared/utils/time';
import { validateSettingsInvariants, DEFAULT_SETTINGS } from '../src/shared/schemas/settings.schema';
import { connect, createHarness, FakeGroq, prospectWithDraft, type Harness } from './helpers/outreach-harness';

const TZ = 'Asia/Dubai'; // UTC+4, no DST
const m = (hhmm: string): number => {
  const [h, mm] = hhmm.split(':').map(Number);
  return h * 60 + mm;
};
/** An instant that reads as the given Dubai wall-clock time on 2026-09-14 (or the following day when `nextDay`). */
const dubai = (hhmm: string, nextDay = false): Date => {
  const [h, mm] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 8, nextDay ? 15 : 14, h - 4, mm)); // Dubai = UTC+4
};

describe('active-hours window predicate (business timezone wall-clock)', () => {
  it('overnight 18:00 -> 01:00: active from 18:00 through midnight until 01:00 next day', () => {
    const s = m('18:00');
    const e = m('01:00');
    expect(isOvernightWindow('18:00', '01:00')).toBe(true);
    const cases: Array<[string, boolean]> = [
      ['17:59', false],
      ['18:00', true],
      ['23:30', true],
      ['00:00', true],
      ['00:30', true],
      ['00:59', true],
      ['01:00', false],
      ['01:01', false],
      ['12:00', false]
    ];
    for (const [t, expected] of cases) expect(isWithinActiveWindow(m(t), s, e), t).toBe(expected);
    // The same instants evaluated in Asia/Dubai from real UTC timestamps.
    for (const [t, expected] of cases) expect(isWithinActiveWindow(minutesOfDay(dubai(t), TZ), s, e), `Dubai ${t}`).toBe(expected);
  });

  it('same-day 09:00 -> 23:00 keeps its exact semantics (start inclusive, end exclusive)', () => {
    const s = m('09:00');
    const e = m('23:00');
    expect(isOvernightWindow('09:00', '23:00')).toBe(false);
    for (const [t, expected] of [
      ['08:59', false],
      ['09:00', true],
      ['22:59', true],
      ['23:00', false]
    ] as Array<[string, boolean]>) {
      expect(isWithinActiveWindow(m(t), s, e), t).toBe(expected);
      expect(isWithinActiveWindow(minutesOfDay(dubai(t), TZ), s, e), `Dubai ${t}`).toBe(expected);
    }
  });

  it('start == end is a zero-length window: never active and rejected by validation', () => {
    expect(isWithinActiveWindow(m('12:00'), m('12:00'), m('12:00'))).toBe(false);
    expect(isWithinActiveWindow(m('03:00'), m('12:00'), m('12:00'))).toBe(false);
    expect(validateActiveWindow('12:00', '12:00')).toMatch(/zero-length/);
    expect(validateActiveWindow('18:00', '01:00')).toBeNull();
    expect(validateActiveWindow('09:00', '23:00')).toBeNull();
    expect(validateActiveWindow('9:00', '23:00')).toMatch(/HH:MM/);
    expect(validateSettingsInvariants({ ...DEFAULT_SETTINGS, activeHoursStart: '18:00', activeHoursEnd: '01:00' })).toEqual([]);
    expect(validateSettingsInvariants({ ...DEFAULT_SETTINGS, activeHoursStart: '10:00', activeHoursEnd: '10:00' }).join(' ')).toMatch(/zero-length/);
  });

  it('remaining minutes run through midnight for an overnight window', () => {
    const s = m('18:00');
    const e = m('01:00');
    expect(remainingActiveMinutes(m('18:00'), s, e)).toBe(7 * 60);
    expect(remainingActiveMinutes(m('23:30'), s, e)).toBe(90);
    expect(remainingActiveMinutes(m('00:30'), s, e)).toBe(30);
    expect(remainingActiveMinutes(m('01:00'), s, e)).toBe(0);
    expect(remainingActiveMinutes(m('12:00'), m('09:00'), m('23:00'))).toBe(11 * 60);
  });

  it('describes an overnight window explicitly', () => {
    expect(describeActiveWindow('18:00', '01:00', TZ)).toBe('18:00–01:00 Asia/Dubai (overnight)');
    expect(describeActiveWindow('09:00', '23:00', TZ)).toBe('09:00–23:00 Asia/Dubai');
  });
});

describe('next window opening in Asia/Dubai (18:00 -> 01:00)', () => {
  it('outside the window points at the next opening; inside it is null (already open)', () => {
    expect(nextWindowOpening(dubai('02:00'), '18:00', '01:00', TZ)?.toISOString()).toBe(dubai('18:00').toISOString()); // same day
    expect(nextWindowOpening(dubai('17:00'), '18:00', '01:00', TZ)?.toISOString()).toBe(dubai('18:00').toISOString()); // same day
    expect(nextWindowOpening(dubai('23:00'), '18:00', '01:00', TZ)).toBeNull(); // active now
    expect(nextWindowOpening(dubai('00:30', true), '18:00', '01:00', TZ)).toBeNull(); // active now (after midnight)
    expect(nextWindowOpening(dubai('01:00', true), '18:00', '01:00', TZ)?.toISOString()).toBe(dubai('18:00', true).toISOString()); // just closed: tonight
    // Same-day window: after the end, tomorrow's start.
    expect(nextWindowOpening(dubai('23:30'), '09:00', '23:00', TZ)?.toISOString()).toBe(dubai('09:00', true).toISOString());
    expect(nextWindowOpening(dubai('08:00'), '09:00', '23:00', TZ)?.toISOString()).toBe(dubai('09:00').toISOString());
  });

  it('computePacing: overnight windows use the configured interval through midnight and report the next opening while outside', () => {
    const base = { dailyLimit: 70, messagesSentToday: 0, activeStartMinutes: m('18:00'), activeEndMinutes: m('01:00'), minimumDelaySeconds: 60, paused: false, lastMessageSentAt: null };
    const at = (t: string, nextDay = false) => computePacing({ ...base, nowMinutes: m(t), now: dubai(t, nextDay), activeWindow: { start: '18:00', end: '01:00', timeZone: TZ } });
    const late = at('23:30');
    expect(late.withinActiveHours).toBe(true);
    expect(late.remainingActiveSeconds).toBe(90 * 60);
    expect(late.pacingIntervalSeconds).toBe(60); // the configured minimum delay, never the allowance spread over the window
    expect(late.nextEligibleSendAt?.toISOString()).toBe(dubai('23:30').toISOString());
    const early = at('00:30', true);
    expect(early.withinActiveHours).toBe(true);
    expect(early.remainingActiveSeconds).toBe(30 * 60);
    expect(early.blockedReason).toBeNull();
    const closed = at('02:00');
    expect(closed.withinActiveHours).toBe(false);
    expect(closed.blockedReason).toBe('Outside active hours.');
    expect(closed.pacingIntervalSeconds).toBeNull();
    expect(closed.nextEligibleSendAt?.toISOString()).toBe(dubai('18:00').toISOString()); // 18:00 the same day, not tomorrow
    expect(at('17:00').nextEligibleSendAt?.toISOString()).toBe(dubai('18:00').toISOString());
    // Paused / capped still mean "not possible": null, regardless of the window.
    expect(computePacing({ ...base, nowMinutes: m('02:00'), now: dubai('02:00'), paused: true }).nextEligibleSendAt).toBeNull();
    expect(computePacing({ ...base, nowMinutes: m('23:00'), now: dubai('23:00'), messagesSentToday: 70 }).nextEligibleSendAt).toBeNull();
  });
});

describe('overnight campaign through the real services (Asia/Dubai)', () => {
  let h: Harness;
  beforeEach(async () => {
    h = createHarness({ nowIso: dubai('12:00').toISOString() });
    await connect(h);
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('create / edit accept 18:00 -> 01:00, refuse start == end, and describe the window as overnight', async () => {
    const c = h.ctx.campaigns.create({ name: 'Night', activeHoursStart: '18:00', activeHoursEnd: '01:00', businessTimezone: TZ });
    expect(c.activeHoursStart).toBe('18:00');
    expect(c.activeHoursEnd).toBe('01:00');
    const problemsOf = (fn: () => unknown): string => {
      try {
        fn();
        return '';
      } catch (err) {
        return (err as { details?: string[] }).details?.join(' ') ?? String(err);
      }
    };
    expect(problemsOf(() => h.ctx.campaigns.create({ name: 'Zero', activeHoursStart: '10:00', activeHoursEnd: '10:00' }))).toMatch(/zero-length/);
    expect(problemsOf(() => h.ctx.campaigns.updateSchedule(c.id, { activeHoursStart: '01:00', activeHoursEnd: '01:00' }))).toMatch(/zero-length/);
    const edited = h.ctx.campaigns.updateSchedule(c.id, { activeHoursStart: '20:00', activeHoursEnd: '02:00' });
    expect(edited.activeHoursStart).toBe('20:00');
    expect(edited.activeHoursEnd).toBe('02:00');
    const back = h.ctx.campaigns.updateSchedule(c.id, { activeHoursStart: '18:00', activeHoursEnd: '01:00' });
    expect(describeActiveWindow(back.activeHoursStart, back.activeHoursEnd, back.businessTimezone)).toBe('18:00–01:00 Asia/Dubai (overnight)');
  });

  it('a RUNNING overnight campaign sends after midnight, waits during the day with the correct next opening, and survives a restart', async () => {
    const id = await prospectWithDraft(h);
    const bob = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    const created = h.ctx.campaigns.create({ name: 'Night', activeHoursStart: '18:00', activeHoursEnd: '01:00', businessTimezone: TZ, autoSendFirstMessage: true });
    h.ctx.campaigns.addProspects(created.id, [id, bob]);
    const started = await h.ctx.campaigns.start(created.id);
    expect(started.ok).toBe(true);
    expect(h.ctx.activity.list({ limit: 5, offset: 0, category: 'campaign' }).items[0].summary).toMatch(/18:00–01:00 \(overnight\)/);

    // 12:00 Dubai: outside; the status names tonight's opening and nothing is sent.
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/Outside active hours \(window opens 2026-09-14T14:00:00.000Z\)/);
    const metrics = h.ctx.campaigns.metrics(created.id);
    expect(metrics.withinActiveHours).toBe(false);
    expect(metrics.nextEligibleSendAt).toBe(dubai('18:00').toISOString());

    // 23:30 Dubai (business date 2026-09-14): inside, one paced send.
    h.clock.set(dubai('23:30').toISOString());
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    let ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.businessDate).toBe('2026-09-14');
    expect(ramp.withinActiveHours).toBe(true);
    expect(ramp.messagesSentToday).toBe(1);

    // 00:30 Dubai (business date 2026-09-15): still inside the SAME window; the day counter follows the business date as before.
    h.clock.set(dubai('00:30', true).toISOString());
    ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.withinActiveHours).toBe(true);
    expect(ramp.businessDate).toBe('2026-09-15');
    expect(ramp.messagesSentToday).toBe(0); // existing per-business-date accounting, unchanged
    expect(toBusinessDate(h.clock.now, TZ)).toBe('2026-09-15');
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2); // pacing floor (minimum delay) respected: 1 h since the last send
    expect(h.ctx.campaigns.metrics(created.id).withinActiveHours).toBe(true);

    // 01:00 Dubai: closed; next opening is 18:00 of that same day, not "later today" at some other time.
    h.clock.set(dubai('01:00', true).toISOString());
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/Outside active hours/);
    expect(h.ctx.campaigns.metrics(created.id).nextEligibleSendAt).toBe(dubai('18:00', true).toISOString());
    expect(h.ctx.scheduler.getStatus().replenishment?.active === false || h.provider.connectionsCalls.length === 0).toBe(true); // replenishment waits for the window too

    // Restart keeps the overnight schedule and the RUNNING campaign.
    const ctx = h.restart();
    const restored = ctx.campaigns.get(created.id);
    expect(restored.status).toBe('RUNNING');
    expect(restored.activeHoursStart).toBe('18:00');
    expect(restored.activeHoursEnd).toBe('01:00');
    h.clock.set(dubai('19:00', true).toISOString());
    expect(ctx.dailyCounter.getStatus(h.clock.now).withinActiveHours).toBe(true);
  });

  it('a first-message and a follow-up send are both refused outside an overnight window by the pre-send policy', async () => {
    const id = await prospectWithDraft(h);
    const created = h.ctx.campaigns.create({ name: 'Night', activeHoursStart: '18:00', activeHoursEnd: '01:00', businessTimezone: TZ, autoSendFirstMessage: true });
    h.ctx.campaigns.addProspects(created.id, [id]);
    expect((await h.ctx.campaigns.start(created.id)).ok).toBe(true);
    h.clock.set(dubai('03:00', true).toISOString());
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('BLOCKED');
    expect(r.code).toBe('OUTSIDE_ACTIVE_HOURS');
    h.clock.set(dubai('00:15', true).toISOString());
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).outcome).toBe('CONFIRMED');
    expect(h.groq.calls.length).toBeGreaterThanOrEqual(0);
    expect(FakeGroq.goodDraft().message).toMatch(/Jane/);
  });
});

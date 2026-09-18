import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';
import { computePacing } from '../src/core/linkedin/ramp';
import type { LinkedInSendResult } from '../src/core/providers';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const TZ = 'Asia/Dubai';
/** Minutes since midnight for an HH:MM wall clock. */
const m = (t: string): number => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
/** The instant of an Asia/Dubai (UTC+4) wall clock on 2026-09-14, or the next day. Date.UTC handles hours before 04:00 rolling back a day. */
const dubai = (t: string, nextDay = false): Date => new Date(Date.UTC(2026, 8, nextDay ? 15 : 14, Number(t.slice(0, 2)) - 4, Number(t.slice(3, 5)), 0));

const failed = (): LinkedInSendResult => ({ outcome: 'FAILED', code: 'COMPOSER_TEXT_MISMATCH', accountState: 'CONNECTED', message: 'nothing was sent' });
const blocked = (): LinkedInSendResult => ({ outcome: 'BLOCKED', code: 'COMPOSER_UNSTABLE', accountState: 'CONNECTED', message: 'nothing was typed or sent' });

const pacingStatus = () => h.ctx.dailyCounter.getStatus(h.clock.now);

/**
 * Live defect this fixes (2026-09-18): a confirmed send at 16:48:18 with
 * `minimumDelayBetweenMessages = 300` reported the next eligible send at
 * 17:04:36 - 978 s later - because the remaining daily allowance was divided
 * over the remaining active window (79 messages over ~21.5 h = 978 s) and that
 * larger interval won over the configured one.
 */
describe('outbound pacing: the configured interval is authoritative', () => {
  const base = {
    dailyLimit: 80,
    messagesSentToday: 1,
    nowMinutes: m('16:50'),
    activeStartMinutes: m('09:00'),
    activeEndMinutes: m('23:00'),
    activeWindow: { start: '09:00', end: '23:00', timeZone: TZ },
    paused: false,
    now: dubai('16:50')
  };

  it('reproduces the old defect arithmetic, and proves the new formula no longer does it', () => {
    // The old interval: remaining window / remaining allowance. 79 messages over 1288 minutes = 978 s.
    const oldEvenInterval = Math.floor((1288 * 60) / 79);
    expect(oldEvenInterval).toBe(978);
    expect(new Date(Date.parse('2026-09-14T12:48:18.000Z') + oldEvenInterval * 1000).toISOString()).toBe('2026-09-14T13:04:36.000Z'); // 16:48:18 -> 17:04:36 Dubai
    // The new interval ignores the allowance entirely.
    const r = computePacing({ ...base, minimumDelaySeconds: 300, lastMessageSentAt: '2026-09-14T12:48:18.000Z' });
    expect(r.pacingIntervalSeconds).toBe(300);
    expect(r.nextEligibleSendAt?.toISOString()).toBe('2026-09-14T12:53:18.000Z'); // 16:53:18 Dubai: exactly +5 min
  });

  it('1. 300 seconds means the next send is eligible exactly five minutes after the last one', () => {
    const last = '2026-09-14T12:48:18.000Z';
    const r = computePacing({ ...base, minimumDelaySeconds: 300, lastMessageSentAt: last });
    expect(r.nextEligibleSendAt!.getTime() - Date.parse(last)).toBe(300_000);
  });

  it('2. 600 seconds means exactly ten minutes', () => {
    const last = '2026-09-14T12:48:18.000Z';
    const r = computePacing({ ...base, minimumDelaySeconds: 600, lastMessageSentAt: last });
    expect(r.nextEligibleSendAt!.getTime() - Date.parse(last)).toBe(600_000);
    expect(r.pacingIntervalSeconds).toBe(600);
  });

  it('3. no distribution delay is added, however much allowance and window remain', () => {
    for (const [dailyLimit, sent, nowMinutes] of [
      [80, 1, m('09:05')], // a whole day and 79 messages left: the old formula gave ~630 s
      [100, 0, m('09:00')],
      [50, 49, m('22:00')] // almost no allowance left: the interval must not shrink or grow either
    ] as const) {
      const r = computePacing({ ...base, dailyLimit, messagesSentToday: sent, nowMinutes, now: dubai(`${String(Math.floor(nowMinutes / 60)).padStart(2, '0')}:${String(nowMinutes % 60).padStart(2, '0')}`), minimumDelaySeconds: 300, lastMessageSentAt: null });
      expect(r.pacingIntervalSeconds).toBe(300);
    }
  });

  it('4. the interval comes from the setting, not from a constant: changing it changes eligibility', () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 300 });
    expect(pacingStatus().pacingIntervalSeconds).toBe(300);
    h.ctx.settings.update({ minimumDelayBetweenMessages: 900 });
    expect(pacingStatus().pacingIntervalSeconds).toBe(900);
    h.ctx.settings.update({ minimumDelayBetweenMessages: 60 });
    expect(pacingStatus().pacingIntervalSeconds).toBe(60);
  });

  it('5. an eligibility point past the end of a same-day window rolls to the next opening', () => {
    // Sent at 22:58 with a 300 s interval: 23:03 is past the 23:00 close, so the next opening is tomorrow 09:00.
    const r = computePacing({ ...base, nowMinutes: m('22:58'), now: dubai('22:58'), minimumDelaySeconds: 300, lastMessageSentAt: dubai('22:58').toISOString() });
    expect(r.nextEligibleSendAt?.toISOString()).toBe(dubai('09:00', true).toISOString());
    expect(r.blockedReason).toMatch(/outside active hours/i);
  });

  it('6. an overnight window rolls correctly: inside it the interval applies, past its close it waits for the next opening', () => {
    const overnight = { ...base, activeStartMinutes: m('18:00'), activeEndMinutes: m('01:00'), activeWindow: { start: '18:00', end: '01:00', timeZone: TZ } };
    // 23:30 + 5 min is still inside the window (it runs to 01:00).
    const inside = computePacing({ ...overnight, nowMinutes: m('23:30'), now: dubai('23:30'), minimumDelaySeconds: 300, lastMessageSentAt: dubai('23:30').toISOString() });
    expect(inside.nextEligibleSendAt?.toISOString()).toBe(new Date(dubai('23:30').getTime() + 300_000).toISOString());
    // 00:58 + 5 min crosses the 01:00 close: eligibility becomes tonight's 18:00 opening.
    const past = computePacing({ ...overnight, nowMinutes: m('00:58'), now: dubai('00:58', true), minimumDelaySeconds: 300, lastMessageSentAt: dubai('00:58', true).toISOString() });
    expect(past.nextEligibleSendAt?.toISOString()).toBe(dubai('18:00', true).toISOString());
  });

  it('12 + 13. the ceiling and the operator brakes still win over the interval', () => {
    expect(computePacing({ ...base, messagesSentToday: 80, minimumDelaySeconds: 300, lastMessageSentAt: null }).nextEligibleSendAt).toBeNull(); // daily cap
    expect(computePacing({ ...base, paused: true, minimumDelaySeconds: 300, lastMessageSentAt: null }).nextEligibleSendAt).toBeNull(); // automation paused
    expect(computePacing({ ...base, nowMinutes: m('23:30'), now: dubai('23:30'), minimumDelaySeconds: 300, lastMessageSentAt: null }).withinActiveHours).toBe(false);
  });
});

/**
 * The same clock for every kind of outbound: a confirmed first message,
 * follow-up or automatic reply all move `nextEligibleSendAt` by the configured
 * interval, and nothing that did not reach LinkedIn moves it at all.
 */
describe('one global outbound pacing clock', () => {
  it('7. a confirmed first message advances the global clock by exactly the configured interval', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 300 });
    const jane = await prospectWithDraft(h);
    await startCampaign(h, { autoSend: true });

    const result = await h.ctx.sending.sendFirstMessage(jane, 'manual');
    expect(result.outcome).toBe('CONFIRMED');

    const status = pacingStatus();
    expect(status.lastMessageSentAt).toBe(h.clock.now.toISOString());
    expect(Date.parse(status.nextEligibleSendAt!) - Date.parse(status.lastMessageSentAt!)).toBe(300_000);
  });

  it('8. a confirmed follow-up advances the SAME clock (no separate follow-up cadence)', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 300 });
    const jane = await prospectWithDraft(h);
    await startCampaign(h, { autoSend: true });
    await h.ctx.sending.sendFirstMessage(jane, 'manual');
    const afterFirst = Date.parse(pacingStatus().nextEligibleSendAt!);

    // A later confirmed outbound of a different kind moves the one clock forward again.
    h.clock.advance(600_000);
    const followUpAt = h.clock.now.toISOString();
    h.ctx.counterRepo.recordConfirmedSend(pacingStatus().businessDate, followUpAt);

    const status = pacingStatus();
    expect(Date.parse(status.nextEligibleSendAt!)).toBe(Date.parse(followUpAt) + 300_000);
    expect(Date.parse(status.nextEligibleSendAt!)).toBeGreaterThan(afterFirst);
  });

  it('9. a confirmed reply advances the same clock by the same interval - there is no faster reply clock', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 300 });
    await prospectWithDraft(h);
    await startCampaign(h, { autoSend: true });
    const replyAt = h.clock.now.toISOString();
    h.ctx.counterRepo.recordConfirmedSend(pacingStatus().businessDate, replyAt);
    const afterReply = pacingStatus();
    expect(Date.parse(afterReply.nextEligibleSendAt!)).toBe(Date.parse(replyAt) + 300_000);

    // ... and the next slot after that reply is again +300 s, not sooner.
    h.clock.advance(300_000);
    const second = h.clock.now.toISOString();
    h.ctx.counterRepo.recordConfirmedSend(afterReply.businessDate, second);
    expect(Date.parse(pacingStatus().nextEligibleSendAt!)).toBe(Date.parse(second) + 300_000);
  });

  it('10 + 11. FAILED and BLOCKED outcomes never masquerade as a confirmed send', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 300 });
    await prospectWithDraft(h);
    await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    await startCampaign(h, { autoSend: true });

    h.provider.sendScript = () => failed();
    await h.ctx.scheduler.runCycle();
    expect(pacingStatus().lastMessageSentAt).toBeNull(); // no confirmed send timestamp
    expect(pacingStatus().messagesSentToday).toBe(0);

    h.clock.advance(3_600_000);
    h.provider.sendScript = () => blocked();
    await h.ctx.scheduler.runCycle();
    expect(pacingStatus().lastMessageSentAt).toBeNull();
    expect(pacingStatus().messagesSentToday).toBe(0);
    // Drafting and read-only work do not touch it either.
    expect(pacingStatus().nextEligibleSendAt).toBe(h.clock.now.toISOString()); // eligible now: nothing has been sent
  });

  it('14 + 15. one outbound action per cycle and no catch-up burst, even with a long idle gap', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 300 });
    await prospectWithDraft(h);
    await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/carol-c', firstName: 'Carol', lastName: 'C', fullName: 'Carol C' });
    await startCampaign(h, { autoSend: true });

    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1); // one per cycle

    // Idle for an hour (12 intervals' worth of allowance) then run one cycle: still exactly one send.
    h.clock.advance(3_600_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2);

    // Immediately after a send, the next cycle is refused by pacing.
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2);
    expect(h.ctx.scheduler.getStatus().lastCycleSummary).toMatch(/pacing/i);

    // Exactly at the five-minute point it goes again - and only once.
    h.clock.advance(300_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(3);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(3);
  });

  it('the five-minute point is respected to the second: one second early is refused, on the dot is allowed', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 300 });
    await prospectWithDraft(h);
    await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    await startCampaign(h, { autoSend: true });
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);

    h.clock.advance(299_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1); // 4:59 after: not yet

    h.clock.advance(1_000);
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(2); // exactly 5:00 after
  });
});

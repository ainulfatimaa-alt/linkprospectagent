import { describe, expect, it } from 'vitest';
import { computePacing, dailyLimitForRampDay, jitterInterval, rampDayFor, type RampConfig } from '../src/core/linkedin/ramp';

const defaultRamp: RampConfig = { enabled: true, startLimit: 50, dailyIncrement: 10, maximum: 100, hardCeiling: 100 };

describe('dailyLimitForRampDay', () => {
  it('follows the client ramp 50/60/70/80/90/100/100...', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 30].map((d) => dailyLimitForRampDay(d, defaultRamp))).toEqual([
      50, 60, 70, 80, 90, 100, 100, 100
    ]);
  });

  it('never exceeds the hard ceiling even if the ramp maximum is higher', () => {
    expect(dailyLimitForRampDay(10, { ...defaultRamp, maximum: 500, hardCeiling: 100 })).toBe(100);
  });

  it('returns the ceiling when the ramp is disabled', () => {
    expect(dailyLimitForRampDay(1, { ...defaultRamp, enabled: false })).toBe(100);
    expect(dailyLimitForRampDay(1, { ...defaultRamp, enabled: false, hardCeiling: 40 })).toBe(40);
  });

  it('treats day < 1 as day 1', () => {
    expect(dailyLimitForRampDay(0, defaultRamp)).toBe(50);
    expect(dailyLimitForRampDay(-3, defaultRamp)).toBe(50);
  });
});

describe('rampDayFor', () => {
  it('is 1-based from days since start', () => {
    expect(rampDayFor(0)).toBe(1);
    expect(rampDayFor(5)).toBe(6);
  });
});

describe('computePacing', () => {
  const base = {
    dailyLimit: 100,
    messagesSentToday: 0,
    nowMinutes: 9 * 60,
    activeStartMinutes: 9 * 60,
    activeEndMinutes: 18 * 60,
    minimumDelaySeconds: 60,
    paused: false,
    lastMessageSentAt: null,
    now: new Date('2026-09-14T05:00:00.000Z')
  };

  it('uses the configured interval, NOT the allowance spread over the active window', () => {
    const r = computePacing(base);
    expect(r.remainingMessages).toBe(100);
    expect(r.withinActiveHours).toBe(true);
    // The old behaviour divided 9 h by 100 messages and waited 324 s; the configured 60 s is now authoritative.
    expect(r.pacingIntervalSeconds).toBe(60);
    expect(r.nextEligibleSendAt).toEqual(base.now);
  });

  it('never goes below the minimum delay', () => {
    const r = computePacing({ ...base, minimumDelaySeconds: 600 });
    expect(r.pacingIntervalSeconds).toBe(600);
  });

  it('blocks when paused', () => {
    const r = computePacing({ ...base, paused: true });
    expect(r.nextEligibleSendAt).toBeNull();
    expect(r.blockedReason).toMatch(/paused/i);
  });

  it('blocks when the daily limit is reached', () => {
    const r = computePacing({ ...base, messagesSentToday: 100 });
    expect(r.remainingMessages).toBe(0);
    expect(r.nextEligibleSendAt).toBeNull();
  });

  it('blocks outside active hours and does not accelerate to catch up', () => {
    const r = computePacing({ ...base, nowMinutes: 18 * 60, messagesSentToday: 72 });
    expect(r.withinActiveHours).toBe(false);
    expect(r.remainingMessages).toBe(28);
    expect(r.nextEligibleSendAt).toBeNull();
    expect(r.pacingIntervalSeconds).toBeNull();
  });

  it('waits exactly the configured interval after the last send', () => {
    // A send 30 s ago with a 60 s interval: eligible 30 s from now, i.e. last + 60 s.
    const last = new Date(base.now.getTime() - 30_000).toISOString();
    expect(computePacing({ ...base, lastMessageSentAt: last }).nextEligibleSendAt!.getTime()).toBe(base.now.getTime() - 30_000 + 60_000);
    // A send longer ago than the interval: already eligible, never earlier than now.
    const older = new Date(base.now.getTime() - 100_000).toISOString();
    expect(computePacing({ ...base, lastMessageSentAt: older }).nextEligibleSendAt!.getTime()).toBe(base.now.getTime());
  });
});

describe('jitterInterval', () => {
  it('stays within +/- fraction and above the minimum delay', () => {
    expect(jitterInterval(300, 60, 0.2, () => 0)).toBe(240);
    expect(jitterInterval(300, 60, 0.2, () => 1)).toBe(360);
    expect(jitterInterval(100, 200, 0.5, () => 0)).toBe(200);
  });
});

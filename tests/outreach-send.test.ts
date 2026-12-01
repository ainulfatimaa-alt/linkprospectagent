import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, JANE, NOON_DUBAI, prospectWithDraft, startCampaign, type Harness } from './helpers/outreach-harness';
import type { LinkedInAccountState } from '../src/shared/types/linkedin';

let h: Harness;
beforeEach(async () => {
  h = createHarness();
  await connect(h);
});
afterEach(async () => {
  await h.cleanup();
});

const actions = (id: number): string[] => h.ctx.activity.forEntity('prospect', id).map((a) => a.action);

describe('guarded send path - outcomes', () => {
  it('CONFIRMED: marks sent, counts once, stage 0 -> 1, immutable afterwards', async () => {
    const id = await prospectWithDraft(h);
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('CONFIRMED');
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.provider.sendCalls[0].target).toEqual({ profileUrl: JANE.linkedinProfileUrl, expectedFullName: 'Jane Doe', expectedFirstName: 'Jane' });
    expect(h.provider.sendCalls[0].body).toBe(FakeGroq.goodDraft().message);

    const m = h.ctx.messageRepo.currentFirstMessage(id)!;
    expect(m.status).toBe('sent');
    expect(m.sentAt).not.toBeNull();
    expect(m.confirmedAt).not.toBeNull();
    expect(m.sentBusinessDate).toBe('2026-09-14');
    const p = h.ctx.prospects.get(id);
    expect(p.conversationStage).toBe(1);
    expect(p.status).toBe('messaged');
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(1);
    expect(ramp.messagesUncertainToday).toBe(0);
    expect(ramp.lastMessageSentAt).not.toBeNull();
    expect(actions(id).slice(0, 2)).toEqual(['FIRST_MESSAGE_SENT', 'FIRST_MESSAGE_SEND_STARTED']);
    expect(h.ctx.conversationRepo.getForProspect(id)?.stage).toBe(1);

    // Immutable: no regeneration, no second send, no stage change.
    expect(h.ctx.firstMessages.canDraft(id).ok).toBe(false);
    await expect(h.ctx.firstMessages.draft(id)).rejects.toThrow(/immutable/);
    h.clock.advance(600_000);
    const again = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(again.outcome).toBe('BLOCKED');
    expect(again.code).toBe('PROSPECT_NOT_ELIGIBLE');
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(1);
  });

  it('FAILED: does not count, stage stays 0, draft becomes failed and can be regenerated or re-sent', async () => {
    const id = await prospectWithDraft(h);
    h.provider.sendScript = () => h.provider.failed('COMPOSER_NOT_FOUND');
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('FAILED');
    expect(r.code).toBe('COMPOSER_NOT_FOUND');
    const m = h.ctx.messageRepo.currentFirstMessage(id)!;
    expect(m.status).toBe('failed');
    expect(m.errorCode).toBe('COMPOSER_NOT_FOUND');
    expect(h.ctx.prospects.get(id).conversationStage).toBe(0);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(0);
    expect(actions(id)[0]).toBe('FIRST_MESSAGE_FAILED');
    expect(h.ctx.firstMessages.canDraft(id).ok).toBe(true);
    // A manual retry of a FAILED draft goes through the full path again (no auto-retry happened).
    expect(h.provider.sendCalls).toHaveLength(1);
    h.provider.sendScript = () => h.provider.confirmed();
    const r2 = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r2.outcome).toBe('CONFIRMED');
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(1);
  });

  it('UNCERTAIN: persisted prominently, not counted as confirmed, counted as uncertain, never auto-retried', async () => {
    const id = await prospectWithDraft(h);
    h.provider.sendScript = () => h.provider.uncertain();
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('UNCERTAIN');
    const m = h.ctx.messageRepo.currentFirstMessage(id)!;
    expect(m.status).toBe('uncertain');
    expect(m.submittedAt).not.toBeNull();
    expect(m.errorCode).toBe('CONFIRMATION_TIMEOUT');
    expect(h.ctx.prospects.get(id).conversationStage).toBe(0);
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(0);
    expect(ramp.messagesUncertainToday).toBe(1);
    expect(actions(id)[0]).toBe('FIRST_MESSAGE_UNCERTAIN');

    // Never retried: manual, scheduler and drafting are all refused until resolved.
    h.provider.sendScript = () => h.provider.confirmed();
    h.clock.advance(3_600_000);
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('UNCERTAIN_PENDING_REVIEW');
    expect((await h.ctx.sending.sendFirstMessage(id, 'scheduler')).code).toBe('CAMPAIGN_NOT_RUNNING'); // no campaign: scheduler trigger refused first
    const eligible = h.ctx.prospects.create({ ...JANE, linkedinProfileUrl: 'linkedin.com/in/eligible-e', firstName: 'Eli', lastName: 'E', fullName: 'Eli E' }).id;
    await startCampaign(h, { prospectIds: [id, eligible], autoSend: true });
    expect((await h.ctx.sending.sendFirstMessage(id, 'scheduler')).code).toBe('UNCERTAIN_PENDING_REVIEW');
    await h.ctx.scheduler.runCycle();
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.firstMessages.canDraft(id).ok).toBe(false);
    expect(h.ctx.prospectRepo.listSendable(10)).toHaveLength(0);
  });

  it('UNCERTAIN resolved as delivered becomes CONFIRMED and counts; resolved as not delivered becomes FAILED', async () => {
    const id = await prospectWithDraft(h);
    h.provider.sendScript = () => h.provider.uncertain();
    await h.ctx.sending.sendFirstMessage(id, 'manual');
    const m = h.ctx.messageRepo.currentFirstMessage(id)!;
    const resolved = h.ctx.sending.resolveUncertain(m.id, 'sent');
    expect(resolved.status).toBe('sent');
    expect(h.ctx.prospects.get(id).conversationStage).toBe(1);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(1);

    const id2 = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    h.clock.advance(600_000);
    await h.ctx.sending.sendFirstMessage(id2, 'manual');
    const m2 = h.ctx.messageRepo.currentFirstMessage(id2)!;
    expect(m2.status).toBe('uncertain');
    expect(h.ctx.sending.resolveUncertain(m2.id, 'not_sent').status).toBe('failed');
    expect(h.ctx.prospects.get(id2).conversationStage).toBe(0);
    expect(() => h.ctx.sending.resolveUncertain(m.id, 'sent')).toThrow(/Only UNCERTAIN/);
  });

  it('BLOCKED by the provider (recipient mismatch): nothing counted, draft returns to draft with the reason', async () => {
    const id = await prospectWithDraft(h);
    h.provider.sendScript = () => h.provider.blocked('RECIPIENT_MISMATCH');
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('BLOCKED');
    expect(r.code).toBe('RECIPIENT_MISMATCH');
    const m = h.ctx.messageRepo.currentFirstMessage(id)!;
    expect(m.status).toBe('draft');
    expect(m.errorCode).toBe('RECIPIENT_MISMATCH');
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(0);
    expect(actions(id)[0]).toBe('FIRST_MESSAGE_SEND_BLOCKED');
  });

  it('a provider that throws is treated as UNCERTAIN (never as success, never retried)', async () => {
    const id = await prospectWithDraft(h);
    h.provider.sendScript = () => {
      throw new Error('boom');
    };
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('UNCERTAIN');
    expect(r.code).toBe('BROWSER_LOST_AFTER_SUBMIT');
    expect(h.ctx.messageRepo.currentFirstMessage(id)?.status).toBe('uncertain');
  });

  it('a row stuck in "sending" after a crash is recovered as UNCERTAIN on restart', async () => {
    const id = await prospectWithDraft(h);
    const m = h.ctx.messageRepo.currentFirstMessage(id)!;
    expect(h.ctx.messageRepo.markSending(m.id)).toBe(true);
    const ctx2 = h.restart();
    const after = ctx2.messageRepo.currentFirstMessage(id)!;
    expect(after.status).toBe('uncertain');
    expect(after.errorCode).toBe('BROWSER_LOST_AFTER_SUBMIT');
  });
});

describe('guarded send path - pre-send checks', () => {
  it('blocks before touching the browser when LinkedIn is not connected or paused', async () => {
    const id = await prospectWithDraft(h);
    const states: [LinkedInAccountState, string][] = [
      ['LOGIN_REQUIRED', 'LINKEDIN_LOGIN_REQUIRED'],
      ['CHECKPOINT', 'LINKEDIN_CHECKPOINT'],
      ['CAPTCHA', 'LINKEDIN_CAPTCHA'],
      ['VERIFICATION_REQUIRED', 'LINKEDIN_VERIFICATION_REQUIRED'],
      ['TEMPORARILY_RESTRICTED', 'LINKEDIN_RESTRICTED'],
      ['SUSPICIOUS_ACTIVITY', 'LINKEDIN_SUSPICIOUS_ACTIVITY']
    ];
    for (const [state, expected] of states) {
      // Fresh harness per state because challenge states persist the pause on purpose.
      const fresh = createHarness();
      await connect(fresh);
      const pid = await prospectWithDraft(fresh);
      fresh.provider.state = state;
      const r = await fresh.ctx.sending.sendFirstMessage(pid, 'manual');
      expect(r.outcome, state).toBe('BLOCKED');
      expect(r.code, state).toBe(expected);
      expect(fresh.provider.sendCalls, state).toHaveLength(0);
      expect(fresh.ctx.messageRepo.currentFirstMessage(pid)?.status).toBe('draft');
      // A challenge also engages the pause policy, so even a CONNECTED re-check cannot send until the operator clears it.
      if (state !== 'LOGIN_REQUIRED') {
        expect(fresh.ctx.linkedinSession.getStatus().sessionPaused, state).toBe(true);
        expect(fresh.ctx.settings.get('pauseAutomation'), state).toBe(true);
      }
      await fresh.cleanup();
    }
    // Browser closed.
    await h.ctx.linkedinSession.closeBrowser();
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.code).toBe('BROWSER_CLOSED');
    expect(h.provider.sendCalls).toHaveLength(0);
  });

  it('a challenge detected during the send pauses the session and logs LINKEDIN_SEND_PAUSED', async () => {
    const id = await prospectWithDraft(h);
    h.provider.stateDuringSend = 'CHECKPOINT';
    h.provider.sendScript = () => h.provider.blocked('LINKEDIN_CHECKPOINT');
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('BLOCKED');
    expect(h.ctx.linkedinSession.getStatus().sessionPaused).toBe(true);
    expect(h.ctx.settings.get('pauseAutomation')).toBe(true);
    const all = h.ctx.activity.list({ limit: 50, offset: 0 }).items.map((a) => a.action);
    expect(all).toContain('LINKEDIN_SEND_PAUSED');
    expect(h.ctx.linkedinSession.isAutomationAllowed()).toBe(false);
  });

  it('respects pauseAutomation, active hours, the daily limit and the minimum delay', async () => {
    const id = await prospectWithDraft(h);
    h.ctx.settings.update({ pauseAutomation: true });
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('AUTOMATION_PAUSED');
    h.ctx.settings.releaseEmergencyStop('RELEASE EMERGENCY STOP');

    h.clock.set('2026-09-14T16:30:00.000Z'); // 20:30 Dubai
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('OUTSIDE_ACTIVE_HOURS');
    h.clock.set('2026-09-14T04:30:00.000Z'); // 08:30 Dubai
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).code).toBe('OUTSIDE_ACTIVE_HOURS');
    h.clock.set(NOON_DUBAI);

    h.ctx.settings.update({ messageRampEnabled: false, messageRampStartLimit: 1, messageRampMaximum: 1, maxFirstMessagesPerDay: 1 });
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).outcome).toBe('CONFIRMED');
    const id2 = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    h.clock.advance(3_600_000);
    expect((await h.ctx.sending.sendFirstMessage(id2, 'manual')).code).toBe('DAILY_LIMIT_REACHED');
    expect(h.ctx.activity.list({ limit: 50, offset: 0 }).items.map((a) => a.action)).toContain('DAILY_LIMIT_REACHED');

    h.ctx.settings.update({ messageRampMaximum: 100, maxFirstMessagesPerDay: 100, messageRampStartLimit: 50 });
    h.clock.set(NOON_DUBAI); // the first send happened at NOON; 60 s later the minimum delay (300 s) has not elapsed
    h.clock.advance(60_000);
    const delayed = await h.ctx.sending.sendFirstMessage(id2, 'manual');
    expect(delayed.code).toBe('MINIMUM_DELAY_NOT_ELAPSED');
    h.clock.advance(300_000);
    expect((await h.ctx.sending.sendFirstMessage(id2, 'manual')).outcome).toBe('CONFIRMED');
    expect(h.provider.sendCalls).toHaveLength(2);
  });

  it('ramp: Day 1 allows exactly 50 confirmed sends and the 51st is blocked; Day 6 allows 100 and never more', async () => {
    h.ctx.settings.update({ minimumDelayBetweenMessages: 30, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
    const sendN = async (n: number, dayIso: string): Promise<string[]> => {
      h.clock.set(dayIso);
      const codes: string[] = [];
      for (let i = 0; i < n; i++) {
        const p = h.ctx.prospects.create({ linkedinProfileUrl: `linkedin.com/in/p-${dayIso.slice(0, 10)}-${i}`, firstName: 'Jane', lastName: `D${i}`, fullName: `Jane D${i}` });
        h.groq.queue.push(FakeGroq.goodDraft({ message: `Hi Jane, note ${i}: I work with growth teams in Dubai on outbound systems. Would you be open to comparing notes on how you approach lead qualification at Acme?` }));
        await h.ctx.firstMessages.draft(p.id);
        h.clock.advance(31_000);
        codes.push((await h.ctx.sending.sendFirstMessage(p.id, 'manual')).code);
      }
      return codes;
    };
    const day1 = await sendN(51, '2026-09-14T02:00:00.000Z');
    expect(day1.filter((c) => c === 'CONFIRMED')).toHaveLength(50);
    expect(day1[50]).toBe('DAILY_LIMIT_REACHED');
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).dailyMessageLimit).toBe(50);

    const day6 = await sendN(101, '2026-09-19T02:00:00.000Z');
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).currentRampDay).toBe(6);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).dailyMessageLimit).toBe(100);
    expect(day6.filter((c) => c === 'CONFIRMED')).toHaveLength(100);
    expect(day6[100]).toBe('DAILY_LIMIT_REACHED');
  }, 60_000);
});

describe('guarded send path - duplicates and concurrency', () => {
  it('prevents a duplicate send of the same fingerprint even if a second draft row carries it', async () => {
    const id = await prospectWithDraft(h);
    await h.ctx.sending.sendFirstMessage(id, 'manual');
    const sent = h.ctx.messageRepo.currentFirstMessage(id)!;
    // Simulate a rogue duplicate draft row with the same fingerprint for another prospect record.
    const other = h.ctx.prospects.create({ linkedinProfileUrl: 'linkedin.com/in/jane-clone', firstName: 'Jane', lastName: 'Doe', fullName: 'Jane Doe' });
    h.ctx.messageRepo.insertDraft({
      prospectId: other.id,
      conversationId: null,
      stage: 0,
      messageText: sent.messageText,
      openerStyle: 'question',
      approach: 'DIRECT',
      reasoningSummary: 'x',
      generation: { model: null, latencyMs: null, promptTokens: null, completionTokens: null, attempts: 1, generatedAt: '' },
      sendFingerprint: sent.sendFingerprint!,
      generatedByAi: false
    });
    h.clock.advance(600_000);
    const r = await h.ctx.sending.sendFirstMessage(other.id, 'manual');
    expect(r.code).toBe('DUPLICATE_FINGERPRINT');
    expect(h.provider.sendCalls).toHaveLength(1);
  });

  it('single-send mutex: a second send while one is in the browser path is BLOCKED (SEND_IN_PROGRESS)', async () => {
    const a = await prospectWithDraft(h);
    const b = await prospectWithDraft(h, { linkedinProfileUrl: 'linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    let open!: () => void;
    h.provider.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const first = h.ctx.sending.sendFirstMessage(a, 'manual');
    await new Promise((r) => setTimeout(r, 20));
    expect(h.ctx.sending.sendInProgress).toBe(true);
    const second = await h.ctx.sending.sendFirstMessage(b, 'scheduler');
    expect(second.outcome).toBe('BLOCKED');
    expect(second.code).toBe('SEND_IN_PROGRESS');
    expect(h.provider.sendCalls).toHaveLength(1);
    open();
    expect((await first).outcome).toBe('CONFIRMED');
    expect(h.ctx.sending.sendInProgress).toBe(false);
  });

  it('two simultaneous Send Now clicks for the same prospect result in exactly one browser send', async () => {
    const id = await prospectWithDraft(h);
    let open!: () => void;
    h.provider.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const p1 = h.ctx.sending.sendFirstMessage(id, 'manual');
    const p2 = h.ctx.sending.sendFirstMessage(id, 'manual');
    await new Promise((r) => setTimeout(r, 20));
    open();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.outcome, r2.outcome].sort()).toEqual(['BLOCKED', 'CONFIRMED']);
    expect(h.provider.sendCalls).toHaveLength(1);
  });
});

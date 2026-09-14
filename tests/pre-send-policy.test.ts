import { describe, expect, it } from 'vitest';
import { evaluatePreSend, type PreSendContext } from '../src/core/outreach/pre-send-policy';
import { SendLock } from '../src/core/outreach/send-lock';
import { dailyLimitForRampDay } from '../src/core/linkedin/ramp';
import { LINKEDIN_HARD_DAILY_CEILING } from '../src/shared/constants/app';

const NOW = new Date('2026-09-14T08:00:00.000Z');

function ctx(overrides: Partial<PreSendContext> = {}): PreSendContext {
  return {
    mode: 'FIRST_MESSAGE',
    unansweredInbound: false,
    followUp: null,
    automationPausedSetting: false,
    sessionPaused: false,
    browserOpen: true,
    accountState: 'CONNECTED',
    withinActiveHours: true,
    remainingMessagesToday: 10,
    dailyMessageLimit: 50,
    lastSendAttemptAt: null,
    minimumDelaySeconds: 300,
    now: NOW,
    prospect: { status: 'queued', conversationStage: 0, doNotContact: false, requiresReview: false },
    draft: { status: 'draft', fingerprint: 'abc' },
    hasConfirmedFirstMessage: false,
    hasUncertainFirstMessage: false,
    duplicateFingerprintExists: false,
    sendInProgress: false,
    schedulerHalted: false,
    trigger: 'manual',
    ...overrides
  };
}

describe('pre-send policy', () => {
  it('allows a clean context', () => {
    expect(evaluatePreSend(ctx())).toEqual({ allowed: true, reason: null, message: 'All pre-send checks passed.' });
  });

  const blocks: [string, Partial<PreSendContext>, string][] = [
    ['automation paused', { automationPausedSetting: true }, 'AUTOMATION_PAUSED'],
    ['session paused', { sessionPaused: true }, 'SESSION_PAUSED'],
    ['browser closed', { browserOpen: false }, 'BROWSER_CLOSED'],
    ['login required', { accountState: 'LOGIN_REQUIRED' }, 'LINKEDIN_LOGIN_REQUIRED'],
    ['checkpoint', { accountState: 'CHECKPOINT' }, 'LINKEDIN_CHECKPOINT'],
    ['captcha', { accountState: 'CAPTCHA' }, 'LINKEDIN_CAPTCHA'],
    ['verification', { accountState: 'VERIFICATION_REQUIRED' }, 'LINKEDIN_VERIFICATION_REQUIRED'],
    ['restricted', { accountState: 'TEMPORARILY_RESTRICTED' }, 'LINKEDIN_RESTRICTED'],
    ['suspicious activity', { accountState: 'SUSPICIOUS_ACTIVITY' }, 'LINKEDIN_SUSPICIOUS_ACTIVITY'],
    ['unknown state', { accountState: 'UNKNOWN' }, 'LINKEDIN_STATE_UNKNOWN'],
    ['disconnected state', { accountState: 'DISCONNECTED' }, 'BROWSER_CLOSED'],
    ['outside active hours', { withinActiveHours: false }, 'OUTSIDE_ACTIVE_HOURS'],
    ['daily limit reached', { remainingMessagesToday: 0 }, 'DAILY_LIMIT_REACHED'],
    ['zero limit', { dailyMessageLimit: 0, remainingMessagesToday: 0 }, 'DAILY_LIMIT_REACHED'],
    ['minimum delay not elapsed', { lastSendAttemptAt: new Date(NOW.getTime() - 120_000).toISOString() }, 'MINIMUM_DELAY_NOT_ELAPSED'],
    ['prospect missing', { prospect: null }, 'PROSPECT_NOT_FOUND'],
    ['prospect at stage 1', { prospect: { status: 'messaged', conversationStage: 1, doNotContact: false, requiresReview: false } }, 'PROSPECT_NOT_ELIGIBLE'],
    ['prospect archived', { prospect: { status: 'archived', conversationStage: 0, doNotContact: false, requiresReview: false } }, 'PROSPECT_NOT_ELIGIBLE'],
    ['do-not-contact', { prospect: { status: 'queued', conversationStage: 0, doNotContact: true, requiresReview: false } }, 'DO_NOT_CONTACT'],
    ['requires review', { prospect: { status: 'queued', conversationStage: 0, doNotContact: false, requiresReview: true } }, 'REQUIRES_REVIEW'],
    ['follow-up: stage 0', { mode: 'FOLLOW_UP', prospect: { status: 'new', conversationStage: 0, doNotContact: false, requiresReview: false } }, 'NO_EXISTING_CONVERSATION'],
    ['follow-up: unanswered inbound', { mode: 'FOLLOW_UP', prospect: { status: 'messaged', conversationStage: 1, doNotContact: false, requiresReview: false }, unansweredInbound: true }, 'UNANSWERED_INBOUND'],
    ['follow-up: policy says too soon', { mode: 'FOLLOW_UP', prospect: { status: 'messaged', conversationStage: 1, doNotContact: false, requiresReview: false }, followUp: { eligible: false, reason: 'FOLLOWUP_TOO_SOON', message: 'too soon' } }, 'FOLLOWUP_TOO_SOON'],
    ['follow-up: DNC wins', { mode: 'FOLLOW_UP', prospect: { status: 'messaged', conversationStage: 1, doNotContact: true, requiresReview: false } }, 'DO_NOT_CONTACT'],
    ['already sent', { hasConfirmedFirstMessage: true }, 'ALREADY_SENT'],
    ['uncertain pending', { hasUncertainFirstMessage: true }, 'UNCERTAIN_PENDING_REVIEW'],
    ['no draft', { draft: null }, 'NO_DRAFT'],
    ['draft uncertain', { draft: { status: 'uncertain', fingerprint: 'abc' } }, 'UNCERTAIN_PENDING_REVIEW'],
    ['draft sent', { draft: { status: 'sent', fingerprint: 'abc' } }, 'ALREADY_SENT'],
    ['draft sending', { draft: { status: 'sending', fingerprint: 'abc' } }, 'DRAFT_NOT_SENDABLE'],
    ['draft superseded', { draft: { status: 'superseded', fingerprint: 'abc' } }, 'DRAFT_NOT_SENDABLE'],
    ['draft without fingerprint', { draft: { status: 'draft', fingerprint: null } }, 'DRAFT_NOT_SENDABLE'],
    ['duplicate fingerprint', { duplicateFingerprintExists: true }, 'DUPLICATE_FINGERPRINT'],
    ['send in progress', { sendInProgress: true }, 'SEND_IN_PROGRESS'],
    ['scheduler halted (scheduler trigger)', { schedulerHalted: true, trigger: 'scheduler' }, 'SCHEDULER_HALTED']
  ];
  for (const [label, overrides, reason] of blocks) {
    it(`blocks: ${label} -> ${reason}`, () => {
      const d = evaluatePreSend(ctx(overrides));
      expect(d.allowed).toBe(false);
      expect(d.reason).toBe(reason);
      expect(d.message.length).toBeGreaterThan(5);
    });
  }

  it('follow-up mode allows a stage-1 prospect with an eligible policy and ignores the first-message "already sent" rule', () => {
    const d = evaluatePreSend(ctx({ mode: 'FOLLOW_UP', prospect: { status: 'messaged', conversationStage: 1, doNotContact: false, requiresReview: false }, hasConfirmedFirstMessage: true, followUp: { eligible: true, reason: null, message: 'ok' } }));
    expect(d.allowed).toBe(true);
  });

  it('a scheduler halt does not block a manual Send Now', () => {
    expect(evaluatePreSend(ctx({ schedulerHalted: true, trigger: 'manual' })).allowed).toBe(true);
  });

  it('minimum delay: exactly elapsed is allowed; failed drafts are re-sendable', () => {
    expect(evaluatePreSend(ctx({ lastSendAttemptAt: new Date(NOW.getTime() - 300_000).toISOString() })).allowed).toBe(true);
    expect(evaluatePreSend(ctx({ draft: { status: 'failed', fingerprint: 'abc' } })).allowed).toBe(true);
  });

  it('never bypasses: automation pause wins over everything else being fine', () => {
    expect(evaluatePreSend(ctx({ automationPausedSetting: true, trigger: 'manual' })).reason).toBe('AUTOMATION_PAUSED');
  });
});

describe('SendLock (single-send mutex)', () => {
  it('only one holder at a time; release is idempotent', () => {
    const lock = new SendLock();
    const release = lock.tryAcquire('manual:1');
    expect(release).not.toBeNull();
    expect(lock.isLocked).toBe(true);
    expect(lock.currentHolder).toBe('manual:1');
    expect(lock.tryAcquire('scheduler:2')).toBeNull();
    release!();
    release!();
    expect(lock.isLocked).toBe(false);
    expect(lock.tryAcquire('scheduler:2')).not.toBeNull();
  });
});

describe('ramp days 1..6+ with the client defaults', () => {
  const cfg = { enabled: true, startLimit: 50, dailyIncrement: 10, maximum: 100, hardCeiling: LINKEDIN_HARD_DAILY_CEILING };
  it('is 50/60/70/80/90/100 and stays at 100 for every later day', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 30, 365].map((d) => dailyLimitForRampDay(d, cfg))).toEqual([50, 60, 70, 80, 90, 100, 100, 100, 100]);
  });
  it('100 is a hard ceiling even with a larger configured maximum or increment', () => {
    expect(dailyLimitForRampDay(50, { ...cfg, maximum: 500, dailyIncrement: 100 })).toBe(100);
    expect(dailyLimitForRampDay(1, { ...cfg, startLimit: 1000 })).toBe(100);
  });
});

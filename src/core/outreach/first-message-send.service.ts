import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { LinkedInSessionService } from '../linkedin/linkedin-session.service';
import type { DailyCounterService } from '../linkedin/daily-counter.service';
import type { LinkedInProvider, LinkedInSendResult } from '../providers';
import type { DailyCounterRepository } from '../database/repositories/daily-counter.repository';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { ConversationRepository } from '../database/repositories/conversation.repository';
import type { FirstMessageSendResult, MessageRecord, SendBlockReason, SendTrigger } from '../../shared/types/outreach';
import type { ProspectRecord } from '../../shared/types/prospect';
import { normalizeLinkedInProfileUrl } from '../../shared/utils/linkedin-url';
import { toBusinessDate } from '../../shared/utils/time';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';
import { isChallengeState } from '../linkedin/pause-policy';
import { NotFoundError, ValidationError, describeError } from '../errors';
import { BLOCK_MESSAGE, evaluatePreSend, type PreSendDecision } from './pre-send-policy';
import { SendLock } from './send-lock';

export interface FirstMessageSendDeps {
  provider: LinkedInProvider;
  session: LinkedInSessionService;
  settings: SettingsService;
  dailyCounter: DailyCounterService;
  counters: DailyCounterRepository;
  prospects: ProspectRepository;
  messages: MessageRepository;
  conversations: ConversationRepository;
  activity: ActivityService;
  lock: SendLock;
  now?: () => Date;
  /** Scheduler self-halt flag (read only here; the scheduler owns it). */
  isSchedulerHalted?: () => boolean;
}

/**
 * THE guarded send path. The scheduler and manual "Send Now" both call
 * `sendFirstMessage`; there is no other way for a message to reach the
 * browser. Sequence:
 *
 *   lock -> load prospect + draft -> live LinkedIn re-check -> 13 pre-send
 *   checks -> mark 'sending' -> provider.sendMessage (verifies recipient,
 *   submits once, waits for evidence) -> persist the typed outcome ->
 *   counters / stage (CONFIRMED only) -> unlock.
 */
export class FirstMessageSendService {
  private readonly now: () => Date;

  constructor(private readonly deps: FirstMessageSendDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  get sendInProgress(): boolean {
    return this.deps.lock.isLocked;
  }

  /** Evaluate the pre-send checks without sending (used by the UI to explain why Send Now is unavailable). */
  async preview(prospectId: number, trigger: SendTrigger = 'manual'): Promise<PreSendDecision> {
    const prospect = this.deps.prospects.get(prospectId);
    const draft = prospect ? this.deps.messages.currentFirstMessage(prospectId) : null;
    return this.evaluate(prospect, draft, trigger, this.deps.session.getStatus());
  }

  async sendFirstMessage(prospectId: number, trigger: SendTrigger): Promise<FirstMessageSendResult> {
    const startedAt = this.now().toISOString();
    const release = this.deps.lock.tryAcquire(`${trigger}:${prospectId}`);
    if (!release) {
      return this.blocked(prospectId, null, 'SEND_IN_PROGRESS', BLOCK_MESSAGE.SEND_IN_PROGRESS, trigger, startedAt, null);
    }
    try {
      const prospect = this.deps.prospects.get(prospectId);
      if (!prospect) return this.blocked(prospectId, null, 'PROSPECT_NOT_FOUND', BLOCK_MESSAGE.PROSPECT_NOT_FOUND, trigger, startedAt, null);
      const draft = this.deps.messages.currentFirstMessage(prospectId);

      // Live LinkedIn re-check (never opens the browser; applies the pause policy on challenges).
      const session = await this.deps.session.verifyForAutomation();
      const decision = this.evaluate(prospect, draft, trigger, session, true);
      if (!decision.allowed || !draft) {
        const reason = decision.reason ?? 'DRAFT_NOT_SENDABLE';
        if (draft) this.deps.messages.markBlocked(draft.id, reason, decision.message);
        return this.blocked(prospectId, draft?.id ?? null, reason, decision.message, trigger, startedAt, session.state);
      }

      const urlCheck = normalizeLinkedInProfileUrl(prospect.linkedinProfileUrl);
      if (!urlCheck.ok) {
        this.deps.messages.markBlocked(draft.id, 'INVALID_PROFILE_URL', BLOCK_MESSAGE.INVALID_PROFILE_URL);
        return this.blocked(prospectId, draft.id, 'INVALID_PROFILE_URL', BLOCK_MESSAGE.INVALID_PROFILE_URL, trigger, startedAt, session.state);
      }

      if (!this.deps.messages.markSending(draft.id)) {
        return this.blocked(prospectId, draft.id, 'DRAFT_NOT_SENDABLE', BLOCK_MESSAGE.DRAFT_NOT_SENDABLE, trigger, startedAt, session.state);
      }
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_SEND_STARTED, `Sending first message v${draft.version} to ${prospect.fullName || prospect.linkedinProfileUrl} (${trigger}).`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { prospectId: prospect.id, messageId: draft.id, trigger, fingerprint: draft.sendFingerprint }
      });

      let result: LinkedInSendResult;
      try {
        result = await this.deps.provider.sendMessage(
          { profileUrl: urlCheck.value.url, expectedFullName: prospect.fullName, expectedFirstName: prospect.firstName },
          draft.messageText,
          draft.sendFingerprint ?? ''
        );
      } catch (err) {
        // The provider contract says it never throws; if it does we cannot know whether a click happened.
        result = { outcome: 'UNCERTAIN', code: 'BROWSER_LOST_AFTER_SUBMIT', accountState: 'UNKNOWN', submittedAt: this.now().toISOString(), message: `The browser send path failed unexpectedly: ${describeError(err)}` };
      }

      // Let the pause policy see whatever state the provider observed during the send.
      if (result.accountState !== 'UNKNOWN' && this.deps.provider.isBrowserOpen()) {
        this.deps.session.recordObservedState({
          state: result.accountState,
          isAuthenticated: result.accountState === 'CONNECTED',
          currentUrl: null,
          reason: `Observed during send: ${result.code}.`,
          detectedAt: this.now().toISOString()
        });
      }

      return this.persistOutcome(prospect, draft, result, trigger, startedAt);
    } finally {
      release();
    }
  }

  /**
   * Manual review of an UNCERTAIN send. 'sent' = the operator saw the
   * message in LinkedIn (it becomes CONFIRMED and counts today);
   * 'not_sent' = it is not there (becomes FAILED so it may be sent again).
   */
  resolveUncertain(messageId: number, resolution: 'sent' | 'not_sent'): MessageRecord {
    const message = this.deps.messages.get(messageId);
    if (!message) throw new NotFoundError(`Message #${messageId} was not found.`);
    if (message.status !== 'uncertain') throw new ValidationError('Only UNCERTAIN messages can be resolved manually.');
    const prospect = this.deps.prospects.get(message.prospectId);
    if (!prospect) throw new NotFoundError(`Prospect #${message.prospectId} was not found.`);
    const nowIso = this.now().toISOString();
    if (resolution === 'sent') {
      this.applyConfirmed(prospect, message, message.submittedAt ?? nowIso, nowIso, null);
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_UNCERTAIN_RESOLVED, `Operator confirmed the uncertain first message to ${prospect.fullName || prospect.linkedinProfileUrl} was delivered; it now counts as sent.`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { prospectId: prospect.id, messageId, resolution }
      });
    } else {
      this.deps.messages.markFailed(messageId, 'MANUAL_NOT_SENT', 'Operator checked LinkedIn: the message was not delivered.');
      this.deps.prospects.recordAction(prospect.id, OUTREACH_ACTIONS.FIRST_MESSAGE_UNCERTAIN_RESOLVED, nowIso);
      this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_UNCERTAIN_RESOLVED, `Operator confirmed the uncertain first message to ${prospect.fullName || prospect.linkedinProfileUrl} was NOT delivered; it may be regenerated or sent again.`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { prospectId: prospect.id, messageId, resolution }
      });
    }
    const updated = this.deps.messages.get(messageId);
    if (!updated) throw new NotFoundError(`Message #${messageId} was not found.`);
    return updated;
  }

  // ---------------------------------------------------------------------------

  private evaluate(prospect: ProspectRecord | null, draft: MessageRecord | null, trigger: SendTrigger, session: ReturnType<LinkedInSessionService['getStatus']>, lockHeldByUs = false): PreSendDecision {
    const now = this.now();
    const ramp = this.deps.dailyCounter.getStatus(now);
    const counter = this.deps.counters.get(ramp.businessDate);
    const s = this.deps.settings.getAll();
    const lastAttempt = latestIso(counter?.last_send_attempt_at ?? null, counter?.last_message_sent_at ?? null);
    return evaluatePreSend({
      automationPausedSetting: s.pauseAutomation,
      sessionPaused: session.sessionPaused,
      browserOpen: session.browserOpen,
      accountState: session.state,
      withinActiveHours: ramp.withinActiveHours,
      remainingMessagesToday: ramp.remainingMessagesToday,
      dailyMessageLimit: ramp.dailyMessageLimit,
      lastSendAttemptAt: lastAttempt,
      minimumDelaySeconds: s.minimumDelayBetweenMessages,
      now,
      prospect: prospect ? { status: prospect.status, conversationStage: prospect.conversationStage } : null,
      draft: draft ? { status: draft.status, fingerprint: draft.sendFingerprint } : null,
      hasConfirmedFirstMessage: prospect ? this.deps.messages.hasConfirmedFirstMessage(prospect.id) : false,
      hasUncertainFirstMessage: prospect ? this.deps.messages.hasUncertainFirstMessage(prospect.id) : false,
      duplicateFingerprintExists: draft?.sendFingerprint ? this.deps.messages.findSentWithFingerprint(draft.sendFingerprint, draft.id) !== null : false,
      sendInProgress: lockHeldByUs ? false : this.deps.lock.isLocked,
      schedulerHalted: this.deps.isSchedulerHalted?.() ?? false,
      trigger
    });
  }

  private persistOutcome(prospect: ProspectRecord, draft: MessageRecord, result: LinkedInSendResult, trigger: SendTrigger, startedAt: string): FirstMessageSendResult {
    const nowIso = this.now().toISOString();
    const base = { prospectId: prospect.id, messageId: draft.id, trigger, at: nowIso, accountState: result.accountState } as const;
    const who = prospect.fullName || prospect.linkedinProfileUrl;
    const meta = { prospectId: prospect.id, messageId: draft.id, trigger, code: result.code, accountState: result.accountState, startedAt };

    switch (result.outcome) {
      case 'CONFIRMED': {
        const ramp = this.applyConfirmed(prospect, draft, result.submittedAt, result.confirmedAt, result.threadUrl);
        this.deps.activity.info('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_SENT, `First message to ${who} sent and confirmed (${trigger}). ${ramp.messagesSentToday}/${ramp.dailyMessageLimit} today.`, {
          entityType: 'prospect',
          entityId: String(prospect.id),
          metadata: { ...meta, messagesSentToday: ramp.messagesSentToday, dailyMessageLimit: ramp.dailyMessageLimit }
        });
        if (ramp.remainingMessagesToday <= 0) {
          this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.DAILY_LIMIT_REACHED, `Daily first-message limit reached (${ramp.dailyMessageLimit}) for ${ramp.businessDate}. No more sends today.`, {
            metadata: { businessDate: ramp.businessDate, dailyMessageLimit: ramp.dailyMessageLimit }
          });
        }
        return { ...base, outcome: 'CONFIRMED', code: 'CONFIRMED', message: result.message };
      }
      case 'FAILED': {
        this.deps.messages.markFailed(draft.id, result.code, result.message);
        this.deps.prospects.recordAction(prospect.id, OUTREACH_ACTIONS.FIRST_MESSAGE_FAILED, nowIso);
        this.deps.activity.error('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_FAILED, `First message to ${who} failed (${result.code}): ${result.message}`, {
          entityType: 'prospect',
          entityId: String(prospect.id),
          metadata: meta
        });
        this.maybeLogSendPaused(result.accountState, who);
        return { ...base, outcome: 'FAILED', code: result.code, message: result.message };
      }
      case 'UNCERTAIN': {
        const ramp = this.deps.dailyCounter.getStatus(this.now());
        this.deps.messages.markUncertain(draft.id, result.code, result.message, result.submittedAt);
        this.deps.counters.recordUncertainSend(ramp.businessDate, result.submittedAt);
        this.deps.prospects.recordAction(prospect.id, OUTREACH_ACTIONS.FIRST_MESSAGE_UNCERTAIN, nowIso);
        this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_UNCERTAIN, `First message to ${who} is UNCERTAIN (${result.code}): ${result.message} Check LinkedIn manually and resolve it; it will not be retried automatically.`, {
          entityType: 'prospect',
          entityId: String(prospect.id),
          metadata: meta
        });
        this.maybeLogSendPaused(result.accountState, who);
        return { ...base, outcome: 'UNCERTAIN', code: result.code, message: result.message };
      }
      case 'BLOCKED':
      default: {
        const code = result.outcome === 'BLOCKED' ? result.code : ('DRAFT_NOT_SENDABLE' as SendBlockReason);
        this.deps.messages.markBlocked(draft.id, code, result.message);
        this.maybeLogSendPaused(result.accountState, who);
        return this.blocked(prospect.id, draft.id, code, result.message, trigger, startedAt, result.accountState);
      }
    }
  }

  private applyConfirmed(prospect: ProspectRecord, draft: MessageRecord, sentAt: string, confirmedAt: string, threadUrl: string | null): ReturnType<DailyCounterService['getStatus']> {
    const ramp = this.deps.dailyCounter.getStatus(this.now());
    const businessDate = toBusinessDate(new Date(sentAt), ramp.businessTimezone);
    this.deps.messages.markSent(draft.id, { sentAt, confirmedAt, businessDate });
    this.deps.counters.ensure(businessDate, ramp.currentRampDay, ramp.dailyMessageLimit);
    this.deps.counters.recordConfirmedSend(businessDate, sentAt);
    const conversation = this.deps.conversations.ensureForProspect(prospect.id);
    this.deps.conversations.markFirstMessageSent(conversation.id, sentAt, threadUrl);
    this.deps.prospects.setStage(prospect.id, 1);
    this.deps.prospects.setStatus(prospect.id, 'messaged');
    this.deps.prospects.recordAction(prospect.id, OUTREACH_ACTIONS.FIRST_MESSAGE_SENT, confirmedAt);
    return this.deps.dailyCounter.getStatus(this.now());
  }

  private blocked(prospectId: number, messageId: number | null, reason: SendBlockReason, message: string, trigger: SendTrigger, startedAt: string, accountState: FirstMessageSendResult['accountState']): FirstMessageSendResult {
    const nowIso = this.now().toISOString();
    if (this.deps.prospects.get(prospectId)) this.deps.prospects.recordAction(prospectId, OUTREACH_ACTIONS.FIRST_MESSAGE_SEND_BLOCKED, nowIso);
    this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_SEND_BLOCKED, `Send blocked for prospect #${prospectId} (${trigger}): ${reason} - ${message}`, {
      entityType: 'prospect',
      entityId: String(prospectId),
      metadata: { prospectId, messageId, trigger, reason, startedAt, accountState }
    });
    return { outcome: 'BLOCKED', code: reason, message, prospectId, messageId, accountState, trigger, at: nowIso };
  }

  private maybeLogSendPaused(state: FirstMessageSendResult['accountState'], who: string): void {
    if (state && isChallengeState(state)) {
      this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.LINKEDIN_SEND_PAUSED, `LinkedIn showed ${state} while sending to ${who}. Sending is paused until the challenge is resolved and the connection re-checked.`, {
        metadata: { state }
      });
    }
  }
}

function latestIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

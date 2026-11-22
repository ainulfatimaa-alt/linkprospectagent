import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { LinkedInSessionService } from '../linkedin/linkedin-session.service';
import type { DailyCounterService } from '../linkedin/daily-counter.service';
import type { LinkedInProvider, LinkedInSendResult, LinkedInThreadMessage } from '../providers';
import type { DailyCounterRepository } from '../database/repositories/daily-counter.repository';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { ConversationRepository } from '../database/repositories/conversation.repository';
import type { FollowUpRepository } from '../database/repositories/followup.repository';
import type { ReplyCandidateRepository } from '../database/repositories/reply-candidate.repository';
import type { ReplyCandidate } from '../../shared/types/replies';
import type { ConnectionRepository } from '../database/repositories/connection.repository';
import type { FirstMessageSendResult, MessageRecord, SendBlockReason, SendMode, SendResultCode, SendTrigger } from '../../shared/types/outreach';
import type { FollowUpCandidate } from '../../shared/types/connections';
import type { ProspectRecord } from '../../shared/types/prospect';
import { normalizeLinkedInProfileUrl } from '../../shared/utils/linkedin-url';
import { toBusinessDate } from '../../shared/utils/time';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';
import { isChallengeState } from '../linkedin/pause-policy';
import { NotFoundError, ValidationError, describeError } from '../errors';
import { BLOCK_MESSAGE, evaluatePreSend, type PreSendDecision } from './pre-send-policy';
import { evaluateFollowUp, priorFollowUpCount } from '../followups/followup-policy';
import { SendLock } from './send-lock';

/** Browser-side verification outcomes that contradict the prospect's record; an automatic retry can never resolve them. */
export const VERIFICATION_BLOCK_CODES: ReadonlySet<SendBlockReason> = new Set<SendBlockReason>([
  'EXISTING_CONVERSATION',
  'NO_EXISTING_CONVERSATION',
  'CONVERSATION_EMPTY_UNVERIFIED',
  'CONVERSATION_MISMATCH',
  'RECIPIENT_MISMATCH',
  'COMPOSER_NOT_EMPTY',
  'INVALID_PROFILE_URL'
]);

/**
 * FAILED codes that describe the recipient, not the browser: LinkedIn says the
 * profile does not exist or is unavailable. Retrying can never succeed, so the
 * candidate and prospect are parked for review (live REQUIRES_REVIEW row: no
 * new candidate is created, nothing is re-drafted or re-sent automatically).
 * The send itself stays a normal FAILED (it still counts toward the halt).
 */
export const PERMANENT_FAILURE_CODES: ReadonlySet<SendResultCode> = new Set<SendResultCode>(['PROFILE_NOT_FOUND']);

export interface OutboundSendDeps {
  provider: LinkedInProvider;
  session: LinkedInSessionService;
  settings: SettingsService;
  dailyCounter: DailyCounterService;
  counters: DailyCounterRepository;
  prospects: ProspectRepository;
  messages: MessageRepository;
  conversations: ConversationRepository;
  followUps: FollowUpRepository;
  /** Durable inbound -> reply linkage (REPLY mode). */
  replies: ReplyCandidateRepository;
  connections: ConnectionRepository;
  activity: ActivityService;
  /** Shared browser lock: sends and connection-sync batches never overlap. */
  lock: SendLock;
  now?: () => Date;
  /** Scheduler self-halt flag (read only here; the scheduler owns it). */
  isSchedulerHalted?: () => boolean;
  /** Live campaign (RUNNING / PAUSED / SAFETY_STOPPED) the prospect belongs to, if any. Paused campaigns block their members' sends. */
  campaignForProspect?: (prospectId: number) => { id: number; status: 'DRAFT' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'STOPPED' | 'SAFETY_STOPPED' } | null;
  /** Attribute a confirmed send to the campaign it was made for. */
  assignMessageToCampaign?: (messageId: number, campaignId: number) => void;
  /** Effective Message 2+ approval for the prospect (campaign flag first, else the global setting). */
  approvalRequiredFor?: (prospectId: number) => boolean | null;
  /** Re-classify a prospect's connection from a thread the send path just observed (settled), through the normal classification routing. */
  reclassifyFromThread?: (prospectId: number, messages: LinkedInThreadMessage[], threadUrl: string | null) => void;
}

interface SendJob {
  mode: SendMode;
  prospect: ProspectRecord;
  message: MessageRecord;
  candidate: FollowUpCandidate | null;
  /** REPLY mode: the inbound message this send answers. */
  replyCandidate?: ReplyCandidate | null;
}

type LoadedJob =
  | { job: { mode: SendMode; prospect: ProspectRecord; message: MessageRecord | null; candidate: FollowUpCandidate | null; replyCandidate?: ReplyCandidate | null } }
  | { error: FirstMessageSendResult };

/**
 * THE guarded send path for every outbound LinkedIn message. Manual "Send
 * now" (first message or follow-up) and the scheduler all call into this
 * class; there is no other way for a message to reach the browser.
 *
 *   lock -> load prospect + draft (+ candidate) -> live LinkedIn re-check
 *   -> pre-send policy (mode-aware) -> row 'sending' -> provider.sendMessage
 *   with an explicit mode -> persist the typed outcome -> counters / stage
 *   (CONFIRMED only, global daily cap) -> unlock.
 */
export class OutboundSendService {
  private readonly now: () => Date;

  constructor(private readonly deps: OutboundSendDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  get sendInProgress(): boolean {
    return this.deps.lock.isLocked;
  }

  /** Evaluate the first-message pre-send checks without sending (UI explanation). */
  async preview(prospectId: number, trigger: SendTrigger = 'manual'): Promise<PreSendDecision> {
    const prospect = this.deps.prospects.get(prospectId);
    const draft = prospect ? this.deps.messages.currentFirstMessage(prospectId) : null;
    return this.evaluate('FIRST_MESSAGE', prospect, draft, null, trigger, this.deps.session.getStatus());
  }

  /** Evaluate the follow-up pre-send checks without sending (UI explanation). */
  async previewFollowUp(candidateId: number, trigger: SendTrigger = 'manual'): Promise<PreSendDecision> {
    const candidate = this.deps.followUps.get(candidateId);
    const prospect = candidate ? this.deps.prospects.get(candidate.prospectId) : null;
    const draft = candidate ? this.deps.messages.currentFollowUpDraft(candidate.id) : null;
    return this.evaluate('FOLLOW_UP', prospect, draft, candidate, trigger, this.deps.session.getStatus());
  }

  async sendFirstMessage(prospectId: number, trigger: SendTrigger): Promise<FirstMessageSendResult> {
    return this.run('FIRST_MESSAGE', trigger, (): LoadedJob => {
      const prospect = this.deps.prospects.get(prospectId);
      if (!prospect) return { error: this.blocked('FIRST_MESSAGE', prospectId, null, 'PROSPECT_NOT_FOUND', BLOCK_MESSAGE.PROSPECT_NOT_FOUND, trigger, null) };
      return { job: { mode: 'FIRST_MESSAGE', prospect, message: this.deps.messages.currentFirstMessage(prospectId), candidate: null } };
    });
  }

  async sendFollowUp(candidateId: number, trigger: SendTrigger): Promise<FirstMessageSendResult> {
    return this.run('FOLLOW_UP', trigger, (): LoadedJob => {
      const candidate = this.deps.followUps.get(candidateId);
      if (!candidate) return { error: this.blocked('FOLLOW_UP', 0, null, 'PROSPECT_NOT_FOUND', 'Follow-up candidate not found.', trigger, null) };
      const prospect = this.deps.prospects.get(candidate.prospectId);
      if (!prospect) return { error: this.blocked('FOLLOW_UP', candidate.prospectId, null, 'PROSPECT_NOT_FOUND', BLOCK_MESSAGE.PROSPECT_NOT_FOUND, trigger, null) };
      return { job: { mode: 'FOLLOW_UP', prospect, message: this.deps.messages.currentFollowUpDraft(candidate.id), candidate } };
    });
  }

  /**
   * Send the drafted automatic reply for one inbound message, through exactly
   * the same guarded path as a first message or a follow-up: same lock, same
   * pre-send policy, same stabilised composer, same CONFIRMED / BLOCKED /
   * FAILED / UNCERTAIN semantics. There is no reply-specific click path.
   */
  async sendReply(replyCandidateId: number, trigger: SendTrigger): Promise<FirstMessageSendResult> {
    // A reply after the contact responded needs an operator's approval: an automatic trigger is refused before the
    // lock, the session check or the browser are touched (the pre-send policy refuses it again on its own).
    if (trigger !== 'manual') {
      const candidate = this.deps.replies.get(replyCandidateId);
      return this.blocked('REPLY', candidate?.prospectId ?? 0, null, 'REPLY_REQUIRES_APPROVAL', BLOCK_MESSAGE.REPLY_REQUIRES_APPROVAL, trigger, null);
    }
    return this.run('REPLY', trigger, (): LoadedJob => {
      const replyCandidate = this.deps.replies.get(replyCandidateId);
      if (!replyCandidate) return { error: this.blocked('REPLY', 0, null, 'PROSPECT_NOT_FOUND', 'Reply candidate not found.', trigger, null) };
      const prospect = this.deps.prospects.get(replyCandidate.prospectId);
      if (!prospect) return { error: this.blocked('REPLY', replyCandidate.prospectId, null, 'PROSPECT_NOT_FOUND', BLOCK_MESSAGE.PROSPECT_NOT_FOUND, trigger, null) };
      const draft = replyCandidate.draftMessageId ? this.deps.messages.get(replyCandidate.draftMessageId) : null;
      return { job: { mode: 'REPLY', prospect, message: draft, candidate: null, replyCandidate } };
    });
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
    const mode: SendMode = message.messageType === 'followup' ? 'FOLLOW_UP' : message.messageType === 'reply' ? 'REPLY' : 'FIRST_MESSAGE';
    const candidate = mode === 'FOLLOW_UP' && message.candidateId ? this.deps.followUps.get(message.candidateId) : null;
    // A reply's link to the inbound it answers lives on the reply candidate (draft_message_id), not on the message row.
    const replyCandidate = mode === 'REPLY' ? this.deps.replies.byDraftMessage(messageId) : null;
    const nowIso = this.now().toISOString();
    const who = prospect.fullName || prospect.linkedinProfileUrl;
    const what = mode === 'FOLLOW_UP' ? 'follow-up' : mode === 'REPLY' ? 'reply' : 'first message';
    const metadata = { prospectId: prospect.id, messageId, resolution, mode, replyCandidateId: replyCandidate?.id ?? null };
    if (resolution === 'sent') {
      this.applyConfirmed({ mode, prospect, message, candidate, replyCandidate }, message.submittedAt ?? nowIso, nowIso, null);
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_UNCERTAIN_RESOLVED, `Operator confirmed the uncertain ${what} to ${who} was delivered; it now counts as sent.`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata
      });
    } else {
      this.deps.messages.markFailed(messageId, 'MANUAL_NOT_SENT', 'Operator checked LinkedIn: the message was not delivered.');
      if (candidate) this.deps.followUps.setStatus(candidate.id, 'FAILED', 'Operator confirmed the message was not delivered.');
      if (replyCandidate) this.deps.replies.setStatus(replyCandidate.id, 'FAILED', 'Operator confirmed the reply was not delivered.');
      this.deps.prospects.recordAction(prospect.id, OUTREACH_ACTIONS.FIRST_MESSAGE_UNCERTAIN_RESOLVED, nowIso);
      this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_UNCERTAIN_RESOLVED, `Operator confirmed the uncertain ${what} to ${who} was NOT delivered; it may be regenerated or sent again.`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata
      });
    }
    const updated = this.deps.messages.get(messageId);
    if (!updated) throw new NotFoundError(`Message #${messageId} was not found.`);
    return updated;
  }

  // ---------------------------------------------------------------------------

  private async run(mode: SendMode, trigger: SendTrigger, load: () => LoadedJob): Promise<FirstMessageSendResult> {
    const startedAt = this.now().toISOString();
    const release = this.deps.lock.tryAcquire(`${trigger}:${mode}`);
    if (!release) {
      const reason: SendBlockReason = this.deps.lock.currentHolder?.startsWith('sync') ? 'BROWSER_BUSY' : 'SEND_IN_PROGRESS';
      return this.blocked(mode, 0, null, reason, BLOCK_MESSAGE[reason], trigger, null);
    }
    try {
      const loaded = load();
      if ('error' in loaded) return loaded.error;
      const { prospect, candidate } = loaded.job;
      const replyCandidate = loaded.job.replyCandidate ?? null;
      const draft = loaded.job.message;

      // Live LinkedIn re-check (never opens the browser; applies the pause policy on challenges).
      const session = await this.deps.session.verifyForAutomation();
      const decision = this.evaluate(mode, prospect, draft, candidate, trigger, session, true, replyCandidate);
      if (!decision.allowed || !draft) {
        const reason = decision.reason ?? 'DRAFT_NOT_SENDABLE';
        if (draft) this.deps.messages.markBlocked(draft.id, reason, decision.message);
        // Recorded history contradicts the prospect's "never contacted" stage: deterministic, so park it for review.
        if (mode === 'FIRST_MESSAGE' && reason === 'RECORDED_HISTORY_EXISTS') this.flagForReview(prospect, reason, decision.message, trigger, mode);
        return this.blocked(mode, prospect.id, draft?.id ?? null, reason, decision.message, trigger, session.state, startedAt);
      }

      const urlCheck = normalizeLinkedInProfileUrl(prospect.linkedinProfileUrl);
      if (!urlCheck.ok) {
        this.deps.messages.markBlocked(draft.id, 'INVALID_PROFILE_URL', BLOCK_MESSAGE.INVALID_PROFILE_URL);
        return this.blocked(mode, prospect.id, draft.id, 'INVALID_PROFILE_URL', BLOCK_MESSAGE.INVALID_PROFILE_URL, trigger, session.state, startedAt);
      }
      if (!this.deps.messages.markSending(draft.id)) {
        return this.blocked(mode, prospect.id, draft.id, 'DRAFT_NOT_SENDABLE', BLOCK_MESSAGE.DRAFT_NOT_SENDABLE, trigger, session.state, startedAt);
      }

      const job: SendJob = { mode, prospect, message: draft, candidate, replyCandidate };
      const who = prospect.fullName || prospect.linkedinProfileUrl;
      const startedAction = mode === 'FOLLOW_UP' ? OUTREACH_ACTIONS.FOLLOWUP_SEND_STARTED : mode === 'REPLY' ? OUTREACH_ACTIONS.REPLY_SEND_STARTED : OUTREACH_ACTIONS.FIRST_MESSAGE_SEND_STARTED;
      const what = mode === 'FOLLOW_UP' ? `follow-up (stage ${draft.stage})` : mode === 'REPLY' ? 'automatic reply' : `first message v${draft.version}`;
      this.deps.activity.info('linkedin', startedAction, `Sending ${what} to ${who} (${trigger}).`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { prospectId: prospect.id, messageId: draft.id, candidateId: candidate?.id ?? null, trigger, mode, fingerprint: draft.sendFingerprint }
      });

      let result: LinkedInSendResult;
      try {
        result = await this.deps.provider.sendMessage(
          { profileUrl: urlCheck.value.url, expectedFullName: prospect.fullName, expectedFirstName: prospect.firstName },
          draft.messageText,
          draft.sendFingerprint ?? '',
          {
            mode,
            expectedLastOutboundText: mode === 'FOLLOW_UP' ? (candidate?.lastOutboundText ?? this.deps.messages.lastConfirmedOutbound(prospect.id)?.messageText ?? null) : null,
            // REPLY: the frozen inbound this draft answers. The provider refuses to send if it is no longer the last message.
            expectedLastInboundText: mode === 'REPLY' ? (replyCandidate?.inboundText ?? null) : null
          }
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

      return this.persistOutcome(job, result, trigger, startedAt);
    } finally {
      release();
    }
  }

  private evaluate(
    mode: SendMode,
    prospect: ProspectRecord | null,
    draft: MessageRecord | null,
    candidate: FollowUpCandidate | null,
    trigger: SendTrigger,
    session: ReturnType<LinkedInSessionService['getStatus']>,
    lockHeldByUs = false,
    replyCandidate: ReplyCandidate | null = null
  ): PreSendDecision {
    const now = this.now();
    const ramp = this.deps.dailyCounter.getStatus(now);
    const counter = this.deps.counters.get(ramp.businessDate);
    const s = this.deps.settings.getAll();
    const lastAttempt = latestIso(counter?.last_send_attempt_at ?? null, counter?.last_message_sent_at ?? null);

    let followUp: PreSendDecision | null = null;
    let reply: PreSendDecision | null = null;
    let unansweredInbound = false;
    if (mode === 'REPLY' && prospect) {
      // A reply needs a live unanswered inbound. The database view is checked here; the live thread is checked again
      // inside the provider immediately before anything is typed.
      const lastOut = this.deps.messages.lastConfirmedOutbound(prospect.id);
      const lastIn = this.deps.messages.lastInbound(prospect.id);
      unansweredInbound = Boolean(lastIn && (!lastOut || Date.parse(lastIn.sentAt ?? lastIn.createdAt) > Date.parse(lastOut.sentAt ?? lastOut.createdAt)));
      if (!replyCandidate) reply = { allowed: false, reason: 'NO_DRAFT', message: 'No reply candidate.' };
      else if (!['DRAFTED', 'FAILED'].includes(replyCandidate.status)) reply = { allowed: false, reason: 'DRAFT_NOT_SENDABLE', message: `The reply candidate is ${replyCandidate.status}; only a DRAFTED reply can be sent.` };
      else if (this.deps.replies.isHandled(prospect.id, replyCandidate.inboundFingerprint)) reply = { allowed: false, reason: 'INBOUND_ALREADY_ANSWERED', message: BLOCK_MESSAGE.INBOUND_ALREADY_ANSWERED };
      else reply = { allowed: true, reason: null, message: 'Reply candidate is eligible.' };
    }
    if (mode === 'FOLLOW_UP' && prospect) {
      const lastOut = this.deps.messages.lastConfirmedOutbound(prospect.id);
      const lastIn = this.deps.messages.lastInbound(prospect.id);
      unansweredInbound = Boolean(lastIn && (!lastOut || Date.parse(lastIn.sentAt ?? lastIn.createdAt) > Date.parse(lastOut.sentAt ?? lastOut.createdAt)));
      const connection = this.deps.connections.getByProspect(prospect.id);
      const decision = evaluateFollowUp({
        followUpEnabled: s.followUpEnabled,
        followUpRequireApproval: this.deps.approvalRequiredFor?.(prospect.id) ?? s.followUpRequireApproval,
        minimumHoursAfterOutbound: s.followUpMinimumHoursAfterOutbound,
        maximumAttempts: s.followUpMaximumAttempts,
        now,
        conversationState: connection?.conversationState ?? (prospect.conversationStage > 0 ? 'OUTBOUND_NO_REPLY' : 'NEVER_CONTACTED'),
        doNotContact: prospect.doNotContact || Boolean(connection?.doNotContact),
        requiresReview: prospect.requiresReview,
        lastOutboundAt: candidate?.lastOutboundAt ?? lastOut?.sentAt ?? null,
        lastInboundAt: lastIn?.sentAt ?? candidate?.lastInboundAt ?? null,
        sentFollowUps: priorFollowUpCount({ appSentFollowUps: this.deps.followUps.sentCount(prospect.id), confirmedOutboundMessages: this.deps.messages.countConfirmedOutbound(prospect.id), conversationStage: prospect.conversationStage }),
        duplicateStageCandidate: false,
        uncertainPending: this.deps.followUps.hasUncertain(prospect.id),
        // Manual "Send now" and the scheduler alike: a contact who has ever replied is never sent a no-reply follow-up.
        inboundMessageCount: this.deps.messages.countInbound(prospect.id),
        trigger
      });
      followUp = { allowed: decision.eligible, reason: decision.reason, message: decision.message };
      if (!candidate) followUp = { allowed: false, reason: 'NO_DRAFT', message: 'No follow-up candidate.' };
      else if (!['DRAFTED', 'FAILED'].includes(candidate.status)) followUp = { allowed: false, reason: 'FOLLOWUP_NOT_ELIGIBLE', message: `The candidate is ${candidate.status}; only DRAFTED candidates can be sent.` };
    }

    return evaluatePreSend({
      mode,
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
      prospect: prospect ? { status: prospect.status, conversationStage: prospect.conversationStage, doNotContact: prospect.doNotContact, requiresReview: prospect.requiresReview } : null,
      unansweredInbound,
      followUp: followUp ? { eligible: followUp.allowed, reason: followUp.reason, message: followUp.message } : null,
      reply: reply ? { eligible: reply.allowed, reason: reply.reason, message: reply.message } : null,
      draft: draft ? { status: draft.status, fingerprint: draft.sendFingerprint } : null,
      hasConfirmedFirstMessage: prospect ? this.deps.messages.hasConfirmedFirstMessage(prospect.id) : false,
      recordedHistoryCount: mode === 'FIRST_MESSAGE' && prospect ? this.deps.messages.countRecordedHistory(prospect.id) : 0,
      hasUncertainFirstMessage: prospect ? this.deps.messages.hasOutboundInSendPath(prospect.id) && !(draft && draft.status === 'sending') : false,
      duplicateFingerprintExists: draft?.sendFingerprint ? this.deps.messages.findSentWithFingerprint(draft.sendFingerprint, draft.id) !== null : false,
      sendInProgress: lockHeldByUs ? false : this.deps.lock.isLocked,
      schedulerHalted: this.deps.isSchedulerHalted?.() ?? false,
      trigger,
      campaignStatus: prospect ? (this.deps.campaignForProspect?.(prospect.id)?.status ?? null) : null
    });
  }

  private persistOutcome(job: SendJob, result: LinkedInSendResult, trigger: SendTrigger, startedAt: string): FirstMessageSendResult {
    const { mode, prospect, message: draft, candidate, replyCandidate } = job;
    const nowIso = this.now().toISOString();
    const base = { prospectId: prospect.id, messageId: draft.id, trigger, mode, at: nowIso, accountState: result.accountState } as const;
    const who = prospect.fullName || prospect.linkedinProfileUrl;
    const label = mode === 'FOLLOW_UP' ? 'Follow-up' : mode === 'REPLY' ? 'Automatic reply' : 'First message';
    const campaign = this.deps.campaignForProspect?.(prospect.id) ?? null;
    const meta = {
      prospectId: prospect.id,
      messageId: draft.id,
      candidateId: candidate?.id ?? null,
      trigger,
      mode,
      code: result.code,
      accountState: result.accountState,
      startedAt,
      lockHolder: this.deps.lock.currentHolder,
      campaignId: campaign?.id ?? null,
      campaignStatus: campaign?.status ?? null,
      schedulerHalted: this.deps.isSchedulerHalted?.() ?? false,
      ...(result.trace ? { trace: result.trace } : {})
    };
    const A = OUTREACH_ACTIONS;
    const actions = mode === 'FOLLOW_UP'
      ? { sent: A.FOLLOWUP_SENT, failed: A.FOLLOWUP_FAILED, uncertain: A.FOLLOWUP_UNCERTAIN }
      : mode === 'REPLY'
        ? { sent: A.REPLY_SENT, failed: A.REPLY_FAILED, uncertain: A.REPLY_UNCERTAIN }
        : { sent: A.FIRST_MESSAGE_SENT, failed: A.FIRST_MESSAGE_FAILED, uncertain: A.FIRST_MESSAGE_UNCERTAIN };

    switch (result.outcome) {
      case 'CONFIRMED': {
        const ramp = this.applyConfirmed(job, result.submittedAt, result.confirmedAt, result.threadUrl);
        this.deps.activity.info('linkedin', actions.sent, `${label} to ${who} sent and confirmed (${trigger}). ${ramp.messagesSentToday}/${ramp.dailyMessageLimit} outbound today.`, {
          entityType: 'prospect',
          entityId: String(prospect.id),
          metadata: { ...meta, messagesSentToday: ramp.messagesSentToday, dailyMessageLimit: ramp.dailyMessageLimit, stage: draft.stage }
        });
        if (ramp.remainingMessagesToday <= 0) {
          this.deps.activity.warning('linkedin', A.DAILY_LIMIT_REACHED, `Daily outbound limit reached (${ramp.dailyMessageLimit}) for ${ramp.businessDate}. No more sends today.`, {
            metadata: { businessDate: ramp.businessDate, dailyMessageLimit: ramp.dailyMessageLimit }
          });
        }
        return { ...base, outcome: 'CONFIRMED', code: 'CONFIRMED', message: result.message };
      }
      case 'FAILED': {
        this.deps.messages.markFailed(draft.id, result.code, result.message);
        if (candidate) this.deps.followUps.setStatus(candidate.id, 'FAILED', `${result.code}: ${result.message}`);
        if (replyCandidate) {
          this.deps.replies.incrementAttempts(replyCandidate.id);
          this.deps.replies.setStatus(replyCandidate.id, 'FAILED', `${result.code}: ${result.message}`);
        }
        this.deps.prospects.recordAction(prospect.id, actions.failed, nowIso);
        this.deps.activity.error('linkedin', actions.failed, `${label} to ${who} failed (${result.code}): ${result.message}`, { entityType: 'prospect', entityId: String(prospect.id), metadata: meta });
        if (PERMANENT_FAILURE_CODES.has(result.code)) {
          const why = `${result.code}: ${result.message} Not retried automatically; check the profile on LinkedIn.`;
          if (candidate) this.deps.followUps.setStatus(candidate.id, 'REQUIRES_REVIEW', why);
          if (replyCandidate) this.deps.replies.setStatus(replyCandidate.id, 'REQUIRES_REVIEW', why);
          this.flagForReview(prospect, result.code, result.message, trigger, mode);
        }
        this.maybeLogSendPaused(result.accountState, who);
        return { ...base, outcome: 'FAILED', code: result.code, message: result.message };
      }
      case 'UNCERTAIN': {
        const ramp = this.deps.dailyCounter.getStatus(this.now());
        this.deps.messages.markUncertain(draft.id, result.code, result.message, result.submittedAt);
        this.deps.counters.recordUncertainSend(ramp.businessDate, result.submittedAt);
        if (candidate) {
          this.deps.followUps.incrementAttempts(candidate.id);
          this.deps.followUps.setStatus(candidate.id, 'UNCERTAIN', `${result.code}: ${result.message}`);
        }
        if (replyCandidate) {
          // Terminal: the reply may have been delivered, so it is never retried and never re-drafted.
          this.deps.replies.incrementAttempts(replyCandidate.id);
          this.deps.replies.setStatus(replyCandidate.id, 'UNCERTAIN', `${result.code}: ${result.message}`);
        }
        this.deps.prospects.recordAction(prospect.id, actions.uncertain, nowIso);
        this.deps.activity.warning('linkedin', actions.uncertain, `${label} to ${who} is UNCERTAIN (${result.code}): ${result.message} Check LinkedIn manually and resolve it; it will not be retried automatically.`, {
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
        this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.SEND_TRACE, `${label} to ${who} blocked in the browser path (${code}); ${result.trace?.length ?? 0} trace step(s) recorded.`, {
          entityType: 'prospect',
          entityId: String(prospect.id),
          metadata: meta
        });
        if (mode === 'FIRST_MESSAGE' && VERIFICATION_BLOCK_CODES.has(code)) this.flagForReview(prospect, code, result.message, trigger, mode);
        if (mode === 'FOLLOW_UP' && candidate) this.handleFollowUpBlock(prospect, candidate, draft, code, result, trigger);
        if (mode === 'REPLY' && replyCandidate) this.handleReplyBlock(prospect, replyCandidate, draft, code, result, trigger);
        return this.blocked(mode, prospect.id, draft.id, code, result.message, trigger, result.accountState, startedAt);
      }
    }
  }

  private applyConfirmed(job: SendJob, sentAt: string, confirmedAt: string, threadUrl: string | null): ReturnType<DailyCounterService['getStatus']> {
    const { mode, prospect, message: draft, candidate, replyCandidate } = job;
    const ramp = this.deps.dailyCounter.getStatus(this.now());
    const businessDate = toBusinessDate(new Date(sentAt), ramp.businessTimezone);
    this.deps.messages.markSent(draft.id, { sentAt, confirmedAt, businessDate });
    const campaign = this.deps.campaignForProspect?.(prospect.id);
    if (campaign) this.deps.assignMessageToCampaign?.(draft.id, campaign.id);
    this.deps.counters.ensure(businessDate, ramp.currentRampDay, ramp.dailyMessageLimit);
    this.deps.counters.recordConfirmedSend(businessDate, sentAt);
    const conversation = this.deps.conversations.ensureForProspect(prospect.id);
    // Stage = number of confirmed outbound messages; never lowered, never advanced by anything but CONFIRMED.
    const stage = Math.max(prospect.conversationStage, draft.stage > 0 ? draft.stage : 1, this.deps.messages.countConfirmedOutbound(prospect.id));
    this.deps.conversations.markOutboundSent(conversation.id, stage, sentAt, threadUrl);
    this.deps.prospects.setStage(prospect.id, stage);
    this.deps.prospects.setStatus(prospect.id, 'messaged');
    this.deps.prospects.recordAction(prospect.id, mode === 'FOLLOW_UP' ? OUTREACH_ACTIONS.FOLLOWUP_SENT : mode === 'REPLY' ? OUTREACH_ACTIONS.REPLY_SENT : OUTREACH_ACTIONS.FIRST_MESSAGE_SENT, confirmedAt);
    if (candidate) {
      this.deps.followUps.incrementAttempts(candidate.id);
      this.deps.followUps.setStatus(candidate.id, 'SENT', null);
    }
    if (replyCandidate) {
      // The inbound is now answered: terminal SENT, so it can never collect a second automatic reply.
      this.deps.replies.incrementAttempts(replyCandidate.id);
      this.deps.replies.setStatus(replyCandidate.id, 'SENT', null);
      // The conversation no longer has an unread reply waiting for the operator.
      this.deps.conversations.applyHistory(conversation.id, { stage, lastMessageAt: sentAt, lastInboundAt: replyCandidate.inboundAt, unreadReply: false, status: 'awaiting_reply', threadId: threadUrl });
    }
    const connection = this.deps.connections.getByProspect(prospect.id);
    if (connection) this.deps.connections.setStateAndAction(connection.id, 'OUTBOUND_NO_REPLY', 'followup_candidate', `Outbound stage ${stage} confirmed by the app on ${businessDate}.`);
    return this.deps.dailyCounter.getStatus(this.now());
  }

  /**
   * Follow-up specific handling of a browser-path block. The live settled
   * thread is authoritative:
   *  - INBOUND_SINCE_DRAFT / CONVERSATION_ADVANCED: the conversation moved on
   *    after the draft (a reply, or a message the operator sent by hand). The
   *    stale draft and candidate are expired - never sent later - and the
   *    thread the provider observed is pushed through the normal
   *    classification routing, so a reply lands in WAITING_FOR_APPROVAL and a
   *    newer outbound becomes the new stage (a fresh candidate is created when
   *    it is due). Nothing is flagged for review: this is routine.
   *  - PROSPECT_HAS_REPLIED: the live thread holds an inbound message the
   *    database did not know about yet (anywhere in the thread, not only at the
   *    end). Same routing: the draft is withdrawn and the observed thread is
   *    imported, after which the database-level gate keeps the contact out of
   *    the no-reply sequence permanently.
   *  - other deterministic verification contradictions (mismatch, empty
   *    thread, foreign composer text, bad URL): parked exactly like a first
   *    message - candidate REQUIRES_REVIEW and prospect requiresReview - so the
   *    scheduler stops retrying it.
   *  Transient blocks (state UNKNOWN, busy browser, pacing, hours, unsettled
   *  history) stay retryable.
   */
  private handleFollowUpBlock(prospect: ProspectRecord, candidate: FollowUpCandidate, draft: MessageRecord, code: SendBlockReason, result: LinkedInSendResult, trigger: SendTrigger): void {
    const who = prospect.fullName || prospect.linkedinProfileUrl;
    if (code === 'INBOUND_SINCE_DRAFT' || code === 'CONVERSATION_ADVANCED' || code === 'PROSPECT_HAS_REPLIED') {
      this.deps.messages.markSuperseded(draft.id);
      this.deps.followUps.setStatus(candidate.id, 'SKIPPED', `${code}: ${result.message}`);
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.FOLLOWUP_SUPERSEDED, `Follow-up to ${who} withdrawn before sending (${code}): ${result.message}`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { prospectId: prospect.id, candidateId: candidate.id, messageId: draft.id, code, trigger, observedMessages: result.outcome === 'BLOCKED' ? (result.observedThread?.length ?? null) : null }
      });
      if (result.outcome === 'BLOCKED' && result.observedThread && this.deps.reclassifyFromThread) {
        this.deps.reclassifyFromThread(prospect.id, result.observedThread, result.threadUrl ?? null);
      }
      return;
    }
    // Automated attempts are bounded: a deterministic contradiction parks the candidate and prospect so the scheduler
    // does not retry it every cycle. A manual attempt keeps its per-attempt block code for the operator to act on.
    if (trigger === 'scheduler' && VERIFICATION_BLOCK_CODES.has(code)) {
      this.deps.followUps.setStatus(candidate.id, 'REQUIRES_REVIEW', `${code}: ${result.message}`);
      this.flagForReview(prospect, code, result.message, trigger, 'FOLLOW_UP');
    }
  }

  /**
   * Reply-specific handling of a browser-path block. The live settled thread is
   * authoritative, exactly as for follow-ups:
   *  - INBOUND_ALREADY_ANSWERED: the conversation ends with an outbound message,
   *    so this inbound has been answered - typically because the operator
   *    replied on LinkedIn by hand. This is THE reconciliation path for the
   *    replies that were already waiting in the UI: the candidate is closed as
   *    SKIPPED (handled), the observed thread is pushed through the normal
   *    classification routing, nothing is sent and nothing is flagged.
   *  - INBOUND_SUPERSEDED: a newer inbound arrived after drafting; the frozen
   *    draft is withdrawn and a fresh candidate will be detected for the new
   *    message on a later cycle.
   *  - deterministic contradictions (recipient/thread mismatch, empty thread):
   *    parked REQUIRES_REVIEW so nothing retries them automatically.
   *  - transient blocks (unsettled history, composer instability, state
   *    unknown, pacing) leave the candidate DRAFTED and retryable.
   */
  private handleReplyBlock(prospect: ProspectRecord, replyCandidate: ReplyCandidate, draft: MessageRecord, code: SendBlockReason, result: LinkedInSendResult, trigger: SendTrigger): void {
    const who = prospect.fullName || prospect.linkedinProfileUrl;
    const observed = result.outcome === 'BLOCKED' ? (result.observedThread ?? null) : null;
    if (code === 'INBOUND_ALREADY_ANSWERED' || code === 'INBOUND_SUPERSEDED') {
      this.deps.messages.markSuperseded(draft.id);
      this.deps.replies.setStatus(replyCandidate.id, 'SKIPPED', `${code}: ${result.message}`);
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.REPLY_SKIPPED, `Automatic reply to ${who} withdrawn before sending (${code}): ${result.message}`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { prospectId: prospect.id, replyCandidateId: replyCandidate.id, messageId: draft.id, code, trigger, observedMessages: observed?.length ?? null }
      });
      if (observed && this.deps.reclassifyFromThread) {
        this.deps.reclassifyFromThread(prospect.id, observed, result.outcome === 'BLOCKED' ? (result.threadUrl ?? null) : null);
      }
      return;
    }
    if (VERIFICATION_BLOCK_CODES.has(code)) {
      this.deps.replies.setStatus(replyCandidate.id, 'REQUIRES_REVIEW', `${code}: ${result.message}`);
      this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.REPLY_NEEDS_REVIEW, `Automatic reply to ${who} parked for review (${code}): ${result.message}`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { prospectId: prospect.id, replyCandidateId: replyCandidate.id, code, trigger }
      });
    }
  }

  /**
   * A verification block means what LinkedIn showed contradicts the prospect's
   * record (an existing thread for a "first" message, a different recipient,
   * foreign composer text, a follow-up whose thread does not match). Retrying
   * cannot change that: the draft stays a draft, the prospect is parked as
   * NEEDS_REVIEW (requires_review) and leaves every automatic send list until
   * the operator reviews it (e.g. "Mark eligible" after checking the thread).
   * Transient blocks (state UNKNOWN, busy browser, pacing, hours) are not
   * flagged and remain retryable by the normal cycle. Follow-ups are
   * approval-gated operator sends and keep their per-attempt block codes.
   */
  private flagForReview(prospect: ProspectRecord, code: SendResultCode, message: string, trigger: SendTrigger, mode: SendMode): void {
    if (prospect.requiresReview) return;
    const reason = `${code} at send time (${mode}): ${message}`;
    this.deps.prospects.setRequiresReview(prospect.id, true, reason);
    this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.PROSPECT_FLAGGED_FOR_REVIEW, `${prospect.fullName || prospect.linkedinProfileUrl} flagged for manual review: ${code} during a ${trigger} ${mode === 'FOLLOW_UP' ? 'follow-up' : 'first-message'} attempt. It will not be retried automatically.`, {
      entityType: 'prospect',
      entityId: String(prospect.id),
      metadata: { prospectId: prospect.id, code, mode, trigger }
    });
  }

  private blocked(mode: SendMode, prospectId: number, messageId: number | null, reason: SendBlockReason, message: string, trigger: SendTrigger, accountState: FirstMessageSendResult['accountState'], startedAt?: string): FirstMessageSendResult {
    const nowIso = this.now().toISOString();
    const action = mode === 'FOLLOW_UP' ? OUTREACH_ACTIONS.FOLLOWUP_BLOCKED : OUTREACH_ACTIONS.FIRST_MESSAGE_SEND_BLOCKED;
    if (prospectId && this.deps.prospects.get(prospectId)) this.deps.prospects.recordAction(prospectId, action, nowIso);
    this.deps.activity.warning('linkedin', action, `Send blocked for prospect #${prospectId} (${trigger}, ${mode}): ${reason} - ${message}`, {
      entityType: prospectId ? 'prospect' : null,
      entityId: prospectId ? String(prospectId) : null,
      metadata: { prospectId, messageId, trigger, mode, reason, startedAt: startedAt ?? nowIso, accountState }
    });
    return { outcome: 'BLOCKED', mode, code: reason, message, prospectId, messageId, accountState, trigger, at: nowIso };
  }

  private maybeLogSendPaused(state: FirstMessageSendResult['accountState'], who: string): void {
    if (state && isChallengeState(state)) {
      this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.LINKEDIN_SEND_PAUSED, `LinkedIn showed ${state} while sending to ${who}. Sending is paused until the challenge is resolved and the connection re-checked.`, {
        metadata: { state }
      });
    }
  }
}

/** Backwards-compatible alias (Phase 3 name). */
export { OutboundSendService as FirstMessageSendService };

function latestIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

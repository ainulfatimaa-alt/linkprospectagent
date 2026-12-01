import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { ApprovalRepository } from '../database/repositories/approval.repository';
import type { ReplyCandidateRepository } from '../database/repositories/reply-candidate.repository';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { ConversationRepository } from '../database/repositories/conversation.repository';
import type { InboundReplyService } from '../replies/inbound-reply.service';
import type { OutboundSendService } from '../outreach/first-message-send.service';
import type { ApprovalActionResult, ApprovalChannel, ApprovalDetail, ApprovalListItem, ApprovalListQuery, ApprovalRecord, ApprovalStats, SuggestionStatus } from '../../shared/types/approvals';
import { SUGGESTION_FAILURE_LABEL, queuedMessage } from '../../shared/types/approvals';
import type { ReplyIntent } from '../../shared/types/replies';
import { classifyInbound } from '../replies/reply-intent';
import type { ReplyCandidate } from '../../shared/types/replies';
import type { FirstMessageSendResult, SendResultCode } from '../../shared/types/outreach';
import { computeSendFingerprint } from '../outreach/send-fingerprint';
import { normalizeLinkedInProfileUrl } from '../../shared/utils/linkedin-url';
import { toBusinessDate } from '../../shared/utils/time';
import { ConflictError, NotFoundError, ValidationError } from '../errors';
import type { MessageRecord } from '../../shared/types/outreach';

/** Meeting-automation drafts carry promptVersion "meeting-<kind>" (see MeetingService). */
function meetingKindOfMessage(msg: MessageRecord | null): string | null {
  const pv = (msg?.generation as { promptVersion?: string } | null | undefined)?.promptVersion;
  return pv && pv.startsWith('meeting-') ? pv.slice('meeting-'.length) : null;
}

/** LinkedIn's own limit for one message. */
export const MAX_REPLY_CHARS = 8000;

/**
 * Send results that mean "nothing reached LinkedIn, try again at the next
 * send slot": the approval keeps its decision and waits. Everything else is
 * final for that approval (a deterministic block, a failure or an uncertain
 * delivery) and is never retried without a person.
 */
export const TRANSIENT_SEND_CODES: ReadonlySet<SendResultCode> = new Set<SendResultCode>([
  'OUTSIDE_ACTIVE_HOURS',
  'DAILY_LIMIT_REACHED',
  'MINIMUM_DELAY_NOT_ELAPSED',
  'SEND_IN_PROGRESS',
  'BROWSER_BUSY',
  'BROWSER_CLOSED',
  'LINKEDIN_STATE_UNKNOWN',
  'LINKEDIN_NOT_CONNECTED',
  'CONVERSATION_HISTORY_UNCLEAR',
  'COMPOSER_UNSTABLE',
  'CAMPAIGN_NOT_RUNNING',
  'AUTOMATION_PAUSED',
  'SESSION_PAUSED',
  'SCHEDULER_HALTED'
]);

/** Automatic suggestion attempts per pass (each may make a few model calls). */
const AUTO_SUGGEST_PER_PASS = 3;

/**
 * Messages the rules deliberately keep away from the model: a suggestion is
 * only generated for them when the operator asks for one.
 */
const MANUAL_ONLY_INTENTS: ReadonlySet<ReplyIntent> = new Set<ReplyIntent>(['SENSITIVE', 'NEEDS_UNSUPPORTED_FACT', 'OPT_OUT_AMBIGUOUS', 'OPT_OUT']);

/** Reply candidates an approval can still act on. */
const LIVE_CANDIDATE = new Set(['CANDIDATE', 'DRAFTED', 'REQUIRES_REVIEW', 'FAILED']);

export interface ApprovalActor {
  /** Who decided: 'desktop' for the app, or a masked WhatsApp number. Never a secret. */
  by: string;
  channel: ApprovalChannel;
}

export interface ApprovalServiceDeps {
  approvals: ApprovalRepository;
  candidates: ReplyCandidateRepository;
  replies: InboundReplyService;
  messages: MessageRepository;
  prospects: ProspectRepository;
  conversations: ConversationRepository;
  sending: OutboundSendService;
  settings: SettingsService;
  activity: ActivityService;
  /** Whether an AI key is configured (suggestions can be generated at all). */
  aiConfigured?: () => boolean;
  /** Meeting drafts: why this text must not go out any more (offered time passed / taken, booking changed). Null = fine. */
  meetingProblem?: (replyCandidateId: number, text: string, edited: boolean) => Promise<string | null>;
  now?: () => Date;
}

type CreatedListener = (approval: ApprovalListItem) => void;

/**
 * Client approval for every reply to a contact who has responded. Nothing in
 * here sends on its own: an approval is created per reply candidate and draft
 * version, a person APPROVES it (sends the suggestion), EDITS it (sends their
 * exact text) or REJECTS it (nothing is ever sent for it), and only then is
 * the text handed to the one guarded LinkedIn send path
 * (OutboundSendService.sendReply), which re-verifies the recipient and the
 * live thread before anything is typed.
 *
 * Versioning: an approval is bound to one draft. A new suggestion cancels the
 * pending approval and opens a new one with a NEW code, so an APPROVE can
 * never authorize text the approver did not see. Idempotency: decisions and
 * the send claim are conditional UPDATEs (ApprovalRepository); a repeated or
 * concurrent command changes nothing.
 */
export class ApprovalService {
  private readonly now: () => Date;
  private readonly createdListeners: CreatedListener[] = [];
  /** Reply candidates with a suggestion request running (operator or automatic): one at a time per candidate. */
  private readonly generating = new Set<number>();
  private autoSuggesting = false;

  constructor(private readonly deps: ApprovalServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  onCreated(listener: CreatedListener): void {
    this.createdListeners.push(listener);
  }

  // ---------------------------------------------------------------------------
  // queue maintenance (database only)

  /**
   * Bring approvals in line with the reply queue: detect unanswered inbound
   * messages, open an approval for each live reply candidate at its current
   * draft version, cancel approvals whose conversation moved on or whose
   * suggestion was replaced, expire stale ones and pick up resolved deliveries.
   */
  sync(): { created: number; cancelled: number; expired: number } {
    this.deps.replies.ensureCandidates();
    let created = 0;
    let cancelled = 0;
    const s = this.deps.settings.getAll();
    const nowIso = this.now().toISOString();

    const live: ReplyCandidate[] = [];
    for (const status of ['CANDIDATE', 'DRAFTED', 'REQUIRES_REVIEW'] as const) live.push(...this.deps.candidates.listByStatus(status, 500));

    for (const c of live) {
      const history = this.deps.approvals.forCandidate(c.id);
      // A rejection is final for this inbound; an approval already decided / in flight is never shadowed by a new one.
      if (history.some((a) => a.status === 'rejected')) continue;
      if (history.some((a) => (a.status === 'approved' || a.status === 'edited') && (a.deliveryStatus === null || a.deliveryStatus === 'sending'))) continue;
      const desiredDraft = c.status === 'DRAFTED' ? c.draftMessageId : null;
      const pending = history.find((a) => a.status === 'pending' && a.deliveryStatus === null);
      if (pending && pending.draftMessageId === desiredDraft) continue;
      if (pending) {
        if (this.deps.approvals.close(pending.id, 'cancelled', 'Superseded by a newer suggestion; a new approval ID was issued.')) cancelled++;
        this.log('info', 'APPROVAL_CANCELLED', pending, 'superseded by a newer suggestion');
      } else if (history.some((a) => a.draftMessageId === desiredDraft)) {
        continue; // this exact version was already offered (expired / cancelled): never re-offer it on its own
      }
      const draftText = desiredDraft ? (this.deps.messages.get(desiredDraft)?.messageText ?? '') : '';
      const approval = this.deps.approvals.create({
        prospectId: c.prospectId,
        replyCandidateId: c.id,
        conversationId: c.conversationId,
        draftMessageId: desiredDraft,
        inboundFingerprint: c.inboundFingerprint,
        proposedContent: draftText,
        expiresAt: new Date(this.now().getTime() + s.approvalExpiryHours * 3_600_000).toISOString()
      });
      created++;
      this.log('info', 'APPROVAL_CREATED', approval, draftText ? 'AI suggestion waiting for approval' : 'no AI suggestion; the operator may write the reply');
      const item = this.toItem(approval);
      for (const listener of this.createdListeners) {
        try {
          listener(item);
        } catch {
          // A notification problem never affects the approval itself.
        }
      }
    }

    // Approvals whose conversation moved on (answered, superseded, opted out, sent elsewhere) can never send.
    for (const state of ['PENDING', 'APPROVED', 'EDITED'] as const) {
      for (const a of this.deps.approvals.listByState(state)) {
        const c = a.replyCandidateId ? this.deps.candidates.get(a.replyCandidateId) : null;
        if (!c || !LIVE_CANDIDATE.has(c.status)) {
          if (this.deps.approvals.close(a.id, 'cancelled', `The conversation moved on (${c ? c.status : 'reply removed'}${c?.statusReason ? `: ${c.statusReason}` : ''}); nothing will be sent.`)) {
            cancelled++;
            this.log('info', 'APPROVAL_CANCELLED', a, 'conversation moved on');
          }
        }
      }
    }

    const expired = this.expire(nowIso, s.approvalSendWindowHours);
    this.syncResolvedDeliveries();
    return { created, cancelled, expired };
  }

  /** Pending approvals past their expiry, and approved ones that could not be sent within the send window. */
  private expire(nowIso: string, sendWindowHours: number): number {
    let expired = 0;
    for (const a of this.deps.approvals.listByState('PENDING')) {
      if (a.expiresAt && a.expiresAt <= nowIso && this.deps.approvals.close(a.id, 'expired', 'Not decided before it expired; nothing was sent.')) {
        expired++;
        this.log('warning', 'APPROVAL_EXPIRED', a, 'expired without a decision');
      }
    }
    const windowMs = sendWindowHours * 3_600_000;
    for (const state of ['APPROVED', 'EDITED'] as const) {
      for (const a of this.deps.approvals.listByState(state)) {
        if (a.decidedAt && Date.parse(a.decidedAt) + windowMs <= Date.parse(nowIso) && this.deps.approvals.close(a.id, 'expired', `Approved but could not be sent within ${sendWindowHours} h (last: ${a.deliveryCode ?? 'no send slot'}); the text is now stale and will not be sent.`)) {
          expired++;
          this.log('warning', 'APPROVAL_EXPIRED', a, 'approved but not sent within the send window');
        }
      }
    }
    return expired;
  }

  /** An UNCERTAIN reply the operator resolved (resolveUncertain) closes its approval accordingly. */
  private syncResolvedDeliveries(): void {
    for (const a of this.deps.approvals.listByState('UNCERTAIN')) {
      const m = a.sentMessageId ? this.deps.messages.get(a.sentMessageId) : null;
      if (m?.status === 'sent') this.deps.approvals.setDelivery(a.id, 'sent', { code: 'RESOLVED_SENT', message: 'The operator confirmed the reply was delivered.', deliveredAt: m.sentAt ?? this.now().toISOString() });
      if (m?.status === 'failed') this.deps.approvals.setDelivery(a.id, 'failed', { code: 'RESOLVED_NOT_SENT', message: 'The operator confirmed the reply was not delivered.' });
    }
  }

  /**
   * After a restart: an approval left 'sending' means the process stopped
   * inside the send. If its message never entered the send path, nothing was
   * clicked and it simply waits again; otherwise it is UNCERTAIN (the message
   * row was already marked uncertain by the app's interrupted-send recovery).
   */
  recoverAfterRestart(): void {
    for (const a of this.deps.approvals.listByState('SENDING')) {
      const m = a.sentMessageId ? this.deps.messages.get(a.sentMessageId) : null;
      if (m?.status === 'sent') this.deps.approvals.setDelivery(a.id, 'sent', { code: 'CONFIRMED', message: 'Delivered before the app stopped.', deliveredAt: m.sentAt });
      else if (!m || m.status === 'draft' || m.status === 'failed') this.deps.approvals.releaseClaim(a.id, 'APP_RESTARTED', 'The app stopped before this reply entered the send path; it waits for the next send slot.');
      else {
        this.deps.approvals.setDelivery(a.id, 'uncertain', { code: 'APP_RESTARTED_DURING_SEND', message: 'The app stopped while this reply was being sent; check LinkedIn and resolve it. It is never retried automatically.' });
        this.log('warning', 'APPROVAL_SEND_UNCERTAIN', a, 'the app stopped during the send');
      }
    }
  }

  // ---------------------------------------------------------------------------
  // reading

  list(query: ApprovalListQuery = {}): { items: ApprovalListItem[]; total: number } {
    const page = this.deps.approvals.list(query);
    return { items: page.items.map((a) => this.toItem(a)), total: page.total };
  }

  detail(id: number): ApprovalDetail {
    const item = this.toItem(this.require(id));
    const conversation = item.prospectId
      ? this.deps.messages
          .listHistory(item.prospectId)
          .filter((m) => m.messageText.trim().length > 0)
          .map((m) => ({ direction: m.direction === 'inbound' ? ('inbound' as const) : ('outbound' as const), text: m.messageText, sentAt: m.sentAt }))
          .slice(-12)
      : [];
    return { ...item, conversation };
  }

  getByCode(code: string): ApprovalRecord | null {
    return this.deps.approvals.getByCode(code);
  }

  /** Pending approvals not yet delivered to WhatsApp (sent when WhatsApp (re)connects). */
  unnotifiedPending(): ApprovalListItem[] {
    return this.deps.approvals.listUnnotifiedPending().map((a) => this.toItem(a));
  }

  markNotified(id: number): void {
    this.deps.approvals.markNotified(id, this.now().toISOString());
  }

  stats(): ApprovalStats {
    const tz = this.deps.settings.get('businessTimezone');
    const today = toBusinessDate(this.now(), tz);
    const sentToday = this.deps.approvals.deliveredSince(new Date(this.now().getTime() - 48 * 3_600_000).toISOString()).filter((iso) => toBusinessDate(new Date(iso), tz) === today).length;
    return { ...this.deps.approvals.stats(), sentToday };
  }

  // ---------------------------------------------------------------------------
  // decisions

  /** APPROVE: send the AI suggestion exactly as shown. */
  async approve(id: number, actor: ApprovalActor): Promise<ApprovalActionResult> {
    const pending = this.require(id);
    await this.assertMeetingCurrent(pending, pending.proposedContent, false);
    const a = this.approveChecked(id, actor);
    return this.dispatch(a.id);
  }

  /**
   * Record an approval WITHOUT sending: the scheduler dispatches it in its
   * next paced send slot (hours, pacing, daily cap, campaign state and the
   * guarded send path all still apply). Used only by the meeting automation
   * after supervised acceptance, for the app's own meeting messages.
   */
  approveForScheduler(id: number, actor: ApprovalActor): ApprovalRecord {
    return this.approveChecked(id, actor);
  }

  /** Pending approvals whose suggestion is a meeting-automation draft (proposal, clarification, confirmation...). */
  pendingMeetingApprovals(): { approvalId: number; draftMessageId: number | null }[] {
    return this.deps.approvals
      .listByState('PENDING', 200)
      .filter((a) => a.draftMessageId && meetingKindOfMessage(this.deps.messages.get(a.draftMessageId)))
      .map((a) => ({ approvalId: a.id, draftMessageId: a.draftMessageId }));
  }

  /** Refuses (the approval stays pending) when a meeting message is out of date. */
  private async assertMeetingCurrent(a: ApprovalRecord, text: string, edited: boolean): Promise<void> {
    const why = a.replyCandidateId && this.deps.meetingProblem ? await this.deps.meetingProblem(a.replyCandidateId, text, edited) : null;
    if (why) throw new ConflictError(`${a.code}: ${why} Nothing was sent. Generate a new suggestion, or reject this one.`);
  }

  private approveChecked(id: number, actor: ApprovalActor): ApprovalRecord {
    const a = this.requireDecidable(id);
    if (!a.draftMessageId || !a.proposedContent.trim()) throw new ValidationError(`${a.code} has no AI suggestion to approve. Write the reply yourself (Edit) or generate a suggestion first.`);
    const c = this.requireLiveCandidate(a);
    if (c.status !== 'DRAFTED' || c.draftMessageId !== a.draftMessageId) {
      this.deps.approvals.close(a.id, 'cancelled', 'The suggestion changed after this approval was issued; a new approval ID will be issued.');
      throw new ConflictError(`${a.code} no longer matches the current suggestion; it was cancelled. Use the new approval ID.`);
    }
    const draft = this.deps.messages.get(a.draftMessageId);
    if (!draft || draft.messageText !== a.proposedContent || !['draft', 'failed'].includes(draft.status)) {
      throw new ConflictError(`${a.code}: the suggested text is no longer the sendable draft; nothing was sent.`);
    }
    this.assertStillUnanswered(a, c);
    if (!this.deps.approvals.decide(a.id, ['pending'], 'approved', { decidedBy: actor.by, channel: actor.channel, finalContent: a.proposedContent, sentMessageId: draft.id, at: this.now().toISOString() })) {
      throw new ConflictError(`${a.code} was already decided; nothing was changed.`);
    }
    this.log('info', 'APPROVAL_APPROVED', a, `approved via ${actor.channel}${actor.by === 'meeting-automation' ? ' (meeting automation, sent in the next paced slot)' : ''}`);
    return a;
  }

  /**
   * EDIT: the operator's replacement text is itself the approval. It is sent
   * EXACTLY as written (only surrounding whitespace is removed), never passed
   * through the model or the suggestion validator.
   */
  async edit(id: number, text: string, actor: ApprovalActor): Promise<ApprovalActionResult> {
    const body = text.replace(/^\s+|\s+$/g, '');
    if (!body) throw new ValidationError('The replacement message is empty.');
    if (body.length > MAX_REPLY_CHARS) throw new ValidationError(`The replacement message is longer than LinkedIn allows (${body.length}/${MAX_REPLY_CHARS} characters).`);
    await this.assertMeetingCurrent(this.require(id), body, true);
    const a = this.requireDecidable(id);
    const c = this.requireLiveCandidate(a);
    this.assertStillUnanswered(a, c);
    const prospect = this.deps.prospects.get(c.prospectId);
    if (!prospect) throw new NotFoundError(`Prospect #${c.prospectId} was not found.`);

    // The exact text becomes the candidate's sendable draft (the AI suggestion, if any, is withdrawn).
    const conversation = this.deps.conversations.ensureForProspect(prospect.id);
    const stage = Math.max(prospect.conversationStage, 1) + 1;
    const url = normalizeLinkedInProfileUrl(prospect.linkedinProfileUrl);
    const row = this.deps.messages.insertReplyDraft({
      prospectId: prospect.id,
      conversationId: conversation.id,
      stage,
      messageText: body,
      reasoningSummary: `Written by the operator (${actor.channel}) for ${a.code}.`,
      generation: { model: 'operator', promptVersion: 'operator-edit', approvalCode: a.code } as never,
      sendFingerprint: computeSendFingerprint({ prospectId: prospect.id, normalizedProfileUrl: url.ok ? url.value.url : prospect.linkedinProfileUrl, stage, messageText: body }),
      generatedByAi: false
    });
    if (!this.deps.approvals.decide(a.id, ['pending'], 'edited', { decidedBy: actor.by, channel: actor.channel, finalContent: body, sentMessageId: row.id, at: this.now().toISOString() })) {
      this.deps.messages.markSuperseded(row.id);
      throw new ConflictError(`${a.code} was already decided; your text was not sent.`);
    }
    if (c.draftMessageId && c.draftMessageId !== row.id) this.deps.messages.markSuperseded(c.draftMessageId);
    this.deps.candidates.attachDraft(c.id, row.id);
    this.log('info', 'APPROVAL_EDITED', a, `operator text approved via ${actor.channel} (${body.length} chars)`);
    return this.dispatch(a.id);
  }

  /** REJECT: nothing is ever sent for this approval or this inbound message. */
  reject(id: number, actor: ApprovalActor, reason: string | null = null): ApprovalActionResult {
    const a = this.require(id);
    if (!this.deps.approvals.decide(a.id, ['pending', 'approved', 'edited'], 'rejected', { decidedBy: actor.by, channel: actor.channel, note: reason ?? 'Rejected by the operator.', at: this.now().toISOString() })) {
      throw new ConflictError(`${a.code} cannot be rejected any more (${a.state}).`);
    }
    const c = a.replyCandidateId ? this.deps.candidates.get(a.replyCandidateId) : null;
    if (c && LIVE_CANDIDATE.has(c.status)) {
      if (c.draftMessageId) this.deps.messages.markSuperseded(c.draftMessageId);
      this.deps.candidates.setStatus(c.id, 'SKIPPED', `Rejected by the operator (${a.code}${reason ? `: ${reason}` : ''}).`);
    }
    this.log('info', 'APPROVAL_REJECTED', a, `rejected via ${actor.channel}`);
    const updated = this.require(a.id);
    return { approval: this.toItem(updated), outcome: 'REJECTED', message: `${a.code} rejected. Nothing will be sent for this message.`, send: null };
  }

  /**
   * Generate (or regenerate) an AI suggestion for the approval's reply. Safe to
   * retry: nothing is sent, a request already running for the same reply is
   * refused, and the approval queue keeps at most one pending approval per
   * inbound message. On success the pending approval is replaced by one with a
   * NEW code bound to the new suggestion (the old one stays in the history as
   * cancelled); on failure the same approval stays and records why.
   */
  async generateSuggestion(id: number): Promise<ApprovalListItem> {
    const a = this.requireDecidable(id);
    const c = this.requireLiveCandidate(a);
    return this.runSuggestion(a, c, false);
  }

  /**
   * Try once, automatically, to suggest a reply for pending approvals that
   * have none and were never attempted - only when an AI key is configured
   * and automatic reply drafting is on. Bounded per pass and never
   * concurrent with itself; a failure is recorded and not retried
   * automatically (the operator can retry). Returns how many were attempted.
   */
  async autoSuggest(limit = AUTO_SUGGEST_PER_PASS): Promise<number> {
    if (this.autoSuggesting || !this.aiConfigured() || !this.deps.settings.get('autoReplyToInbound')) return 0;
    this.autoSuggesting = true;
    let attempted = 0;
    try {
      for (const a of this.deps.approvals.listByState('PENDING', 200)) {
        if (attempted >= limit) break;
        if (a.proposedContent.trim() || a.suggestionAttempt || !a.replyCandidateId || this.generating.has(a.replyCandidateId)) continue;
        if (a.expiresAt && a.expiresAt <= this.now().toISOString()) continue;
        const c = this.deps.candidates.get(a.replyCandidateId);
        if (!c || !LIVE_CANDIDATE.has(c.status) || c.status === 'DRAFTED' || c.prospectId !== a.prospectId || c.inboundFingerprint !== a.inboundFingerprint) continue;
        if (this.manualOnlyReason(c)) continue;
        attempted++;
        try {
          await this.runSuggestion(a, c, true);
        } catch {
          // Recorded on the approval by runSuggestion; one approval never stops the pass.
        }
      }
    } finally {
      this.autoSuggesting = false;
    }
    return attempted;
  }

  private async runSuggestion(a: ApprovalRecord, c: ReplyCandidate, automatic: boolean): Promise<ApprovalListItem> {
    if (this.generating.has(c.id)) throw new ConflictError(`A suggestion for ${a.code} is already being generated; wait for it to finish.`);
    this.generating.add(c.id);
    let result: Awaited<ReturnType<InboundReplyService['suggestForApproval']>>;
    try {
      result = await this.deps.replies.suggestForApproval(c.id);
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 300) : 'Unexpected error.';
      this.deps.approvals.recordSuggestionAttempt(a.id, { code: 'AI_ERROR', message, attemptedAt: this.now().toISOString(), attempts: 0, automatic });
      this.log('warning', 'APPROVAL_SUGGESTION_FAILED', a, `no AI suggestion (AI_ERROR): ${message}`);
      throw err;
    } finally {
      // Released before the result is read back, so the returned item shows the outcome, not GENERATING.
      this.generating.delete(c.id);
    }
    if (result.ok) {
      this.sync();
      this.log('info', 'APPROVAL_SUGGESTION_READY', a, automatic ? 'AI suggestion generated automatically' : 'AI suggestion generated on request');
      const fresh = this.deps.approvals.forCandidate(c.id).filter((x) => x.status === 'pending' && x.deliveryStatus === null).pop();
      return this.toItem(fresh ?? this.require(a.id));
    }
    if (result.code === 'NOT_ANSWERABLE') {
      this.sync(); // the conversation moved on or the contact opted out: the approval is closed as cancelled
    } else {
      this.deps.approvals.recordSuggestionAttempt(a.id, { code: result.code, message: result.detail, attemptedAt: this.now().toISOString(), attempts: result.attempts, automatic });
    }
    this.log('warning', 'APPROVAL_SUGGESTION_FAILED', a, `no AI suggestion (${result.code}${automatic ? ', automatic attempt' : ''}): ${result.detail.replace(/\.+$/, '')}`);
    return this.toItem(this.require(a.id));
  }

  /**
   * Why a reply gets no AUTOMATIC suggestion attempt (null = it may get one):
   * its kind is reserved for a person, or its bounded automatic generation
   * was already used (regeneration stays bounded). The operator can always ask.
   */
  private manualOnlyReason(c: ReplyCandidate): string | null {
    if (c.draftAttempts > 0) return `Automatic drafting already ran ${c.draftAttempts} time(s) for this message and produced no usable reply${c.statusReason ? ` (${c.statusReason.replace(/\.$/, '')})` : ''}.`;
    const intent = c.intent ?? classifyInbound(c.inboundText).intent;
    if (MANUAL_ONLY_INTENTS.has(intent)) return `Messages classified ${intent} are never drafted automatically.`;
    return null;
  }

  private aiConfigured(): boolean {
    return this.deps.aiConfigured ? this.deps.aiConfigured() : true;
  }

  /** What the operator sees about the AI suggestion of an approval. */
  private suggestionStatus(a: ApprovalRecord): SuggestionStatus {
    const none = { code: null, message: null, attemptedAt: null, automatic: null };
    if (a.proposedContent.trim()) return { state: 'READY', ...none };
    if (a.replyCandidateId && this.generating.has(a.replyCandidateId)) return { state: 'GENERATING', ...none };
    const last = a.suggestionAttempt;
    if (last) return { state: 'FAILED', code: last.code, message: `${SUGGESTION_FAILURE_LABEL[last.code]} ${last.message}`.trim(), attemptedAt: last.attemptedAt, automatic: last.automatic };
    if (!this.aiConfigured()) return { state: 'AI_OFF', ...none, code: 'AI_NOT_CONFIGURED', message: SUGGESTION_FAILURE_LABEL.AI_NOT_CONFIGURED };
    if (!this.deps.settings.get('autoReplyToInbound')) return { state: 'AUTO_OFF', ...none, message: 'Automatic reply suggestions are off; generate one here.' };
    const c = a.replyCandidateId ? this.deps.candidates.get(a.replyCandidateId) : null;
    const manual = c ? this.manualOnlyReason(c) : null;
    if (manual) return { state: 'MANUAL_ONLY', ...none, message: `${manual} Generate one here if you want a suggestion.` };
    return { state: 'PENDING_AUTO', ...none, message: 'A suggestion will be generated automatically shortly.' };
  }

  /** Operator retry of a cleanly FAILED send. Never available for UNCERTAIN. */
  async retry(id: number): Promise<ApprovalActionResult> {
    const a = this.require(id);
    if (!this.deps.approvals.resetFailed(a.id)) throw new ConflictError(`${a.code} is ${a.state}; only a cleanly failed send can be retried.`);
    const c = a.replyCandidateId ? this.deps.candidates.get(a.replyCandidateId) : null;
    if (c?.status === 'FAILED' && a.sentMessageId) this.deps.candidates.attachDraft(c.id, a.sentMessageId);
    return this.dispatch(a.id);
  }

  // ---------------------------------------------------------------------------
  // sending

  /** Approved replies waiting for a send slot. */
  dispatchableCount(): number {
    return this.deps.approvals.listByState('APPROVED', 200).length + this.deps.approvals.listByState('EDITED', 200).length;
  }

  /** The oldest approved reply waiting for a send slot (scheduler). */
  nextDispatchable(): ApprovalRecord | null {
    return [...this.deps.approvals.listByState('APPROVED', 50), ...this.deps.approvals.listByState('EDITED', 50)].sort((x, y) => x.id - y.id)[0] ?? null;
  }

  /**
   * Hand ONE approved reply to the guarded send path. The claim is the
   * idempotency key: only one caller can move an approval to 'sending'.
   */
  async dispatch(id: number): Promise<ApprovalActionResult> {
    const a = this.require(id);
    const nowIso = this.now().toISOString();
    if (!this.deps.approvals.claimForSending(a.id, nowIso)) {
      return { approval: this.toItem(this.require(a.id)), outcome: 'UPDATED', message: `${a.code} is ${this.require(a.id).state}; it was not sent again.`, send: null };
    }
    const c = a.replyCandidateId ? this.deps.candidates.get(a.replyCandidateId) : null;
    const message = a.sentMessageId ? this.deps.messages.get(a.sentMessageId) : null;
    // Version / recipient binding: exactly the approved text, for exactly this candidate and prospect.
    if (!c || !LIVE_CANDIDATE.has(c.status) || c.prospectId !== a.prospectId || c.draftMessageId !== a.sentMessageId || !message || message.messageText !== a.finalContent || message.prospectId !== a.prospectId) {
      this.deps.approvals.setDelivery(a.id, 'failed', { code: 'VERSION_MISMATCH', message: 'The approved text is no longer the reply queued for this conversation; nothing was sent.' });
      this.log('warning', 'APPROVAL_SEND_FAILED', a, 'version mismatch; nothing was sent');
      return { approval: this.toItem(this.require(a.id)), outcome: 'FAILED', message: `${a.code}: the approved text no longer matches the queued reply; nothing was sent.`, send: null };
    }

    // An approved meeting message may have waited for its send slot: its times are checked again right before sending.
    const outdated = this.deps.meetingProblem ? await this.deps.meetingProblem(c.id, message.messageText, a.finalContent !== a.proposedContent) : null;
    if (outdated) {
      this.deps.approvals.setDelivery(a.id, 'failed', { code: 'MEETING_OUTDATED', message: outdated });
      this.log('warning', 'APPROVAL_SEND_FAILED', a, `meeting message out of date; nothing was sent: ${outdated}`);
      return { approval: this.toItem(this.require(a.id)), outcome: 'FAILED', message: `${a.code}: ${outdated} Nothing was sent.`, send: null };
    }

    let result: FirstMessageSendResult;
    try {
      result = await this.deps.sending.sendReply(c.id, 'manual');
    } catch (err) {
      // The send service never throws by contract; if it does, delivery is unknown.
      this.deps.approvals.setDelivery(a.id, 'uncertain', { code: 'SEND_PATH_ERROR', message: err instanceof Error ? err.message.slice(0, 200) : 'Unexpected error in the send path.' });
      return { approval: this.toItem(this.require(a.id)), outcome: 'UNCERTAIN', message: `${a.code}: delivery unknown; check LinkedIn.`, send: null };
    }

    switch (result.outcome) {
      case 'CONFIRMED':
        this.deps.approvals.setDelivery(a.id, 'sent', { code: 'CONFIRMED', message: result.message, deliveredAt: result.at });
        this.log('info', 'APPROVAL_SENT', a, 'reply sent and confirmed');
        return { approval: this.toItem(this.require(a.id)), outcome: 'SENT', message: `${a.code} sent.`, send: result };
      case 'UNCERTAIN':
        this.deps.approvals.setDelivery(a.id, 'uncertain', { code: result.code, message: result.message });
        this.log('warning', 'APPROVAL_SEND_UNCERTAIN', a, result.code);
        return { approval: this.toItem(this.require(a.id)), outcome: 'UNCERTAIN', message: `${a.code}: delivery is UNCERTAIN (${result.code}). Check LinkedIn and resolve it; it is never retried automatically.`, send: result };
      case 'FAILED':
        this.deps.approvals.setDelivery(a.id, 'failed', { code: result.code, message: result.message });
        this.log('warning', 'APPROVAL_SEND_FAILED', a, result.code);
        return { approval: this.toItem(this.require(a.id)), outcome: 'FAILED', message: `${a.code} failed (${result.code}): ${result.message}`, send: result };
      case 'BLOCKED':
      default:
        if (TRANSIENT_SEND_CODES.has(result.code)) {
          this.deps.approvals.releaseClaim(a.id, result.code, result.message);
          return { approval: this.toItem(this.require(a.id)), outcome: 'QUEUED', message: `${a.code}: ${queuedMessage(result.code)}`, send: result };
        }
        this.deps.approvals.setDelivery(a.id, 'failed', { code: result.code, message: result.message });
        this.log('warning', 'APPROVAL_SEND_FAILED', a, `blocked: ${result.code}`);
        return { approval: this.toItem(this.require(a.id)), outcome: 'BLOCKED', message: `${a.code} was not sent (${result.code}): ${result.message}`, send: result };
    }
  }

  // ---------------------------------------------------------------------------

  private require(id: number): ApprovalRecord {
    const a = this.deps.approvals.get(id);
    if (!a) throw new NotFoundError(`Approval #${id} was not found.`);
    return a;
  }

  /** Pending and not expired (an expired one is closed on the spot). */
  private requireDecidable(id: number): ApprovalRecord {
    const a = this.require(id);
    if (a.state !== 'PENDING') throw new ConflictError(`${a.code} is ${a.state}; only a pending approval can be decided.`);
    if (a.expiresAt && a.expiresAt <= this.now().toISOString()) {
      this.deps.approvals.close(a.id, 'expired', 'Not decided before it expired; nothing was sent.');
      throw new ConflictError(`${a.code} has expired; nothing was sent.`);
    }
    return a;
  }

  private requireLiveCandidate(a: ApprovalRecord): ReplyCandidate {
    const c = a.replyCandidateId ? this.deps.candidates.get(a.replyCandidateId) : null;
    if (!c || !LIVE_CANDIDATE.has(c.status) || c.prospectId !== a.prospectId || c.inboundFingerprint !== a.inboundFingerprint) {
      this.deps.approvals.close(a.id, 'cancelled', 'The conversation moved on; nothing will be sent.');
      throw new ConflictError(`${a.code}: the conversation has moved on (${c?.status ?? 'reply removed'}); it was cancelled and nothing was sent.`);
    }
    return c;
  }

  /** Database-side freshness: a newer outbound (answered) or newer inbound (superseded) invalidates the approval. */
  private assertStillUnanswered(a: ApprovalRecord, c: ReplyCandidate): void {
    const fresh = this.deps.replies.reconcile(c.id);
    if (!fresh.stillActionable) {
      this.deps.approvals.close(a.id, 'cancelled', `${fresh.reason} Nothing was sent.`);
      throw new ConflictError(`${a.code}: ${fresh.reason} It was cancelled and nothing was sent.`);
    }
  }

  private toItem(a: ApprovalRecord): ApprovalListItem {
    const c = a.replyCandidateId ? this.deps.candidates.get(a.replyCandidateId) : null;
    const p = a.prospectId ? this.deps.prospects.get(a.prospectId) : null;
    return {
      ...a,
      prospectName: p?.fullName ?? null,
      company: p?.companyName ?? null,
      linkedinProfileUrl: p?.linkedinProfileUrl ?? null,
      inboundText: c?.inboundText ?? null,
      inboundAt: c?.inboundAt ?? null,
      intent: c?.intent ?? null,
      decisionMode: c?.decisionMode ?? null,
      candidateStatus: c?.status ?? null,
      candidateReason: c?.statusReason ?? null,
      suggestion: this.suggestionStatus(a),
      meetingKind: a.draftMessageId ? meetingKindOfMessage(this.deps.messages.get(a.draftMessageId)) : null
    };
  }

  private log(severity: 'info' | 'warning', action: string, a: ApprovalRecord, what: string): void {
    this.deps.activity[severity]('approval', action, `${a.code}: ${what}.`, {
      entityType: 'prospect',
      entityId: a.prospectId ? String(a.prospectId) : null,
      metadata: { approvalId: a.id, code: a.code, prospectId: a.prospectId, replyCandidateId: a.replyCandidateId }
    });
  }
}

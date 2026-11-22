import { z } from 'zod';
import type { ActivityService } from '../activity/activity.service';
import type { GroqService } from '../groq/groq.service';
import type { PersonaService } from '../persona/persona.service';
import type { SettingsService } from '../settings/settings.service';
import type { ReplyCandidateRepository } from '../database/repositories/reply-candidate.repository';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { ConversationRepository } from '../database/repositories/conversation.repository';
import type { ConnectionRepository } from '../database/repositories/connection.repository';
import type { FollowUpRepository } from '../database/repositories/followup.repository';
import type { MessageRecord } from '../../shared/types/outreach';
import type { ProspectRecord } from '../../shared/types/prospect';
import type { ReplyCandidate, ReplyQueueStats } from '../../shared/types/replies';
import type { SuggestionFailureCode } from '../../shared/types/approvals';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';
import { ConfigurationError, GroqError, NotFoundError } from '../errors';
import { REPLY_SYSTEM, buildReplyPrompt } from '../groq/prompts/reply';
import { inboundFingerprint } from '../linkedin/reply-thread-check';
import { computeSendFingerprint } from '../outreach/send-fingerprint';
import { normalizeLinkedInProfileUrl } from '../../shared/utils/linkedin-url';
import { classifyInbound, mayAutoSend, type ReplyClassification } from './reply-intent';
import { validateReply } from './reply-validation';
import { isRetryableGeneration, suggestionFailureOf } from './suggestion-failure';
import type { MeetingMessageKind } from '../../shared/types/meetings';
import type { PlanContext, PlanOutcome } from '../meetings/meeting.service';

/** The meeting automation as the reply pipeline sees it (late-bound: MeetingService depends on this service). */
export interface MeetingPlanner {
  plan(ctx: PlanContext): Promise<PlanOutcome>;
  onOptOut(prospectId: number): void;
}

/** Outcome of an operator-requested (or automatic) suggestion for an approval. */
export type SuggestionResult =
  | { ok: true; message: MessageRecord }
  | { ok: false; code: SuggestionFailureCode; detail: string; attempts: number };

type GenerationResult = { ok: true; reply: string; reasoningSummary: string } | { ok: false; code: SuggestionFailureCode; detail: string; attempts: number; error: unknown };

/** Strict Groq contract for a reply. */
export const ReplyDraftSchema = z
  .object({
    message: z.string().trim().min(1).max(4000),
    reasoningSummary: z.string().trim().min(1).max(600)
  })
  .strict();
export type ReplyDraft = z.infer<typeof ReplyDraftSchema>;

export interface InboundReplyServiceDeps {
  replies: ReplyCandidateRepository;
  messages: MessageRepository;
  prospects: ProspectRepository;
  conversations: ConversationRepository;
  connections: ConnectionRepository;
  followUps: FollowUpRepository;
  persona: PersonaService;
  settings: SettingsService;
  groq: GroqService;
  activity: ActivityService;
  now?: () => Date;
}

/**
 * Replies to inbound LinkedIn messages: detection, reconciliation,
 * classification and drafting. It NEVER touches a browser and never sends.
 * A reply to a contact who has responded is only ever sent by an explicit
 * operator action (`OutboundSendService.sendReply(id, 'manual')`, the same
 * guarded, stabilised composer path every other outbound message uses); the
 * scheduler cannot send one.
 *
 * The pipeline:
 *   detect an unanswered inbound (from the settled history the classification
 *   path already persisted)
 *   -> durable candidate row, one per inbound message (UNIQUE fingerprint)
 *   -> reconcile: an inbound that the operator answered on LinkedIn by hand is
 *      closed as handled and never answered again
 *   -> classify intent by rule (opt-out, sensitive, unsupported fact, ...)
 *   -> AUTO_REPLY (safe to draft) or REQUIRE_APPROVAL (a person answers)
 *   -> generate ONE reply with the recent settled conversation as context
 *   -> validate deterministically; bounded regeneration
 *   -> the drafted reply waits for an operator's approval; nothing is sent
 *      automatically
 *
 * Every step that cannot be proven safe routes to review instead of sending.
 */
export class InboundReplyService {
  private meetings: MeetingPlanner | null = null;
  /** Candidates the meeting-only pass already looked at this session (it never re-plans the same inbound every cycle). */
  private readonly meetingChecked = new Set<number>();

  constructor(private readonly deps: InboundReplyServiceDeps) {}

  attachMeetingPlanner(planner: MeetingPlanner): void {
    this.meetings = planner;
  }

  // ---------------------------------------------------------------------------
  // detection + reconciliation

  /**
   * Make sure every conversation whose LAST recorded message is inbound has a
   * candidate row, and reconcile rows whose conversation has moved on since.
   * Purely database-side: it reads the history the settled reader already
   * persisted (imported history and confirmed sends), so it never opens a
   * browser. Returns how many rows it created.
   *
   * Reconciliation is what protects the replies that were already waiting in
   * the UI: if a newer outbound message exists for that prospect - because the
   * operator replied on LinkedIn by hand - the candidate is closed SKIPPED and
   * nothing is ever sent for it.
   */
  ensureCandidates(limit = 50): number {
    let created = 0;
    for (const prospect of this.deps.prospects.list({ limit: 1000, offset: 0 }).items) {
      if (created >= limit) break;
      const lastIn = this.deps.messages.lastInbound(prospect.id);
      if (!lastIn) continue;
      const lastOut = this.deps.messages.lastConfirmedOutbound(prospect.id);
      const inboundAt = lastIn.sentAt ?? lastIn.createdAt;
      const answered = Boolean(lastOut && Date.parse(lastOut.sentAt ?? lastOut.createdAt) >= Date.parse(inboundAt));
      const fingerprint = inboundFingerprint(prospect.id, lastIn.messageText);
      const existing = this.deps.replies.byFingerprint(prospect.id, fingerprint);

      if (answered) {
        // Already answered (by us earlier, or by the operator on LinkedIn). Close any live row; create nothing.
        if (existing && (existing.status === 'CANDIDATE' || existing.status === 'DRAFTED')) this.closeAsHandled(existing, prospect, 'A newer outbound message already answers this inbound (reconciled from the conversation history).');
        continue;
      }
      if (existing) continue; // one row per inbound, whatever its state
      if (prospect.doNotContact) continue;

      const conversation = this.deps.conversations.getForProspect(prospect.id);
      const connection = this.deps.connections.getByProspect(prospect.id);
      const candidate = this.deps.replies.ensure({
        prospectId: prospect.id,
        conversationId: conversation?.id ?? null,
        connectionId: connection?.id ?? null,
        inboundFingerprint: fingerprint,
        inboundText: lastIn.messageText,
        inboundAt
      });
      created++;
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.REPLY_CANDIDATE_CREATED, `Unanswered inbound message from ${this.who(prospect)} recorded as a reply candidate.`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { prospectId: prospect.id, replyCandidateId: candidate.id, inboundAt, chars: lastIn.messageText.length }
      });
    }
    return created;
  }

  /**
   * Re-check one live candidate against the conversation as currently recorded,
   * immediately before it is drafted or sent. Cheap, database-side, and the
   * same question the provider asks again on the live thread: is this inbound
   * still the last message?
   */
  reconcile(candidateId: number): { stillActionable: boolean; reason: string } {
    const candidate = this.deps.replies.get(candidateId);
    if (!candidate) return { stillActionable: false, reason: 'The reply candidate no longer exists.' };
    // Parked (REQUIRES_REVIEW) and cleanly failed replies are still unanswered: an operator may still answer them.
    if (!['CANDIDATE', 'DRAFTED', 'REQUIRES_REVIEW', 'FAILED'].includes(candidate.status)) return { stillActionable: false, reason: `The reply candidate is ${candidate.status}.` };
    const prospect = this.deps.prospects.get(candidate.prospectId);
    if (!prospect) return { stillActionable: false, reason: 'The prospect no longer exists.' };
    if (prospect.doNotContact) {
      this.deps.replies.setStatus(candidate.id, 'OPTED_OUT', 'The prospect is marked do-not-contact.');
      return { stillActionable: false, reason: 'The prospect is marked do-not-contact.' };
    }

    const lastIn = this.deps.messages.lastInbound(prospect.id);
    const lastOut = this.deps.messages.lastConfirmedOutbound(prospect.id);
    const inboundAt = candidate.inboundAt ?? candidate.createdAt;

    // A newer outbound message (ours earlier, or the operator's by hand) means this inbound is answered.
    if (lastOut && Date.parse(lastOut.sentAt ?? lastOut.createdAt) >= Date.parse(inboundAt)) {
      this.closeAsHandled(candidate, prospect, 'A newer outbound message answers this inbound; nothing was sent.');
      return { stillActionable: false, reason: 'The conversation already has a newer outbound message.' };
    }
    // A newer inbound message means the frozen draft no longer answers the conversation.
    if (lastIn && inboundFingerprint(prospect.id, lastIn.messageText) !== candidate.inboundFingerprint && Date.parse(lastIn.sentAt ?? lastIn.createdAt) > Date.parse(inboundAt)) {
      this.supersede(candidate, 'The contact sent a newer message; this draft no longer answers the conversation.');
      return { stillActionable: false, reason: 'A newer inbound message superseded this one.' };
    }
    return { stillActionable: true, reason: 'The inbound is still the last message in the conversation.' };
  }

  /** Close a candidate because the conversation is already answered; the draft (if any) is withdrawn. */
  private closeAsHandled(candidate: ReplyCandidate, prospect: ProspectRecord, reason: string): void {
    if (candidate.draftMessageId) this.deps.messages.markSuperseded(candidate.draftMessageId);
    this.deps.replies.setStatus(candidate.id, 'SKIPPED', reason);
    const conversation = this.deps.conversations.getForProspect(prospect.id);
    if (conversation) {
      this.deps.conversations.applyHistory(conversation.id, {
        stage: conversation.stage,
        lastMessageAt: conversation.last_message_at,
        lastInboundAt: conversation.last_inbound_at,
        unreadReply: false,
        status: 'awaiting_reply',
        threadId: conversation.linkedin_thread_id
      });
    }
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.REPLY_SKIPPED, `Inbound message from ${this.who(prospect)} needs no automatic reply: ${reason}`, {
      entityType: 'prospect',
      entityId: String(prospect.id),
      metadata: { prospectId: prospect.id, replyCandidateId: candidate.id, reason }
    });
  }

  private supersede(candidate: ReplyCandidate, reason: string): void {
    if (candidate.draftMessageId) this.deps.messages.markSuperseded(candidate.draftMessageId);
    this.deps.replies.setStatus(candidate.id, 'SKIPPED', reason);
  }

  // ---------------------------------------------------------------------------
  // classification + drafting

  /** Candidates that may be drafted now (oldest inbound first). */
  listDueForDrafting(isMember: (prospectId: number) => boolean, limit: number): ReplyCandidate[] {
    return this.deps.replies.listByStatus('CANDIDATE', limit * 4).filter((c) => isMember(c.prospectId)).slice(0, limit);
  }

  /** Undrafted candidates the meeting-only pass has not looked at yet this session. */
  listDueForMeetingCheck(isMember: (prospectId: number) => boolean, limit: number): ReplyCandidate[] {
    return this.deps.replies
      .listByStatus('CANDIDATE', 500)
      .filter((c) => isMember(c.prospectId) && !this.meetingChecked.has(c.id))
      .slice(0, limit);
  }

  stats(): ReplyQueueStats {
    return this.deps.replies.stats();
  }

  /**
   * Classify and (when the classification allows it) generate one validated
   * reply. Nothing is sent here. Bounded: after
   * `autoReplyMaxDraftAttempts` rejected generations the candidate is parked
   * REQUIRES_REVIEW, so a model that keeps failing validation can never loop.
   */
  async draft(candidateId: number, opts: { forApproval?: boolean; meetingOnly?: boolean } = {}): Promise<MessageRecord | null> {
    const candidate = this.deps.replies.get(candidateId);
    if (!candidate) throw new NotFoundError(`Reply candidate #${candidateId} was not found.`);
    const prospect = this.deps.prospects.get(candidate.prospectId);
    if (!prospect) throw new NotFoundError(`Prospect #${candidate.prospectId} was not found.`);
    if (opts.meetingOnly && (this.meetingChecked.has(candidateId) || !this.meetings)) return null;

    const fresh = this.reconcile(candidateId);
    if (!fresh.stillActionable) return null;

    const s = this.deps.settings.getAll();
    const persona = this.deps.persona.getPersona();
    const classification = classifyInbound(candidate.inboundText, { supportsPricing: /price|pricing|cost|aed|usd|fee/i.test(persona.rawPersonaText ?? '') });
    this.deps.replies.setClassification(candidate.id, classification.intent, classification.mode);

    if (classification.intent === 'OPT_OUT') {
      this.applyOptOut(prospect, candidate, classification);
      return null;
    }

    // Meeting matters (an interested reply, an answer to offered times, a reschedule) are drafted by the meeting
    // automation with times taken from the calendar; the result is an ordinary reply draft waiting for approval.
    if (this.meetings) {
      if (opts.meetingOnly) this.meetingChecked.add(candidateId);
      const outcome = await this.meetings.plan({ candidate, prospect, classification, operatorRequested: Boolean(opts.forApproval), persistDraft: this.meetingDraftPersister(prospect, candidate, classification) });
      if (outcome.handled) {
        if (outcome.message) return outcome.message;
        if (outcome.parkReason) this.park(prospect, this.deps.replies.get(candidate.id) ?? candidate, outcome.parkReason);
        return null;
      }
    }
    if (opts.meetingOnly) return null;
    // Without an explicit operator request, messages that need a person get no AI text (they are parked). When the
    // operator asks for a suggestion on the approval screen, one is generated - it is only ever sent after approval.
    if (!mayAutoSend(classification) && !opts.forApproval) {
      this.park(prospect, candidate, classification.reason);
      return null;
    }
    if (candidate.draftAttempts >= s.autoReplyMaxDraftAttempts) {
      this.park(prospect, candidate, `${candidate.draftAttempts} reply generation attempt(s) produced no usable reply; it will not be retried automatically.`);
      return null;
    }

    const result = await this.generate(prospect, candidate, classification, s.autoReplyMaxDraftAttempts - candidate.draftAttempts, Boolean(opts.forApproval));
    if (result.ok) return this.persistDraft(prospect, candidate, classification, result.reply, result.reasoningSummary);
    if (!isRetryableGeneration(result.code)) {
      // A model/config outage is not the prospect's fault: leave the candidate for a later cycle.
      throw result.error instanceof ConfigurationError || result.error instanceof GroqError ? result.error : new GroqError(result.detail);
    }
    // Every bounded attempt produced nothing usable: a person decides.
    this.park(prospect, this.deps.replies.get(candidate.id) ?? candidate, `No usable reply was generated in ${s.autoReplyMaxDraftAttempts} attempt(s) (last: ${result.code}); it will not be retried automatically.`);
    return null;
  }

  /**
   * A suggestion for the approval screen (asked for by the operator, or tried
   * once automatically when an approval opens without one). Never sends and
   * never parks: on failure the candidate stays as it is and the caller gets
   * the failure category to show. Each request is bounded on its own
   * (autoReplyMaxDraftAttempts model calls), so earlier failed attempts never
   * lock the operator out of trying again.
   */
  async suggestForApproval(candidateId: number): Promise<SuggestionResult> {
    const candidate = this.deps.replies.get(candidateId);
    if (!candidate) throw new NotFoundError(`Reply candidate #${candidateId} was not found.`);
    const prospect = this.deps.prospects.get(candidate.prospectId);
    if (!prospect) throw new NotFoundError(`Prospect #${candidate.prospectId} was not found.`);
    const fresh = this.reconcile(candidateId);
    if (!fresh.stillActionable) return { ok: false, code: 'NOT_ANSWERABLE', detail: fresh.reason, attempts: 0 };

    const persona = this.deps.persona.getPersona();
    const classification = classifyInbound(candidate.inboundText, { supportsPricing: /price|pricing|cost|aed|usd|fee/i.test(persona.rawPersonaText ?? '') });
    this.deps.replies.setClassification(candidate.id, classification.intent, classification.mode);
    if (classification.intent === 'OPT_OUT') {
      this.applyOptOut(prospect, candidate, classification);
      return { ok: false, code: 'NOT_ANSWERABLE', detail: 'The contact asked not to be contacted; no reply will be suggested or sent.', attempts: 0 };
    }
    if (this.meetings) {
      const outcome = await this.meetings.plan({ candidate, prospect, classification, operatorRequested: true, persistDraft: this.meetingDraftPersister(prospect, candidate, classification) });
      if (outcome.handled) {
        if (outcome.message) return { ok: true, message: outcome.message };
        return { ok: false, code: 'MEETING_ACTION_NEEDED', detail: outcome.parkReason ?? 'A meeting action is needed first (see Meetings).', attempts: 0 };
      }
    }
    const result = await this.generate(prospect, candidate, classification, this.deps.settings.get('autoReplyMaxDraftAttempts'), true);
    if (result.ok) return { ok: true, message: this.persistDraft(prospect, this.deps.replies.get(candidate.id) ?? candidate, classification, result.reply, result.reasoningSummary) };
    return { ok: false, code: result.code, detail: result.detail, attempts: result.attempts };
  }

  /**
   * Up to `maxAttempts` model calls. Unusable output (empty, wrong format,
   * rejected by validation) is retried with the problem fed back; a service
   * or configuration failure stops at once. Every failed call is counted on
   * the candidate and logged with its category. Nothing is persisted here.
   */
  private async generate(prospect: ProspectRecord, candidate: ReplyCandidate, classification: ReplyClassification, maxAttempts: number, operatorRequested: boolean): Promise<GenerationResult> {
    const s = this.deps.settings.getAll();
    const persona = this.deps.persona.getPersona();
    const conversation = this.recentConversation(prospect.id, s.autoReplyHistoryMessages);
    const previousOutbound = conversation.filter((m) => m.direction === 'outbound').map((m) => m.text);
    const problems: string[] = [];
    let last: Extract<GenerationResult, { ok: false }> = { ok: false, code: 'AI_ERROR', detail: 'No attempt was made.', attempts: 0, error: null };

    for (let attempt = 0; attempt < Math.max(0, maxAttempts); attempt++) {
      let draft: ReplyDraft;
      try {
        const { data } = await this.deps.groq.generateStructured(ReplyDraftSchema, buildReplyPrompt({
          prospect,
          persona,
          conversation,
          inboundText: candidate.inboundText,
          intent: classification.intent,
          maxChars: s.firstMessageMaxChars,
          allowEmoji: s.firstMessageAllowEmoji,
          previousProblems: problems,
          operatorRequested
        }), { system: REPLY_SYSTEM, temperature: 0.4 });
        draft = data;
      } catch (err) {
        this.deps.replies.recordDraftAttempt(candidate.id);
        const failure = suggestionFailureOf(err);
        last = { ok: false, code: failure.code, detail: failure.detail, attempts: attempt + 1, error: err };
        this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.REPLY_DRAFT_REJECTED, `Could not generate a reply to ${this.who(prospect)} (${failure.code}): ${failure.detail}`, {
          entityType: 'prospect',
          entityId: String(prospect.id),
          metadata: { prospectId: prospect.id, replyCandidateId: candidate.id, code: failure.code, error: failure.detail, attempt: attempt + 1, operatorRequested }
        });
        if (!isRetryableGeneration(failure.code)) return last;
        problems.push(failure.code === 'AI_EMPTY_RESPONSE' ? 'The previous "message" was empty. Write a non-empty reply.' : 'The previous response was not the required JSON object.');
        continue;
      }

      const validation = validateReply({
        reply: draft.message,
        inboundText: candidate.inboundText,
        previousOutbound,
        intent: classification.intent,
        allowPricing: /price|pricing|cost|aed|usd|fee/i.test(persona.rawPersonaText ?? ''),
        maxChars: s.firstMessageMaxChars
      });
      if (!validation.ok) {
        this.deps.replies.recordDraftAttempt(candidate.id);
        problems.push(...validation.codes);
        last = { ok: false, code: 'VALIDATION_REJECTED', detail: `Rejected by the safety checks: ${validation.codes.join(', ')}.`, attempts: attempt + 1, error: null };
        this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.REPLY_DRAFT_REJECTED, `Generated reply to ${this.who(prospect)} rejected by validation (${validation.codes.join(', ')}); nothing was sent.`, {
          entityType: 'prospect',
          entityId: String(prospect.id),
          metadata: { prospectId: prospect.id, replyCandidateId: candidate.id, codes: validation.codes, attempt: attempt + 1, operatorRequested }
        });
        continue;
      }
      return { ok: true, reply: validation.reply, reasoningSummary: draft.reasoningSummary };
    }
    return last;
  }

  /** How the meeting automation stores its message as THIS candidate's reply draft (same path as every reply). */
  private meetingDraftPersister(prospect: ProspectRecord, candidate: ReplyCandidate, classification: ReplyClassification): (text: string, reasoning: string, kind: MeetingMessageKind) => MessageRecord {
    return (text, reasoning, kind) => this.persistDraft(prospect, this.deps.replies.get(candidate.id) ?? candidate, classification, text, reasoning, { promptVersion: `meeting-${kind}`, generatedByAi: kind === 'proposal' });
  }

  /**
   * Attach a meeting message (e.g. the booking confirmation after a manual
   * booking) to a reply candidate that is still unanswered. Returns null when
   * the conversation has moved on - nothing is drafted then.
   */
  draftFromMeeting(candidateId: number, text: string, reasoning: string, kind: MeetingMessageKind): MessageRecord | null {
    const candidate = this.deps.replies.get(candidateId);
    if (!candidate) return null;
    const prospect = this.deps.prospects.get(candidate.prospectId);
    if (!prospect || prospect.doNotContact) return null;
    if (!this.reconcile(candidateId).stillActionable) return null;
    const fresh = this.deps.replies.get(candidateId) ?? candidate;
    const classification: ReplyClassification = { intent: fresh.intent ?? 'MEETING_INTEREST', mode: fresh.decisionMode ?? 'REQUIRE_APPROVAL', reason: 'Meeting automation', matched: null };
    return this.persistDraft(prospect, fresh, classification, text, reasoning, { promptVersion: `meeting-${kind}`, generatedByAi: false });
  }

  private persistDraft(prospect: ProspectRecord, candidate: ReplyCandidate, classification: ReplyClassification, reply: string, reasoningSummary: string, meta: { promptVersion?: string; generatedByAi?: boolean } = {}): MessageRecord {
    // A new draft replaces any earlier one for the same inbound: one live draft per inbound, always.
    if (candidate.draftMessageId) this.deps.messages.markSuperseded(candidate.draftMessageId);
    const conversation = this.deps.conversations.ensureForProspect(prospect.id);
    const url = normalizeLinkedInProfileUrl(prospect.linkedinProfileUrl);
    const stage = Math.max(prospect.conversationStage, 1) + 1;
    const row = this.deps.messages.insertReplyDraft({
      prospectId: prospect.id,
      conversationId: conversation.id,
      stage,
      messageText: reply,
      reasoningSummary,
      generation: { model: this.deps.settings.get('groqModel'), promptVersion: meta.promptVersion ?? 'reply-v1', intent: classification.intent, decisionMode: classification.mode } as never,
      sendFingerprint: computeSendFingerprint({
        prospectId: prospect.id,
        normalizedProfileUrl: url.ok ? url.value.url : prospect.linkedinProfileUrl,
        stage,
        messageText: reply
      }),
      generatedByAi: meta.generatedByAi
    });
    this.deps.replies.attachDraft(candidate.id, row.id);
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.REPLY_DRAFTED, `Drafted a reply to ${this.who(prospect)} (${classification.intent}). Waiting for operator approval; replies are never sent automatically.`, {
      entityType: 'prospect',
      entityId: String(prospect.id),
      metadata: { prospectId: prospect.id, replyCandidateId: candidate.id, messageId: row.id, intent: classification.intent, decisionMode: classification.mode, chars: reply.length }
    });
    return row;
  }

  /** A clear do-not-contact request: stop outreach, cancel pending work, send nothing. */
  private applyOptOut(prospect: ProspectRecord, candidate: ReplyCandidate, classification: ReplyClassification): void {
    if (candidate.draftMessageId) this.deps.messages.markSuperseded(candidate.draftMessageId);
    this.deps.replies.setStatus(candidate.id, 'OPTED_OUT', `${classification.reason}${classification.matched ? ` (matched "${classification.matched}")` : ''}`);
    this.deps.prospects.setDoNotContact(prospect.id, true, 'The contact asked not to be contacted on LinkedIn.');
    this.meetings?.onOptOut(prospect.id);
    const connection = this.deps.connections.getByProspect(prospect.id);
    if (connection) this.deps.connections.setDoNotContact(connection.id, true, 'The contact asked not to be contacted on LinkedIn.');
    // Cancel anything queued for this prospect: no follow-up, no further outreach.
    const live = this.deps.followUps.liveForProspect(prospect.id);
    if (live) {
      if (live.draftMessageId) this.deps.messages.markSuperseded(live.draftMessageId);
      this.deps.followUps.setStatus(live.id, 'SKIPPED', 'The contact asked not to be contacted.');
    }
    this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.REPLY_OPT_OUT, `${this.who(prospect)} asked not to be contacted; marked do-not-contact, pending outreach cancelled and NO reply was sent.`, {
      entityType: 'prospect',
      entityId: String(prospect.id),
      metadata: { prospectId: prospect.id, replyCandidateId: candidate.id, matched: classification.matched }
    });
  }

  private park(prospect: ProspectRecord, candidate: ReplyCandidate, reason: string): void {
    this.deps.replies.setStatus(candidate.id, 'REQUIRES_REVIEW', reason);
    this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.REPLY_NEEDS_REVIEW, `Inbound message from ${this.who(prospect)} needs an operator: ${reason}`, {
      entityType: 'prospect',
      entityId: String(prospect.id),
      metadata: { prospectId: prospect.id, replyCandidateId: candidate.id, reason }
    });
  }

  /** The recent conversation as recorded (settled history + confirmed sends), oldest first. */
  private recentConversation(prospectId: number, limit: number): { direction: 'inbound' | 'outbound'; text: string; sentAt: string | null }[] {
    return this.deps.messages
      .listHistory(prospectId)
      .filter((m) => m.messageText.trim().length > 0)
      .map((m) => ({ direction: m.direction === 'inbound' ? ('inbound' as const) : ('outbound' as const), text: m.messageText, sentAt: m.sentAt }))
      .slice(-limit);
  }

  private who(prospect: ProspectRecord): string {
    return prospect.fullName || prospect.linkedinProfileUrl;
  }
}

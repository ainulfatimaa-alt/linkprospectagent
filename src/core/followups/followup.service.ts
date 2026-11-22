import { z } from 'zod';
import type { ActivityService } from '../activity/activity.service';
import type { GroqService } from '../groq/groq.service';
import type { PersonaService } from '../persona/persona.service';
import type { SettingsService } from '../settings/settings.service';
import type { FollowUpRepository } from '../database/repositories/followup.repository';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { ConnectionRepository } from '../database/repositories/connection.repository';
import type { FollowUpCandidate, FollowUpCandidateDetail, FollowUpListResult, FollowUpStatus } from '../../shared/types/connections';
import type { MessageRecord } from '../../shared/types/outreach';
import type { ProspectRecord } from '../../shared/types/prospect';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';
import { AppError, ConfigurationError, GroqError, NotFoundError, ValidationError, describeError } from '../errors';
import { FOLLOWUP_SYSTEM, buildFollowUpPrompt } from '../groq/prompts/followup';
import { validateFirstMessage, type FirstMessageRules } from '../outreach/first-message.validation';
import { computeSendFingerprint } from '../outreach/send-fingerprint';
import type { Classification } from '../connections/conversation-classifier';
import { evaluateFollowUp, priorFollowUpCount, type FollowUpPolicyDecision } from './followup-policy';

/** Strict Groq contract for follow-ups. */
export const FollowUpDraftSchema = z
  .object({
    message: z.string().trim().min(1).max(4000),
    followupStyle: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s_]+/g, '-') : v), z.enum(['gentle', 'value-add', 'direct', 'close'])),
    reasoningSummary: z.string().trim().min(1).max(600)
  })
  .strict();
export type FollowUpDraft = z.infer<typeof FollowUpDraftSchema>;

const MAX_ATTEMPTS = 2;
/** Candidate statuses that still represent unfinished generic follow-up work (same set as the one-time reconciliation). */
const WITHDRAWABLE_STATUSES: readonly FollowUpStatus[] = ['CANDIDATE', 'NOT_YET_ELIGIBLE', 'DRAFTED', 'REQUIRES_REVIEW', 'FAILED'];
const REPEAT_PATTERNS = [/\bjust (following|checking|circling|touching) (up|in|back)( again)?\b/i, /\bfollowing up again\b/i, /\bbumping this\b/i, /\bin case (you|this) (missed|got buried)\b/i];

export interface FollowUpServiceDeps {
  candidates: FollowUpRepository;
  messages: MessageRepository;
  prospects: ProspectRepository;
  connections: ConnectionRepository;
  persona: PersonaService;
  settings: SettingsService;
  groq: GroqService;
  activity: ActivityService;
  now?: () => Date;
  /**
   * Whether Message 2+ needs operator approval for this prospect: the live campaign's
   * requireApprovalAfterFirstMessage when the prospect belongs to one, else the global
   * followUpRequireApproval setting. Wired after construction (campaigns depend on this service).
   */
  approvalRequiredFor?: (prospectId: number) => boolean | null;
}

/**
 * Follow-up candidates: creation from classification, policy evaluation,
 * Groq drafting with validation + versioning. This service never sends;
 * the shared OutboundSendService does, and only on an explicit operator
 * action in this phase.
 */
export class FollowUpService {
  private readonly now: () => Date;

  constructor(private readonly deps: FollowUpServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  // ---------------------------------------------------------------------------
  // Candidates
  // ---------------------------------------------------------------------------

  /**
   * Called by the sync after an OUTBOUND_NO_REPLY classification. Idempotent per prospect + stage.
   * `oncePerStage` (read-only refresh): when ANY row already exists for this prospect + stage - including a
   * terminal SKIPPED / SENT one - it is returned and nothing is inserted, so repeated refreshes never add rows
   * (e.g. a max-attempts SKIPPED row, which is not "live") and never revive a candidate the operator closed.
   */
  createFromClassification(prospect: ProspectRecord, connectionId: number | null, conversationId: number | null, c: Classification, summary: string, options: { oncePerStage?: boolean } = {}): FollowUpCandidate | null {
    const stage = Math.max(c.stage, prospect.conversationStage);
    const existing = this.deps.candidates.liveForProspect(prospect.id);
    if (existing && existing.stage === stage) return existing;
    if (options.oncePerStage) {
      const any = this.deps.candidates.latestForProspectStage(prospect.id, stage);
      if (any) return any;
    }
    const decision = this.policyFor(prospect, {
      lastOutboundAt: c.lastOutboundAt,
      lastInboundAt: c.lastInboundAt,
      conversationState: c.state,
      trigger: 'manual'
    });
    // A contact who has replied is outside the no-reply sequence for good: no candidate row at all (SKIPPED rows are
    // not "live", so every re-classification would otherwise insert another one). Logged once per attempt for the audit.
    if (decision.reason === 'PROSPECT_HAS_REPLIED') {
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.FOLLOWUP_SKIPPED, `No follow-up candidate for ${prospect.fullName || prospect.linkedinProfileUrl} (stage ${stage}): ${decision.message}`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { prospectId: prospect.id, stage, reason: decision.reason }
      });
      return null;
    }
    const status: FollowUpStatus = decision.eligible ? 'CANDIDATE' : decision.status === 'SKIPPED' && decision.reason === 'FOLLOWUP_MAX_ATTEMPTS' ? 'SKIPPED' : decision.status;
    try {
      const created = this.deps.candidates.insert({
        prospectId: prospect.id,
        connectionId,
        conversationId,
        stage,
        priorMessageSummary: summary,
        lastOutboundText: c.lastOutboundText,
        lastOutboundAt: c.lastOutboundAt,
        lastInboundText: c.lastInboundText,
        lastInboundAt: c.lastInboundAt,
        followupType: 'no_reply',
        status,
        eligibleAt: decision.eligibleAt,
        statusReason: decision.eligible ? null : decision.message
      });
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.FOLLOWUP_CANDIDATE_CREATED, `Follow-up candidate for ${prospect.fullName || prospect.linkedinProfileUrl} (stage ${stage}): ${status}${decision.eligible ? '' : ` - ${decision.message}`}`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { candidateId: created.id, prospectId: prospect.id, stage, status, eligibleAt: decision.eligibleAt }
      });
      return created;
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) return this.deps.candidates.liveForProspect(prospect.id);
      throw err;
    }
  }

  /** Operator path (Mark eligible / manual candidate). */
  ensureCandidate(prospect: ProspectRecord, connectionId: number | null, note: string): FollowUpCandidate | null {
    const existing = this.deps.candidates.liveForProspect(prospect.id);
    if (existing) return existing;
    const lastOut = this.deps.messages.lastConfirmedOutbound(prospect.id);
    const lastIn = this.deps.messages.lastInbound(prospect.id);
    const history = this.deps.messages.listHistory(prospect.id);
    const summary = history.map((m) => `[${(m.sentAt ?? m.createdAt).slice(0, 10)}] ${m.direction === 'inbound' ? 'Contact' : 'Sender'}: ${m.messageText.replace(/\s+/g, ' ').slice(0, 240)}`).join('\n');
    return this.createFromClassification(
      prospect,
      connectionId,
      null,
      {
        state: 'OUTBOUND_NO_REPLY',
        reason: note,
        nextAction: 'followup_candidate',
        stage: prospect.conversationStage,
        messageCount: history.length,
        lastMessageAt: history.length ? (history[history.length - 1].sentAt ?? null) : null,
        lastInboundAt: lastIn?.sentAt ?? null,
        lastOutboundAt: lastOut?.sentAt ?? null,
        lastOutboundText: lastOut?.messageText ?? null,
        lastInboundText: lastIn?.messageText ?? null,
        timingUncertain: !lastOut?.sentAt
      },
      summary
    );
  }

  /**
   * PROSPECT_HAS_REPLIED applied to rows that already exist: every unfinished generic (`no_reply`) candidate of a
   * prospect with at least one inbound message is closed SKIPPED and its draft / failed message superseded, so
   * nothing queued for them looks sendable any more. SENT / UNCERTAIN / SKIPPED / OPTED_OUT rows and manual
   * candidates are never touched; markSuperseded itself refuses any message that is not draft/failed, so a sent
   * or uncertain row cannot change. Idempotent: a second call finds nothing to close. Never sends.
   */
  withdrawForRepliedProspect(prospectId: number, context: string): FollowUpCandidate[] {
    const inbound = this.deps.messages.countInbound(prospectId);
    if (inbound === 0) return [];
    const reason = `PROSPECT_HAS_REPLIED: the contact has replied (${inbound} inbound message${inbound === 1 ? '' : 's'} on record); the automatic no-reply follow-up sequence does not apply. ${context}`;
    const closed: FollowUpCandidate[] = [];
    for (const c of this.deps.candidates.listForProspect(prospectId)) {
      if (c.followupType !== 'no_reply' || !WITHDRAWABLE_STATUSES.includes(c.status)) continue;
      const draft = this.deps.messages.currentFollowUpDraft(c.id);
      if (draft && (draft.status === 'draft' || draft.status === 'failed')) this.deps.messages.markSuperseded(draft.id);
      this.deps.candidates.setStatus(c.id, 'SKIPPED', reason);
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.FOLLOWUP_SKIPPED, `Follow-up candidate #${c.id} (stage ${c.stage}) closed: ${reason}`, {
        entityType: 'prospect',
        entityId: String(prospectId),
        metadata: { candidateId: c.id, prospectId, stage: c.stage, previousStatus: c.status, messageId: draft?.id ?? null, inboundCount: inbound, reason: 'PROSPECT_HAS_REPLIED' }
      });
      closed.push(c);
    }
    return closed;
  }

  cancelForProspect(prospectId: number, status: 'OPTED_OUT' | 'SKIPPED', reason: string): void {
    const live = this.deps.candidates.liveForProspect(prospectId);
    if (live) this.deps.candidates.setStatus(live.id, status, reason);
  }

  skip(candidateId: number, reason: string): FollowUpCandidate {
    const c = this.get(candidateId);
    if (['SENT', 'UNCERTAIN'].includes(c.status)) throw new ValidationError(`A ${c.status} candidate cannot be skipped.`);
    this.deps.candidates.setStatus(c.id, 'SKIPPED', reason);
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.FOLLOWUP_SKIPPED, `Follow-up candidate #${c.id} skipped: ${reason}`, {
      entityType: 'prospect',
      entityId: String(c.prospectId),
      metadata: { candidateId: c.id, prospectId: c.prospectId, reason }
    });
    return this.get(candidateId);
  }

  get(candidateId: number): FollowUpCandidate {
    const c = this.deps.candidates.get(candidateId);
    if (!c) throw new NotFoundError(`Follow-up candidate #${candidateId} was not found.`);
    return c;
  }

  list(query: { limit?: number; offset?: number; status?: FollowUpStatus } = {}): FollowUpListResult {
    return this.deps.candidates.list({ limit: query.limit ?? 200, offset: query.offset ?? 0, status: query.status });
  }

  detail(candidateId: number): FollowUpCandidateDetail {
    const candidate = this.get(candidateId);
    const prospect = this.deps.prospects.get(candidate.prospectId);
    if (!prospect) throw new NotFoundError(`Prospect #${candidate.prospectId} was not found.`);
    const policy = this.evaluate(candidate, prospect, 'manual');
    return {
      candidate,
      prospectName: prospect.fullName || prospect.linkedinProfileUrl,
      linkedinProfileUrl: prospect.linkedinProfileUrl,
      draft: this.deps.messages.currentFollowUpDraft(candidate.id),
      history: this.deps.messages.listHistory(prospect.id),
      policy: { eligible: policy.eligible, reason: policy.reason, message: policy.message }
    };
  }

  /**
   * Campaign sweep (scheduler, every cycle; DB only): make sure a follow-up
   * candidate exists for members the app itself messaged (stage >= 1) once
   * the follow-up timing allows. Classification creates candidates only for
   * imported history, so app-sent first messages had no path into the
   * follow-up queue. Skips anything with a live candidate, do-not-contact,
   * review flag, ANY inbound message ever (the no-reply sequence is only for
   * contacts who never replied), an UNCERTAIN/in-flight send, a
   * replied/active/opted-out classification, or a last outbound younger than
   * followUpMinimumHoursAfterOutbound. Returns how many were created.
   */
  ensureDueCandidates(prospects: ProspectRecord[], limit = 25): number {
    const s = this.deps.settings.getAll();
    if (!s.followUpEnabled) return 0;
    let created = 0;
    for (const p of prospects) {
      if (created >= limit) break;
      if (p.conversationStage < 1 || p.doNotContact || p.requiresReview) continue;
      // Anyone who has ever replied is out of the no-reply sequence (our own reply being the last message does not
      // bring them back in). Checked before the live-candidate lookup so no row and no activity is produced for them.
      if (this.deps.messages.countInbound(p.id) > 0) continue;
      if (this.deps.candidates.liveForProspect(p.id)) continue;
      if (this.deps.candidates.hasUncertain(p.id) || this.deps.messages.hasOutboundInSendPath(p.id)) continue;
      const connection = p.connectionId ? this.deps.connections.get(p.connectionId) : this.deps.connections.getByProspect(p.id);
      if (connection && (connection.doNotContact || connection.conversationState !== 'OUTBOUND_NO_REPLY')) continue;
      const lastOut = this.deps.messages.lastConfirmedOutbound(p.id);
      if (!lastOut?.sentAt) continue;
      const lastIn = this.deps.messages.lastInbound(p.id);
      if (lastIn && Date.parse(lastIn.sentAt ?? lastIn.createdAt) > Date.parse(lastOut.sentAt)) continue;
      if (Date.parse(lastOut.sentAt) + s.followUpMinimumHoursAfterOutbound * 3_600_000 > this.now().getTime()) continue;
      if (this.priorFollowUps(p) >= s.followUpMaximumAttempts) continue;
      if (this.ensureCandidate(p, connection?.id ?? null, `Follow-up due: ${s.followUpMinimumHoursAfterOutbound} h since the last outbound message with no reply.`)) created++;
    }
    return created;
  }

  /**
   * CANDIDATE rows (due, not yet drafted) for prospects the predicate accepts, oldest candidate first (deterministic).
   * Scheduler drafting input. Rows whose prospect has replied are left out: the send path would refuse them anyway,
   * so no model call is spent on them (existing rows are closed by the operator's reconciliation, not here).
   */
  listDueForDrafting(accept: (prospectId: number) => boolean, limit: number): FollowUpCandidate[] {
    return this.deps.candidates
      .list({ limit: 200, offset: 0, status: 'CANDIDATE' })
      .items.filter((c) => accept(c.prospectId) && this.deps.messages.currentFollowUpDraft(c.id) === null && this.deps.messages.countInbound(c.prospectId) === 0)
      .sort((a, b) => a.id - b.id)
      .slice(0, limit);
  }

  /**
   * DRAFTED candidates with a sendable draft whose prospect the predicate
   * accepts and whose policy allows a scheduler send (approval off for that
   * prospect, timing, max, no unanswered inbound...). Oldest draft first.
   */
  listSendableForScheduler(accept: (prospectId: number) => boolean, limit: number, now: Date = this.now()): FollowUpCandidate[] {
    const out: FollowUpCandidate[] = [];
    for (const c of [...this.deps.candidates.list({ limit: 200, offset: 0, status: 'DRAFTED' }).items].sort((a, b) => a.id - b.id)) {
      if (!accept(c.prospectId)) continue;
      const prospect = this.deps.prospects.get(c.prospectId);
      if (!prospect || prospect.doNotContact || prospect.requiresReview) continue;
      const draft = this.deps.messages.currentFollowUpDraft(c.id);
      if (!draft || draft.status !== 'draft') continue;
      // A recipient whose last attempt was stopped by a transient browser problem waits its cooldown, so the queue
      // moves on to the next contact instead of retrying the same profile every cycle (head-of-line starvation).
      if (recipientCoolingDown(draft, prospect, now)) continue;
      if (!this.evaluate(c, prospect, 'scheduler').eligible) continue;
      out.push(c);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** DRAFTED candidates whose recipient is in its cooldown after a transient browser block (campaign view only). */
  countCoolingDown(accept: (prospectId: number) => boolean, now: Date = this.now()): number {
    let n = 0;
    for (const c of this.deps.candidates.list({ limit: 200, offset: 0, status: 'DRAFTED' }).items) {
      if (!accept(c.prospectId)) continue;
      const draft = this.deps.messages.currentFollowUpDraft(c.id);
      const prospect = this.deps.prospects.get(c.prospectId);
      if (draft && prospect && draft.status === 'draft' && recipientCoolingDown(draft, prospect, now)) n++;
    }
    return n;
  }

  /** Re-evaluate timing for NOT_YET_ELIGIBLE candidates (called by the scheduler; never sends). */
  refreshEligibility(limit = 50): number {
    let changed = 0;
    for (const item of this.deps.candidates.list({ limit, offset: 0, status: 'NOT_YET_ELIGIBLE' }).items) {
      const prospect = this.deps.prospects.get(item.prospectId);
      if (!prospect) continue;
      const decision = this.evaluate(item, prospect, 'manual');
      if (decision.eligible) {
        this.deps.candidates.setStatus(item.id, 'CANDIDATE', null);
        changed++;
      } else if (decision.status !== 'NOT_YET_ELIGIBLE') {
        this.deps.candidates.setStatus(item.id, decision.status, decision.message);
        changed++;
      }
    }
    return changed;
  }

  evaluate(candidate: FollowUpCandidate, prospect: ProspectRecord, trigger: 'manual' | 'scheduler'): FollowUpPolicyDecision {
    const connection = candidate.connectionId ? this.deps.connections.get(candidate.connectionId) : this.deps.connections.getByProspect(prospect.id);
    return this.policyFor(prospect, {
      lastOutboundAt: candidate.lastOutboundAt ?? this.deps.messages.lastConfirmedOutbound(prospect.id)?.sentAt ?? null,
      lastInboundAt: this.deps.messages.lastInbound(prospect.id)?.sentAt ?? candidate.lastInboundAt,
      conversationState: connection?.conversationState ?? 'OUTBOUND_NO_REPLY',
      trigger,
      excludeCandidateId: candidate.id
    });
  }

  /** Follow-ups already delivered (app-sent and imported history); see priorFollowUpCount. */
  priorFollowUps(prospect: ProspectRecord): number {
    return priorFollowUpCount({ appSentFollowUps: this.deps.candidates.sentCount(prospect.id), confirmedOutboundMessages: this.deps.messages.countConfirmedOutbound(prospect.id), conversationStage: prospect.conversationStage });
  }

  private policyFor(prospect: ProspectRecord, ctx: { lastOutboundAt: string | null; lastInboundAt: string | null; conversationState: Classification['state']; trigger: 'manual' | 'scheduler'; excludeCandidateId?: number }): FollowUpPolicyDecision {
    const s = this.deps.settings.getAll();
    const live = this.deps.candidates.liveForProspect(prospect.id);
    return evaluateFollowUp({
      followUpEnabled: s.followUpEnabled,
      followUpRequireApproval: this.approvalRequired(prospect.id),
      minimumHoursAfterOutbound: s.followUpMinimumHoursAfterOutbound,
      maximumAttempts: s.followUpMaximumAttempts,
      now: this.now(),
      conversationState: ctx.conversationState,
      doNotContact: prospect.doNotContact,
      requiresReview: prospect.requiresReview,
      lastOutboundAt: ctx.lastOutboundAt,
      lastInboundAt: ctx.lastInboundAt,
      sentFollowUps: this.priorFollowUps(prospect),
      duplicateStageCandidate: Boolean(live && live.id !== ctx.excludeCandidateId),
      uncertainPending: this.deps.candidates.hasUncertain(prospect.id) || this.deps.messages.hasOutboundInSendPath(prospect.id),
      inboundMessageCount: this.deps.messages.countInbound(prospect.id),
      trigger: ctx.trigger
    });
  }

  // ---------------------------------------------------------------------------
  // Drafting
  // ---------------------------------------------------------------------------

  rules(): FirstMessageRules {
    const s = this.deps.settings.getAll();
    const persona = this.deps.persona.getPersona();
    return { minChars: Math.min(s.firstMessageMinChars, 40), maxChars: s.firstMessageMaxChars, maxParagraphs: s.firstMessageMaxParagraphs, allowEmoji: s.firstMessageAllowEmoji, prohibitedWording: persona.prohibitedWording };
  }

  /** Effective Message 2+ approval requirement for a prospect (campaign setting first, global setting otherwise). */
  approvalRequired(prospectId: number): boolean {
    return this.deps.approvalRequiredFor?.(prospectId) ?? this.deps.settings.get('followUpRequireApproval');
  }

  /**
   * Generate (or regenerate) a follow-up draft for a candidate. Never sends.
   * Bounded like Stage-0: two deterministic validation attempts. For the
   * scheduler trigger, exhaustion parks the prospect (requiresReview) and the
   * candidate (REQUIRES_REVIEW) so Groq is not called for it every cycle; a
   * Groq/network failure throws before that and stays retryable.
   */
  async draft(candidateId: number, options: { trigger?: 'manual' | 'scheduler' } = {}): Promise<MessageRecord> {
    const candidate = this.get(candidateId);
    const prospect = this.deps.prospects.get(candidate.prospectId);
    if (!prospect) throw new NotFoundError(`Prospect #${candidate.prospectId} was not found.`);
    if (['SENT', 'UNCERTAIN', 'OPTED_OUT'].includes(candidate.status)) throw new ValidationError(`A ${candidate.status} candidate cannot be drafted.`);
    if (prospect.doNotContact) throw new AppError('DO_NOT_CONTACT', 'The contact is marked do-not-contact.');
    if (prospect.requiresReview) throw new AppError('REQUIRES_REVIEW', 'The conversation must be reviewed before drafting a follow-up.');
    if (!this.deps.groq.isConfigured()) throw new ConfigurationError('Groq API key is not configured. Add GROQ_API_KEY to your .env file and restart the app.');

    const persona = this.deps.persona.getPersona();
    const rules = this.rules();
    const isRegeneration = this.deps.messages.currentFollowUpDraft(candidate.id) !== null;
    let problems: string[] = [];
    let attempts = 0;
    let generated: { draft: FollowUpDraft; model: string; latencyMs: number; promptTokens: number | null; completionTokens: number | null } | null = null;

    while (attempts < MAX_ATTEMPTS && !generated) {
      attempts++;
      const prompt = buildFollowUpPrompt({ prospect, persona, candidate, rules, previousProblems: attempts > 1 ? problems : undefined });
      let result: Awaited<ReturnType<GroqService['generateStructured']>>;
      try {
        result = await this.deps.groq.generateStructured(FollowUpDraftSchema, prompt, { system: FOLLOWUP_SYSTEM, temperature: attempts === 1 ? 0.5 : 0.35, maxCompletionTokens: 2_000, timeoutMs: 45_000 });
      } catch (err) {
        this.logRejected(candidate, err instanceof AppError ? err.userMessage : describeError(err), attempts);
        throw err instanceof AppError ? err : new GroqError('The AI request failed.', { cause: err });
      }
      const data = result.data as FollowUpDraft;
      const validation = this.validate(data.message, prospect, candidate, rules);
      if (validation.ok) {
        generated = { draft: data, model: result.raw.model, latencyMs: result.raw.latencyMs, promptTokens: result.raw.usage?.promptTokens ?? null, completionTokens: result.raw.usage?.completionTokens ?? null };
      } else {
        problems = validation.problems;
        this.logRejected(candidate, validation.problems.join(' '), attempts);
      }
    }
    if (!generated) {
      if (options.trigger === 'scheduler') {
        const reason = `Follow-up draft generation rejected after ${attempts} attempt(s): ${problems.join(' ')}`;
        this.deps.prospects.setRequiresReview(prospect.id, true, reason);
        this.deps.candidates.setStatus(candidate.id, 'REQUIRES_REVIEW', reason);
        this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.PROSPECT_FLAGGED_FOR_REVIEW, `${prospect.fullName || prospect.linkedinProfileUrl} flagged for manual review: follow-up draft generation failed validation ${attempts} time(s). It will not be retried automatically.`, {
          entityType: 'prospect',
          entityId: String(prospect.id),
          metadata: { prospectId: prospect.id, candidateId: candidate.id, attempts, trigger: options.trigger }
        });
      }
      throw new AppError('DRAFT_REJECTED', 'The generated follow-up did not pass validation and was not saved.', { details: problems });
    }

    const messageText = generated.draft.message.replace(/\r\n?/g, '\n').trim();
    const stage = candidate.stage + 1;
    const record = this.deps.messages.insertFollowUpDraft({
      prospectId: prospect.id,
      conversationId: candidate.conversationId,
      candidateId: candidate.id,
      stage,
      messageText,
      followupStyle: generated.draft.followupStyle,
      reasoningSummary: generated.draft.reasoningSummary,
      generation: { model: generated.model, latencyMs: generated.latencyMs, promptTokens: generated.promptTokens, completionTokens: generated.completionTokens, attempts, generatedAt: this.now().toISOString() },
      sendFingerprint: computeSendFingerprint({ prospectId: prospect.id, normalizedProfileUrl: prospect.linkedinProfileUrl, stage, messageText })
    });
    this.deps.candidates.setDraft(candidate.id, record.id);
    this.deps.prospects.recordAction(prospect.id, OUTREACH_ACTIONS.FOLLOWUP_DRAFTED, this.now().toISOString());
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.FOLLOWUP_DRAFTED, `${isRegeneration ? 'Regenerated' : 'Drafted'} follow-up v${record.version} (stage ${stage}, ${generated.draft.followupStyle}) for ${prospect.fullName || prospect.linkedinProfileUrl}. ${this.approvalRequired(prospect.id) ? 'Requires operator review before sending.' : 'Queued for automatic paced sending after send-time verification.'}`, {
      entityType: 'prospect',
      entityId: String(prospect.id),
      metadata: { candidateId: candidate.id, messageId: record.id, version: record.version, stage, model: generated.model, attempts, chars: messageText.length }
    });
    return record;
  }

  /** First-message rules plus follow-up specifics: no "following up again" loops, no repetition of the last outbound. */
  validate(message: string, prospect: ProspectRecord, candidate: FollowUpCandidate, rules: FirstMessageRules): { ok: boolean; problems: string[] } {
    const persona = this.deps.persona.getPersona();
    const base = validateFirstMessage(message, prospect, persona, rules);
    const problems = [...base.problems];
    for (const re of REPEAT_PATTERNS) {
      if (re.test(message)) {
        problems.push(`Message uses a "following up again" pattern ("${message.match(re)?.[0]}").`);
        break;
      }
    }
    if (candidate.lastOutboundText) {
      const overlap = sentenceOverlap(message, candidate.lastOutboundText);
      if (overlap > 0) problems.push(`Message repeats ${overlap} sentence(s) from the previous outbound message.`);
      if (wordOverlapRatio(message, candidate.lastOutboundText) > 0.6) problems.push('Message is too similar to the previous outbound message.');
    }
    if (/\b(you promised|as you said|you mentioned|you agreed|when we (met|spoke))\b/i.test(message) && !candidate.lastInboundText) {
      problems.push('Message attributes statements to the contact, but the contact has not written anything.');
    }
    return { ok: problems.length === 0, problems: [...new Set(problems)] };
  }

  private logRejected(candidate: FollowUpCandidate, reason: string, attempt: number): void {
    this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.FOLLOWUP_DRAFT_REJECTED, `Follow-up draft attempt ${attempt} for candidate #${candidate.id} rejected: ${reason}`, {
      entityType: 'prospect',
      entityId: String(candidate.prospectId),
      metadata: { candidateId: candidate.id, prospectId: candidate.prospectId, attempt }
    });
  }
}

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim().toLowerCase().replace(/[^a-z0-9\s]/g, ''))
    .filter((s) => s.split(/\s+/).length >= 5);
}

function sentenceOverlap(a: string, b: string): number {
  const bs = new Set(sentences(b));
  return sentences(a).filter((s) => bs.has(s)).length;
}

function wordOverlapRatio(a: string, b: string): number {
  const words = (t: string): Set<string> => new Set(t.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 3));
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / wa.size;
}

/** Browser-path block codes that may clear by themselves (page still loading, composer re-rendering, state not proven). */
export const RECIPIENT_COOLDOWN_CODES: ReadonlySet<string> = new Set(['COMPOSER_UNSTABLE', 'LINKEDIN_STATE_UNKNOWN', 'CONVERSATION_HISTORY_UNCLEAR', 'BROWSER_BUSY', 'SEND_CONTROL_UNAVAILABLE']);
/** How long such a recipient steps aside before the scheduler tries it again. */
export const RECIPIENT_COOLDOWN_MINUTES = 30;

/**
 * Is this draft's recipient still in its cooldown after a transient browser
 * block? The draft's error code says why it was stopped; the prospect's last
 * recorded action (written with the app's clock) says when.
 */
export function recipientCoolingDown(draft: { errorCode: string | null }, prospect: { lastAction: string | null; lastActionAt: string | null }, now: Date): boolean {
  if (!draft.errorCode || !RECIPIENT_COOLDOWN_CODES.has(draft.errorCode)) return false;
  if (prospect.lastAction !== OUTREACH_ACTIONS.FOLLOWUP_BLOCKED || !prospect.lastActionAt) return false;
  const elapsed = now.getTime() - Date.parse(prospect.lastActionAt);
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < RECIPIENT_COOLDOWN_MINUTES * 60_000;
}

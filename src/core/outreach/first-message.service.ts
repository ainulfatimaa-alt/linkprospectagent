import type { ActivityService } from '../activity/activity.service';
import type { GroqService } from '../groq/groq.service';
import type { PersonaService } from '../persona/persona.service';
import type { SettingsService } from '../settings/settings.service';
import type { ProspectService } from '../prospects/prospect.service';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { ConversationRepository } from '../database/repositories/conversation.repository';
import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { ConnectionRepository } from '../database/repositories/connection.repository';
import { FirstMessageDraftSchema, type FirstMessageDraft } from '../../shared/schemas/outreach.schema';
import type { MessageRecord } from '../../shared/types/outreach';
import type { ProspectRecord } from '../../shared/types/prospect';
import { AppError, ConfigurationError, GroqError, describeError } from '../errors';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';
import { FIRST_MESSAGE_SYSTEM, buildFirstMessagePrompt } from '../groq/prompts/first-message';
import { validateFirstMessage, type FirstMessageRules } from './first-message.validation';
import { buildFirstMessageGrounding, type FirstMessageGrounding } from './first-message.grounding';
import { computeSendFingerprint } from './send-fingerprint';

export class DraftRejectedError extends AppError {
  constructor(problems: string[], public readonly codes: string[] = []) {
    super('DRAFT_REJECTED', 'The generated message did not pass validation and was not saved.', { details: problems });
    this.name = 'DraftRejectedError';
  }
}

export class DraftNotAllowedError extends AppError {
  constructor(message: string) {
    super('DRAFT_NOT_ALLOWED', message);
    this.name = 'DraftNotAllowedError';
  }
}

/** One automatic regeneration with the validation problems fed back; then give up. */
const MAX_ATTEMPTS = 2;

export interface FirstMessageServiceDeps {
  prospects: ProspectService;
  prospectRepo: ProspectRepository;
  /** Source of the verified "Connected on" date used to ground stage-0 wording. */
  connections: ConnectionRepository;
  messages: MessageRepository;
  conversations: ConversationRepository;
  persona: PersonaService;
  settings: SettingsService;
  groq: GroqService;
  activity: ActivityService;
  now?: () => Date;
}

/**
 * prospect -> persona -> settings -> Groq structured JSON -> Zod -> rule
 * validation -> persisted, versioned draft. This service never sends
 * anything and never touches the browser.
 */
export class FirstMessageService {
  private readonly now: () => Date;

  constructor(private readonly deps: FirstMessageServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  rules(): FirstMessageRules {
    const s = this.deps.settings.getAll();
    const persona = this.deps.persona.getPersona();
    return {
      minChars: s.firstMessageMinChars,
      maxChars: s.firstMessageMaxChars,
      maxParagraphs: s.firstMessageMaxParagraphs,
      allowEmoji: s.firstMessageAllowEmoji,
      prohibitedWording: persona.prohibitedWording
    };
  }

  /** Verified stage-0 grounding for a prospect: facts on record plus the connection date and whether duration wording is supportable. */
  grounding(prospect: ProspectRecord): FirstMessageGrounding {
    const connection = prospect.connectionId ? this.deps.connections.get(prospect.connectionId) : this.deps.connections.getByProspect(prospect.id);
    return buildFirstMessageGrounding(prospect, connection?.connectedOn ?? null, this.now());
  }

  /**
   * Withdraw the current draft (status draft/failed) without deleting it.
   * Goes through the repository state machine: a rejected row can never be
   * sent, superseded or resent. The prospect returns to "new" so a fresh
   * draft can be generated deliberately.
   */
  rejectCurrentDraft(prospectId: number, reasonCode: string, note: string): MessageRecord {
    const prospect = this.deps.prospects.get(prospectId);
    const current = this.deps.messages.currentFirstMessage(prospectId);
    if (!current) throw new DraftNotAllowedError('There is no current draft to reject.');
    if (current.status !== 'draft' && current.status !== 'failed') throw new DraftNotAllowedError(`Only draft/failed messages can be rejected; the current message is ${current.status}.`);
    if (!this.deps.messages.rejectDraft(current.id, reasonCode, note)) throw new DraftNotAllowedError('The draft changed state before it could be rejected.');
    if (prospect.status === 'queued') this.deps.prospectRepo.setStatus(prospect.id, 'new');
    this.deps.prospectRepo.recordAction(prospect.id, OUTREACH_ACTIONS.FIRST_MESSAGE_DRAFT_REJECTED, this.now().toISOString());
    this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_DRAFT_REJECTED, `Draft v${current.version} for ${prospect.fullName || prospect.linkedinProfileUrl} rejected (${reasonCode}): ${note}`, {
      entityType: 'prospect',
      entityId: String(prospect.id),
      metadata: { prospectId: prospect.id, messageId: current.id, version: current.version, reasonCode, previousStatus: current.status }
    });
    return this.deps.messages.get(current.id) as MessageRecord;
  }

  /** True when a (re)generation is allowed: nothing for this prospect has entered the send path. */
  canDraft(prospectId: number): { ok: boolean; reason: string | null } {
    const m = this.deps.messages;
    if (m.hasConfirmedFirstMessage(prospectId)) return { ok: false, reason: 'A first message has already been sent and confirmed; it is immutable.' };
    if (m.hasUncertainFirstMessage(prospectId)) return { ok: false, reason: 'A previous send is UNCERTAIN and must be reviewed before drafting again.' };
    if (m.hasSendingFirstMessage(prospectId)) return { ok: false, reason: 'A send is in progress for this prospect.' };
    const p = this.deps.prospectRepo.get(prospectId);
    if (!p) return { ok: false, reason: 'Prospect not found.' };
    if (p.conversationStage > 0) return { ok: false, reason: 'The prospect is past stage 0; first messages only apply at stage 0.' };
    if (p.status === 'archived' || p.status === 'disqualified') return { ok: false, reason: `The prospect is ${p.status}.` };
    return { ok: true, reason: null };
  }

  /**
   * Generate and persist a new draft version. Throws ConfigurationError
   * (no key), GroqError (API/JSON/schema failure) or DraftRejectedError
   * (rule validation failed twice). All are safe, typed and logged.
   */
  async draft(prospectId: number, options: { trigger: 'manual' | 'scheduler' } = { trigger: 'manual' }): Promise<MessageRecord> {
    const prospect = this.deps.prospects.get(prospectId);
    const allowed = this.canDraft(prospectId);
    if (!allowed.ok) throw new DraftNotAllowedError(allowed.reason ?? 'Drafting is not allowed for this prospect.');
    if (!this.deps.groq.isConfigured()) {
      throw new ConfigurationError('Groq API key is not configured. Add GROQ_API_KEY to your .env file and restart the app.');
    }

    const persona = this.deps.persona.getPersona();
    const rules = this.rules();
    const grounding = this.grounding(prospect);
    const previous = this.deps.messages.currentFirstMessage(prospectId);
    const isRegeneration = previous !== null;

    let problems: string[] = [];
    let rejectionCodes: string[] = [];
    let attempts = 0;
    let generated: { draft: FirstMessageDraft; model: string; latencyMs: number; promptTokens: number | null; completionTokens: number | null } | null = null;

    while (attempts < MAX_ATTEMPTS && !generated) {
      attempts++;
      const prompt = buildFirstMessagePrompt({ prospect, persona, rules, grounding, previousProblems: attempts > 1 ? problems : undefined });
      let result: Awaited<ReturnType<GroqService['generateStructured']>>;
      try {
        result = await this.deps.groq.generateStructured(FirstMessageDraftSchema, prompt, {
          system: FIRST_MESSAGE_SYSTEM,
          temperature: attempts === 1 ? 0.5 : 0.35,
          maxCompletionTokens: 2_000,
          timeoutMs: 45_000
        });
      } catch (err) {
        this.logRejected(prospect, err instanceof AppError ? err.userMessage : describeError(err), attempts);
        throw err instanceof AppError ? err : new GroqError('The AI request failed.', { cause: err });
      }
      const draftData = result.data as FirstMessageDraft;
      // Stage 0: conversation-first rules + cross-check of the model's own fact/inference report against the grounding.
      const validation = validateFirstMessage(draftData.message, prospect, persona, rules, {
        grounding,
        claims: { prospectFactsUsed: draftData.prospectFactsUsed, inferredClaims: draftData.inferredClaims }
      });
      if (validation.ok) {
        generated = {
          draft: draftData,
          model: result.raw.model,
          latencyMs: result.raw.latencyMs,
          promptTokens: result.raw.usage?.promptTokens ?? null,
          completionTokens: result.raw.usage?.completionTokens ?? null
        };
      } else {
        problems = validation.problems;
        rejectionCodes = validation.codes;
        this.logRejected(prospect, validation.problems.join(' '), attempts, validation.codes);
      }
    }
    if (!generated) {
      // Bounded attempts (MAX_ATTEMPTS) are exhausted and every one was a deterministic validation rejection
      // (never a Groq/network failure - those throw before this point and are retried normally). Park the
      // prospect so the scheduler's listNeedingDraft stops calling Groq for it every cycle; only a deliberate
      // operator action (reject-then-redraft, or clearing the review flag) tries again.
      const reason = `Stage-0 draft generation rejected after ${attempts} attempt(s): ${problems.join(' ')}`;
      this.deps.prospectRepo.setRequiresReview(prospect.id, true, reason);
      this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.PROSPECT_FLAGGED_FOR_REVIEW, `${prospect.fullName || prospect.linkedinProfileUrl} flagged for manual review: Stage-0 draft generation failed validation ${attempts} time(s) (${rejectionCodes.join(', ') || 'no codes'}). It will not be retried automatically.`, {
        entityType: 'prospect',
        entityId: String(prospect.id),
        metadata: { prospectId: prospect.id, attempts, codes: rejectionCodes, trigger: options.trigger }
      });
      throw new DraftRejectedError(problems, rejectionCodes);
    }

    const conversation = this.deps.conversations.ensureForProspect(prospect.id);
    const messageText = generated.draft.message.replace(/\r\n?/g, '\n').trim();
    const record = this.deps.messages.insertDraft({
      prospectId: prospect.id,
      conversationId: conversation.id,
      stage: 0,
      messageText,
      openerStyle: generated.draft.openerStyle,
      approach: generated.draft.approach,
      reasoningSummary: generated.draft.reasoningSummary,
      generation: {
        model: generated.model,
        latencyMs: generated.latencyMs,
        promptTokens: generated.promptTokens,
        completionTokens: generated.completionTokens,
        attempts,
        generatedAt: this.now().toISOString(),
        prospectFactsUsed: generated.draft.prospectFactsUsed,
        inferredClaims: generated.draft.inferredClaims,
        connectedOn: grounding.connectedOn,
        durationClaimAllowed: grounding.durationClaimAllowed
      },
      sendFingerprint: computeSendFingerprint({ prospectId: prospect.id, normalizedProfileUrl: prospect.linkedinProfileUrl, stage: 0, messageText }),
      generatedByAi: true
    });

    const action = isRegeneration ? OUTREACH_ACTIONS.FIRST_MESSAGE_REGENERATED : OUTREACH_ACTIONS.FIRST_MESSAGE_DRAFTED;
    this.deps.prospectRepo.setStatus(prospect.id, 'queued');
    this.deps.prospectRepo.recordAction(prospect.id, action, this.now().toISOString());
    this.deps.activity.info('linkedin', action, `${isRegeneration ? 'Regenerated' : 'Drafted'} first message v${record.version} for ${prospect.fullName || prospect.linkedinProfileUrl} (${generated.draft.approach}, ${generated.draft.openerStyle}).`, {
      entityType: 'prospect',
      entityId: String(prospect.id),
      metadata: {
        prospectId: prospect.id,
        messageId: record.id,
        version: record.version,
        trigger: options.trigger,
        model: generated.model,
        latencyMs: generated.latencyMs,
        attempts,
        chars: messageText.length
      }
    });
    return record;
  }

  private logRejected(prospect: ProspectRecord, reason: string, attempt: number, codes: string[] = []): void {
    this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_DRAFT_REJECTED, `Draft attempt ${attempt} for ${prospect.fullName || prospect.linkedinProfileUrl} rejected: ${reason}`, {
      entityType: 'prospect',
      entityId: String(prospect.id),
      metadata: { prospectId: prospect.id, attempt, codes }
    });
  }
}

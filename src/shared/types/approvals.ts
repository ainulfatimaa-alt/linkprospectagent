import type { FirstMessageSendResult } from './outreach';
import type { ReplyCandidateStatus, ReplyDecisionMode, ReplyIntent } from './replies';

/** The decision recorded on an approval (column `status`). */
export type ApprovalDecisionStatus = 'pending' | 'approved' | 'rejected' | 'edited' | 'expired' | 'cancelled';
/** What happened on LinkedIn after an approval (column `delivery_status`); null = not attempted / waiting for a send slot. */
export type ApprovalDeliveryStatus = 'sending' | 'sent' | 'failed' | 'uncertain';
/** One state for the UI, derived from decision + delivery. */
export type ApprovalState = 'PENDING' | 'APPROVED' | 'EDITED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED' | 'SENDING' | 'SENT' | 'FAILED' | 'UNCERTAIN';
export type ApprovalChannel = 'desktop' | 'whatsapp';

/** Why an AI reply suggestion could not be produced. */
export type SuggestionFailureCode =
  | 'AI_NOT_CONFIGURED'
  | 'AI_AUTH_FAILED'
  | 'AI_RATE_LIMITED'
  | 'AI_UNAVAILABLE'
  | 'AI_EMPTY_RESPONSE'
  | 'AI_BAD_FORMAT'
  | 'VALIDATION_REJECTED'
  | 'NOT_ANSWERABLE'
  /** The reply is a meeting matter waiting for an operator step in Meetings (e.g. book the chosen time). */
  | 'MEETING_ACTION_NEEDED'
  | 'AI_ERROR';

export const SUGGESTION_FAILURE_LABEL: Record<SuggestionFailureCode, string> = {
  AI_NOT_CONFIGURED: 'No AI key is configured (Settings > AI).',
  AI_AUTH_FAILED: 'The AI provider rejected the API key.',
  AI_RATE_LIMITED: 'The AI provider is rate-limiting requests; try again in a minute.',
  AI_UNAVAILABLE: 'The AI provider could not be reached or had an error; try again later.',
  AI_EMPTY_RESPONSE: 'The AI returned an empty reply.',
  AI_BAD_FORMAT: 'The AI returned a reply in an unexpected format.',
  VALIDATION_REJECTED: 'Every generated reply was rejected by the safety checks.',
  NOT_ANSWERABLE: 'This message should not be answered (the conversation moved on or the contact opted out).',
  MEETING_ACTION_NEEDED: 'A meeting step is needed first (see Meetings).',
  AI_ERROR: 'The AI request failed.'
};

/** The last suggestion attempt for a pending approval that still has no suggestion. */
export interface SuggestionAttempt {
  code: SuggestionFailureCode;
  /** Short technical detail (never a credential). */
  message: string;
  attemptedAt: string;
  /** Model calls made in that attempt. */
  attempts: number;
  /** True when the app tried on its own, false when the operator asked. */
  automatic: boolean;
}

/**
 * READY: a suggestion is shown. GENERATING: a request is running.
 * FAILED: the last attempt failed (see code). PENDING_AUTO: AI is set up and
 * the app will try on its own shortly. MANUAL_ONLY: this kind of message
 * (sensitive, needs facts, possible opt-out) or a reply whose bounded
 * automatic generation was already used is only generated on request.
 * AUTO_OFF / AI_OFF: nothing will be
 * generated unless the operator asks (and, for AI_OFF, an AI key is added).
 */
export type SuggestionState = 'READY' | 'GENERATING' | 'FAILED' | 'PENDING_AUTO' | 'MANUAL_ONLY' | 'AUTO_OFF' | 'AI_OFF';

export interface SuggestionStatus {
  state: SuggestionState;
  code: SuggestionFailureCode | null;
  message: string | null;
  attemptedAt: string | null;
  automatic: boolean | null;
}

export const APPROVAL_STATES: readonly ApprovalState[] = ['PENDING', 'APPROVED', 'EDITED', 'SENDING', 'SENT', 'FAILED', 'UNCERTAIN', 'REJECTED', 'EXPIRED', 'CANCELLED'];

export interface ApprovalRecord {
  id: number;
  /** Human identifier, e.g. LP-1042. Derived from the never-reused row id. */
  code: string;
  state: ApprovalState;
  status: ApprovalDecisionStatus;
  deliveryStatus: ApprovalDeliveryStatus | null;
  prospectId: number | null;
  replyCandidateId: number | null;
  conversationId: number | null;
  /** The reply draft (version) this approval was created for; null when there is no AI suggestion. */
  draftMessageId: number | null;
  inboundFingerprint: string | null;
  /** The AI suggestion shown for approval ('' when none was generated). */
  proposedContent: string;
  /** The exact text authorized for sending (the suggestion on APPROVE, the operator's text on EDIT). */
  finalContent: string | null;
  /** The message row that is (or was) sent for this approval. */
  sentMessageId: number | null;
  channel: ApprovalChannel;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  expiresAt: string | null;
  deliveryCode: string | null;
  deliveryMessage: string | null;
  deliveredAt: string | null;
  lastAttemptAt: string | null;
  whatsappNotifiedAt: string | null;
  /** Last failed suggestion attempt (pending approvals without a suggestion only). */
  suggestionAttempt: SuggestionAttempt | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalListItem extends ApprovalRecord {
  prospectName: string | null;
  company: string | null;
  linkedinProfileUrl: string | null;
  inboundText: string | null;
  inboundAt: string | null;
  intent: ReplyIntent | null;
  decisionMode: ReplyDecisionMode | null;
  candidateStatus: ReplyCandidateStatus | null;
  candidateReason: string | null;
  /** Whether an AI suggestion exists, is being generated, failed (with why) or will not be generated automatically. */
  suggestion: SuggestionStatus;
  /** Set when the suggestion was written by the meeting automation (proposal, clarification, confirmation, ...). */
  meetingKind?: string | null;
}

export interface ApprovalDetail extends ApprovalListItem {
  /** Recent conversation as recorded, oldest first (settled history + confirmed sends). */
  conversation: { direction: 'inbound' | 'outbound'; text: string; sentAt: string | null }[];
}

export type ApprovalActionOutcome = 'SENT' | 'QUEUED' | 'BLOCKED' | 'FAILED' | 'UNCERTAIN' | 'REJECTED' | 'UPDATED';

export interface ApprovalActionResult {
  approval: ApprovalListItem;
  outcome: ApprovalActionOutcome;
  message: string;
  send: FirstMessageSendResult | null;
}

export interface ApprovalStats {
  pending: number;
  /** Approved or edited, waiting for a send slot. */
  queued: number;
  sentToday: number;
  failed: number;
  uncertain: number;
}

export interface ApprovalListQuery {
  states?: ApprovalState[];
  limit?: number;
  offset?: number;
}

/** Formats the human approval code for a row id. */
export function approvalCodeFor(id: number): string {
  return `LP-${1000 + id}`;
}

/** Why an approved reply is still waiting, in the operator's words (from the transient send code that queued it). */
export const QUEUE_REASON_LABEL: Record<string, string> = {
  MINIMUM_DELAY_NOT_ELAPSED: 'the minimum gap between LinkedIn messages has not passed yet',
  OUTSIDE_ACTIVE_HOURS: 'it is outside the sending hours',
  DAILY_LIMIT_REACHED: "today's sending limit is reached",
  SEND_IN_PROGRESS: 'another message is being sent',
  BROWSER_BUSY: 'the LinkedIn browser is busy',
  BROWSER_CLOSED: 'the LinkedIn browser is closed',
  LINKEDIN_STATE_UNKNOWN: 'LinkedIn could not be confirmed as signed in',
  LINKEDIN_NOT_CONNECTED: 'LinkedIn is not connected',
  CONVERSATION_HISTORY_UNCLEAR: 'the conversation did not load completely',
  COMPOSER_UNSTABLE: 'the LinkedIn message box was still loading',
  CAMPAIGN_NOT_RUNNING: 'the campaign is paused',
  AUTOMATION_PAUSED: 'automation is paused in Settings',
  SCHEDULER_HALTED: 'automatic sending is halted',
  APP_RESTARTED: 'the app restarted before it was sent'
};

/** "Reply approved and queued..." - only for an approval the app actually accepted and queued. */
export function queuedMessage(code: string | null): string {
  const why = code ? QUEUE_REASON_LABEL[code] : null;
  return `Reply approved and queued. Waiting for the next eligible sending slot${why ? ` (${why})` : ''}.`;
}

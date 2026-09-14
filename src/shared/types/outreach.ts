import type { ActivityEntry } from './activity';
import type { LinkedInAccountState } from './linkedin';
import type { ProspectRecord } from './prospect';

/** Persisted send state of an outbound message row. `sent` == CONFIRMED. */
export type MessageSendStatus =
  | 'draft'
  | 'superseded'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'uncertain'
  | 'received'
  | 'pending_approval'
  | 'approved'
  | 'scheduled';

export type MessageDirection = 'outbound' | 'inbound';
export type MessageType = 'first_message' | 'followup' | 'reply';
export type MessageApproach = 'DIRECT' | 'INDIRECT';

/** Typed result of one guarded send attempt. */
export type SendOutcome = 'CONFIRMED' | 'FAILED' | 'UNCERTAIN' | 'BLOCKED';

/**
 * Every reason a send can be refused before the browser is touched (pre-send
 * policy) or stopped by the browser provider before submission.
 */
export type SendBlockReason =
  | 'AUTOMATION_PAUSED'
  | 'SESSION_PAUSED'
  | 'BROWSER_CLOSED'
  | 'LINKEDIN_LOGIN_REQUIRED'
  | 'LINKEDIN_CHECKPOINT'
  | 'LINKEDIN_CAPTCHA'
  | 'LINKEDIN_VERIFICATION_REQUIRED'
  | 'LINKEDIN_RESTRICTED'
  | 'LINKEDIN_SUSPICIOUS_ACTIVITY'
  | 'LINKEDIN_STATE_UNKNOWN'
  | 'LINKEDIN_NOT_CONNECTED'
  | 'OUTSIDE_ACTIVE_HOURS'
  | 'DAILY_LIMIT_REACHED'
  | 'MINIMUM_DELAY_NOT_ELAPSED'
  | 'PROSPECT_NOT_FOUND'
  | 'PROSPECT_NOT_ELIGIBLE'
  | 'NO_DRAFT'
  | 'DRAFT_NOT_SENDABLE'
  | 'ALREADY_SENT'
  | 'UNCERTAIN_PENDING_REVIEW'
  | 'DUPLICATE_FINGERPRINT'
  | 'SEND_IN_PROGRESS'
  | 'SCHEDULER_HALTED'
  | 'RECIPIENT_MISMATCH'
  | 'EXISTING_CONVERSATION'
  | 'INVALID_PROFILE_URL';

/** Failure codes produced by the browser send path (clear, known failures). */
export type SendFailureCode =
  | 'BROWSER_ERROR'
  | 'NAVIGATION_FAILED'
  | 'PROFILE_NOT_FOUND'
  | 'MESSAGE_CONTROL_UNAVAILABLE'
  | 'COMPOSER_NOT_FOUND'
  | 'COMPOSER_TEXT_MISMATCH'
  | 'SEND_CONTROL_UNAVAILABLE'
  | 'SEND_REJECTED'
  | 'MANUAL_NOT_SENT'
  | 'INTERNAL_ERROR';

/** Codes for UNCERTAIN outcomes (submission may have happened). */
export type SendUncertainCode = 'CONFIRMATION_TIMEOUT' | 'BROWSER_LOST_AFTER_SUBMIT' | 'STATE_CHANGED_AFTER_SUBMIT' | 'EVIDENCE_AMBIGUOUS';

export type SendResultCode = SendBlockReason | SendFailureCode | SendUncertainCode | 'CONFIRMED';

export interface FirstMessageSendResult {
  outcome: SendOutcome;
  code: SendResultCode;
  /** User-facing explanation (never contains secrets or raw DOM). */
  message: string;
  prospectId: number;
  messageId: number | null;
  accountState: LinkedInAccountState | null;
  /** 'scheduler' or 'manual' */
  trigger: SendTrigger;
  at: string;
}

export type SendTrigger = 'manual' | 'scheduler';

/** Metadata about how a draft was generated (never includes the prompt's secrets). */
export interface DraftGenerationMeta {
  model: string | null;
  latencyMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  attempts: number;
  generatedAt: string;
}

export interface MessageRecord {
  id: number;
  prospectId: number;
  conversationId: number | null;
  direction: MessageDirection;
  messageType: MessageType;
  stage: number;
  messageText: string;
  openerStyle: string | null;
  approach: MessageApproach | null;
  /** Short user-facing rationale from the model. Never hidden chain-of-thought. */
  reasoningSummary: string | null;
  generation: DraftGenerationMeta | null;
  version: number;
  sendFingerprint: string | null;
  status: MessageSendStatus;
  generatedByAi: boolean;
  sentBusinessDate: string | null;
  submittedAt: string | null;
  sentAt: string | null;
  confirmedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Everything the prospect detail panel shows. */
export interface ProspectDetail {
  prospect: ProspectRecord;
  /** The live (non-superseded) outbound first message row, if any. */
  currentMessage: MessageRecord | null;
  /** All first-message versions, newest first (includes superseded and the current). */
  versions: MessageRecord[];
  activity: ActivityEntry[];
  /** True when the current message may still be regenerated / edited. */
  canRegenerate: boolean;
  /** True when the current message may be handed to the guarded send path. */
  canSend: boolean;
}

export interface UncertainResolutionInput {
  messageId: number;
  /** What the user found when checking LinkedIn manually. */
  resolution: 'sent' | 'not_sent';
}

export interface SchedulerStatus {
  enabled: boolean;
  running: boolean;
  pollSeconds: number;
  lastCycleAt: string | null;
  nextCycleAt: string | null;
  /** Human-readable summary of what the last cycle decided. */
  lastCycleSummary: string | null;
  lastSendOutcome: SendOutcome | null;
  lastSendAt: string | null;
  draftsThisSession: number;
  confirmedSendsThisSession: number;
  /** Set when the scheduler stopped auto-sending after an UNCERTAIN or repeated FAILED outcome; cleared by the user. */
  haltedReason: string | null;
  /** True when a send is currently inside the browser send path. */
  sendInProgress: boolean;
}

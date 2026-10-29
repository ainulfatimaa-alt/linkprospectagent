import type { ActivityEntry } from './activity';
import type { LinkedInAccountState } from './linkedin';
import type { ProspectRecord } from './prospect';

/** Persisted send state of an outbound message row. `sent` == CONFIRMED. */
export type MessageSendStatus =
  | 'draft'
  /** Withdrawn by validation or an operator before ever entering the send path. Kept for audit; never sendable. */
  | 'rejected'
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

/** Explicit send mode. Never inferred from the DOM. */
/**
 * FIRST_MESSAGE refuses a thread that already has messages; FOLLOW_UP requires
 * a thread that still ENDS with the outbound it continues; REPLY answers one
 * specific inbound message and requires that message to still be the LAST one
 * in the thread (so a conversation the operator answered by hand is never
 * answered again).
 */
export type SendMode = 'FIRST_MESSAGE' | 'FOLLOW_UP' | 'REPLY';

/**
 * Every reason a send can be refused before the browser is touched (pre-send
 * policy) or stopped by the browser provider before submission.
 */
export type SendBlockReason =
  | 'AUTOMATION_PAUSED'
  | 'CAMPAIGN_NOT_RUNNING'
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
  | 'BROWSER_BUSY'
  | 'SCHEDULER_HALTED'
  | 'RECIPIENT_MISMATCH'
  | 'EXISTING_CONVERSATION'
  | 'NO_EXISTING_CONVERSATION'
  | 'CONVERSATION_MISMATCH'
  /** FOLLOW_UP only: the contact sent a newer message after the draft was generated - a reply to handle, never an automated follow-up. The stale draft/candidate is expired and the thread re-classified. */
  | 'INBOUND_SINCE_DRAFT'
  /** FOLLOW_UP only: a newer outbound message (sent outside the app) is already the last message; the stale draft/candidate is expired and the thread re-classified. */
  | 'CONVERSATION_ADVANCED'
  /** FOLLOW_UP only: the contact has replied at some point in this conversation (any genuine inbound message, however old). The generic no-reply sequence never applies to them again; further contact goes through the reply workflow. */
  | 'PROSPECT_HAS_REPLIED'
  /** REPLY only: the thread already ends with an outbound message, so this inbound has been answered (by the operator on LinkedIn, or earlier). Nothing is sent; the row is reconciled as handled. */
  | 'INBOUND_ALREADY_ANSWERED'
  /** REPLY only: the contact sent something newer after the reply was drafted; the frozen draft no longer answers the conversation. */
  | 'INBOUND_SUPERSEDED'
  /** REPLY only: automatic replies are switched off in Settings. */
  | 'AUTO_REPLY_DISABLED'
  /** The composer already contained text that is not the exact draft; nothing was typed or sent. */
  | 'COMPOSER_NOT_EMPTY'
  /** LinkedIn kept replacing the composer while the page finished loading; nothing was typed or sent. Transient: retried on a later cycle, never counted as a failed send. */
  | 'COMPOSER_UNSTABLE'
  /** The thread's message history could not be settled to a stable result (empty-or-not) within the bounded poll window; never treated as proof of an empty thread. Transient: retryable. */
  | 'CONVERSATION_HISTORY_UNCLEAR'
  /** FIRST_MESSAGE only: the thread showed no messages for the whole settle window, but nothing positively proved it empty (EMPTY_OBSERVED). Deterministic: the prospect is parked for review. */
  | 'CONVERSATION_EMPTY_UNVERIFIED'
  /** FIRST_MESSAGE only: the app database already holds messages with this contact (imported or sent). Deterministic: parked for review. */
  | 'RECORDED_HISTORY_EXISTS'
  /** REPLY only: a reply to an inbound message is never sent by the scheduler; it needs an explicit operator approval. */
  | 'REPLY_REQUIRES_APPROVAL'
  | 'DO_NOT_CONTACT'
  | 'REQUIRES_REVIEW'
  | 'UNANSWERED_INBOUND'
  | 'ACTIVE_CONVERSATION'
  | 'FOLLOWUP_NOT_ELIGIBLE'
  | 'FOLLOWUP_DISABLED'
  | 'FOLLOWUP_MAX_ATTEMPTS'
  | 'FOLLOWUP_TOO_SOON'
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
  /** The expected page structure (e.g. the connections list) could not be recognised; markup may have changed. */
  | 'LIST_UNRECOGNISED'
  | 'INTERNAL_ERROR';

/** Codes for UNCERTAIN outcomes (submission may have happened). */
export type SendUncertainCode = 'CONFIRMATION_TIMEOUT' | 'BROWSER_LOST_AFTER_SUBMIT' | 'STATE_CHANGED_AFTER_SUBMIT' | 'EVIDENCE_AMBIGUOUS';

export type SendResultCode = SendBlockReason | SendFailureCode | SendUncertainCode | 'CONFIRMED';

export interface FirstMessageSendResult {
  outcome: SendOutcome;
  mode: SendMode;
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
  /** Stage-0 grounding recorded with the draft (model-reported facts/inferences, verified connection date). */
  prospectFactsUsed?: string[];
  inferredClaims?: string[];
  connectedOn?: string | null;
  durationClaimAllowed?: boolean;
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
  followupStyle: string | null;
  /** Follow-up candidate this draft belongs to, if any. */
  candidateId: number | null;
  /** True for history discovered on LinkedIn (sent/received outside the app). */
  imported: boolean;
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
  /** For imported LinkedIn history: raw LinkedIn date/time text, display timezone and how sentAt was derived. */
  timing: MessageTiming | null;
  confirmedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Provenance of an imported message's `sentAt` (see LinkedInThreadTiming in the provider layer). */
export interface MessageTiming {
  rawDateText: string | null;
  rawTimeText: string | null;
  rawDatetime: string | null;
  displayTimeZone: string | null;
  source: 'datetime' | 'display' | 'none';
}

/** Everything the prospect detail panel shows. */
export interface ProspectDetail {
  prospect: ProspectRecord;
  /** The live (non-superseded) outbound first message row, if any. */
  currentMessage: MessageRecord | null;
  /** All first-message versions, newest first (includes superseded and the current). */
  versions: MessageRecord[];
  /** Full conversation history (inbound + outbound, imported + app-sent), oldest first. */
  history: MessageRecord[];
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
  /** True when a campaign is RUNNING (the only thing that enables scheduled outreach). */
  enabled: boolean;
  campaignId: number | null;
  campaignName: string | null;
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
  /**
   * Set when the scheduler stopped auto-sending after an UNCERTAIN or repeated
   * FAILED outcome; cleared only by the operator. Persisted (see
   * `scheduler_halt_state`), so a restart or a crash restores it rather than
   * silently resuming auto-sending.
   */
  haltedReason: string | null;
  /** When the halt currently in force was decided; null when not halted. */
  haltedAt: string | null;
  /** True when a send is currently inside the browser send path. */
  sendInProgress: boolean;
  /** Automatic audience replenishment for the running campaign (null when no campaign is running). */
  replenishment: ReplenishmentStatus | null;
  /** When the cycle now in progress started (null when idle). */
  cycleInProgressSince?: string | null;
  /** A cycle has been running longer than the stall limit (waiting on a browser or AI call that did not answer). */
  cycleStalled?: boolean;
  /** Code and explanation of the last send attempt's outcome (CONFIRMED, or why it was blocked / failed). */
  lastSendCode?: string | null;
  lastSendMessage?: string | null;
}

export interface ReplenishmentStatus {
  /** Below the low-water mark and not yet back above the high-water mark: the scheduler is topping up. */
  active: boolean;
  /** ELIGIBLE + QUEUED members of the running campaign. */
  supply: number;
  lowWater: number;
  highWater: number;
  /** Discovered connections whose conversation has not been classified yet. */
  pendingHistory: number;
  /** The connections list has been read to its end. */
  discoveryComplete: boolean;
  /** Nothing left to classify or discover; replenishment has nothing to do until more connections exist. */
  exhausted: boolean;
  lastAction: string | null;
  lastActionAt: string | null;
  consecutiveFailures: number;
  backoffUntil: string | null;
  /** Set after repeated failed batches; cleared by the operator together with the scheduler halt. */
  haltedReason: string | null;
  /** Replied conversations due for a read-only reconcile (manual operator replies on LinkedIn). */
  replyReconcilePending: number;
}

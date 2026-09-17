export const APP_NAME = 'LINKPROSPECT AGENT';
export const APP_DISPLAY_NAME = 'LinkProspect Agent';
export const APP_VERSION = '0.1.0';
export const APP_PHASE = 'Phase 3.5';

/** Default business timezone used for daily counters and active hours. */
export const DEFAULT_BUSINESS_TIMEZONE = 'Asia/Dubai';

/** Hard daily ceiling for LinkedIn first messages for this client. */
export const LINKEDIN_HARD_DAILY_CEILING = 100;

/** Fallback when neither the setting nor GROQ_MODEL is set. llama-3.3-70b-versatile was retired by Groq in 2026. */
export const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';

/**
 * Classification reason persisted (connection + prospect review reason) when
 * an EMPTY history read could not be confirmed stable within the bounded
 * settle window (thread-settle.ts). It is the ONLY UNCLEAR reason the
 * re-verification batch may retry: the thread was readable and the recipient
 * verified, only emptiness was unconfirmed. Other UNCLEAR reasons (recipient
 * mismatch, profile not found, unreadable thread) are never retried
 * automatically.
 */
export const HISTORY_UNSETTLED_REASON = 'The conversation history could not be confirmed empty within the bounded settle window; manual review required.';

/** Activity log action names for the Phase 3 outreach pipeline. */
export const OUTREACH_ACTIONS = {
  PROSPECT_CREATED: 'PROSPECT_CREATED',
  PROSPECT_UPDATED: 'PROSPECT_UPDATED',
  PROSPECT_IMPORTED: 'PROSPECT_IMPORTED',
  FIRST_MESSAGE_DRAFTED: 'FIRST_MESSAGE_DRAFTED',
  FIRST_MESSAGE_REGENERATED: 'FIRST_MESSAGE_REGENERATED',
  FIRST_MESSAGE_DRAFT_REJECTED: 'FIRST_MESSAGE_DRAFT_REJECTED',
  FIRST_MESSAGE_SEND_BLOCKED: 'FIRST_MESSAGE_SEND_BLOCKED',
  /** The browser-side verification contradicted the prospect's record; the prospect is parked for manual review, never retried automatically. */
  PROSPECT_FLAGGED_FOR_REVIEW: 'PROSPECT_FLAGGED_FOR_REVIEW',
  /** Step-by-step browser trace of a send attempt that did not confirm (blocked/failed/uncertain). */
  SEND_TRACE: 'SEND_TRACE',
  FIRST_MESSAGE_SEND_STARTED: 'FIRST_MESSAGE_SEND_STARTED',
  FIRST_MESSAGE_SENT: 'FIRST_MESSAGE_SENT',
  FIRST_MESSAGE_FAILED: 'FIRST_MESSAGE_FAILED',
  FIRST_MESSAGE_UNCERTAIN: 'FIRST_MESSAGE_UNCERTAIN',
  FIRST_MESSAGE_UNCERTAIN_RESOLVED: 'FIRST_MESSAGE_UNCERTAIN_RESOLVED',
  DAILY_LIMIT_REACHED: 'DAILY_LIMIT_REACHED',
  LINKEDIN_SEND_PAUSED: 'LINKEDIN_SEND_PAUSED',
  SCHEDULER_STARTED: 'SCHEDULER_STARTED',
  SCHEDULER_STOPPED: 'SCHEDULER_STOPPED',
  SCHEDULER_HALTED: 'SCHEDULER_HALTED',
  SCHEDULER_RESUMED: 'SCHEDULER_RESUMED',
  // Phase 3.5
  CONNECTION_SYNC_STARTED: 'CONNECTION_SYNC_STARTED',
  CONNECTION_SYNC_PROGRESS: 'CONNECTION_SYNC_PROGRESS',
  CONNECTION_SYNC_PAUSED: 'CONNECTION_SYNC_PAUSED',
  CONNECTION_SYNC_COMPLETED: 'CONNECTION_SYNC_COMPLETED',
  CONNECTION_DISCOVERED: 'CONNECTION_DISCOVERED',
  CONVERSATION_CLASSIFIED: 'CONVERSATION_CLASSIFIED',
  FOLLOWUP_CANDIDATE_CREATED: 'FOLLOWUP_CANDIDATE_CREATED',
  FOLLOWUP_DRAFTED: 'FOLLOWUP_DRAFTED',
  FOLLOWUP_DRAFT_REJECTED: 'FOLLOWUP_DRAFT_REJECTED',
  FOLLOWUP_SKIPPED: 'FOLLOWUP_SKIPPED',
  FOLLOWUP_BLOCKED: 'FOLLOWUP_BLOCKED',
  FOLLOWUP_SEND_STARTED: 'FOLLOWUP_SEND_STARTED',
  FOLLOWUP_SENT: 'FOLLOWUP_SENT',
  FOLLOWUP_FAILED: 'FOLLOWUP_FAILED',
  FOLLOWUP_UNCERTAIN: 'FOLLOWUP_UNCERTAIN',
  DO_NOT_CONTACT_SET: 'DO_NOT_CONTACT_SET',
  DO_NOT_CONTACT_CLEARED: 'DO_NOT_CONTACT_CLEARED'
} as const;
export type OutreachAction = (typeof OUTREACH_ACTIONS)[keyof typeof OUTREACH_ACTIONS];

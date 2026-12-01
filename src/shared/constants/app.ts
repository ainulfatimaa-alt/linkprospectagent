export const APP_NAME = 'LINKPROSPECT AGENT';
export const APP_DISPLAY_NAME = 'LinkProspect Agent';
export const APP_VERSION = '0.2.1';
export const APP_PHASE = 'Release candidate';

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
/** UNCLEAR reason for a thread that read empty throughout the settle window but was never POSITIVELY verified empty (EMPTY_OBSERVED). */
/** UNCLEAR reason for a thread LinkedIn reported as an existing conversation although no message rendered: history exists but was not read. */
export const HISTORY_EXISTING_UNREAD_REASON = 'LinkedIn reported an existing conversation with this contact, but its messages did not load; manual review required (never treated as never-contacted).';
export const HISTORY_EMPTY_UNVERIFIED_REASON = 'The conversation showed no messages, but an empty thread could not be positively verified (messages can attach late); manual review required before any first message.';

/**
 * Automatic campaign replenishment (inventory of sendable Stage-0 prospects,
 * NOT permission to send more): while a campaign is RUNNING and its supply of
 * ELIGIBLE + QUEUED members drops below the low-water mark, the scheduler
 * performs at most ONE small read-only LinkedIn operation per cycle - a
 * history-classification batch of already discovered connections first, else
 * one page of the connections list - until the supply reaches the high-water
 * mark or nothing is left to discover. Every operation goes through the same
 * explicit sync batches, settled history reader, shared browser lock and
 * safety checks the operator's buttons use. Sends keep priority: a due send
 * inside REPLENISH_SEND_PRIORITY_WINDOW_MS defers replenishment.
 */
export const REPLENISH_LOW_WATER = 5;
export const REPLENISH_HIGH_WATER = 15;
/** Threads classified per replenishment cycle (each read ~20-30 s through the settled reader). */
export const REPLENISH_HISTORY_BATCH = 5;
/** Connections-list entries discovered per replenishment cycle (one page). */
export const REPLENISH_DISCOVERY_BATCH = 25;
export const REPLENISH_SEND_PRIORITY_WINDOW_MS = 5 * 60_000;
/** After a failed/paused batch, wait this long before the next replenishment attempt; halt after N consecutive failures. */
export const REPLENISH_FAILURE_BACKOFF_MS = 5 * 60_000;
export const REPLENISH_MAX_CONSECUTIVE_FAILURES = 3;
/**
 * Reply reconciliation: a conversation classified INBOUND_REPLY /
 * ACTIVE_CONVERSATION is re-read (read-only, settled reader) once its last
 * history read is older than this, so an operator's manual reply on LinkedIn
 * moves it out of WAITING_FOR_APPROVAL through the normal classification path.
 */
export const REPLY_RECONCILE_AFTER_HOURS = 24;
export const REPLY_RECONCILE_BATCH = 2;
/** Just-in-time top-up: minimum time between two conversation checks, so a day's checks are never a burst. */
export const JIT_CHECK_MIN_GAP_MS = 3 * 60_000;
/**
 * Stale OUTBOUND_NO_REPLY refresh: an explicit, read-only operator action that
 * re-reads already-discovered no-reply conversations whose last history read
 * is older than this (default; the operator may pass another threshold), so a
 * reply that arrived since is recorded before a campaign is resumed.
 */
export const STALE_OUTBOUND_REFRESH_AFTER_HOURS = 24;
export const STALE_OUTBOUND_REFRESH_BATCH = 10;

/** Activity log action names for the Phase 3 outreach pipeline. */
/** Typed by the operator to release the emergency stop (checked in the main process, not only in the UI). */
export const EMERGENCY_STOP_RELEASE_PHRASE = 'RELEASE EMERGENCY STOP';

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
  REPLENISHMENT_STARTED: 'REPLENISHMENT_STARTED',
  REPLENISHMENT_SATISFIED: 'REPLENISHMENT_SATISFIED',
  REPLENISHMENT_EXHAUSTED: 'REPLENISHMENT_EXHAUSTED',
  REPLENISHMENT_HALTED: 'REPLENISHMENT_HALTED',
  REPLENISHMENT_CHECK: 'REPLENISHMENT_CHECK',
  REPLENISHMENT_DAILY_LIMIT: 'REPLENISHMENT_DAILY_LIMIT',
  REPLY_RECONCILED: 'REPLY_RECONCILED',
  /** Read-only refresh of stale OUTBOUND_NO_REPLY conversations (one summary per batch). */
  STALE_OUTBOUND_REFRESHED: 'STALE_OUTBOUND_REFRESHED',
  /** The stale-outbound refresh found an inbound message the database did not know about. */
  STALE_OUTBOUND_NEW_INBOUND: 'STALE_OUTBOUND_NEW_INBOUND',
  /** Step trace of one stale-outbound thread read (diagnostics; one row per read, bounded). */
  STALE_OUTBOUND_READ_TRACE: 'STALE_OUTBOUND_READ_TRACE',
  FOLLOWUP_CANDIDATE_CREATED: 'FOLLOWUP_CANDIDATE_CREATED',
  FOLLOWUP_DRAFTED: 'FOLLOWUP_DRAFTED',
  FOLLOWUP_DRAFT_REJECTED: 'FOLLOWUP_DRAFT_REJECTED',
  FOLLOWUP_SKIPPED: 'FOLLOWUP_SKIPPED',
  FOLLOWUP_BLOCKED: 'FOLLOWUP_BLOCKED',
  /** A drafted follow-up was withdrawn at send time because the live thread had moved on (reply or newer outbound). */
  FOLLOWUP_SUPERSEDED: 'FOLLOWUP_SUPERSEDED',
  /** The scheduler created a follow-up candidate for an app-sent conversation whose follow-up timing came due. */
  FOLLOWUP_CANDIDATES_ENSURED: 'FOLLOWUP_CANDIDATES_ENSURED',
  /** One-off reviewed maintenance: a historical send the app had recorded as failed was verified delivered and repaired to a confirmed send. */
  HISTORICAL_SEND_REPAIRED: 'HISTORICAL_SEND_REPAIRED',
  // Automatic replies to inbound messages
  /** An unanswered inbound message was detected and recorded as a reply candidate. */
  REPLY_CANDIDATE_CREATED: 'REPLY_CANDIDATE_CREATED',
  /** A reply was generated and passed validation. */
  REPLY_DRAFTED: 'REPLY_DRAFTED',
  /** A generated reply failed validation and was not sent. */
  REPLY_DRAFT_REJECTED: 'REPLY_DRAFT_REJECTED',
  REPLY_SEND_STARTED: 'REPLY_SEND_STARTED',
  REPLY_SENT: 'REPLY_SENT',
  REPLY_FAILED: 'REPLY_FAILED',
  REPLY_UNCERTAIN: 'REPLY_UNCERTAIN',
  REPLY_BLOCKED: 'REPLY_BLOCKED',
  /** The conversation moved on (the operator answered by hand, or a newer message arrived): nothing was sent. */
  REPLY_SKIPPED: 'REPLY_SKIPPED',
  /** The inbound message needs a person; it will not be answered automatically. */
  REPLY_NEEDS_REVIEW: 'REPLY_NEEDS_REVIEW',
  /** A clear do-not-contact request: outreach stopped, nothing sent. */
  REPLY_OPT_OUT: 'REPLY_OPT_OUT',
  FOLLOWUP_SEND_STARTED: 'FOLLOWUP_SEND_STARTED',
  FOLLOWUP_SENT: 'FOLLOWUP_SENT',
  FOLLOWUP_FAILED: 'FOLLOWUP_FAILED',
  FOLLOWUP_UNCERTAIN: 'FOLLOWUP_UNCERTAIN',
  DO_NOT_CONTACT_SET: 'DO_NOT_CONTACT_SET',
  DO_NOT_CONTACT_CLEARED: 'DO_NOT_CONTACT_CLEARED'
} as const;
export type OutreachAction = (typeof OUTREACH_ACTIONS)[keyof typeof OUTREACH_ACTIONS];

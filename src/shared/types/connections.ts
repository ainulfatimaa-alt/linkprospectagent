import type { MessageRecord } from './outreach';

/** Result of classifying a LinkedIn conversation with an existing connection. */
export type ConversationState =
  | 'NEVER_CONTACTED'
  | 'OUTBOUND_NO_REPLY'
  | 'INBOUND_REPLY'
  | 'OPTED_OUT'
  | 'ACTIVE_CONVERSATION'
  | 'UNCLEAR'
  /** Conversation not inspected yet. */
  | 'UNKNOWN';

export const CONVERSATION_STATES: readonly ConversationState[] = [
  'NEVER_CONTACTED',
  'OUTBOUND_NO_REPLY',
  'INBOUND_REPLY',
  'OPTED_OUT',
  'ACTIVE_CONVERSATION',
  'UNCLEAR',
  'UNKNOWN'
];

/** What the pipeline intends to do with a connection next. Never a send by itself. */
export type ConnectionNextAction =
  | 'first_message'
  | 'followup_candidate'
  | 'reply_candidate'
  | 'conversation_candidate'
  | 'manual_review'
  | 'do_not_contact'
  | 'pending_sync'
  | 'none';

export interface ConnectionRecord {
  id: number;
  linkedinProfileUrl: string;
  fullName: string;
  firstName: string;
  lastName: string;
  headline: string;
  companyName: string;
  connectionStatus: 'connected';
  prospectId: number | null;
  conversationDiscovered: boolean;
  conversationState: ConversationState;
  classificationReason: string | null;
  messageCount: number;
  lastMessageAt: string | null;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  nextAction: ConnectionNextAction;
  doNotContact: boolean;
  doNotContactReason: string | null;
  /** YYYY-MM-DD from LinkedIn's "Connected on" label when it could be parsed; metadata only. */
  connectedOn: string | null;
  lastSyncedAt: string | null;
  historySyncedAt: string | null;
  /** True when this classification came from the settled history reader (thread-settle.ts). False = classified by the pre-fix racy reader; a NEVER_CONTACTED state here must not be trusted as Stage-0 eligible without re-verification (the prospect is parked requiresReview). */
  historyVerifiedSettled: boolean;
  /** NEVER_CONTACTED classified from a positively verified empty thread (compose evidence). False for every legacy row. */
  emptyEvidenceVerified: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ConnectionListResult {
  items: ConnectionRecord[];
  total: number;
}

export interface ConnectionStats {
  total: number;
  pendingHistory: number;
  neverContacted: number;
  outboundNoReply: number;
  inboundReply: number;
  activeConversation: number;
  optedOut: number;
  unclear: number;
  doNotContact: number;
  /** NEVER_CONTACTED connections classified by the pre-fix racy reader; unsafe to treat as Stage-0 eligible until re-verified. */
  unverifiedNeverContacted: number;
  /** UNCLEAR only because an empty read never settled (HISTORY_UNSETTLED_REASON); eligible for a deliberate settled re-read. */
  historyUnsettled: number;
  /** INBOUND_REPLY / ACTIVE_CONVERSATION rows whose last history read is older than REPLY_RECONCILE_AFTER_HOURS (candidates for a read-only reconcile). */
  replyReconcilePending: number;
}

export type SyncStatusValue = 'idle' | 'running' | 'paused' | 'completed' | 'error';
export type SyncPhase = 'connections' | 'conversations';

export interface ConnectionSyncStatus {
  status: SyncStatusValue;
  phase: SyncPhase;
  /** Opaque, provider-specific position in the connections list (offset + last slug). */
  cursor: { offset: number; lastSlug: string | null };
  connectionsDiscovered: number;
  conversationsInspected: number;
  /** Connections still waiting for their conversation to be inspected. */
  conversationsPending: number;
  batchesRun: number;
  lastBatchAt: string | null;
  nextBatchAt: string | null;
  lastError: string | null;
  pausedReason: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** True while a batch is inside the browser. */
  batchInProgress: boolean;
  batchSize: number;
  /** Conversations checked per explicit history batch. */
  historyBatchSize: number;
  /** Discovered connections whose conversation has been checked. */
  historyChecked: number;
  /** The connections list has been read to its end. */
  listComplete: boolean;
  /** Result of the most recent explicit batch (discovery / history / re-verify / reconcile): ok, or the reason it stopped. */
  lastBatchOutcome: { ok: boolean; reason: string | null; at: string } | null;
  batchDelaySeconds: number;
}

/**
 * Per-prospect outcome of the read-only stale OUTBOUND_NO_REPLY refresh.
 *  - verified: a settled, attributable thread was read and persisted through the normal classification path;
 *  - failed:   the thread could not be read (the database was not changed for this prospect);
 *  - skipped:  not persisted on purpose - the read was not trustworthy (unsettled, ambiguous, contradicts the
 *              recorded history) or the batch stopped before reaching this prospect.
 */
export type StaleOutboundOutcome = 'verified' | 'failed' | 'skipped';

export interface StaleOutboundRefreshResult {
  connectionId: number;
  prospectId: number | null;
  name: string;
  outcome: StaleOutboundOutcome;
  /** Machine-readable reason (e.g. NO_CHANGE, NEW_INBOUND, HISTORY_UNSETTLED, READ_FAILED:<code>, BATCH_STOPPED). */
  reason: string;
  detail: string;
  stateBefore: ConversationState;
  stateAfter: ConversationState | null;
  /** Inbound messages newly imported by this read. */
  newInbound: number;
  /** Generic no-reply follow-up candidates made non-sendable (SKIPPED, PROSPECT_HAS_REPLIED) by this read. */
  suppressedCandidateIds: number[];
  /** Diagnostic step trace of the LinkedIn read (absent when the connection was not read). Bounded; no secrets. */
  trace?: StaleOutboundReadTraceStep[];
}

/** One step of a read trace: when, how long into the read, where (URL path only, ids masked) and non-sensitive state signals. */
export interface StaleOutboundReadTraceStep {
  step: string;
  at: string;
  elapsedMs: number;
  url: string | null;
  frames?: string[];
  detail?: Record<string, unknown>;
}

export interface StaleOutboundRefreshReport {
  /** Set when the batch refused to start (nothing was read and nothing was written). */
  refused: string | null;
  /** Set when the batch stopped early (LinkedIn safety state, closed browser); the remaining rows are `skipped`. */
  stoppedReason: string | null;
  olderThanHours: number;
  olderThan: string;
  startedAt: string;
  finishedAt: string;
  scanned: number;
  verified: number;
  failed: number;
  skipped: number;
  newInboundDiscovered: number;
  candidatesSuppressed: number;
  /** Stale OUTBOUND_NO_REPLY rows still due after this batch. */
  remaining: number;
  /** Campaign lifecycle before and after the batch (the refresh never changes it). */
  campaignsBefore: { id: number; status: string }[];
  campaignsAfter: { id: number; status: string }[];
  results: StaleOutboundRefreshResult[];
}

export interface ConversationSummary {
  connection: ConnectionRecord | null;
  prospectId: number | null;
  state: ConversationState;
  reason: string | null;
  stage: number;
  messages: MessageRecord[];
}

// ---------------------------------------------------------------------------
// Follow-up candidates
// ---------------------------------------------------------------------------

export type FollowUpStatus =
  | 'CANDIDATE'
  | 'NOT_YET_ELIGIBLE'
  | 'DRAFTED'
  | 'REQUIRES_REVIEW'
  | 'OPTED_OUT'
  | 'SKIPPED'
  | 'SENT'
  | 'FAILED'
  | 'UNCERTAIN';

export type FollowUpType = 'no_reply' | 'manual';

export interface FollowUpCandidate {
  id: number;
  prospectId: number;
  connectionId: number | null;
  conversationId: number | null;
  /** Outbound messages already confirmed in this conversation; the follow-up would become stage + 1. */
  stage: number;
  priorMessageSummary: string;
  lastOutboundText: string | null;
  lastOutboundAt: string | null;
  lastInboundText: string | null;
  lastInboundAt: string | null;
  followupType: FollowUpType;
  status: FollowUpStatus;
  eligibleAt: string | null;
  draftMessageId: number | null;
  attempts: number;
  statusReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FollowUpCandidateDetail {
  candidate: FollowUpCandidate;
  prospectName: string;
  linkedinProfileUrl: string;
  draft: MessageRecord | null;
  history: MessageRecord[];
  /** Live policy evaluation so the UI can explain what blocks sending. */
  policy: { eligible: boolean; reason: string | null; message: string };
}

export interface FollowUpListResult {
  items: (FollowUpCandidate & { prospectName: string; linkedinProfileUrl: string })[];
  total: number;
}

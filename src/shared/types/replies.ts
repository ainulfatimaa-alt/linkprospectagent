/**
 * What an inbound LinkedIn message asks of us. Decided by rule (see
 * core/replies/reply-intent.ts), never by the model, because it decides whether
 * a reply may be automatic at all.
 */
export type ReplyIntent =
  /** An explicit, unambiguous request to stop contacting. Never answered with a sales reply. */
  | 'OPT_OUT'
  /** Might be an opt-out, might be an objection. An operator decides. */
  | 'OPT_OUT_AMBIGUOUS'
  | 'GREETING'
  | 'INTEREST'
  | 'MEETING_INTEREST'
  /** A question or objection answerable from the configured context. */
  | 'QUESTION'
  /** Needs a fact we do not hold (pricing, guarantees, case studies, numbers, availability). */
  | 'NEEDS_UNSUPPORTED_FACT'
  /** Contract / legal / payment / credentials / safety. Never automatic. */
  | 'SENSITIVE'
  | 'AMBIGUOUS';

/** AUTO_REPLY = may be sent by the guarded automatic path; REQUIRE_APPROVAL = a person decides (WhatsApp approval later plugs in here). */
export type ReplyDecisionMode = 'AUTO_REPLY' | 'REQUIRE_APPROVAL';

/**
 * Lifecycle of one inbound message's automatic reply. CANDIDATE and DRAFTED are
 * live; every other status is terminal for that inbound, which is what stops it
 * being answered a second time.
 */
export type ReplyCandidateStatus =
  /** Detected and unanswered; not drafted yet. */
  | 'CANDIDATE'
  /** A reply has been generated and validated, waiting for an eligible send slot. */
  | 'DRAFTED'
  /** The reply was confirmed in the thread. */
  | 'SENT'
  /** The conversation moved on (the operator answered by hand, a newer message arrived): nothing was sent. */
  | 'SKIPPED'
  /** Not safe to answer automatically; an operator decides. */
  | 'REQUIRES_REVIEW'
  /** The contact asked not to be contacted; outreach stopped and nothing was sent. */
  | 'OPTED_OUT'
  | 'FAILED'
  /** The send may have been delivered; the scheduler is halted until an operator resolves it. */
  | 'UNCERTAIN';

export interface ReplyCandidate {
  id: number;
  prospectId: number;
  conversationId: number | null;
  connectionId: number | null;
  /** Canonical identity of the inbound message (prospect + canonical text). */
  inboundFingerprint: string;
  inboundText: string;
  inboundAt: string | null;
  status: ReplyCandidateStatus;
  intent: ReplyIntent | null;
  decisionMode: ReplyDecisionMode | null;
  draftMessageId: number | null;
  /** Send attempts through the guarded path. */
  attempts: number;
  /** Generation attempts (bounded: a model that keeps failing validation parks the row). */
  draftAttempts: number;
  statusReason: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Counts for the dashboard: what is waiting, what was answered automatically, what needs a person. */
export interface ReplyQueueStats {
  waiting: number;
  drafted: number;
  autoReplied: number;
  needsReview: number;
  optedOut: number;
}

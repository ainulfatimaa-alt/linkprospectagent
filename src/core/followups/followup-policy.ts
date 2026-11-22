import type { ConversationState, FollowUpStatus } from '../../shared/types/connections';
import type { SendBlockReason } from '../../shared/types/outreach';

export interface FollowUpPolicyInput {
  followUpEnabled: boolean;
  followUpRequireApproval: boolean;
  minimumHoursAfterOutbound: number;
  maximumAttempts: number;
  now: Date;
  conversationState: ConversationState;
  doNotContact: boolean;
  requiresReview: boolean;
  lastOutboundAt: string | null;
  lastInboundAt: string | null;
  /** Follow-ups already delivered to this prospect: use priorFollowUpCount (app-sent AND imported history). */
  sentFollowUps: number;
  /** Another live candidate for the same conversation stage already exists. */
  duplicateStageCandidate: boolean;
  /** A previous follow-up for this prospect is UNCERTAIN. */
  uncertainPending: boolean;
  /**
   * Genuine inbound messages recorded for this prospect (imported history and
   * app-observed alike; a missing timestamp still counts). Any value above zero
   * means the contact has replied at some point and the generic no-reply
   * sequence never applies to them again.
   */
  inboundMessageCount: number;
  /** 'manual' = operator clicked Send; 'scheduler' = automatic. */
  trigger: 'manual' | 'scheduler';
}

export interface FollowUpPolicyDecision {
  eligible: boolean;
  /** Candidate status that best describes the situation. */
  status: FollowUpStatus;
  reason: SendBlockReason | null;
  message: string;
  eligibleAt: string | null;
}

/**
 * Pure follow-up eligibility. This is only the follow-up-specific layer; the
 * generic pre-send checks (session, hours, cap, delay, fingerprint) run
 * afterwards in the shared send path. Nothing here ever sends.
 */
export function evaluateFollowUp(i: FollowUpPolicyInput): FollowUpPolicyDecision {
  const no = (status: FollowUpStatus, reason: SendBlockReason, message: string, eligibleAt: string | null = null): FollowUpPolicyDecision => ({
    eligible: false,
    status,
    reason,
    message,
    eligibleAt
  });

  if (i.doNotContact || i.conversationState === 'OPTED_OUT') return no('OPTED_OUT', 'DO_NOT_CONTACT', 'The contact opted out or is marked do-not-contact. Never message.');
  if (i.requiresReview || i.conversationState === 'UNCLEAR') return no('REQUIRES_REVIEW', 'REQUIRES_REVIEW', 'The conversation history is unclear; an operator must review it before any follow-up.');
  if (i.conversationState === 'ACTIVE_CONVERSATION') return no('REQUIRES_REVIEW', 'ACTIVE_CONVERSATION', 'The conversation is active; a cold follow-up is not appropriate.');
  if (i.conversationState === 'INBOUND_REPLY') return no('REQUIRES_REVIEW', 'UNANSWERED_INBOUND', 'The contact replied; this needs a reply, not a follow-up.');
  if (i.lastInboundAt && i.lastOutboundAt && Date.parse(i.lastInboundAt) > Date.parse(i.lastOutboundAt)) {
    return no('REQUIRES_REVIEW', 'UNANSWERED_INBOUND', 'There is an unanswered inbound message.');
  }
  // Invariant: the no-reply sequence is only for contacts who have NEVER replied. Once any genuine inbound message
  // exists - however old, answered or not, imported or observed, timestamped or not - the contact is out of the
  // sequence for good. Our own reply becoming the last message in the thread does not restart it (live 2026-09-21:
  // an auto-reply to a 6-week-old greeting turned into a 72 h "no reply" chase). The more specific gates above keep
  // their own reasons; this one catches everything they let through.
  if (i.inboundMessageCount > 0) {
    return no('SKIPPED', 'PROSPECT_HAS_REPLIED', 'The contact has replied in this conversation; the automatic no-reply follow-up sequence does not apply. Continue through the reply workflow.');
  }
  if (i.conversationState !== 'OUTBOUND_NO_REPLY') return no('SKIPPED', 'FOLLOWUP_NOT_ELIGIBLE', `Follow-ups only apply to OUTBOUND_NO_REPLY conversations (state is ${i.conversationState}).`);
  if (i.uncertainPending) return no('REQUIRES_REVIEW', 'UNCERTAIN_PENDING_REVIEW', 'A previous follow-up is UNCERTAIN and must be resolved first.');
  if (!i.followUpEnabled) return no('SKIPPED', 'FOLLOWUP_DISABLED', 'Follow-ups are disabled in Settings.');
  if (i.sentFollowUps >= i.maximumAttempts) return no('SKIPPED', 'FOLLOWUP_MAX_ATTEMPTS', `Maximum follow-up attempts reached (${i.sentFollowUps}/${i.maximumAttempts}).`);
  if (i.duplicateStageCandidate) return no('SKIPPED', 'FOLLOWUP_NOT_ELIGIBLE', 'A follow-up candidate for this conversation stage already exists.');
  if (!i.lastOutboundAt) return no('REQUIRES_REVIEW', 'FOLLOWUP_NOT_ELIGIBLE', 'The time of the last outbound message is unknown; review before following up.');

  const lastOut = Date.parse(i.lastOutboundAt);
  if (Number.isNaN(lastOut)) return no('REQUIRES_REVIEW', 'FOLLOWUP_NOT_ELIGIBLE', 'The last outbound timestamp is invalid; review required.');
  const eligibleAt = new Date(lastOut + i.minimumHoursAfterOutbound * 3_600_000);
  if (eligibleAt.getTime() > i.now.getTime()) {
    const hours = Math.ceil((eligibleAt.getTime() - i.now.getTime()) / 3_600_000);
    return no('NOT_YET_ELIGIBLE', 'FOLLOWUP_TOO_SOON', `Only ${Math.floor((i.now.getTime() - lastOut) / 3_600_000)} h since the last outbound; eligible in ${hours} h.`, eligibleAt.toISOString());
  }

  // Approval mode: with approval required (the default), the scheduler may draft but never send - only the
  // operator's Send does. With "Auto-send no-reply follow-ups" on for the prospect's campaign, the scheduler
  // may send an OUTBOUND_NO_REPLY follow-up; every guard above (reply, opt-out, review, timing, max) still applies.
  if (i.trigger === 'scheduler' && i.followUpRequireApproval) {
    return no('CANDIDATE', 'FOLLOWUP_NOT_ELIGIBLE', 'Follow-ups require operator approval; the scheduler does not send them.', eligibleAt.toISOString());
  }

  return { eligible: true, status: 'CANDIDATE', reason: null, message: i.followUpRequireApproval ? 'Eligible for a follow-up (operator action required to send).' : 'Eligible for an automatic follow-up.', eligibleAt: eligibleAt.toISOString() };
}

/**
 * Follow-ups this contact has already received, for followUpMaximumAttempts.
 *
 * The no-reply sequence only applies to contacts who never replied, so every
 * delivered outbound message after the first one was a follow-up - whether the
 * app sent it or it was imported from the LinkedIn thread history. Counting
 * only the app's own SENT candidate rows (the RC4 behaviour) let a contact who
 * had already been followed up many times by hand receive the full allowance
 * again. The largest of the three sources is used (conservative).
 */
export function priorFollowUpCount(i: { appSentFollowUps: number; confirmedOutboundMessages: number; conversationStage: number }): number {
  return Math.max(i.appSentFollowUps, i.confirmedOutboundMessages - 1, i.conversationStage - 1, 0);
}

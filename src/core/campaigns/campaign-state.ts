import type { CampaignProspectState } from '../../shared/types/campaigns';
import type { ConversationState } from '../../shared/types/connections';
import type { MessageSendStatus } from '../../shared/types/outreach';
import type { ProspectStatus } from '../../shared/schemas/prospect.schema';

/**
 * Pure derivation of a campaign member's state from the records the app
 * already keeps (prospect gates, connection classification, first-message
 * row, follow-up candidate, conversation). Nothing here writes; the campaign
 * service persists the result so the UI and scheduler read one value.
 */
export interface MemberStateInput {
  prospect: { status: ProspectStatus; conversationStage: number; doNotContact: boolean; requiresReview: boolean };
  /** Classification from the existing-connections sync, null for prospects that are not connections. */
  connection: { conversationState: ConversationState; doNotContact: boolean } | null;
  /** Current (non-superseded) first-message row status, null when none exists. */
  firstMessageStatus: MessageSendStatus | null;
  /** Any outbound row for the prospect in 'sending' or 'uncertain'. */
  hasOutboundInSendPath: boolean;
  hasUncertainOutbound: boolean;
  /** Latest inbound is newer than latest outbound (contact is waiting for us). */
  unansweredInbound: boolean;
  /** Status of the live follow-up candidate, if any. */
  followUpCandidateStatus: string | null;
  /** The campaign auto-sends no-reply follow-ups (requireApprovalAfterFirstMessage = false): a DRAFTED follow-up is QUEUED, not waiting for approval. */
  followUpAutoSend: boolean;
  conversationStatus: 'open' | 'awaiting_reply' | 'awaiting_approval' | 'paused' | 'closed' | null;
  /** Messages are already recorded with this prospect (inbound, imported or sent outbound). */
  hasRecordedHistory?: boolean;
}

export interface MemberStateResult {
  state: CampaignProspectState;
  reason: string;
}

export function deriveMemberState(i: MemberStateInput): MemberStateResult {
  const conn = i.connection;
  if (i.prospect.doNotContact || conn?.doNotContact || conn?.conversationState === 'OPTED_OUT') return { state: 'OPTED_OUT', reason: 'Do not contact.' };
  if (i.prospect.status === 'archived' || i.prospect.status === 'disqualified') return { state: 'SKIPPED', reason: `Prospect is ${i.prospect.status}.` };
  if (i.hasUncertainOutbound) return { state: 'NEEDS_REVIEW', reason: 'A send is UNCERTAIN and must be resolved manually.' };
  if (i.prospect.requiresReview) return { state: 'NEEDS_REVIEW', reason: 'Flagged for manual review.' };
  if (conn?.conversationState === 'UNCLEAR') return { state: 'NEEDS_REVIEW', reason: 'The conversation could not be classified.' };
  if (i.hasOutboundInSendPath || i.firstMessageStatus === 'sending') return { state: 'ACTIVE', reason: 'A send is in progress.' };

  if (i.prospect.conversationStage === 0) {
    if (conn && (conn.conversationState === 'INBOUND_REPLY' || conn.conversationState === 'ACTIVE_CONVERSATION')) {
      return { state: 'WAITING_FOR_APPROVAL', reason: 'The contact messaged first; reply manually.' };
    }
    if (conn && conn.conversationState === 'OUTBOUND_NO_REPLY') {
      // Classified as already messaged outside the app but the prospect stage was not advanced: never send a "first" message.
      return { state: 'NEEDS_REVIEW', reason: 'History shows an earlier outbound message; stage is inconsistent.' };
    }
    if (i.hasRecordedHistory) return { state: 'NEEDS_REVIEW', reason: 'Messages with this contact are already recorded; a first message is not appropriate.' };
    if (i.firstMessageStatus === 'rejected') return { state: 'NEEDS_REVIEW', reason: 'The last draft was rejected. Generate a fresh draft to continue.' };
    if (i.firstMessageStatus === 'failed') return { state: 'NEEDS_REVIEW', reason: 'The last send failed; review and re-send or regenerate.' };
    if (i.firstMessageStatus === 'draft') return { state: 'QUEUED', reason: 'Draft ready; waiting for its turn.' };
    return { state: 'ELIGIBLE', reason: 'Never contacted; a conversation-first draft can be generated.' };
  }

  // Stage >= 1: the first message went out. Anything further needs a human.
  if (i.conversationStatus === 'closed') return { state: 'COMPLETED', reason: 'Conversation closed.' };
  if (i.unansweredInbound || conn?.conversationState === 'INBOUND_REPLY' || conn?.conversationState === 'ACTIVE_CONVERSATION') {
    return { state: 'WAITING_FOR_APPROVAL', reason: 'The contact replied; respond manually.' };
  }
  if (i.followUpCandidateStatus === 'DRAFTED') {
    return i.followUpAutoSend ? { state: 'QUEUED', reason: 'Follow-up draft ready; waiting for its paced turn.' } : { state: 'WAITING_FOR_APPROVAL', reason: 'A follow-up draft is waiting for approval.' };
  }
  if (i.followUpCandidateStatus === 'REQUIRES_REVIEW') return { state: 'NEEDS_REVIEW', reason: 'The follow-up candidate needs review.' };
  return { state: 'WAITING_FOR_REPLY', reason: 'First message sent; waiting for a reply.' };
}

import type { ConnectionNextAction, ConversationState, FollowUpStatus } from '../../../shared/types/connections';
import type { BadgeKind } from '../outreach/outreach-labels';

export const STATE_LABEL: Record<ConversationState, string> = {
  NEVER_CONTACTED: 'Never contacted',
  OUTBOUND_NO_REPLY: 'Outbound, no reply',
  INBOUND_REPLY: 'Replied',
  OPTED_OUT: 'Opted out',
  ACTIVE_CONVERSATION: 'Active conversation',
  UNCLEAR: 'Unclear - review',
  UNKNOWN: 'Not inspected yet'
};

export function stateKind(state: ConversationState): BadgeKind {
  switch (state) {
    case 'NEVER_CONTACTED':
      return 'info';
    case 'OUTBOUND_NO_REPLY':
      return 'neutral';
    case 'INBOUND_REPLY':
    case 'ACTIVE_CONVERSATION':
      return 'success';
    case 'OPTED_OUT':
      return 'error';
    case 'UNCLEAR':
      return 'warning';
    default:
      return 'neutral';
  }
}

export const NEXT_ACTION_LABEL: Record<ConnectionNextAction, string> = {
  first_message: 'First message (Phase 3 flow)',
  followup_candidate: 'Follow-up candidate',
  reply_candidate: 'Reply candidate (Phase 4)',
  conversation_candidate: 'Conversation (Phase 4)',
  manual_review: 'Manual review',
  do_not_contact: 'Do not contact',
  pending_sync: 'Pending sync',
  none: '-'
};

export const FOLLOWUP_STATUS_LABEL: Record<FollowUpStatus, string> = {
  CANDIDATE: 'Candidate',
  NOT_YET_ELIGIBLE: 'Not yet eligible',
  DRAFTED: 'Drafted - review',
  REQUIRES_REVIEW: 'Requires review',
  OPTED_OUT: 'Opted out',
  SKIPPED: 'Skipped',
  SENT: 'Sent (confirmed)',
  FAILED: 'Failed',
  UNCERTAIN: 'UNCERTAIN - review'
};

export function followUpKind(status: FollowUpStatus): BadgeKind {
  switch (status) {
    case 'SENT':
      return 'success';
    case 'DRAFTED':
    case 'CANDIDATE':
      return 'info';
    case 'UNCERTAIN':
    case 'REQUIRES_REVIEW':
    case 'NOT_YET_ELIGIBLE':
      return 'warning';
    case 'FAILED':
    case 'OPTED_OUT':
      return 'error';
    default:
      return 'neutral';
  }
}

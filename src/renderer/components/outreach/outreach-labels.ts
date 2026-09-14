import type { MessageRecord, MessageSendStatus, SendOutcome } from '../../../shared/types/outreach';
import type { ProspectRecord } from '../../../shared/types/prospect';
import type { ProspectStatus } from '../../../shared/schemas/prospect.schema';

export type BadgeKind = 'info' | 'warning' | 'error' | 'success' | 'neutral';

export const PROSPECT_STATUS_LABEL: Record<ProspectStatus, string> = {
  new: 'New',
  queued: 'Draft ready',
  messaged: 'Messaged',
  replied: 'Replied',
  qualified: 'Qualified',
  disqualified: 'Disqualified',
  archived: 'Archived'
};

export const SEND_STATUS_LABEL: Record<MessageSendStatus, string> = {
  draft: 'Draft',
  rejected: 'Rejected',
  superseded: 'Superseded',
  sending: 'Sending…',
  sent: 'Sent (confirmed)',
  failed: 'Failed',
  uncertain: 'UNCERTAIN - review',
  received: 'Received',
  pending_approval: 'Pending approval',
  approved: 'Approved',
  scheduled: 'Scheduled'
};

export function sendStatusKind(status: MessageSendStatus | null): BadgeKind {
  switch (status) {
    case 'sent':
      return 'success';
    case 'uncertain':
      return 'warning';
    case 'failed':
      return 'error';
    case 'sending':
      return 'info';
    case 'draft':
      return 'info';
    default:
      return 'neutral';
  }
}

export function outcomeKind(outcome: SendOutcome): BadgeKind {
  switch (outcome) {
    case 'CONFIRMED':
      return 'success';
    case 'UNCERTAIN':
      return 'warning';
    case 'FAILED':
      return 'error';
    default:
      return 'neutral';
  }
}

/** Draft column: what the operator needs to know at a glance. */
export function draftLabel(message: Pick<MessageRecord, 'version' | 'status'> | null): { text: string; kind: BadgeKind } {
  if (!message) return { text: 'No draft', kind: 'neutral' };
  if (message.status === 'sent') return { text: `v${message.version} sent`, kind: 'success' };
  if (message.status === 'uncertain') return { text: `v${message.version} uncertain`, kind: 'warning' };
  if (message.status === 'failed') return { text: `v${message.version} failed`, kind: 'error' };
  if (message.status === 'sending') return { text: `v${message.version} sending`, kind: 'info' };
  return { text: `v${message.version} ready`, kind: 'info' };
}

export function actionLabel(action: string | null): string {
  if (!action) return '-';
  return action.toLowerCase().replace(/^first_message_/, 'msg ').replace(/_/g, ' ');
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function displayName(p: ProspectRecord): string {
  return p.fullName || `${p.firstName} ${p.lastName}`.trim() || p.linkedinProfileUrl.replace('https://www.linkedin.com/in/', '');
}

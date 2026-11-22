import type { MeetingConfirmationStatus, MeetingInvitationStatus, MeetingSlot, MeetingStatus } from '../../../shared/types/meetings';

export const STATUS_LABEL: Record<MeetingStatus, string> = {
  INTEREST_DETECTED: 'Interest detected',
  PROPOSAL_DRAFTED: 'Proposal drafted',
  PROPOSED: 'Awaiting confirmation',
  SLOT_SELECTED: 'Time chosen - book it',
  BOOKING: 'Booking / verifying',
  BOOKED: 'Booked',
  RESCHEDULE_PROPOSED: 'Reschedule offered',
  CANCEL_REQUESTED: 'Cancellation requested',
  BOOKING_FAILED: 'Booking failed',
  CANCELLED: 'Cancelled',
  DECLINED: 'Declined / closed',
  COMPLETED: 'Completed'
};

export function statusKind(status: MeetingStatus): 'info' | 'warning' | 'error' | 'success' | 'neutral' {
  switch (status) {
    case 'BOOKED':
    case 'COMPLETED':
      return 'success';
    case 'SLOT_SELECTED':
    case 'BOOKING':
    case 'CANCEL_REQUESTED':
    case 'RESCHEDULE_PROPOSED':
      return 'warning';
    case 'BOOKING_FAILED':
      return 'error';
    case 'PROPOSED':
    case 'PROPOSAL_DRAFTED':
    case 'INTEREST_DETECTED':
      return 'info';
    default:
      return 'neutral';
  }
}

export const INVITATION_LABEL: Record<MeetingInvitationStatus, string> = {
  NONE: 'Not booked yet',
  SENT: 'Invitation sent (Google Calendar confirmed)',
  NOT_SENT_NO_EMAIL: 'Not sent - no verified email (organizer-only event)',
  FAILED: 'Failed - not sent'
};

export const CONFIRMATION_LABEL: Record<MeetingConfirmationStatus, string> = {
  NONE: 'Not prepared yet',
  DRAFTED: 'Drafted - waiting for approval (Approvals)',
  SENT: 'Sent on LinkedIn',
  SENT_EDITED: 'Sent on LinkedIn (your edited text)',
  WITHDRAWN: 'Not sent - send the prepared text yourself',
  MANUAL: 'Send the prepared text on LinkedIn yourself'
};

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(timeZone, f);
  }
  return f;
}

/** "Tue, 25 Nov 2026, 14:00" in the meeting timezone. */
export function fmtInZone(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : formatter(timeZone).format(d);
}

export function fmtSlot(slot: MeetingSlot, timeZone: string): string {
  const end = new Date(slot.end);
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(end);
  return `${fmtInZone(slot.start, timeZone)}-${hm}`;
}

export const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

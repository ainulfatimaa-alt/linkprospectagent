/**
 * Meeting automation: an interested LinkedIn conversation becomes a short
 * online meeting booked in the client's Google Calendar.
 *
 * Every LinkedIn message the feature writes (proposal, clarification,
 * confirmation) is an ordinary reply draft bound to the reply candidate it
 * answers, so it goes through the same approval, version binding, freshness
 * checks and guarded send path as every other reply.
 */

/**
 * Lifecycle of one meeting. At most one meeting per prospect is "active"
 * (every status except DECLINED, CANCELLED and COMPLETED); a partial UNIQUE
 * index enforces it.
 */
export type MeetingStatus =
  /** Interest detected, no slots offered yet (calendar not connected, auto-propose off, or the operator withdrew a proposal). */
  | 'INTEREST_DETECTED'
  /** A proposal with real slots is drafted and waiting for approval / its send slot. */
  | 'PROPOSAL_DRAFTED'
  /** The proposal reached LinkedIn; waiting for the prospect to pick a slot. */
  | 'PROPOSED'
  /** The prospect identified exactly one slot; waiting to be booked (automatically or by the operator). */
  | 'SLOT_SELECTED'
  /** A Google Calendar write is in flight (or its outcome is being verified after a restart). */
  | 'BOOKING'
  /** Google Calendar confirmed the event. */
  | 'BOOKED'
  /** A booked meeting is being moved: new options were offered. */
  | 'RESCHEDULE_PROPOSED'
  /** The prospect asked to cancel; an operator confirms the cancellation. */
  | 'CANCEL_REQUESTED'
  /** The last booking attempt failed cleanly (nothing was created); the operator can retry. */
  | 'BOOKING_FAILED'
  | 'CANCELLED'
  | 'DECLINED'
  | 'COMPLETED';

export const MEETING_STATUSES: MeetingStatus[] = [
  'INTEREST_DETECTED',
  'PROPOSAL_DRAFTED',
  'PROPOSED',
  'SLOT_SELECTED',
  'BOOKING',
  'BOOKED',
  'RESCHEDULE_PROPOSED',
  'CANCEL_REQUESTED',
  'BOOKING_FAILED',
  'CANCELLED',
  'DECLINED',
  'COMPLETED'
];

/** Statuses that hold the prospect's single active meeting. */
export const ACTIVE_MEETING_STATUSES: MeetingStatus[] = ['INTEREST_DETECTED', 'PROPOSAL_DRAFTED', 'PROPOSED', 'SLOT_SELECTED', 'BOOKING', 'BOOKED', 'RESCHEDULE_PROPOSED', 'CANCEL_REQUESTED', 'BOOKING_FAILED'];

/** Statuses whose time is taken in the shared meeting room (one reusable Meet link: never two meetings at once). */
export const ROOM_HOLDING_STATUSES: MeetingStatus[] = ['BOOKING', 'BOOKED', 'RESCHEDULE_PROPOSED', 'CANCEL_REQUESTED'];

export type MeetingProposalTrigger = 'intent' | 'first_reply' | 'second_reply';

export type MeetingInvitationStatus =
  /** No verified attendee email: an organizer-only event was created; no invitation went out. */
  | 'NOT_SENT_NO_EMAIL'
  /** Google Calendar accepted the event with the attendee and sendUpdates=all. */
  | 'SENT'
  /** The calendar write with the attendee failed; no invitation was sent. */
  | 'FAILED'
  | 'NONE';

export type MeetingConfirmationStatus =
  | 'NONE'
  /** Drafted and attached to the reply it answers; waiting for approval. */
  | 'DRAFTED'
  /** Sent through the guarded LinkedIn path (confirmed in the thread). */
  | 'SENT'
  /** The operator edited the text before sending; it was sent. */
  | 'SENT_EDITED'
  /** The draft was rejected or withdrawn; nothing was sent. */
  | 'WITHDRAWN'
  /** No inbound reply to attach to (operator-initiated change): the operator sends the provided text by hand. */
  | 'MANUAL';

export type MeetingMessageKind = 'proposal' | 'clarification' | 'alternative' | 'single_confirm' | 'confirmation' | 'cancel_ack' | 'invite_ack' | 'unavailable';

/** One bookable time, always stored as UTC instants. */
export interface MeetingSlot {
  start: string;
  end: string;
}

export interface MeetingProposalRecord {
  id: number;
  meetingId: number;
  round: number;
  kind: MeetingMessageKind;
  slots: MeetingSlot[];
  messageId: number | null;
  replyCandidateId: number | null;
  status: 'drafted' | 'sent' | 'superseded' | 'answered';
  expiresAt: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface MeetingBookingAttempt {
  id: number;
  meetingId: number;
  attempt: number;
  operation: 'create' | 'update' | 'cancel' | 'attendee';
  eventId: string;
  start: string | null;
  end: string | null;
  status: 'in_progress' | 'succeeded' | 'failed' | 'conflict' | 'unknown';
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface MeetingRecord {
  id: number;
  prospectId: number;
  conversationId: number | null;
  status: MeetingStatus;
  source: 'auto' | 'operator';
  interestReason: string | null;
  /** The slot the prospect chose (or the booked one). */
  selectedStart: string | null;
  selectedEnd: string | null;
  timezone: string;
  durationMinutes: number;
  /** Optional, set by the operator when reliably known; used for a "your time" hint only. */
  prospectTimezone: string | null;
  attendeeEmail: string | null;
  attendeeEmailSource: 'operator' | 'prospect_message' | null;
  calendarId: string | null;
  calendarEventId: string | null;
  calendarEventLink: string | null;
  invitationStatus: MeetingInvitationStatus;
  meetingLink: string | null;
  confirmationStatus: MeetingConfirmationStatus;
  confirmationMessageId: number | null;
  /** Text for the operator to send by hand when there is no inbound reply to attach it to. */
  manualMessage: string | null;
  /** The contact's unanswered reply that the next meeting message (e.g. the booking confirmation) will answer. */
  pendingReplyCandidateId: number | null;
  clarificationCount: number;
  rescheduleCount: number;
  /** Set when the operator withdrew or rejected a proposal: no automatic proposal for this meeting again. */
  autoBlocked: boolean;
  nextAction: string | null;
  failureReason: string | null;
  cancelReason: string | null;
  lastActivityAt: string;
  createdAt: string;
  updatedAt: string;
  bookedAt: string | null;
  cancelledAt: string | null;
  completedAt: string | null;
}

export interface MeetingListItem extends MeetingRecord {
  prospectName: string | null;
  company: string | null;
  linkedinProfileUrl: string | null;
  /** The slots of the latest proposal round. */
  latestSlots: MeetingSlot[];
}

export interface MeetingDetail extends MeetingListItem {
  proposals: MeetingProposalRecord[];
  attempts: MeetingBookingAttempt[];
  conversation: { direction: 'inbound' | 'outbound'; text: string; sentAt: string | null }[];
  activity: { at: string; severity: string; summary: string }[];
  reminders: MeetingReminder[];
}

export type MeetingReminderStatus = 'PENDING' | 'DUE' | 'SENT' | 'SKIPPED';

/** A reminder for one meeting start (see migration 019). */
export interface MeetingReminder {
  id: number;
  meetingId: number;
  offsetMinutes: number;
  meetingStart: string;
  dueAt: string;
  status: MeetingReminderStatus;
  /** The LinkedIn reminder text, prepared when the reminder became due. */
  messageText: string | null;
  reason: string | null;
  dueNoticedAt: string | null;
  sentAt: string | null;
}

/** A due reminder with its prospect, for the Meetings page. */
export interface DueMeetingReminder extends MeetingReminder {
  prospectName: string;
  profileUrl: string;
}

export interface MeetingStats {
  /** Proposal drafted, waiting for approval / sending. */
  proposed: number;
  /** Times offered; waiting for the contact to pick one. */
  awaitingConfirmation: number;
  /** The contact picked a time; waiting for the calendar booking. */
  awaitingBooking: number;
  booked: number;
  bookedToday: number;
  upcoming: number;
  completed: number;
  cancelled: number;
  rescheduled: number;
  failed: number;
  interestDetected: number;
  /** Reminders prepared and waiting to be sent by the operator. */
  remindersDue: number;
  /** Reminders scheduled for later. */
  remindersPending: number;
}

export interface MeetingListQuery {
  statuses?: MeetingStatus[];
  search?: string;
  /** Inclusive ISO date (YYYY-MM-DD, meeting timezone) range on the meeting time, or the creation date when no time is set. */
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export type CalendarConnectionState = 'NOT_CONFIGURED' | 'DISCONNECTED' | 'CONNECTING' | 'CONNECTED' | 'RECONNECT_REQUIRED' | 'ACCOUNT_MISMATCH';

export interface CalendarConnectionStatus {
  state: CalendarConnectionState;
  /** OAuth client id entered (Desktop app client from Google Cloud Console). Not a secret, but shown masked. */
  clientIdHint: string | null;
  clientSecretConfigured: boolean;
  expectedAccount: string;
  connectedAccount: string | null;
  accountMatches: boolean;
  calendarId: string | null;
  calendarName: string | null;
  grantedScopes: string[];
  missingScopes: string[];
  connectedAt: string | null;
  lastError: string | null;
  secureStorageAvailable: boolean;
}

export interface CalendarSummary {
  id: string;
  name: string;
  primary: boolean;
  timeZone: string | null;
  accessRole: string;
}

export interface MeetingLinkStatus {
  link: string | null;
  valid: boolean;
  problem: string | null;
  verifiedAt: string | null;
  /** True when the operator has not confirmed the link works for longer than the reminder interval. */
  reminderDue: boolean;
}

export interface MeetingOverview {
  stats: MeetingStats;
  calendar: CalendarConnectionStatus;
  link: MeetingLinkStatus;
  /** Why automatic proposing / booking is not active right now (empty when it is). */
  automationNotes: string[];
}

export interface MeetingActionResult {
  meeting: MeetingListItem;
  message: string;
}

export interface MeetingExportResult {
  saved: boolean;
  path: string | null;
  count: number;
}

/** Supervised calendar acceptance test: the clearly-labelled test event (never a real meeting). */
export interface CalendarTestEvent {
  eventId: string;
  calendarId: string;
  start: string;
  end: string;
  attendee: string | null;
  /** True only when Google accepted the write with sendUpdates=all for a test attendee. */
  invitationSent: boolean;
  htmlLink: string | null;
  state: 'CREATED' | 'RESCHEDULED' | 'CANCELLED';
  at: string;
}

/** Read-only result of the calendar test check (OAuth, permissions, calendars, free/busy). */
export interface CalendarTestCheck {
  ok: boolean;
  problems: string[];
  state: CalendarConnectionState;
  connectedAccount: string | null;
  expectedAccount: string;
  calendarId: string | null;
  calendarName: string | null;
  calendars: { id: string; name: string; primary: boolean }[];
  /** Busy intervals Google returned for the look-ahead window (null = not read). */
  busyIntervals: number | null;
  freeSlots: (MeetingSlot & { label: string })[];
  rules: string;
  current: CalendarTestEvent | null;
  checkedAt: string;
}

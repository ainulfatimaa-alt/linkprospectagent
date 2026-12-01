import type { CalendarConnectionStatus, CalendarSummary } from '../../shared/types/meetings';
import type { BusyInterval } from './availability';

/**
 * Everything the meeting service needs from a calendar. The real
 * implementation is Google Calendar (google-calendar.provider.ts); tests use a
 * scripted fake. Implementations never return or log OAuth tokens.
 */

export type CalendarErrorCode =
  | 'NOT_CONNECTED'
  | 'AUTH_EXPIRED'
  | 'ACCOUNT_MISMATCH'
  | 'MISSING_SCOPE'
  | 'NOT_FOUND'
  /** The client-chosen event id already exists (a previous attempt created it). */
  | 'DUPLICATE'
  | 'RATE_LIMITED'
  | 'NETWORK'
  | 'SERVER'
  | 'BAD_REQUEST'
  | 'CANCELLED'
  | 'TIMEOUT';

export class CalendarError extends Error {
  constructor(
    readonly code: CalendarErrorCode,
    message: string,
    /** HTTP status when the error came from the API. */
    readonly status: number | null = null
  ) {
    super(message);
    this.name = 'CalendarError';
  }

  /** The request may or may not have reached Google: the outcome must be verified before anything is retried. */
  get outcomeUnknown(): boolean {
    return this.code === 'NETWORK' || this.code === 'SERVER' || this.code === 'TIMEOUT';
  }
}

export interface CalendarEventInput {
  id: string;
  summary: string;
  description: string;
  location: string;
  start: string;
  end: string;
  timeZone: string;
  attendees: { email: string; displayName?: string }[];
  /** Tags the event so it can be recognised as ours (meeting id). */
  privateProperties: Record<string, string>;
  /** Google Calendar pop-up reminders for the calendar owner (minutes before). Omitted: the calendar's defaults. */
  reminderMinutes?: number[];
}

export interface CalendarEvent {
  id: string;
  status: 'confirmed' | 'tentative' | 'cancelled';
  htmlLink: string | null;
  start: string | null;
  end: string | null;
  attendees: { email: string; responseStatus: string | null }[];
  privateProperties: Record<string, string>;
}

export type SendUpdates = 'all' | 'none';

export interface CalendarProvider {
  status(): CalendarConnectionStatus;
  /** Interactive sign-in in the system browser (OAuth, PKCE, loopback). Resolves when connected or throws a CalendarError. */
  connect(): Promise<CalendarConnectionStatus>;
  cancelConnect(): void;
  disconnect(): Promise<CalendarConnectionStatus>;
  listCalendars(): Promise<CalendarSummary[]>;
  freeBusy(calendarId: string, timeMin: string, timeMax: string): Promise<BusyInterval[]>;
  insertEvent(calendarId: string, event: CalendarEventInput, sendUpdates: SendUpdates): Promise<CalendarEvent>;
  getEvent(calendarId: string, eventId: string): Promise<CalendarEvent | null>;
  patchEvent(calendarId: string, eventId: string, patch: Partial<Pick<CalendarEventInput, 'start' | 'end' | 'timeZone' | 'attendees' | 'description' | 'summary' | 'location'>>, sendUpdates: SendUpdates): Promise<CalendarEvent>;
  deleteEvent(calendarId: string, eventId: string, sendUpdates: SendUpdates): Promise<void>;
}

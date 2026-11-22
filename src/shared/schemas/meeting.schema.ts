import { z } from 'zod';
import { MEETING_STATUSES } from '../types/meetings';

/** Renderer input for the meeting IPC channels. Untrusted: validated in the main process. */

const isoInstant = z.string().datetime({ offset: true });
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const MeetingIdSchema = z.object({ meetingId: z.number().int().positive() }).strict();

export const MeetingListQuerySchema = z
  .object({
    statuses: z.array(z.enum(MEETING_STATUSES as [string, ...string[]])).max(MEETING_STATUSES.length).optional(),
    search: z.string().max(200).optional(),
    from: localDate.optional(),
    to: localDate.optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    offset: z.number().int().min(0).optional()
  })
  .strict();

export const MeetingSlotSchema = z.object({ start: isoInstant, end: isoInstant }).strict();

export const MeetingBookSchema = z.object({ meetingId: z.number().int().positive(), slot: MeetingSlotSchema.nullable().optional() }).strict();

export const MeetingAvailabilitySchema = z.object({ meetingId: z.number().int().positive().nullable().optional() }).strict();

export const MeetingCancelSchema = z.object({ meetingId: z.number().int().positive(), reason: z.string().trim().max(500).nullable().optional() }).strict();

export const MeetingAttendeeSchema = z.object({ meetingId: z.number().int().positive(), email: z.string().trim().max(254).nullable() }).strict();

export const MeetingTimezoneSchema = z.object({ meetingId: z.number().int().positive(), timeZone: z.string().trim().min(1).max(64).nullable() }).strict();

export const MeetingExportSchema = z.object({ format: z.enum(['csv', 'xlsx']), query: MeetingListQuerySchema.optional() }).strict();

export const CalendarSelectSchema = z.object({ calendarId: z.string().trim().min(1).max(300) }).strict();

export const ClientSecretSchema = z.object({ value: z.string().trim().min(10).max(500) }).strict();

/** Supervised calendar test: create (optional test attendee) / reschedule. */
export const CalendarTestCreateSchema = z.object({ start: z.string().datetime(), attendeeEmail: z.string().trim().max(254).nullable() }).strict();
export const CalendarTestRescheduleSchema = z.object({ start: z.string().datetime() }).strict();

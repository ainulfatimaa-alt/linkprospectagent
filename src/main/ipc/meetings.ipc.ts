import { writeFileSync } from 'node:fs';
import { BrowserWindow, dialog } from 'electron';
import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import {
  CalendarSelectSchema,
  CalendarTestCreateSchema,
  CalendarTestRescheduleSchema,
  ClientSecretSchema,
  MeetingAttendeeSchema,
  MeetingAvailabilitySchema,
  MeetingBookSchema,
  MeetingCancelSchema,
  MeetingExportSchema,
  MeetingIdSchema,
  MeetingListQuerySchema,
  MeetingTimezoneSchema
} from '../../shared/schemas/meeting.schema';
import type { MeetingListQuery } from '../../shared/types/meetings';
import type { AppContext } from '../../core/app-context';
import { CalendarError } from '../../core/meetings/calendar-provider';
import { MEETING_EXPORT_HEADERS, meetingsCsv, meetingsXlsx } from '../../core/meetings/meeting-export';
import { ConflictError, ValidationError } from '../../core/errors';
import { handleIpc } from './ipc-handler';

/**
 * Meeting automation. Calendar writes happen only on explicit operator
 * actions here (book, verify, cancel, attendee) or inside the scheduler cycle
 * after supervised acceptance; nothing here sends a LinkedIn message (meeting
 * messages are reply drafts that go through Approvals). OAuth tokens and the
 * client secret never cross this bridge in either direction except the secret
 * being SET.
 */
export function registerMeetingsIpc(ctx: AppContext): void {
  const calendarCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof CalendarError) throw new ConflictError(err.message);
      throw err;
    }
  };

  handleIpc(ctx, IPC.meetings.overview, z.undefined(), () => ctx.meetings.overview());
  handleIpc(ctx, IPC.meetings.list, MeetingListQuerySchema.optional(), (q) => ctx.meetings.list((q ?? {}) as MeetingListQuery));
  handleIpc(ctx, IPC.meetings.get, MeetingIdSchema, ({ meetingId }) => ctx.meetings.detail(meetingId));
  handleIpc(ctx, IPC.meetings.availability, MeetingAvailabilitySchema, ({ meetingId }) => calendarCall(() => ctx.meetings.availability(meetingId ?? null)));
  handleIpc(ctx, IPC.meetings.book, MeetingBookSchema, ({ meetingId, slot }) => calendarCall(() => ctx.meetings.operatorBook(meetingId, slot ?? null)));
  handleIpc(ctx, IPC.meetings.verifyBooking, MeetingIdSchema, ({ meetingId }) => calendarCall(() => ctx.meetings.verifyBooking(meetingId)));
  handleIpc(ctx, IPC.meetings.cancel, MeetingCancelSchema, ({ meetingId, reason }) => calendarCall(() => ctx.meetings.cancel(meetingId, reason ?? null)));
  handleIpc(ctx, IPC.meetings.close, MeetingIdSchema, ({ meetingId }) => ctx.meetings.close(meetingId));
  handleIpc(ctx, IPC.meetings.setAttendee, MeetingAttendeeSchema, ({ meetingId, email }) => calendarCall(() => ctx.meetings.setAttendee(meetingId, email)));
  handleIpc(ctx, IPC.meetings.setProspectTimezone, MeetingTimezoneSchema, ({ meetingId, timeZone }) => ctx.meetings.setProspectTimezone(meetingId, timeZone));
  handleIpc(ctx, IPC.meetings.markLinkVerified, z.undefined(), () => ctx.meetings.markLinkVerified());
  // Reminders: listing is database-only; "mark sent" records that the operator sent it on LinkedIn (nothing is sent here).
  const ReminderIdSchema = z.object({ reminderId: z.number().int().positive() }).strict();
  handleIpc(ctx, IPC.meetings.dueReminders, z.undefined(), () => ctx.meetings.dueReminders());
  handleIpc(ctx, IPC.meetings.markReminderSent, ReminderIdSchema, ({ reminderId }) => ctx.meetings.markReminderSent(reminderId));
  handleIpc(ctx, IPC.meetings.skipReminder, ReminderIdSchema, ({ reminderId }) => ctx.meetings.skipReminder(reminderId));
  handleIpc(ctx, IPC.meetings.activity, z.undefined(), () => ctx.meetings.recentActivity(60));

  handleIpc(ctx, IPC.meetings.exportFile, MeetingExportSchema, async ({ format, query }, event) => {
    const rows = ctx.meetings.exportRows((query ?? {}) as MeetingListQuery);
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const stamp = new Date().toISOString().slice(0, 10);
    const options = {
      title: 'Save meetings export',
      defaultPath: `LinkProspect-Meetings-${stamp}.${format}`,
      filters: [format === 'csv' ? { name: 'CSV file', extensions: ['csv'] } : { name: 'Excel workbook', extensions: ['xlsx'] }]
    };
    const choice = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (choice.canceled || !choice.filePath) return { saved: false, path: null, count: 0 };
    const ext = new RegExp(`\\.${format}$`, 'i');
    const path = ext.test(choice.filePath) ? choice.filePath : `${choice.filePath}.${format}`;
    if (path === ctx.databasePath) throw new ValidationError('Choose a different file than the database.');
    if (format === 'csv') writeFileSync(path, meetingsCsv(rows, MEETING_EXPORT_HEADERS), 'utf8');
    else writeFileSync(path, await meetingsXlsx(rows, MEETING_EXPORT_HEADERS));
    ctx.activity.info('meetings', 'MEETINGS_EXPORTED', `Meetings exported (${rows.length} row(s), ${format.toUpperCase()}).`);
    return { saved: true, path, count: rows.length };
  });

  // Google Calendar connection.
  handleIpc(ctx, IPC.meetings.calendarStatus, z.undefined(), () => ctx.calendar.status());
  handleIpc(ctx, IPC.meetings.connectCalendar, z.undefined(), () => calendarCall(() => ctx.meetings.connectCalendar()));
  handleIpc(ctx, IPC.meetings.cancelConnect, z.undefined(), () => {
    ctx.calendar.cancelConnect();
    return ctx.calendar.status();
  });
  handleIpc(ctx, IPC.meetings.disconnectCalendar, z.undefined(), () => calendarCall(() => ctx.calendar.disconnect()));
  handleIpc(ctx, IPC.meetings.listCalendars, z.undefined(), () => calendarCall(() => ctx.meetings.listCalendars()));
  handleIpc(ctx, IPC.meetings.selectCalendar, CalendarSelectSchema, ({ calendarId }) => calendarCall(() => ctx.meetings.selectCalendar(calendarId)));
  handleIpc(ctx, IPC.meetings.setClientSecret, ClientSecretSchema, ({ value }) => {
    ctx.secrets.set('googleClientSecret', value);
    ctx.activity.info('meetings', 'GOOGLE_CLIENT_SECRET_SAVED', 'Google OAuth client secret saved in Windows secure storage.');
    return ctx.calendar.status();
  });
  handleIpc(ctx, IPC.meetings.clearClientSecret, z.undefined(), () => {
    ctx.secrets.clear('googleClientSecret');
    ctx.activity.info('meetings', 'GOOGLE_CLIENT_SECRET_CLEARED', 'Google OAuth client secret removed.');
    return ctx.calendar.status();
  });

  // Supervised calendar test: the check is read-only; each write is one explicit operator click.
  handleIpc(ctx, IPC.meetings.testCheck, z.undefined(), () => calendarCall(() => ctx.calendarTest.check()));
  handleIpc(ctx, IPC.meetings.testCreate, CalendarTestCreateSchema, (q) => calendarCall(() => ctx.calendarTest.create(q)));
  handleIpc(ctx, IPC.meetings.testReschedule, CalendarTestRescheduleSchema, ({ start }) => calendarCall(() => ctx.calendarTest.reschedule(start)));
  handleIpc(ctx, IPC.meetings.testCancel, z.undefined(), () => calendarCall(() => ctx.calendarTest.cancel()));
}

import type { CalendarConnectionStatus, CalendarSummary } from '../../src/shared/types/meetings';
import type { BusyInterval } from '../../src/core/meetings/availability';
import { CalendarError, type CalendarEvent, type CalendarEventInput, type CalendarProvider, type SendUpdates } from '../../src/core/meetings/calendar-provider';

type Failure = CalendarError | (() => CalendarError);

/**
 * Scripted Google Calendar: no network. Events live in memory; every call is
 * recorded; tests can add busy time, disconnect it, or make the next call of
 * a method fail (including "the write happened but the answer was lost").
 */
export class FakeCalendar implements CalendarProvider {
  connected = true;
  account = 'linkprospectsuae@gmail.com';
  calendarId: string | null = 'primary';
  busy: BusyInterval[] = [];
  events = new Map<string, CalendarEvent & { input?: CalendarEventInput }>();
  calls: { method: string; args: unknown[] }[] = [];
  /** Next failure per method; `afterWrite` = the write is applied, then the error is thrown (lost answer). */
  failNext: Partial<Record<'freeBusy' | 'insertEvent' | 'getEvent' | 'patchEvent' | 'deleteEvent' | 'listCalendars', { error: Failure; afterWrite?: boolean; times?: number }>> = {};

  private maybeFail(method: keyof FakeCalendar['failNext'], beforeWrite: boolean): void {
    const f = this.failNext[method];
    if (!f || Boolean(f.afterWrite) === beforeWrite) return;
    if (f.times && f.times > 1) f.times--;
    else delete this.failNext[method];
    throw typeof f.error === 'function' ? f.error() : f.error;
  }

  status(): CalendarConnectionStatus {
    return {
      state: this.connected ? 'CONNECTED' : 'DISCONNECTED',
      clientIdHint: 'fake',
      clientSecretConfigured: true,
      expectedAccount: 'linkprospectsuae@gmail.com',
      connectedAccount: this.connected ? this.account : null,
      accountMatches: this.connected && this.account === 'linkprospectsuae@gmail.com',
      calendarId: this.calendarId,
      calendarName: this.calendarId ? 'Fake calendar' : null,
      grantedScopes: [],
      missingScopes: [],
      connectedAt: null,
      lastError: null,
      secureStorageAvailable: true
    };
  }

  async connect(): Promise<CalendarConnectionStatus> {
    this.connected = true;
    return this.status();
  }

  cancelConnect(): void {}

  async disconnect(): Promise<CalendarConnectionStatus> {
    this.connected = false;
    return this.status();
  }

  private requireConnected(): void {
    if (!this.connected) throw new CalendarError('NOT_CONNECTED', 'fake: not connected');
  }

  async listCalendars(): Promise<CalendarSummary[]> {
    this.calls.push({ method: 'listCalendars', args: [] });
    this.requireConnected();
    this.maybeFail('listCalendars', true);
    return [{ id: 'primary', name: 'Fake calendar', primary: true, timeZone: 'Asia/Dubai', accessRole: 'owner' }];
  }

  async freeBusy(calendarId: string, timeMin: string, timeMax: string): Promise<BusyInterval[]> {
    this.calls.push({ method: 'freeBusy', args: [calendarId, timeMin, timeMax] });
    this.requireConnected();
    this.maybeFail('freeBusy', true);
    const fromEvents = [...this.events.values()].filter((e) => e.status !== 'cancelled' && e.start && e.end).map((e) => ({ start: e.start!, end: e.end! }));
    return [...this.busy, ...fromEvents].filter((b) => Date.parse(b.start) < Date.parse(timeMax) && Date.parse(b.end) > Date.parse(timeMin));
  }

  async insertEvent(calendarId: string, event: CalendarEventInput, sendUpdates: SendUpdates): Promise<CalendarEvent> {
    this.calls.push({ method: 'insertEvent', args: [calendarId, event, sendUpdates] });
    this.requireConnected();
    this.maybeFail('insertEvent', true);
    if (this.events.has(event.id)) throw new CalendarError('DUPLICATE', 'fake: duplicate id', 409);
    const created = { id: event.id, status: 'confirmed' as const, htmlLink: `https://calendar.google.com/event?eid=${event.id}`, start: event.start, end: event.end, attendees: event.attendees.map((a) => ({ email: a.email, responseStatus: 'needsAction' })), privateProperties: event.privateProperties, input: event };
    this.events.set(event.id, created);
    this.maybeFail('insertEvent', false);
    return created;
  }

  async getEvent(calendarId: string, eventId: string): Promise<CalendarEvent | null> {
    this.calls.push({ method: 'getEvent', args: [calendarId, eventId] });
    this.requireConnected();
    this.maybeFail('getEvent', true);
    return this.events.get(eventId) ?? null;
  }

  async patchEvent(calendarId: string, eventId: string, patch: Partial<CalendarEventInput>, sendUpdates: SendUpdates): Promise<CalendarEvent> {
    this.calls.push({ method: 'patchEvent', args: [calendarId, eventId, patch, sendUpdates] });
    this.requireConnected();
    this.maybeFail('patchEvent', true);
    const e = this.events.get(eventId);
    if (!e) throw new CalendarError('NOT_FOUND', 'fake: no such event', 404);
    if (patch.start) e.start = patch.start;
    if (patch.end) e.end = patch.end;
    if (patch.attendees) e.attendees = patch.attendees.map((a) => ({ email: a.email, responseStatus: 'needsAction' }));
    this.maybeFail('patchEvent', false);
    return e;
  }

  async deleteEvent(calendarId: string, eventId: string, sendUpdates: SendUpdates): Promise<void> {
    this.calls.push({ method: 'deleteEvent', args: [calendarId, eventId, sendUpdates] });
    this.requireConnected();
    this.maybeFail('deleteEvent', true);
    const e = this.events.get(eventId);
    if (e) e.status = 'cancelled';
  }

  callsTo(method: string): { method: string; args: unknown[] }[] {
    return this.calls.filter((c) => c.method === method);
  }
}

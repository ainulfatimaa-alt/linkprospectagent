import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AppDatabase } from '../database/database';
import type { SecretStore } from '../secrets/secret-store';
import type { SettingsService } from '../settings/settings.service';
import type { ActivityService } from '../activity/activity.service';
import type { CalendarConnectionStatus, CalendarSummary } from '../../shared/types/meetings';
import type { BusyInterval } from './availability';
import { CalendarError, type CalendarEvent, type CalendarEventInput, type CalendarProvider, type SendUpdates } from './calendar-provider';

/**
 * Google Calendar over its REST API, authorised with OAuth 2.0 for installed
 * apps: the system browser opens Google's own consent page, the app receives
 * the code on a one-off 127.0.0.1 listener (PKCE S256 + state), and only the
 * refresh token is kept - encrypted with Windows DPAPI (SecretStore). The
 * access token lives in memory only. No token, code or client secret is ever
 * returned to the renderer or written to the activity log.
 *
 * The client never sees the Gmail password: they sign in on Google's page.
 */

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
const USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';
const API = 'https://www.googleapis.com/calendar/v3';

/** Minimum scopes: identity (to verify the account), free/busy, the calendar list, and events on calendars the account owns. */
export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.owned'
] as const;
const REQUIRED_CALENDAR_SCOPES = GOOGLE_SCOPES.filter((s) => s.startsWith('https://'));

const CONNECT_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;

export interface GoogleCalendarProviderDeps {
  db: AppDatabase;
  secrets: SecretStore;
  settings: SettingsService;
  activity: ActivityService;
  fetchFn?: typeof fetch;
  /** Opens the consent page in the system browser (Electron shell.openExternal in the app). */
  openExternal: (url: string) => Promise<void> | void;
  now?: () => Date;
  connectTimeoutMs?: number;
}

interface ConnectionRow {
  account_email: string | null;
  granted_scopes: string | null;
  connected_at: string | null;
  needs_reconnect: number;
  last_error: string | null;
}

interface PendingConnect {
  server: Server;
  reject: (err: Error) => void;
}

export class GoogleCalendarProvider implements CalendarProvider {
  private accessToken: string | null = null;
  private accessTokenExpiresAt = 0;
  private refreshing: Promise<string> | null = null;
  private pending: PendingConnect | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly deps: GoogleCalendarProviderDeps) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.now = deps.now ?? (() => new Date());
  }

  // ---------------------------------------------------------------------------
  // connection state

  private row(): ConnectionRow {
    const r = this.deps.db.prepare('SELECT account_email, granted_scopes, connected_at, needs_reconnect, last_error FROM google_calendar_connection WHERE id = 1').get() as ConnectionRow | undefined;
    return r ?? { account_email: null, granted_scopes: null, connected_at: null, needs_reconnect: 0, last_error: null };
  }

  private saveRow(patch: Partial<ConnectionRow>): void {
    const next = { ...this.row(), ...patch };
    this.deps.db
      .prepare(
        `INSERT INTO google_calendar_connection (id, account_email, granted_scopes, connected_at, needs_reconnect, last_error, updated_at)
         VALUES (1, @account_email, @granted_scopes, @connected_at, @needs_reconnect, @last_error, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(id) DO UPDATE SET account_email = excluded.account_email, granted_scopes = excluded.granted_scopes, connected_at = excluded.connected_at,
           needs_reconnect = excluded.needs_reconnect, last_error = excluded.last_error, updated_at = excluded.updated_at`
      )
      .run(next);
  }

  status(): CalendarConnectionStatus {
    const s = this.deps.settings.getAll();
    const row = this.row();
    const granted = (row.granted_scopes ?? '').split(/\s+/).filter(Boolean);
    const missing = row.account_email ? REQUIRED_CALENDAR_SCOPES.filter((x) => !granted.includes(x)) : [];
    const expected = s.meetingExpectedAccount.toLowerCase();
    const account = row.account_email?.toLowerCase() ?? null;
    const hasToken = this.deps.secrets.get('googleRefreshToken') !== null;
    let state: CalendarConnectionStatus['state'];
    if (!s.googleOAuthClientId) state = 'NOT_CONFIGURED';
    else if (this.pending) state = 'CONNECTING';
    else if (row.needs_reconnect) state = 'RECONNECT_REQUIRED';
    else if (!hasToken || !account) state = 'DISCONNECTED';
    else if (account !== expected) state = 'ACCOUNT_MISMATCH';
    else state = 'CONNECTED';
    return {
      state,
      clientIdHint: s.googleOAuthClientId ? `${s.googleOAuthClientId.slice(0, 6)}...${s.googleOAuthClientId.slice(-28)}` : null,
      clientSecretConfigured: this.deps.secrets.get('googleClientSecret') !== null,
      expectedAccount: s.meetingExpectedAccount,
      connectedAccount: row.account_email,
      accountMatches: account !== null && account === expected,
      calendarId: s.googleCalendarId,
      calendarName: s.googleCalendarName,
      grantedScopes: granted,
      missingScopes: missing,
      connectedAt: row.connected_at,
      lastError: row.last_error,
      secureStorageAvailable: this.deps.secrets.available
    };
  }

  // ---------------------------------------------------------------------------
  // OAuth

  async connect(): Promise<CalendarConnectionStatus> {
    const s = this.deps.settings.getAll();
    if (!s.googleOAuthClientId) throw new CalendarError('NOT_CONNECTED', 'Enter the Google OAuth client ID first (Meeting Automation > Google Calendar).');
    if (!this.deps.secrets.available) throw new CalendarError('NOT_CONNECTED', 'Windows secure storage is not available, so the Google connection cannot be stored safely.');
    if (this.pending) throw new CalendarError('NOT_CONNECTED', 'A Google sign-in is already in progress in your browser.');

    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const state = b64url(randomBytes(24));
    const { server, port, code } = await this.listenForCode(state);
    const redirectUri = `http://127.0.0.1:${port}`;
    const params = new URLSearchParams({
      client_id: s.googleOAuthClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GOOGLE_SCOPES.join(' '),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      access_type: 'offline',
      prompt: 'consent',
      login_hint: s.meetingExpectedAccount
    });
    this.deps.activity.info('meetings', 'GOOGLE_CONNECT_STARTED', `Google Calendar sign-in opened in the browser for ${s.meetingExpectedAccount}.`);
    try {
      await this.deps.openExternal(`${AUTH_ENDPOINT}?${params.toString()}`);
      const authCode = await code;
      const tokens = await this.exchangeCode(authCode, redirectUri, verifier);
      const granted = (tokens.scope ?? '').split(/\s+/).filter(Boolean);
      const missing = REQUIRED_CALENDAR_SCOPES.filter((x) => !granted.includes(x));
      const email = await this.fetchAccountEmail(tokens.access_token);
      if (email.toLowerCase() !== s.meetingExpectedAccount.toLowerCase()) {
        await this.revoke(tokens.refresh_token ?? tokens.access_token);
        this.deps.activity.warning('meetings', 'GOOGLE_ACCOUNT_MISMATCH', `Google sign-in refused: the account is not ${s.meetingExpectedAccount}. Nothing was stored.`);
        throw new CalendarError('ACCOUNT_MISMATCH', `You signed in as a different Google account. Sign in as ${s.meetingExpectedAccount}; nothing was stored.`);
      }
      if (missing.length > 0) {
        await this.revoke(tokens.refresh_token ?? tokens.access_token);
        throw new CalendarError('MISSING_SCOPE', `Google did not grant every calendar permission (missing: ${missing.map(shortScope).join(', ')}). Connect again and leave all calendar permissions ticked; nothing was stored.`);
      }
      if (!tokens.refresh_token) throw new CalendarError('AUTH_EXPIRED', 'Google did not return a long-lived authorisation. Remove the app from your Google account permissions and connect again.');
      this.deps.secrets.set('googleRefreshToken', tokens.refresh_token);
      this.accessToken = tokens.access_token;
      this.accessTokenExpiresAt = this.now().getTime() + Math.max(60, (tokens.expires_in ?? 3600) - 60) * 1000;
      this.saveRow({ account_email: email, granted_scopes: granted.join(' '), connected_at: this.now().toISOString(), needs_reconnect: 0, last_error: null });
      this.deps.activity.info('meetings', 'GOOGLE_CONNECTED', `Google Calendar connected as ${email}.`);
      this.pending = null; // the sign-in is over: report the connected state, not CONNECTING
      return this.status();
    } catch (err) {
      const e = err instanceof CalendarError ? err : new CalendarError('NETWORK', err instanceof Error ? err.message : 'Google sign-in failed.');
      this.saveRow({ last_error: e.message });
      throw e;
    } finally {
      server.close();
      this.pending = null;
    }
  }

  cancelConnect(): void {
    if (!this.pending) return;
    this.pending.reject(new CalendarError('CANCELLED', 'The Google sign-in was cancelled.'));
  }

  /** One-shot loopback listener on 127.0.0.1 (random port) for Google's redirect. */
  private listenForCode(expectedState: string): Promise<{ server: Server; port: number; code: Promise<string> }> {
    return new Promise((resolveListen, rejectListen) => {
      let resolveCode!: (code: string) => void;
      let rejectCode!: (err: Error) => void;
      const code = new Promise<string>((res, rej) => {
        resolveCode = res;
        rejectCode = rej;
      });
      // The redirect (or the timeout) can settle `code` before connect() awaits it - e.g. while the browser is still
      // being opened, or after opening it failed. Observe it now so that is never an unhandled rejection; connect()
      // still receives the same rejection when it awaits.
      code.catch(() => undefined);
      const timer = setTimeout(() => rejectCode(new CalendarError('TIMEOUT', 'The Google sign-in was not completed within 5 minutes.')), this.deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
      const finish = (fn: () => void): void => {
        clearTimeout(timer);
        fn();
      };
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname !== '/' || (!url.searchParams.has('code') && !url.searchParams.has('error'))) {
          res.writeHead(404).end();
          return;
        }
        const ok = url.searchParams.get('state') === expectedState && url.searchParams.has('code');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><meta charset="utf-8"><title>LinkProspect Agent</title><body style="font-family:sans-serif;padding:40px"><h2>${ok ? 'Google Calendar connected' : 'Sign-in not completed'}</h2><p>You can close this tab and return to LinkProspect Agent.</p></body>`);
        if (url.searchParams.has('error')) finish(() => rejectCode(new CalendarError(url.searchParams.get('error') === 'access_denied' ? 'CANCELLED' : 'BAD_REQUEST', url.searchParams.get('error') === 'access_denied' ? 'Access was not granted on the Google consent page.' : 'Google returned an error during sign-in.')));
        else if (url.searchParams.get('state') !== expectedState) finish(() => rejectCode(new CalendarError('BAD_REQUEST', 'The sign-in response did not match this request (state mismatch); nothing was stored.')));
        else finish(() => resolveCode(url.searchParams.get('code') as string));
      });
      server.on('error', (err) => rejectListen(err));
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as AddressInfo).port;
        this.pending = { server, reject: (err) => finish(() => rejectCode(err)) };
        resolveListen({ server, port, code });
      });
    });
  }

  private async tokenRequest(form: Record<string, string>): Promise<{ access_token: string; expires_in?: number; refresh_token?: string; scope?: string }> {
    const clientSecret = this.deps.secrets.get('googleClientSecret');
    const body = new URLSearchParams({ ...form, client_id: this.deps.settings.get('googleOAuthClientId') ?? '' });
    if (clientSecret) body.set('client_secret', clientSecret);
    let res: Response;
    try {
      res = await this.timedFetch(TOKEN_ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
    } catch (err) {
      throw err instanceof CalendarError ? err : new CalendarError('NETWORK', 'Google could not be reached.');
    }
    const json = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string; expires_in?: number; refresh_token?: string; scope?: string };
    if (!res.ok || !json.access_token) {
      if (json.error === 'invalid_grant') throw new CalendarError('AUTH_EXPIRED', 'The Google authorisation has expired or was revoked. Reconnect Google Calendar.', res.status);
      if (json.error === 'invalid_client' || json.error === 'unauthorized_client') throw new CalendarError('BAD_REQUEST', 'Google rejected the OAuth client ID / secret. Check them in Meeting Automation.', res.status);
      throw new CalendarError(res.status >= 500 ? 'SERVER' : 'BAD_REQUEST', `Google token request failed (${json.error ?? res.status}).`, res.status);
    }
    return json as { access_token: string; expires_in?: number; refresh_token?: string; scope?: string };
  }

  private exchangeCode(code: string, redirectUri: string, verifier: string) {
    return this.tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier });
  }

  private async fetchAccountEmail(accessToken: string): Promise<string> {
    const res = await this.timedFetch(USERINFO_ENDPOINT, { headers: { Authorization: `Bearer ${accessToken}` } });
    const json = (await res.json().catch(() => ({}))) as { email?: string; email_verified?: boolean };
    if (!res.ok || !json.email) throw new CalendarError('BAD_REQUEST', 'Google did not return the signed-in account; nothing was stored.', res.status);
    if (json.email_verified === false) throw new CalendarError('ACCOUNT_MISMATCH', 'The Google account email is not verified; nothing was stored.');
    return json.email;
  }

  private async revoke(token: string | undefined): Promise<void> {
    if (!token) return;
    try {
      await this.timedFetch(`${REVOKE_ENDPOINT}?token=${encodeURIComponent(token)}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    } catch {
      // Best effort: the token is not stored either way.
    }
  }

  async disconnect(): Promise<CalendarConnectionStatus> {
    const refresh = this.deps.secrets.get('googleRefreshToken');
    await this.revoke(refresh ?? undefined);
    this.deps.secrets.clear('googleRefreshToken');
    this.accessToken = null;
    this.accessTokenExpiresAt = 0;
    this.saveRow({ account_email: null, granted_scopes: null, connected_at: null, needs_reconnect: 0, last_error: null });
    this.deps.settings.update({ googleCalendarId: null, googleCalendarName: null });
    this.deps.activity.info('meetings', 'GOOGLE_DISCONNECTED', 'Google Calendar disconnected; the stored authorisation was removed and revoked.');
    return this.status();
  }

  /** A valid access token (refreshed when needed). Never logged, never returned outside this class. */
  private async token(force = false): Promise<string> {
    const st = this.status();
    if (st.state === 'NOT_CONFIGURED' || st.state === 'DISCONNECTED') throw new CalendarError('NOT_CONNECTED', 'Google Calendar is not connected.');
    if (st.state === 'RECONNECT_REQUIRED') throw new CalendarError('AUTH_EXPIRED', 'The Google authorisation has expired. Reconnect Google Calendar.');
    if (st.state === 'ACCOUNT_MISMATCH') throw new CalendarError('ACCOUNT_MISMATCH', `The connected Google account is not ${st.expectedAccount}. Reconnect with the right account.`);
    if (!force && this.accessToken && this.now().getTime() < this.accessTokenExpiresAt) return this.accessToken;
    if (this.refreshing) return this.refreshing;
    const refreshToken = this.deps.secrets.get('googleRefreshToken');
    if (!refreshToken) throw new CalendarError('NOT_CONNECTED', 'Google Calendar is not connected.');
    this.refreshing = (async () => {
      try {
        const t = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
        this.accessToken = t.access_token;
        this.accessTokenExpiresAt = this.now().getTime() + Math.max(60, (t.expires_in ?? 3600) - 60) * 1000;
        return t.access_token;
      } catch (err) {
        if (err instanceof CalendarError && err.code === 'AUTH_EXPIRED') {
          this.accessToken = null;
          this.saveRow({ needs_reconnect: 1, last_error: err.message });
          this.deps.activity.warning('meetings', 'GOOGLE_RECONNECT_REQUIRED', 'Google Calendar authorisation expired or was revoked; reconnect it in Meeting Automation. No booking can be made until then.');
        }
        throw err;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  // ---------------------------------------------------------------------------
  // REST

  private async timedFetch(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await this.fetchFn(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted) throw new CalendarError('TIMEOUT', 'Google Calendar did not answer in time.');
      throw new CalendarError('NETWORK', `Google Calendar could not be reached (${err instanceof Error ? err.message.slice(0, 120) : 'network error'}).`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async api<T>(method: string, path: string, opts: { query?: Record<string, string>; body?: unknown; allow404?: boolean } = {}): Promise<T | null> {
    const url = `${API}${path}${opts.query ? `?${new URLSearchParams(opts.query).toString()}` : ''}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.token(attempt > 0);
      const res = await this.timedFetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
      });
      if (res.status === 401 && attempt === 0) continue; // access token expired early: refresh once and retry
      if (res.status === 204) return null;
      if ((res.status === 404 || res.status === 410) && opts.allow404) return null;
      const text = await res.text();
      const json = text ? (JSON.parse(text) as unknown) : null;
      if (res.ok) return json as T;
      throw apiError(res.status, json);
    }
    throw new CalendarError('AUTH_EXPIRED', 'Google Calendar refused the authorisation. Reconnect Google Calendar.', 401);
  }

  async listCalendars(): Promise<CalendarSummary[]> {
    const data = await this.api<{ items?: { id: string; summary?: string; summaryOverride?: string; primary?: boolean; timeZone?: string; accessRole?: string }[] }>('GET', '/users/me/calendarList', { query: { minAccessRole: 'owner', maxResults: '250' } });
    return (data?.items ?? []).map((c) => ({ id: c.id, name: c.summaryOverride ?? c.summary ?? c.id, primary: Boolean(c.primary), timeZone: c.timeZone ?? null, accessRole: c.accessRole ?? 'owner' }));
  }

  async freeBusy(calendarId: string, timeMin: string, timeMax: string): Promise<BusyInterval[]> {
    const data = await this.api<{ calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: { reason: string }[] }> }>('POST', '/freeBusy', {
      body: { timeMin, timeMax, timeZone: 'UTC', items: [{ id: calendarId }] }
    });
    const calendars = data?.calendars ?? {};
    const keys = Object.keys(calendars);
    const cal = calendars[calendarId] ?? (keys.length === 1 ? calendars[keys[0]] : undefined);
    if (!cal) throw new CalendarError('NOT_FOUND', 'Google did not return availability for the selected calendar.');
    if (cal.errors && cal.errors.length > 0) throw new CalendarError(cal.errors[0].reason === 'notFound' ? 'NOT_FOUND' : 'SERVER', `Google could not read the calendar's availability (${cal.errors.map((e) => e.reason).join(', ')}).`);
    return (cal.busy ?? []).map((b) => ({ start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString() }));
  }

  async insertEvent(calendarId: string, event: CalendarEventInput, sendUpdates: SendUpdates): Promise<CalendarEvent> {
    const data = await this.api<GoogleEvent>('POST', `/calendars/${encodeURIComponent(calendarId)}/events`, { query: { sendUpdates }, body: toGoogleEvent(event) });
    if (!data) throw new CalendarError('SERVER', 'Google Calendar returned no event.');
    return fromGoogleEvent(data);
  }

  async getEvent(calendarId: string, eventId: string): Promise<CalendarEvent | null> {
    const data = await this.api<GoogleEvent>('GET', `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { allow404: true });
    return data ? fromGoogleEvent(data) : null;
  }

  async patchEvent(calendarId: string, eventId: string, patch: Partial<Pick<CalendarEventInput, 'start' | 'end' | 'timeZone' | 'attendees' | 'description' | 'summary' | 'location'>>, sendUpdates: SendUpdates): Promise<CalendarEvent> {
    const body: Record<string, unknown> = {};
    if (patch.start) body.start = { dateTime: patch.start, timeZone: patch.timeZone };
    if (patch.end) body.end = { dateTime: patch.end, timeZone: patch.timeZone };
    if (patch.attendees) body.attendees = patch.attendees;
    if (patch.description !== undefined) body.description = patch.description;
    if (patch.summary !== undefined) body.summary = patch.summary;
    if (patch.location !== undefined) body.location = patch.location;
    const data = await this.api<GoogleEvent>('PATCH', `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { query: { sendUpdates }, body });
    if (!data) throw new CalendarError('SERVER', 'Google Calendar returned no event.');
    return fromGoogleEvent(data);
  }

  async deleteEvent(calendarId: string, eventId: string, sendUpdates: SendUpdates): Promise<void> {
    await this.api('DELETE', `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { query: { sendUpdates }, allow404: true });
  }
}

interface GoogleEvent {
  id: string;
  status?: string;
  htmlLink?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: { email: string; responseStatus?: string }[];
  extendedProperties?: { private?: Record<string, string> };
}

function toGoogleEvent(e: CalendarEventInput): Record<string, unknown> {
  return {
    id: e.id,
    summary: e.summary,
    description: e.description,
    location: e.location,
    start: { dateTime: e.start, timeZone: e.timeZone },
    end: { dateTime: e.end, timeZone: e.timeZone },
    attendees: e.attendees,
    guestsCanInviteOthers: false,
    guestsCanModify: false,
    transparency: 'opaque',
    reminders: e.reminderMinutes?.length ? { useDefault: false, overrides: e.reminderMinutes.slice(0, 5).map((minutes) => ({ method: 'popup', minutes })) } : { useDefault: true },
    extendedProperties: { private: e.privateProperties }
  };
}

function fromGoogleEvent(g: GoogleEvent): CalendarEvent {
  const status = g.status === 'cancelled' ? 'cancelled' : g.status === 'tentative' ? 'tentative' : 'confirmed';
  return {
    id: g.id,
    status,
    htmlLink: g.htmlLink ?? null,
    start: g.start?.dateTime ? new Date(g.start.dateTime).toISOString() : null,
    end: g.end?.dateTime ? new Date(g.end.dateTime).toISOString() : null,
    attendees: (g.attendees ?? []).map((a) => ({ email: a.email, responseStatus: a.responseStatus ?? null })),
    privateProperties: g.extendedProperties?.private ?? {}
  };
}

function apiError(status: number, body: unknown): CalendarError {
  const err = (body as { error?: { message?: string; errors?: { reason?: string }[] } } | null)?.error;
  const reason = err?.errors?.[0]?.reason ?? '';
  const message = (err?.message ?? `Google Calendar error ${status}`).slice(0, 200);
  if (status === 401) return new CalendarError('AUTH_EXPIRED', 'Google Calendar refused the authorisation. Reconnect Google Calendar.', status);
  if (status === 403 && /insufficient/i.test(reason + message)) return new CalendarError('MISSING_SCOPE', 'Google Calendar permission is missing. Reconnect and grant every calendar permission.', status);
  if (status === 403 && /rate/i.test(reason)) return new CalendarError('RATE_LIMITED', 'Google Calendar is rate-limiting requests; try again shortly.', status);
  if (status === 429) return new CalendarError('RATE_LIMITED', 'Google Calendar is rate-limiting requests; try again shortly.', status);
  if (status === 404 || status === 410) return new CalendarError('NOT_FOUND', message, status);
  if (status === 409) return new CalendarError('DUPLICATE', 'An event with this booking id already exists.', status);
  if (status >= 500) return new CalendarError('SERVER', `Google Calendar had a temporary problem (${status}).`, status);
  return new CalendarError('BAD_REQUEST', message, status);
}

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function shortScope(scope: string): string {
  return scope.replace('https://www.googleapis.com/auth/', '');
}

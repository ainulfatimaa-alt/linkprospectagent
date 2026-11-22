import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/outreach-harness';
import type { SecretCipher } from '../src/core/secrets/secret-store';
import { CalendarError } from '../src/core/meetings/calendar-provider';
import { GOOGLE_SCOPES } from '../src/core/meetings/google-calendar.provider';

/**
 * The real Google Calendar provider against a scripted "Google" (fake fetch)
 * and a real 127.0.0.1 loopback listener: OAuth with PKCE + state, account
 * verification, scopes, token refresh and expiry, API error mapping. No
 * network request leaves the machine.
 */

const fakeCipher: SecretCipher = { isAvailable: () => true, encrypt: (p) => Buffer.from(`enc:${[...p].reverse().join('')}`).toString('base64'), decrypt: (c) => [...Buffer.from(c, 'base64').toString().replace(/^enc:/, '')].reverse().join('') };
const ACCESS = 'ya29.fakeAccessToken0123456789';
const REFRESH = '1//0gFakeRefreshTokenABCDEFGHIJKLMNOP';
const CODE = '4/0AfakeAuthorisationCode1234567890';
const CALENDAR_SCOPES = GOOGLE_SCOPES.filter((s) => s.startsWith('https://'));

class FakeGoogle {
  account = 'linkprospectsuae@gmail.com';
  grantedScopes: string[] = ['openid', 'https://www.googleapis.com/auth/userinfo.email', ...CALENDAR_SCOPES];
  refreshResult: 'ok' | 'invalid_grant' = 'ok';
  /** Next calendar API responses (status + body), consumed in order before the default. */
  apiScript: { status: number; body: unknown }[] = [];
  tokenRequests: URLSearchParams[] = [];
  revoked: string[] = [];
  authHeaders: string[] = [];
  accessCounter = 0;

  fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      this.tokenRequests.push(form);
      if (form.get('grant_type') === 'authorization_code') {
        if (form.get('code') !== CODE || !form.get('code_verifier')) return json(400, { error: 'invalid_grant' });
        return json(200, { access_token: ACCESS, expires_in: 3600, refresh_token: REFRESH, scope: this.grantedScopes.join(' '), token_type: 'Bearer' });
      }
      if (this.refreshResult === 'invalid_grant') return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      this.accessCounter++;
      return json(200, { access_token: `${ACCESS}-r${this.accessCounter}`, expires_in: 3600, token_type: 'Bearer' });
    }
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) {
      this.revoked.push(new URL(url).searchParams.get('token') ?? '');
      return json(200, {});
    }
    if (url.startsWith('https://openidconnect.googleapis.com/v1/userinfo')) return json(200, { email: this.account, email_verified: true });
    if (url.startsWith('https://www.googleapis.com/calendar/v3')) {
      this.authHeaders.push(String((init?.headers as Record<string, string>)?.Authorization ?? ''));
      const next = this.apiScript.shift();
      if (next) return json(next.status, next.body);
      if (url.includes('/freeBusy')) return json(200, { calendars: { primary: { busy: [{ start: '2026-11-24T07:00:00Z', end: '2026-11-24T08:00:00Z' }] } } });
      if (url.includes('/calendarList')) return json(200, { items: [{ id: 'primary', summary: 'LinkProspects UAE', primary: true, timeZone: 'Asia/Dubai', accessRole: 'owner' }] });
      return json(200, { id: 'lpabcm1a1', status: 'confirmed', htmlLink: 'https://calendar.google.com/event?eid=x', start: { dateTime: '2026-11-25T10:00:00Z' }, end: { dateTime: '2026-11-25T10:20:00Z' } });
    }
    throw new Error(`unexpected request ${url}`);
  };
}

let h: Harness;
let google: FakeGoogle;
/** What the "browser" does on Google's consent page. */
let browser: (authUrl: URL) => Promise<void>;

const signInAndAllow = async (authUrl: URL): Promise<void> => {
  const redirect = authUrl.searchParams.get('redirect_uri')!;
  await fetch(`${redirect}/?code=${encodeURIComponent(CODE)}&state=${encodeURIComponent(authUrl.searchParams.get('state')!)}`);
};

beforeEach(() => {
  google = new FakeGoogle();
  browser = signInAndAllow;
  h = createHarness({
    nowIso: '2026-11-23T08:00:00.000Z',
    extra: {
      secretCipher: fakeCipher,
      googleFetch: google.fetch,
      openExternal: async (u) => {
        await browser(new URL(u));
      }
    }
  });
  h.ctx.settings.update({ googleOAuthClientId: '1234-test.apps.googleusercontent.com' });
  h.ctx.secrets.set('googleClientSecret', 'GOCSPX-fakeClientSecret123');
});
afterEach(async () => {
  await h.cleanup();
});

const everythingLogged = (): string => JSON.stringify(h.ctx.db.prepare('SELECT summary, metadata_json FROM activity_log').all());

describe('Google Calendar OAuth (installed app, PKCE, loopback)', () => {
  it('connects only after Google returns a code for this request; asks for the minimum scopes; stores only an encrypted refresh token', async () => {
    let seen: URL | null = null;
    browser = async (u) => {
      seen = u;
      await signInAndAllow(u);
    };
    const st = await h.ctx.meetings.connectCalendar();
    expect(st).toMatchObject({ state: 'CONNECTED', connectedAccount: 'linkprospectsuae@gmail.com', accountMatches: true, missingScopes: [] });
    const u = seen as unknown as URL;
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(u.searchParams.get('scope')!.split(' ').sort()).toEqual([...GOOGLE_SCOPES].sort());
    expect(u.searchParams.get('scope')).not.toMatch(/auth\/calendar(\s|$)/); // never the full-access calendar scope
    expect(u.searchParams.get('login_hint')).toBe('linkprospectsuae@gmail.com');
    expect(google.tokenRequests[0].get('code_verifier')!.length).toBeGreaterThanOrEqual(43);
    expect(google.tokenRequests[0].get('client_secret')).toBe('GOCSPX-fakeClientSecret123');

    const row = h.ctx.db.prepare("SELECT ciphertext FROM secrets WHERE name = 'googleRefreshToken'").get() as { ciphertext: string };
    expect(row.ciphertext).not.toContain(REFRESH);
    expect(h.ctx.secrets.get('googleRefreshToken')).toBe(REFRESH);
    // Never in a status, a public secret listing or the activity log.
    const visible = JSON.stringify({ status: h.ctx.calendar.status(), secrets: h.ctx.secrets.status() }) + everythingLogged();
    for (const s of [ACCESS, REFRESH, CODE, 'GOCSPX-fakeClientSecret123']) expect(visible).not.toContain(s);
    expect(Object.keys(h.ctx.secrets.status())).not.toContain('googleRefreshToken');
  });

  it('a different Google account is refused: nothing stored, the authorisation revoked', async () => {
    google.account = 'someone.else@gmail.com';
    await expect(h.ctx.meetings.connectCalendar()).rejects.toMatchObject({ code: 'ACCOUNT_MISMATCH' });
    expect(h.ctx.secrets.get('googleRefreshToken')).toBeNull();
    expect(google.revoked).toEqual([REFRESH]);
    expect(h.ctx.calendar.status().state).toBe('DISCONNECTED');
  });

  it('a calendar permission unticked on the consent page is refused', async () => {
    google.grantedScopes = google.grantedScopes.filter((s) => !s.endsWith('calendar.events.owned'));
    await expect(h.ctx.meetings.connectCalendar()).rejects.toMatchObject({ code: 'MISSING_SCOPE' });
    expect(h.ctx.secrets.get('googleRefreshToken')).toBeNull();
  });

  it('a redirect with the wrong state (CSRF) or a denied consent stores nothing', async () => {
    browser = async (u) => {
      await fetch(`${u.searchParams.get('redirect_uri')}/?code=${CODE}&state=forged`);
    };
    await expect(h.ctx.meetings.connectCalendar()).rejects.toThrow(/state mismatch/);
    browser = async (u) => {
      await fetch(`${u.searchParams.get('redirect_uri')}/?error=access_denied&state=${u.searchParams.get('state')}`);
    };
    await expect(h.ctx.meetings.connectCalendar()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(google.tokenRequests).toHaveLength(0);
    expect(h.ctx.secrets.get('googleRefreshToken')).toBeNull();
  });

  it('no client ID: connecting is refused with a clear message', async () => {
    h.ctx.settings.update({ googleOAuthClientId: null });
    expect(h.ctx.calendar.status().state).toBe('NOT_CONFIGURED');
    await expect(h.ctx.meetings.connectCalendar()).rejects.toThrow(/client ID/);
  });
});

describe('tokens and API errors', () => {
  beforeEach(async () => {
    await h.ctx.meetings.connectCalendar();
  });

  it('uses the in-memory access token, refreshes it when it expires, and lists only owned calendars', async () => {
    await h.ctx.calendar.freeBusy('primary', '2026-11-24T00:00:00Z', '2026-11-25T00:00:00Z');
    expect(google.authHeaders[0]).toBe(`Bearer ${ACCESS}`);
    h.clock.advance(2 * 3_600_000);
    const busy = await h.ctx.calendar.freeBusy('primary', '2026-11-24T00:00:00Z', '2026-11-25T00:00:00Z');
    expect(busy).toEqual([{ start: '2026-11-24T07:00:00.000Z', end: '2026-11-24T08:00:00.000Z' }]);
    expect(google.authHeaders[1]).toBe(`Bearer ${ACCESS}-r1`);
    expect(google.tokenRequests.filter((f) => f.get('grant_type') === 'refresh_token')).toHaveLength(1);
    expect(await h.ctx.meetings.listCalendars()).toEqual([{ id: 'primary', name: 'LinkProspects UAE', primary: true, timeZone: 'Asia/Dubai', accessRole: 'owner' }]);
    expect(await h.ctx.meetings.selectCalendar('primary')).toMatchObject({ calendarId: 'primary', calendarName: 'LinkProspects UAE' });
  });

  it('a 401 refreshes once and retries the request', async () => {
    google.apiScript = [{ status: 401, body: { error: { message: 'Invalid Credentials' } } }];
    await h.ctx.calendar.freeBusy('primary', '2026-11-24T00:00:00Z', '2026-11-25T00:00:00Z');
    expect(google.authHeaders).toEqual([`Bearer ${ACCESS}`, `Bearer ${ACCESS}-r1`]);
  });

  it('an expired / revoked authorisation becomes RECONNECT_REQUIRED and blocks proposals and booking', async () => {
    google.refreshResult = 'invalid_grant';
    h.clock.advance(2 * 3_600_000);
    await expect(h.ctx.calendar.freeBusy('primary', '2026-11-24T00:00:00Z', '2026-11-25T00:00:00Z')).rejects.toMatchObject({ code: 'AUTH_EXPIRED' });
    expect(h.ctx.calendar.status().state).toBe('RECONNECT_REQUIRED');
    expect(h.ctx.meetings.overview().automationNotes.join(' ')).toMatch(/expired; reconnect/);
    await expect(h.ctx.calendar.listCalendars()).rejects.toMatchObject({ code: 'AUTH_EXPIRED' });
  });

  it('maps Google errors: 409 duplicate id, 503 (outcome unknown), 403 missing permission, 429 rate limit', async () => {
    const insert = () => h.ctx.calendar.insertEvent('primary', { id: 'lpabcm1a1', summary: 's', description: 'd', location: 'l', start: '2026-11-25T10:00:00Z', end: '2026-11-25T10:20:00Z', timeZone: 'Asia/Dubai', attendees: [], privateProperties: {} }, 'none');
    google.apiScript = [{ status: 409, body: { error: { message: 'The requested identifier already exists.' } } }];
    await expect(insert()).rejects.toMatchObject({ code: 'DUPLICATE' });
    google.apiScript = [{ status: 503, body: { error: { message: 'Backend Error' } } }];
    const e = await insert().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CalendarError);
    expect((e as CalendarError).outcomeUnknown).toBe(true);
    google.apiScript = [{ status: 403, body: { error: { message: 'Insufficient Permission', errors: [{ reason: 'insufficientPermissions' }] } } }];
    await expect(insert()).rejects.toMatchObject({ code: 'MISSING_SCOPE' });
    google.apiScript = [{ status: 429, body: { error: { message: 'Rate Limit Exceeded' } } }];
    await expect(insert()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(await h.ctx.calendar.insertEvent('primary', { id: 'lpabcm1a1', summary: 's', description: 'd', location: 'l', start: '2026-11-25T10:00:00Z', end: '2026-11-25T10:20:00Z', timeZone: 'Asia/Dubai', attendees: [], privateProperties: {} }, 'none')).toMatchObject({ id: 'lpabcm1a1', status: 'confirmed' });
  });

  it('a missing event is null (verification by id), not an error', async () => {
    google.apiScript = [{ status: 404, body: { error: { message: 'Not Found' } } }];
    expect(await h.ctx.calendar.getEvent('primary', 'lpabcm9a1')).toBeNull();
  });

  it('disconnect revokes and forgets the authorisation', async () => {
    const st = await h.ctx.calendar.disconnect();
    expect(st.state).toBe('DISCONNECTED');
    expect(google.revoked).toContain(REFRESH);
    expect(h.ctx.secrets.get('googleRefreshToken')).toBeNull();
    await expect(h.ctx.calendar.freeBusy('primary', '2026-11-24T00:00:00Z', '2026-11-25T00:00:00Z')).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
  });
});

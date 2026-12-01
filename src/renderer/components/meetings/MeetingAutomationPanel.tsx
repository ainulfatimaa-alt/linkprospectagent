import { useCallback, useEffect, useState } from 'react';
import { Panel } from '../layout/Panel';
import { Alert } from '../feedback/Alert';
import { Badge } from '../feedback/Badge';
import { Field } from '../forms/Field';
import { TextInput } from '../forms/TextInput';
import { NumberInput } from '../forms/NumberInput';
import { TextArea } from '../forms/TextArea';
import { Toggle } from '../forms/Toggle';
import { Select } from '../forms/Select';
import { getApi, unwrap, errorMessage } from '../../api/client';
import type { AppSettings } from '../../../shared/schemas/settings.schema';
import type { CalendarConnectionStatus, CalendarSummary, MeetingLinkStatus } from '../../../shared/types/meetings';
import { fmtDate } from '../outreach/outreach-labels';
import { WEEKDAY_NAMES } from './meeting-labels';
import { CalendarTestPanel } from './CalendarTestPanel';

interface Props {
  form: AppSettings;
  saved: AppSettings;
  set: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
  onSettingsChanged: () => void;
}

const STATE_KIND: Record<CalendarConnectionStatus['state'], 'success' | 'warning' | 'error' | 'neutral' | 'info'> = {
  CONNECTED: 'success',
  CONNECTING: 'info',
  NOT_CONFIGURED: 'neutral',
  DISCONNECTED: 'warning',
  RECONNECT_REQUIRED: 'error',
  ACCOUNT_MISMATCH: 'error'
};

/**
 * Settings > Meeting Automation. Schedule, link and automation switches are
 * ordinary settings (saved with the page's Save button); the Google
 * connection is managed live here. Tokens are never shown or returned.
 */
export function MeetingAutomationPanel({ form, saved, set, onSettingsChanged }: Props): JSX.Element {
  const [calendar, setCalendar] = useState<CalendarConnectionStatus | null>(null);
  const [calendars, setCalendars] = useState<CalendarSummary[] | null>(null);
  const [link, setLink] = useState<MeetingLinkStatus | null>(null);
  const [activity, setActivity] = useState<{ at: string; severity: string; action: string; summary: string }[]>([]);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error' | 'info' | 'warning'; message: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const api = getApi().meetings;
      const [st, ov, log] = await Promise.all([unwrap(api.calendarStatus()), unwrap(api.overview()), unwrap(api.activity())]);
      setCalendar(st);
      setLink(ov.link);
      setActivity(log);
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, saved]);

  const run = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setBusy(false);
      void load();
    }
  };

  const connect = (): Promise<void> =>
    run(async () => {
      setNotice({ kind: 'info', message: `Google's sign-in page opened in your browser. Sign in as ${form.meetingExpectedAccount} and allow the calendar permissions (you have 5 minutes).` });
      const st = await unwrap(getApi().meetings.connectCalendar());
      setCalendar(st);
      setNotice({ kind: 'success', message: `Google Calendar connected as ${st.connectedAccount}. Now choose the calendar to book meetings in.` });
      setCalendars(await unwrap(getApi().meetings.listCalendars()));
    });

  const unsavedClientId = form.googleOAuthClientId !== saved.googleOAuthClientId;
  const workingDayToggle = (day: number, on: boolean): void => {
    const next = on ? [...new Set([...form.meetingWorkingDays, day])].sort() : form.meetingWorkingDays.filter((d) => d !== day);
    if (next.length > 0) set('meetingWorkingDays', next);
  };

  return (
    <>
      {notice && <Alert kind={notice.kind} message={notice.message} />}
      <Panel
        title="Google Calendar"
        hint="Meetings are booked in the client's own Google Calendar. Sign-in happens on Google's page in your browser: the Gmail password is never entered here, and only an encrypted, revocable authorisation is kept on this computer."
        actions={calendar && <Badge kind={STATE_KIND[calendar.state]}>{calendar.state}</Badge>}
      >
        <div className="form-grid">
          <Field label="Google account" htmlFor="meetingExpectedAccount" help="Only this account is accepted when connecting; another account is refused and nothing is stored.">
            <TextInput id="meetingExpectedAccount" value={form.meetingExpectedAccount} onChange={(v) => set('meetingExpectedAccount', v)} />
          </Field>
          <Field label="OAuth client ID" htmlFor="googleOAuthClientId" help='From Google Cloud Console > APIs & Services > Credentials > OAuth client ID of type "Desktop app". Save the page after changing it.'>
            <TextInput id="googleOAuthClientId" value={form.googleOAuthClientId ?? ''} onChange={(v) => set('googleOAuthClientId', v.trim() ? v.trim() : null)} placeholder="1234-abc.apps.googleusercontent.com" />
          </Field>
          <Field label="OAuth client secret" htmlFor="googleClientSecret" help="Shown once in Google Cloud Console next to the client ID. Saved encrypted; it can never be displayed again.">
            <div className="btn-row">
              <input id="googleClientSecret" className="input" type="password" autoComplete="off" value={secret} placeholder={calendar?.clientSecretConfigured ? 'saved (hidden)' : 'not set'} onChange={(e) => setSecret(e.target.value)} disabled={busy} />
              <button
                className="btn small"
                disabled={busy || secret.trim().length < 10}
                onClick={() =>
                  void run(async () => {
                    setCalendar(await unwrap(getApi().meetings.setClientSecret(secret)));
                    setSecret('');
                    setNotice({ kind: 'success', message: 'Client secret saved in Windows secure storage.' });
                  })
                }
              >
                Save
              </button>
              {calendar?.clientSecretConfigured && (
                <button className="btn small" disabled={busy} onClick={() => void run(async () => setCalendar(await unwrap(getApi().meetings.clearClientSecret())))}>
                  Remove
                </button>
              )}
            </div>
          </Field>
        </div>
        {calendar && (
          <dl className="kv">
            <dt>Connected account</dt>
            <dd>
              {calendar.connectedAccount ?? 'not connected'}
              {calendar.connectedAccount && !calendar.accountMatches && <strong> - does not match {calendar.expectedAccount}</strong>}
            </dd>
            <dt>Calendar</dt>
            <dd>{calendar.calendarName ?? calendar.calendarId ?? 'not selected'}</dd>
            <dt>Connected</dt>
            <dd>{fmtDate(calendar.connectedAt)}</dd>
            {calendar.missingScopes.length > 0 && (
              <>
                <dt>Missing permissions</dt>
                <dd>{calendar.missingScopes.join(', ')}</dd>
              </>
            )}
            {calendar.lastError && (
              <>
                <dt>Last problem</dt>
                <dd>{calendar.lastError}</dd>
              </>
            )}
          </dl>
        )}
        {unsavedClientId && <Alert kind="warning" message="Save the page to use the new client ID before connecting." />}
        <div className="btn-row" style={{ marginTop: 8 }}>
          {calendar?.state === 'CONNECTING' ? (
            <button className="btn" onClick={() => void run(async () => setCalendar(await unwrap(getApi().meetings.cancelConnect())))}>
              Cancel sign-in
            </button>
          ) : (
            <button className="btn primary" disabled={busy || !saved.googleOAuthClientId || unsavedClientId} onClick={() => void connect()}>
              {calendar?.state === 'CONNECTED' ? 'Reconnect Google Calendar' : 'Connect Google Calendar'}
            </button>
          )}
          {calendar?.state === 'CONNECTED' && (
            <button className="btn" disabled={busy} onClick={() => void run(async () => setCalendars(await unwrap(getApi().meetings.listCalendars())))}>
              Choose calendar
            </button>
          )}
          {calendar && calendar.connectedAccount && (
            <button className="btn danger" disabled={busy} onClick={() => void run(async () => setCalendar(await unwrap(getApi().meetings.disconnectCalendar())))}>
              Disconnect
            </button>
          )}
        </div>
        {calendars && (
          <div style={{ marginTop: 10 }}>
            {calendars.length === 0 && <div className="empty">The account owns no calendar that can be written to.</div>}
            {calendars.map((c) => (
              <div key={c.id} className="btn-row" style={{ marginBottom: 4 }}>
                <button
                  className={`btn small${calendar?.calendarId === c.id ? ' primary' : ''}`}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      setCalendar(await unwrap(getApi().meetings.selectCalendar(c.id)));
                      onSettingsChanged();
                      setNotice({ kind: 'success', message: `Meetings will be booked in "${c.name}".` });
                    })
                  }
                >
                  {calendar?.calendarId === c.id ? 'Selected' : 'Use this calendar'}
                </button>
                <span>
                  {c.name}
                  {c.primary ? ' (primary)' : ''} <span className="dim">{c.timeZone ?? ''}</span>
                </span>
              </div>
            ))}
          </div>
        )}
      </Panel>

      <Panel title="Schedule" hint="Times offered and booked are always inside these hours in this timezone; the meeting must finish by the end time. Busy times from the calendar, buffers and the minimum notice are respected.">
        <div className="form-grid">
          <Field label="Timezone" htmlFor="meetingTimezone" help="IANA name (Asia/Dubai = UAE time, UTC+4).">
            <TextInput id="meetingTimezone" value={form.meetingTimezone} onChange={(v) => set('meetingTimezone', v)} />
          </Field>
          <Field label="Working days" htmlFor="meetingWorkingDays">
            <div className="btn-row">
              {WEEKDAY_NAMES.map((name, i) => (
                <label key={name} className="toggle" style={{ marginRight: 6 }}>
                  <input type="checkbox" checked={form.meetingWorkingDays.includes(i + 1)} onChange={(e) => workingDayToggle(i + 1, e.target.checked)} />
                  <span>{name}</span>
                </label>
              ))}
            </div>
          </Field>
          <Field label="Earliest start" htmlFor="meetingWorkStart">
            <TextInput id="meetingWorkStart" value={form.meetingWorkStart} onChange={(v) => set('meetingWorkStart', v)} placeholder="09:00" />
          </Field>
          <Field label="Latest end" htmlFor="meetingWorkEnd" help="The meeting itself must end by this time.">
            <TextInput id="meetingWorkEnd" value={form.meetingWorkEnd} onChange={(v) => set('meetingWorkEnd', v)} placeholder="17:00" />
          </Field>
          <Field label="Meeting duration (minutes)" htmlFor="meetingDurationMinutes">
            <NumberInput id="meetingDurationMinutes" value={form.meetingDurationMinutes} onChange={(v) => set('meetingDurationMinutes', v)} min={10} max={120} />
          </Field>
          <Field label="Buffer before / after (minutes)" htmlFor="meetingBufferMinutes">
            <NumberInput id="meetingBufferMinutes" value={form.meetingBufferMinutes} onChange={(v) => set('meetingBufferMinutes', v)} min={0} max={60} />
          </Field>
          <Field label="Minimum notice (hours)" htmlFor="meetingMinimumNoticeHours" help="The earliest slot offered, counted from when the proposal is drafted.">
            <NumberInput id="meetingMinimumNoticeHours" value={form.meetingMinimumNoticeHours} onChange={(v) => set('meetingMinimumNoticeHours', v)} min={1} max={168} />
          </Field>
          <Field label="Slots offered" htmlFor="meetingSlotsToOffer">
            <NumberInput id="meetingSlotsToOffer" value={form.meetingSlotsToOffer} onChange={(v) => set('meetingSlotsToOffer', v)} min={2} max={3} />
          </Field>
          <Field label="Search ahead (days)" htmlFor="meetingLookaheadDays">
            <NumberInput id="meetingLookaheadDays" value={form.meetingLookaheadDays} onChange={(v) => set('meetingLookaheadDays', v)} min={2} max={30} />
          </Field>
          <Field label="Hold offered slots (hours)" htmlFor="meetingProposalHoldHours" help="Offered slots are not offered to anyone else for this long.">
            <NumberInput id="meetingProposalHoldHours" value={form.meetingProposalHoldHours} onChange={(v) => set('meetingProposalHoldHours', v)} min={1} max={168} />
          </Field>
          <Field label="Reminders (minutes before, comma-separated)" htmlFor="meetingReminderOffsetsMinutes" help="Default 1440, 60 = 24 hours and 1 hour before. Set on the Google Calendar event, and the LinkedIn reminder text is prepared on the Meetings page when due.">
            <input
              id="meetingReminderOffsetsMinutes"
              className="input"
              key={form.meetingReminderOffsetsMinutes.join(',')}
              defaultValue={form.meetingReminderOffsetsMinutes.join(', ')}
              onBlur={(e) => {
                const list = e.target.value.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n >= 10 && n <= 10080);
                if (list.length > 0) set('meetingReminderOffsetsMinutes', [...new Set(list)].slice(0, 4));
                else e.target.value = form.meetingReminderOffsetsMinutes.join(', ');
              }}
            />
          </Field>
        </div>
        <Toggle id="meetingRemindersEnabled" label="Meeting reminders" checked={form.meetingRemindersEnabled} onChange={(v) => set('meetingRemindersEnabled', v)} help="Persistent: they survive a restart, are never prepared twice, follow a moved meeting and are skipped for a cancelled or started one." />
      </Panel>

      <Panel
        title="Reusable meeting link"
        hint="Create it once: sign in at meet.google.com as the client account > New meeting > Create a meeting for later > copy the link and paste it here. The same link is used for every meeting (never two meetings at the same time). Open it now and then to make sure it still works."
        actions={link && <Badge kind={link.valid ? (link.reminderDue ? 'warning' : 'success') : 'warning'}>{link.valid ? (link.reminderDue ? 'verify link' : 'link OK') : 'no valid link'}</Badge>}
      >
        <div className="form-grid">
          <Field label="Default meeting link" htmlFor="meetingLink" help="https://meet.google.com/abc-defg-hij">
            <TextInput id="meetingLink" value={form.meetingLink ?? ''} onChange={(v) => set('meetingLink', v.trim() ? v.trim() : null)} placeholder="https://meet.google.com/abc-defg-hij" />
          </Field>
          <Field label="Agenda" htmlFor="meetingAgenda" help="One line per item; added to the calendar event and summarised in the LinkedIn confirmation.">
            <TextArea id="meetingAgenda" value={form.meetingAgenda} onChange={(v) => set('meetingAgenda', v)} rows={4} />
          </Field>
        </div>
        {link && link.problem && form.meetingLink && <Alert kind="warning" message={link.problem} />}
        <div className="btn-row">
          <span className="dim">Last verified: {fmtDate(link?.verifiedAt ?? null)}</span>
          <button
            className="btn small"
            disabled={busy || !link?.valid || form.meetingLink !== saved.meetingLink}
            onClick={() =>
              void run(async () => {
                setLink(await unwrap(getApi().meetings.markLinkVerified()));
                onSettingsChanged();
              })
            }
          >
            I opened it - mark link verified
          </button>
        </div>
      </Panel>

      <Panel title="Automation controls" hint="Meeting messages are ordinary replies: they use the LinkedIn safeguards, daily limit, pacing, campaign pause and emergency stop. Nothing runs while the campaign is paused.">
        <div className="form-grid">
          <Field label="Proposal trigger" htmlFor="meetingProposalTrigger" help="When an interested reply gets a meeting proposal with real calendar times.">
            <Select
              id="meetingProposalTrigger"
              value={form.meetingProposalTrigger}
              options={[
                { value: 'intent', label: 'Based on intent (default)' },
                { value: 'first_reply', label: 'After the first meaningful reply' },
                { value: 'second_reply', label: 'After the second meaningful reply' }
              ]}
              onChange={(v) => set('meetingProposalTrigger', v)}
            />
          </Field>
        </div>
        <Toggle id="meetingAutoPropose" label="Draft meeting proposals automatically" checked={form.meetingAutoPropose} onChange={(v) => set('meetingAutoPropose', v)} help="Drafts only: every proposal waits for approval unless approval is switched off below." />
        <Toggle
          id="meetingAcceptanceConfirmed"
          label="Supervised acceptance passed"
          checked={form.meetingAcceptanceConfirmed}
          onChange={(v) => {
            set('meetingAcceptanceConfirmed', v);
            if (!v) {
              set('meetingAutoBook', false);
              set('meetingRequireApproval', true);
            }
          }}
          help="Tick only after a supervised live test with the client's calendar. It unlocks the two options below."
        />
        <Toggle id="meetingAutoBook" label="Book automatically when the contact confirms one offered time" checked={form.meetingAutoBook} disabled={!form.meetingAcceptanceConfirmed} onChange={(v) => set('meetingAutoBook', v)} help="Off: you book the chosen time from the Meetings page. The calendar is always re-checked right before booking." />
        <Toggle
          id="meetingRequireApproval"
          label="Meeting messages need my approval"
          checked={form.meetingRequireApproval}
          disabled={!form.meetingAcceptanceConfirmed}
          onChange={(v) => set('meetingRequireApproval', v)}
          help="Off: the app's own meeting messages (times, clarifications, confirmations) are approved automatically and sent in the next paced slot while the campaign runs. Other replies always need approval."
        />
      </Panel>

      <CalendarTestPanel onChanged={() => void load()} />

      <Panel title="Automation activity" hint="The latest meeting-automation events.">
        {activity.length === 0 ? (
          <div className="empty">No meeting activity yet.</div>
        ) : (
          <table className="table">
            <tbody>
              {activity.map((a, i) => (
                <tr key={i}>
                  <td className="nowrap dim">{fmtDate(a.at)}</td>
                  <td>
                    <Badge kind={a.severity === 'warning' ? 'warning' : a.severity === 'error' ? 'error' : 'neutral'}>{a.action}</Badge>
                  </td>
                  <td>{a.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </>
  );
}

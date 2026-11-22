import { useState } from 'react';
import { Panel } from '../layout/Panel';
import { Alert } from '../feedback/Alert';
import { Badge } from '../feedback/Badge';
import { ConfirmDialog } from '../feedback/ConfirmDialog';
import { Field } from '../forms/Field';
import { getApi, unwrap, errorMessage } from '../../api/client';
import type { CalendarTestCheck, CalendarTestEvent } from '../../../shared/types/meetings';
import { fmtDate } from '../outreach/outreach-labels';

type Step = 'create' | 'reschedule' | 'cancel';

/**
 * Settings > Meeting Automation > Calendar test. The supervised acceptance
 * test of the Google connection. "Check" is read-only; each other step is one
 * confirmed click and acts only on a clearly-labelled "[LinkProspect TEST]"
 * event, never on a real meeting, and never sends a LinkedIn message.
 */
export function CalendarTestPanel({ onChanged }: { onChanged?: () => void }): JSX.Element {
  const [check, setCheck] = useState<CalendarTestCheck | null>(null);
  const [current, setCurrent] = useState<CalendarTestEvent | null>(null);
  const [slot, setSlot] = useState('');
  const [attendee, setAttendee] = useState('');
  const [confirm, setConfirm] = useState<Step | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);

  const api = getApi().meetings;
  const doCheck = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const r = await unwrap(api.testCheck());
      setCheck(r);
      setCurrent(r.current);
      if (!slot && r.freeSlots[0]) setSlot(r.freeSlots[0].start);
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const doStep = async (step: Step): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const ev =
        step === 'create' ? await unwrap(api.testCreate(slot, attendee.trim() || null)) : step === 'reschedule' ? await unwrap(api.testReschedule(slot)) : await unwrap(api.testCancel());
      setCurrent(ev.state === 'CANCELLED' ? null : ev);
      setNotice({
        kind: 'success',
        message:
          step === 'create'
            ? `Test event created${ev.invitationSent ? ` and Google sent an invitation to ${ev.attendee}` : ' (no invitation: no attendee)'}. Check it in Google Calendar.`
            : step === 'reschedule'
              ? 'Test event moved. Check the new time in Google Calendar.'
              : 'Test event cancelled. Check it is gone from Google Calendar.'
      });
      onChanged?.();
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  const slotLabel = check?.freeSlots.find((s) => s.start === slot)?.label ?? slot;
  const otherSlots = check?.freeSlots.filter((s) => s.start !== current?.start) ?? [];

  return (
    <Panel
      title="Calendar test (supervised)"
      hint='Proves the Google connection before any real booking. "Check" only reads. The other steps each need your confirmation and act on one event titled "[LinkProspect TEST] Calendar check - safe to delete" - never on a real meeting, and nothing is sent on LinkedIn.'
    >
      {notice && <Alert kind={notice.kind} message={notice.message} />}
      <div className="btn-row">
        <button className="btn" disabled={busy} onClick={() => void doCheck()}>
          1. Check connection and availability (read-only)
        </button>
      </div>

      {check && (
        <>
          <dl className="kv" style={{ marginTop: 8 }}>
            <dt>Result</dt>
            <dd>{check.ok ? <Badge kind="success">OK</Badge> : <Badge kind="error">Problems</Badge>}</dd>
            {check.problems.length > 0 && (
              <>
                <dt>Problems</dt>
                <dd>{check.problems.join(' ')}</dd>
              </>
            )}
            <dt>Account</dt>
            <dd>
              {check.connectedAccount ?? 'not connected'} (expected {check.expectedAccount})
            </dd>
            <dt>Calendar</dt>
            <dd>{check.calendarName ?? check.calendarId ?? 'not selected'}</dd>
            <dt>Calendars visible</dt>
            <dd>{check.calendars.length ? check.calendars.map((c) => `${c.name}${c.primary ? ' (primary)' : ''}`).join(', ') : '-'}</dd>
            <dt>Rules</dt>
            <dd>{check.rules}</dd>
            <dt>Busy periods read</dt>
            <dd>{check.busyIntervals ?? '-'}</dd>
            <dt>Checked</dt>
            <dd>{fmtDate(check.checkedAt)}</dd>
          </dl>

          {check.freeSlots.length > 0 && (
            <>
              <Field label="Free slots (from Google free/busy + meeting rules)" htmlFor="calTestSlot" help="Pick the time to use for the test event.">
                <select id="calTestSlot" className="input" value={slot} onChange={(e) => setSlot(e.target.value)} disabled={busy}>
                  {(current ? otherSlots : check.freeSlots).map((s) => (
                    <option key={s.start} value={s.start}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </Field>
              {!current && (
                <Field label="Test attendee email (optional)" htmlFor="calTestAttendee" help="Only an address you control. Leave empty to test without any invitation email.">
                  <input id="calTestAttendee" className="input" type="email" autoComplete="off" value={attendee} onChange={(e) => setAttendee(e.target.value)} disabled={busy} placeholder="e.g. your own second address" />
                </Field>
              )}
            </>
          )}
        </>
      )}

      {current && (
        <dl className="kv" style={{ marginTop: 8 }}>
          <dt>Test event</dt>
          <dd>
            <Badge kind="info">{current.state}</Badge> {fmtDate(current.start)} <span className="dim">(event id {current.eventId})</span>
          </dd>
          <dt>Invitation</dt>
          <dd>{current.invitationSent ? `sent to ${current.attendee}` : 'none (no attendee)'}</dd>
        </dl>
      )}

      <div className="btn-row" style={{ marginTop: 8 }}>
        <button className="btn" disabled={busy || !check?.ok || !slot || Boolean(current)} onClick={() => setConfirm('create')}>
          2. Create test event{attendee.trim() ? ' + invitation' : ''}
        </button>
        <button className="btn" disabled={busy || !current || !slot || slot === current?.start} onClick={() => setConfirm('reschedule')}>
          3. Move test event
        </button>
        <button className="btn danger" disabled={busy || !current} onClick={() => setConfirm('cancel')}>
          4. Cancel test event
        </button>
      </div>

      <ConfirmDialog
        open={confirm !== null}
        title={confirm === 'create' ? 'Create the test event?' : confirm === 'reschedule' ? 'Move the test event?' : 'Cancel the test event?'}
        confirmLabel={confirm === 'create' ? 'Create in Google Calendar' : confirm === 'reschedule' ? 'Move it' : 'Cancel it'}
        danger={confirm === 'cancel'}
        busy={busy}
        onConfirm={() => confirm && void doStep(confirm)}
        onCancel={() => setConfirm(null)}
      >
        {confirm === 'create' && (
          <p>
            This creates <strong>&quot;[LinkProspect TEST] Calendar check - safe to delete&quot;</strong> on {slotLabel} in {check?.calendarName ?? 'the selected calendar'}.{' '}
            {attendee.trim() ? (
              <>
                Google will email an invitation to <strong>{attendee.trim()}</strong>.
              </>
            ) : (
              'No invitation is sent.'
            )}
          </p>
        )}
        {confirm === 'reschedule' && <p>The test event moves to {slotLabel}.{current?.attendee ? ` Google will email ${current.attendee} about the change.` : ''}</p>}
        {confirm === 'cancel' && <p>The test event is deleted from Google Calendar.{current?.attendee ? ` Google will email ${current.attendee} a cancellation.` : ''}</p>}
      </ConfirmDialog>
    </Panel>
  );
}

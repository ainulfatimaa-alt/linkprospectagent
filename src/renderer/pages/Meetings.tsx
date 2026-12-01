import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHeader } from '../components/layout/PageHeader';
import { Panel } from '../components/layout/Panel';
import { Alert } from '../components/feedback/Alert';
import { Badge } from '../components/feedback/Badge';
import { ConfirmDialog } from '../components/feedback/ConfirmDialog';
import { StatCard } from '../components/cards/StatCard';
import { getApi, unwrap, errorMessage } from '../api/client';
import { fmtDate } from '../components/outreach/outreach-labels';
import type { DueMeetingReminder, MeetingDetail, MeetingListItem, MeetingListQuery, MeetingOverview, MeetingSlot, MeetingStatus } from '../../shared/types/meetings';
import { CONFIRMATION_LABEL, INVITATION_LABEL, STATUS_LABEL, fmtInZone, fmtSlot, statusKind } from '../components/meetings/meeting-labels';

type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; message: string } | null;

const FILTERS: { label: string; statuses: MeetingStatus[] | undefined }[] = [
  { label: 'Open (all active)', statuses: ['INTEREST_DETECTED', 'PROPOSAL_DRAFTED', 'PROPOSED', 'SLOT_SELECTED', 'BOOKING', 'BOOKED', 'RESCHEDULE_PROPOSED', 'CANCEL_REQUESTED', 'BOOKING_FAILED'] },
  { label: 'Needs my action', statuses: ['SLOT_SELECTED', 'BOOKING', 'CANCEL_REQUESTED', 'BOOKING_FAILED'] },
  { label: 'Proposed / awaiting confirmation', statuses: ['PROPOSAL_DRAFTED', 'PROPOSED', 'RESCHEDULE_PROPOSED'] },
  { label: 'Booked', statuses: ['BOOKED'] },
  { label: 'Completed', statuses: ['COMPLETED'] },
  { label: 'Cancelled / declined', statuses: ['CANCELLED', 'DECLINED'] },
  { label: 'Failed bookings', statuses: ['BOOKING_FAILED'] },
  { label: 'Interest detected', statuses: ['INTEREST_DETECTED'] },
  { label: 'All', statuses: undefined }
];

const BOOKABLE: MeetingStatus[] = ['INTEREST_DETECTED', 'PROPOSAL_DRAFTED', 'PROPOSED', 'SLOT_SELECTED', 'BOOKING_FAILED'];
const MOVABLE: MeetingStatus[] = ['BOOKED', 'RESCHEDULE_PROPOSED', 'CANCEL_REQUESTED'];

export function Meetings(): JSX.Element {
  const [overview, setOverview] = useState<MeetingOverview | null>(null);
  const [reminders, setReminders] = useState<DueMeetingReminder[]>([]);
  const [items, setItems] = useState<MeetingListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [filter, setFilter] = useState(0);
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<MeetingDetail | null>(null);
  const [slots, setSlots] = useState<MeetingSlot[] | null>(null);
  const [email, setEmail] = useState('');
  const [tz, setTz] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [confirm, setConfirm] = useState<{ kind: 'cancel' | 'book' | 'close'; slot?: MeetingSlot } | null>(null);

  const query = useCallback((): MeetingListQuery => ({ statuses: FILTERS[filter].statuses, search: search.trim() || undefined, from: from || undefined, to: to || undefined, limit: 300 }), [filter, search, from, to]);

  const load = useCallback(async () => {
    try {
      const api = getApi().meetings;
      const [ov, page, due] = await Promise.all([unwrap(api.overview()), unwrap(api.list(query())), unwrap(api.dueReminders())]);
      setOverview(ov);
      setReminders(due);
      setItems(page.items);
      setTotal(page.total);
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, [query]);

  const loadDetail = useCallback(async (id: number) => {
    try {
      const d = await unwrap(getApi().meetings.get(id));
      setDetail(d);
      setEmail(d.attendeeEmail ?? '');
      setTz(d.prospectTimezone ?? '');
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(t);
  }, [load]);

  useEffect(() => {
    setSlots(null);
    if (selected) void loadDetail(selected);
    else setDetail(null);
  }, [selected, loadDetail]);

  const act = async (fn: () => Promise<{ message: string }>, kind: 'success' | 'info' = 'success'): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const r = await fn();
      setNotice({ kind, message: r.message });
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setBusy(false);
      setConfirm(null);
      void load();
      if (selected) void loadDetail(selected);
    }
  };

  const loadSlots = async (): Promise<void> => {
    if (!detail) return;
    setBusy(true);
    try {
      setSlots(await unwrap(getApi().meetings.availability(detail.id)));
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const exportFile = async (format: 'csv' | 'xlsx'): Promise<void> => {
    try {
      const r = await unwrap(getApi().meetings.exportFile(format, { ...query(), limit: undefined }));
      if (r.saved) setNotice({ kind: 'success', message: `Exported ${r.count} meeting(s) to ${r.path}` });
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  };

  const st = overview?.stats;
  const cal = overview?.calendar;
  const d = detail;

  return (
    <>
      <PageHeader
        title="Meetings"
        description="Interested LinkedIn conversations turned into short calls booked in Google Calendar. LinkedIn meeting messages are replies: they wait in Approvals and use every LinkedIn safeguard."
        actions={
          <div className="btn-row">
            {cal && <Badge kind={cal.state === 'CONNECTED' ? 'success' : 'warning'}>{`Calendar: ${cal.state}${cal.connectedAccount ? ` (${cal.connectedAccount})` : ''}`}</Badge>}
            <Link className="btn small" to="/settings">
              Meeting Automation settings
            </Link>
            <button className="btn small" onClick={() => void load()} disabled={busy}>
              Refresh
            </button>
          </div>
        }
      />
      {notice && <Alert kind={notice.kind} message={notice.message} />}
      {overview && overview.automationNotes.length > 0 && <Alert kind="info" message="How meeting automation is running now:" details={overview.automationNotes} />}

      {st && (
        <div className="stat-grid">
          <StatCard label="Proposals drafted" value={st.proposed} hint="Waiting for approval / sending" />
          <StatCard label="Awaiting confirmation" value={st.awaitingConfirmation} hint="Times offered" />
          <StatCard label="Time chosen - to book" value={st.awaitingBooking} />
          <StatCard label="Confirmed and booked" value={st.booked} />
          <StatCard label="Booked today" value={st.bookedToday} />
          <StatCard label="Upcoming" value={st.upcoming} />
          <StatCard label="Completed" value={st.completed} />
          <StatCard label="Cancelled" value={st.cancelled} />
          <StatCard label="Rescheduled" value={st.rescheduled} />
          <StatCard label="Failed bookings" value={st.failed} />
          <StatCard label="Reminders due" value={st.remindersDue} hint={`${st.remindersPending} scheduled`} />
        </div>
      )}

      {reminders.length > 0 && (
        <Panel title={`Reminders due (${reminders.length})`} hint="The app does NOT send these. Copy only copies the text: paste and send it yourself in LinkedIn, then press Mark sent. Reminders for a moved, cancelled or started meeting are skipped automatically.">
          <table className="table">
            <tbody>
              {reminders.map((r) => (
                <tr key={r.id}>
                  <td className="nowrap">
                    <strong>{r.prospectName}</strong>
                    <div className="dim small-text">meeting {fmtInZone(r.meetingStart, 'Asia/Dubai')}</div>
                  </td>
                  <td>
                    <pre className="message-body small">{r.messageText}</pre>
                  </td>
                  <td className="nowrap">
                    <div className="btn-row">
                      <button className="btn small" onClick={() => void navigator.clipboard.writeText(r.messageText ?? '').then(() => setNotice({ kind: 'success', message: 'Reminder copied. Paste it into the LinkedIn conversation, then mark it sent.' }))}>
                        Copy
                      </button>
                      <button className="btn small primary" disabled={busy} onClick={() => void act(async () => (await unwrap(getApi().meetings.markReminderSent(r.id)), { message: 'Reminder recorded as sent.' }), 'success')}>
                        Mark sent
                      </button>
                      <button className="btn small" disabled={busy} onClick={() => void act(async () => (await unwrap(getApi().meetings.skipReminder(r.id)), { message: 'Reminder skipped.' }), 'info')}>
                        Skip
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
      )}

      <Panel
        title={`Meetings (${total})`}
        actions={
          <div className="btn-row">
            <select className="select" value={filter} onChange={(e) => setFilter(Number(e.target.value))} aria-label="Filter meetings">
              {FILTERS.map((f, i) => (
                <option key={f.label} value={i}>
                  {f.label}
                </option>
              ))}
            </select>
            <input className="input" placeholder="Search name, company, email" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search meetings" />
            <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From date" />
            <input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To date" />
            <button className="btn small" onClick={() => void exportFile('csv')}>
              Export CSV
            </button>
            <button className="btn small" onClick={() => void exportFile('xlsx')}>
              Export Excel
            </button>
          </div>
        }
      >
        <div className={`split-layout${selected ? ' with-detail' : ''}`}>
          <div className="table-wrap">
            {items.length === 0 ? (
              <div className="empty">No meetings here yet. A meeting appears when a contact shows interest in a reply.</div>
            ) : (
              <table className="table prospects">
                <thead>
                  <tr>
                    <th>Contact</th>
                    <th>Status</th>
                    <th>Time</th>
                    <th>Next action</th>
                    <th>Last activity</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((m) => (
                    <tr key={m.id} className={m.id === selected ? 'selected' : undefined} onClick={() => setSelected(m.id)} data-testid={`meeting-row-${m.id}`}>
                      <td>
                        <div className="cell-title">{m.prospectName ?? '-'}</div>
                        <div className="dim">{m.company ?? ''}</div>
                      </td>
                      <td>
                        <Badge kind={statusKind(m.status)}>{STATUS_LABEL[m.status]}</Badge>
                      </td>
                      <td className="nowrap">
                        {m.selectedStart ? fmtInZone(m.selectedStart, m.timezone) : m.latestSlots.length > 0 ? <span className="dim">{m.latestSlots.length} time(s) offered</span> : '-'}
                      </td>
                      <td className="small-text">{m.nextAction ?? ''}</td>
                      <td className="nowrap">{fmtDate(m.lastActivityAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {d && (
            <div className="detail-stack">
              <Panel
                title={`Meeting #${d.id} · ${d.prospectName ?? 'Unknown contact'}`}
                hint={[d.company, `${d.durationMinutes} min`, d.timezone, d.source === 'operator' ? 'started by you' : 'automatic'].filter(Boolean).join(' · ')}
                actions={
                  <div className="btn-row">
                    <Badge kind={statusKind(d.status)}>{STATUS_LABEL[d.status]}</Badge>
                    <button className="btn small" onClick={() => setSelected(null)}>
                      Close
                    </button>
                  </div>
                }
              >
                {d.nextAction && <Alert kind="info" message={`Next: ${d.nextAction}`} />}
                {d.failureReason && <Alert kind="warning" message={d.failureReason} />}
                <dl className="kv">
                  <dt>LinkedIn profile</dt>
                  <dd>
                    {d.linkedinProfileUrl ? (
                      <a href={d.linkedinProfileUrl} target="_blank" rel="noreferrer">
                        {d.linkedinProfileUrl}
                      </a>
                    ) : (
                      '-'
                    )}
                  </dd>
                  <dt>Why</dt>
                  <dd>{d.interestReason ?? '-'}</dd>
                  <dt>Confirmed time</dt>
                  <dd>{d.selectedStart && d.selectedEnd ? fmtSlot({ start: d.selectedStart, end: d.selectedEnd }, d.timezone) : '-'}</dd>
                  <dt>Meeting link</dt>
                  <dd>{d.meetingLink ?? '-'}</dd>
                  <dt>Calendar event</dt>
                  <dd>
                    {d.calendarEventLink ? (
                      <a href={d.calendarEventLink} target="_blank" rel="noreferrer">
                        Open in Google Calendar
                      </a>
                    ) : (
                      'not created'
                    )}
                  </dd>
                  <dt>Calendar invitation</dt>
                  <dd>{INVITATION_LABEL[d.invitationStatus]}</dd>
                  <dt>LinkedIn confirmation</dt>
                  <dd>{CONFIRMATION_LABEL[d.confirmationStatus]}</dd>
                  <dt>Rescheduled</dt>
                  <dd>{d.rescheduleCount} time(s)</dd>
                  <dt>Last activity</dt>
                  <dd>{fmtDate(d.lastActivityAt)}</dd>
                </dl>

                {d.manualMessage && (
                  <>
                    <h3 style={{ margin: '12px 0 6px' }}>Text to send on LinkedIn yourself</h3>
                    <pre className="message-body">{d.manualMessage}</pre>
                    <button className="btn small" onClick={() => void navigator.clipboard.writeText(d.manualMessage ?? '').then(() => setNotice({ kind: 'success', message: 'Copied.' }))}>
                      Copy text
                    </button>
                  </>
                )}

                <h3 style={{ margin: '12px 0 6px' }}>Contact details for the invitation</h3>
                <div className="btn-row">
                  <input className="input" placeholder="verified email (optional)" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Attendee email" />
                  <button className="btn small" disabled={busy || email.trim() === (d.attendeeEmail ?? '')} onClick={() => void act(() => unwrap(getApi().meetings.setAttendee(d.id, email.trim() || null)))}>
                    Save email
                  </button>
                  <span className="dim small-text">{d.attendeeEmail ? `source: ${d.attendeeEmailSource === 'prospect_message' ? 'written by the contact' : 'entered by you'}` : 'Only enter an address you know is correct; none is ever guessed.'}</span>
                </div>
                <div className="btn-row" style={{ marginTop: 6 }}>
                  <input className="input" placeholder="contact timezone, e.g. Europe/London (optional)" value={tz} onChange={(e) => setTz(e.target.value)} aria-label="Contact timezone" />
                  <button className="btn small" disabled={busy || tz.trim() === (d.prospectTimezone ?? '')} onClick={() => void act(async () => unwrap(getApi().meetings.setProspectTimezone(d.id, tz.trim() || null)))}>
                    Save timezone
                  </button>
                </div>

                <div className="btn-row" style={{ marginTop: 12 }}>
                  {(d.status === 'SLOT_SELECTED' || d.status === 'BOOKING_FAILED') && d.selectedStart && (
                    <button className="btn primary" disabled={busy} onClick={() => setConfirm({ kind: 'book' })}>
                      Book chosen time
                    </button>
                  )}
                  {d.status === 'BOOKING' && (
                    <button className="btn primary" disabled={busy} onClick={() => void act(() => unwrap(getApi().meetings.verifyBooking(d.id)), 'info')}>
                      Verify booking
                    </button>
                  )}
                  {(BOOKABLE.includes(d.status) || MOVABLE.includes(d.status)) && (
                    <button className="btn" disabled={busy} onClick={() => void loadSlots()}>
                      {MOVABLE.includes(d.status) ? 'Reschedule…' : 'Pick a time and book…'}
                    </button>
                  )}
                  {!['CANCELLED', 'DECLINED', 'COMPLETED'].includes(d.status) && (
                    <button className="btn danger" disabled={busy} onClick={() => setConfirm({ kind: d.calendarEventId ? 'cancel' : 'close' })}>
                      {d.calendarEventId ? 'Cancel meeting' : 'Close (no more proposals)'}
                    </button>
                  )}
                </div>

                {slots && (
                  <div style={{ marginTop: 10 }}>
                    <h3 style={{ margin: '6px 0' }}>Free times ({d.timezone})</h3>
                    {slots.length === 0 && <div className="empty">No free time in the search window.</div>}
                    <div className="slot-list">
                      {slots.map((s) => (
                        <button key={s.start} className="btn small" style={{ margin: 2 }} disabled={busy} onClick={() => setConfirm({ kind: 'book', slot: s })}>
                          {fmtSlot(s, d.timezone)}
                        </button>
                      ))}
                    </div>
                    <div className="dim small-text">Use this when the contact agreed a time outside the automatic flow. The calendar is checked again before booking. The LinkedIn message is prepared for you to send (or approve).</div>
                  </div>
                )}

                <h3 style={{ margin: '12px 0 6px' }}>Proposals</h3>
                {d.proposals.length === 0 && <div className="empty">No times offered yet.</div>}
                {d.proposals.map((p) => (
                  <div key={p.id} className="small-text" style={{ marginBottom: 4 }}>
                    <Badge kind={p.status === 'sent' || p.status === 'answered' ? 'success' : p.status === 'superseded' ? 'neutral' : 'info'}>{`${p.kind} · ${p.status}`}</Badge> {fmtDate(p.createdAt)}
                    {p.slots.length > 0 && <div className="dim">{p.slots.map((s) => fmtSlot(s, d.timezone)).join('  |  ')}</div>}
                  </div>
                ))}

                {d.attempts.length > 0 && (
                  <>
                    <h3 style={{ margin: '12px 0 6px' }}>Calendar writes</h3>
                    {d.attempts.map((a) => (
                      <div key={a.id} className="small-text">
                        #{a.attempt} {a.operation} · <Badge kind={a.status === 'succeeded' ? 'success' : a.status === 'in_progress' || a.status === 'unknown' ? 'warning' : 'error'}>{a.status}</Badge> {fmtDate(a.createdAt)} {a.errorMessage ? `- ${a.errorMessage}` : ''}
                      </div>
                    ))}
                  </>
                )}

                <h3 style={{ margin: '12px 0 6px' }}>Conversation</h3>
                <div className="thread">
                  {d.conversation.length === 0 && <div className="empty">No messages recorded.</div>}
                  {d.conversation.map((m, i) => (
                    <div key={i} className={`thread-msg ${m.direction}`}>
                      <div className="thread-meta">
                        <span>{m.direction === 'inbound' ? 'Contact' : 'You'}</span>
                        <span className="dim">{fmtDate(m.sentAt)}</span>
                      </div>
                      <pre className="message-body small">{m.text}</pre>
                    </div>
                  ))}
                </div>

                {d.reminders.length > 0 && (
                  <>
                    <h3 style={{ margin: '12px 0 6px' }}>Reminders</h3>
                    {d.reminders.map((r) => (
                      <div key={r.id} className="small-text">
                        <Badge kind={r.status === 'SENT' ? 'success' : r.status === 'DUE' ? 'warning' : r.status === 'SKIPPED' ? 'neutral' : 'info'}>{r.status}</Badge> {r.offsetMinutes >= 60 ? `${r.offsetMinutes / 60} h` : `${r.offsetMinutes} min`} before {fmtInZone(r.meetingStart, d.timezone)} <span className="dim">(due {fmtDate(r.dueAt)}{r.reason ? ` - ${r.reason}` : ''})</span>
                      </div>
                    ))}
                  </>
                )}

                <h3 style={{ margin: '12px 0 6px' }}>Activity</h3>
                {d.activity.map((a, i) => (
                  <div key={i} className="small-text">
                    <span className="dim">{fmtDate(a.at)}</span> {a.summary}
                  </div>
                ))}
              </Panel>
            </div>
          )}
        </div>
      </Panel>

      <ConfirmDialog
        open={confirm !== null && d !== null}
        title={confirm?.kind === 'cancel' ? 'Cancel this meeting?' : confirm?.kind === 'close' ? 'Close this meeting?' : 'Book this time?'}
        danger={confirm?.kind !== 'book'}
        busy={busy}
        confirmLabel={confirm?.kind === 'cancel' ? 'Cancel meeting' : confirm?.kind === 'close' ? 'Close' : MOVABLE.includes(d?.status ?? 'BOOKED') ? 'Move meeting' : 'Book meeting'}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (!d || !confirm) return;
          if (confirm.kind === 'cancel') void act(() => unwrap(getApi().meetings.cancel(d.id, 'Cancelled by the operator.')));
          else if (confirm.kind === 'close') void act(() => unwrap(getApi().meetings.close(d.id)));
          else void act(() => unwrap(getApi().meetings.book(d.id, confirm.slot ?? null)));
        }}
      >
        {confirm?.kind === 'cancel' && <p>The Google Calendar event is deleted{d?.invitationStatus === 'SENT' ? ' and the contact is notified by Google' : ''}. A LinkedIn acknowledgement is prepared for approval (or for you to send). This cannot be undone.</p>}
        {confirm?.kind === 'close' && <p>No calendar change. The automation will not propose a meeting to this contact again.</p>}
        {confirm?.kind === 'book' && d && (
          <p>
            {confirm.slot ? fmtSlot(confirm.slot, d.timezone) : d.selectedStart && d.selectedEnd ? fmtSlot({ start: d.selectedStart, end: d.selectedEnd }, d.timezone) : ''} - the calendar is re-checked first. {d.attendeeEmail ? `An invitation goes to ${d.attendeeEmail}.` : 'No verified email: an organizer-only event is created and no invitation is sent.'}
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}

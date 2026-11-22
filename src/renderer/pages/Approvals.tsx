import { useCallback, useEffect, useState } from 'react';
import { PageHeader } from '../components/layout/PageHeader';
import { Panel } from '../components/layout/Panel';
import { Alert } from '../components/feedback/Alert';
import { Badge } from '../components/feedback/Badge';
import { ConfirmDialog } from '../components/feedback/ConfirmDialog';
import { TextArea } from '../components/forms/TextArea';
import { StatCard } from '../components/cards/StatCard';
import { getApi, unwrap, errorMessage, ApiError } from '../api/client';
import { fmtDate } from '../components/outreach/outreach-labels';
import type { ApprovalActionResult, ApprovalDetail, ApprovalListItem, ApprovalState, ApprovalStats, SuggestionStatus } from '../../shared/types/approvals';
import { queuedMessage } from '../../shared/types/approvals';

type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; message: string; details?: string[] } | null;
type Pending = { kind: 'approve' | 'edit' | 'reject' | 'send' | 'retry'; id: number } | null;

const FILTERS: { label: string; states: ApprovalState[] | undefined }[] = [
  { label: 'Waiting for a decision', states: ['PENDING'] },
  { label: 'Approved, waiting to send', states: ['APPROVED', 'EDITED', 'SENDING'] },
  { label: 'Needs attention', states: ['FAILED', 'UNCERTAIN'] },
  { label: 'Sent', states: ['SENT'] },
  { label: 'Closed', states: ['REJECTED', 'EXPIRED', 'CANCELLED'] },
  { label: 'All', states: undefined }
];

export function stateKind(state: ApprovalState): 'info' | 'warning' | 'error' | 'success' | 'neutral' {
  switch (state) {
    case 'PENDING':
      return 'info';
    case 'APPROVED':
    case 'EDITED':
    case 'SENDING':
      return 'warning';
    case 'SENT':
      return 'success';
    case 'FAILED':
    case 'UNCERTAIN':
      return 'error';
    default:
      return 'neutral';
  }
}

/** What to show where the suggestion would be, when there is none (never a bare "no suggestion"). */
function suggestionNote(s: SuggestionStatus): { kind: 'info' | 'warning' | 'error'; text: string } | null {
  switch (s.state) {
    case 'READY':
      return null;
    case 'GENERATING':
      return { kind: 'info', text: 'Generating an AI suggestion…' };
    case 'FAILED':
      return { kind: 'warning', text: `No AI suggestion: ${s.code ?? 'AI_ERROR'} - ${s.message ?? ''} (${s.automatic ? 'automatic attempt' : 'requested'} ${fmtDate(s.attemptedAt)}). You can retry, or write the reply yourself.` };
    case 'AI_OFF':
      return { kind: 'warning', text: `No AI suggestion: ${s.message ?? 'no AI key is configured'}. Write the reply yourself, or add an AI key and generate one.` };
    case 'AUTO_OFF':
      return { kind: 'info', text: 'No AI suggestion yet: automatic suggestions are off. Generate one, or write the reply yourself.' };
    case 'MANUAL_ONLY':
      return { kind: 'info', text: `No AI suggestion yet: ${s.message ?? 'this message is only drafted on request.'} Or write the reply yourself.` };
    case 'PENDING_AUTO':
    default:
      return { kind: 'info', text: 'No AI suggestion yet: one will be generated automatically shortly. You can also generate one now, or write the reply yourself.' };
  }
}

/** The decision (what the operator did) - kept apart from delivery (what LinkedIn shows). */
function decisionLabel(d: { status: string; decidedBy: string | null }): string {
  switch (d.status) {
    case 'approved':
      return 'Approved (AI text as shown)';
    case 'edited':
      return 'Approved with your text';
    case 'rejected':
      return 'Rejected - nothing is sent';
    case 'expired':
      return 'Expired - nothing is sent';
    case 'cancelled':
      return 'Cancelled - nothing is sent';
    default:
      return 'Waiting for your decision';
  }
}

/** Delivery, only from what the app recorded: queued is never shown as sent, sent only after the thread confirmed it. */
function deliveryNote(d: { state: ApprovalState; deliveryCode: string | null; deliveryMessage: string | null; deliveredAt: string | null }): { kind: 'success' | 'info' | 'warning' | 'error'; text: string } | null {
  switch (d.state) {
    case 'SENT':
      return { kind: 'success', text: `Delivered: the exact text is visible in the LinkedIn conversation (${fmtDate(d.deliveredAt)}).` };
    case 'APPROVED':
    case 'EDITED':
      return { kind: 'info', text: queuedMessage(d.deliveryCode) };
    case 'SENDING':
      return { kind: 'info', text: 'Sending now in the LinkedIn window…' };
    case 'FAILED':
      return { kind: 'error', text: `Not delivered (${d.deliveryCode ?? 'FAILED'}): ${d.deliveryMessage ?? ''}`.trim() };
    case 'UNCERTAIN':
      return { kind: 'warning', text: `Delivery uncertain (${d.deliveryCode ?? 'UNCERTAIN'}): ${d.deliveryMessage ?? ''}`.trim() };
    default:
      return null;
  }
}

function outcomeNotice(r: ApprovalActionResult): Notice {
  const kind = r.outcome === 'SENT' || r.outcome === 'REJECTED' ? 'success' : r.outcome === 'QUEUED' || r.outcome === 'UPDATED' ? 'info' : r.outcome === 'UNCERTAIN' ? 'warning' : 'error';
  return { kind, message: r.message };
}

/**
 * Reply approvals. Once a contact has replied, nothing is sent without a
 * decision here (or the same decision by WhatsApp): Approve sends the
 * suggestion exactly as shown, Edit sends your exact text, Reject guarantees
 * nothing is sent. Every send goes through the guarded LinkedIn send path.
 */
export function Approvals(): JSX.Element {
  const [filter, setFilter] = useState(0);
  const [items, setItems] = useState<ApprovalListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState<ApprovalStats | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<ApprovalDetail | null>(null);
  const [editText, setEditText] = useState('');
  const [editing, setEditing] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Pending>(null);

  const load = useCallback(async () => {
    try {
      const api = getApi().approvals;
      const [page, s] = await Promise.all([unwrap(api.list({ states: FILTERS[filter].states, limit: 200 })), unwrap(api.stats())]);
      setItems(page.items);
      setTotal(page.total);
      setStats(s);
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, [filter]);

  const loadDetail = useCallback(async (id: number) => {
    try {
      const d = await unwrap(getApi().approvals.get(id));
      setDetail(d);
      setEditText(d.finalContent ?? d.proposedContent);
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, []);

  // Poll faster while a suggestion is being generated or is about to be, so it appears without a manual refresh.
  const waiting = items.some((a) => a.state === 'PENDING' && (a.suggestion.state === 'GENERATING' || a.suggestion.state === 'PENDING_AUTO'));
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), waiting ? 4_000 : 30_000);
    return () => window.clearInterval(timer);
  }, [load, waiting]);
  useEffect(() => {
    if (selected && waiting) void loadDetail(selected);
  }, [items, selected, waiting, loadDetail]);
  useEffect(() => {
    setEditing(false);
    if (selected) void loadDetail(selected);
    else setDetail(null);
  }, [selected, loadDetail]);

  const act = async (fn: () => Promise<Notice>): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      setNotice(await fn());
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err), details: err instanceof ApiError ? err.details : undefined });
    } finally {
      setBusy(false);
      setConfirm(null);
      await load();
      if (selected) await loadDetail(selected);
    }
  };

  const runConfirmed = (): void => {
    if (!confirm) return;
    const api = getApi().approvals;
    const { kind, id } = confirm;
    if (kind === 'approve') void act(async () => outcomeNotice(await unwrap(api.approve(id))));
    if (kind === 'edit') void act(async () => outcomeNotice(await unwrap(api.edit(id, editText))));
    if (kind === 'reject') void act(async () => outcomeNotice(await unwrap(api.reject(id, rejectReason.trim() || null))));
    if (kind === 'send') void act(async () => outcomeNotice(await unwrap(api.send(id))));
    if (kind === 'retry') void act(async () => outcomeNotice(await unwrap(api.retry(id))));
  };

  const generate = (id: number): void =>
    void act(async () => {
      const fresh = await unwrap(getApi().approvals.generateSuggestion(id));
      setSelected(fresh.id);
      if (fresh.proposedContent) return { kind: 'success', message: `New suggestion ready as ${fresh.code}. Review it before approving.` };
      if (fresh.state !== 'PENDING') return { kind: 'info', message: `${fresh.code} is ${fresh.state}: ${fresh.decisionNote ?? 'the conversation moved on'}.` };
      return { kind: 'warning', message: `No suggestion could be generated (${fresh.suggestion.code ?? 'AI_ERROR'}): ${fresh.suggestion.message ?? ''} Nothing was sent; you can retry or write the reply yourself.` };
    });

  const d = detail;
  return (
    <>
      <PageHeader
        title="Approvals"
        description="Replies to contacts who answered. Nothing is sent without your decision here or by WhatsApp."
        actions={
          <button className="btn small" onClick={() => void load()} disabled={busy}>
            Refresh
          </button>
        }
      />
      {notice && <Alert kind={notice.kind} message={notice.message} details={notice.details} />}
      {stats && (
        <div className="stat-grid">
          <StatCard label="Waiting for a decision" value={stats.pending} />
          <StatCard label="Approved, waiting to send" value={stats.queued} hint="Sent at the next paced slot while the campaign runs" />
          <StatCard label="Sent today" value={stats.sentToday} />
          <StatCard label="Failed" value={stats.failed} />
          <StatCard label="Uncertain" value={stats.uncertain} hint="Check LinkedIn and resolve on the Conversations page" />
        </div>
      )}

      <Panel
        title={`Replies (${total})`}
        actions={
          <select className="select" value={filter} onChange={(e) => setFilter(Number(e.target.value))} aria-label="Filter approvals">
            {FILTERS.map((f, i) => (
              <option key={f.label} value={i}>
                {f.label}
              </option>
            ))}
          </select>
        }
      >
        <div className={`split-layout${selected ? ' with-detail' : ''}`}>
          <div className="table-wrap">
            {items.length === 0 ? (
              <div className="empty">Nothing here. Replies appear when a contact answers one of your messages and the conversation is read.</div>
            ) : (
              <table className="table prospects">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Contact</th>
                    <th>Their message</th>
                    <th>Status</th>
                    <th>Expires</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((a) => (
                    <tr key={a.id} className={a.id === selected ? 'selected' : undefined} onClick={() => setSelected(a.id)} data-testid={`approval-row-${a.id}`}>
                      <td className="mono nowrap">{a.code}</td>
                      <td>
                        <div className="cell-title">{a.prospectName ?? '-'}</div>
                        <div className="dim">{a.company ?? ''}</div>
                      </td>
                      <td>{(a.inboundText ?? '').slice(0, 120)}</td>
                      <td>
                        <Badge kind={stateKind(a.state)}>{a.state}</Badge>
                        {a.meetingKind && <div className="dim small-text">meeting {a.meetingKind.replace('_', ' ')}</div>}
                        {a.state === 'PENDING' && a.suggestion.state === 'FAILED' && <div className="dim small-text">no suggestion ({a.suggestion.code})</div>}
                        {a.state === 'PENDING' && a.suggestion.state === 'GENERATING' && <div className="dim small-text">generating suggestion…</div>}
                      </td>
                      <td className="nowrap">{fmtDate(a.expiresAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {d && (
            <div className="detail-stack">
              <Panel
                title={`${d.code} · ${d.prospectName ?? 'Unknown contact'}`}
                hint={[d.company, d.intent ? `intent ${d.intent}` : null, `created ${fmtDate(d.createdAt)}`, d.expiresAt ? `expires ${fmtDate(d.expiresAt)}` : null].filter(Boolean).join(' · ')}
                actions={
                  <div className="btn-row">
                    <Badge kind={stateKind(d.state)}>{d.state}</Badge>
                    <button className="btn small" onClick={() => setSelected(null)}>
                      Close
                    </button>
                  </div>
                }
              >
                <p className="small-text" style={{ marginTop: 0 }}>
                  <strong>Decision:</strong> {decisionLabel(d)}
                  {d.decidedAt ? ` · ${fmtDate(d.decidedAt)}` : ''}
                </p>
                {(() => {
                  const note = deliveryNote(d);
                  return note ? <Alert kind={note.kind} message={note.text} /> : null;
                })()}
                {d.decisionNote && <Alert kind="info" message={d.decisionNote} />}
                {d.candidateReason && d.state === 'PENDING' && <Alert kind="info" message={`Why it needs a person: ${d.candidateReason}`} />}
                <h3 style={{ margin: '4px 0 6px' }}>Conversation</h3>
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
                <h3 style={{ margin: '12px 0 6px' }}>Message to answer</h3>
                <pre className="message-body">{d.inboundText ?? '-'}</pre>
                <h3 style={{ margin: '12px 0 6px' }}>{d.finalContent && d.state !== 'PENDING' ? 'Approved text' : 'AI suggestion'}</h3>
                {editing ? (
                  <TextArea id="approval-edit" value={editText} onChange={setEditText} rows={8} />
                ) : d.finalContent && d.state !== 'PENDING' ? (
                  <pre className="message-body" data-testid="approval-suggestion">{d.finalContent}</pre>
                ) : d.proposedContent ? (
                  <pre className="message-body" data-testid="approval-suggestion">{d.proposedContent}</pre>
                ) : (
                  (() => {
                    const note = d.state === 'PENDING' ? suggestionNote(d.suggestion) : null;
                    return note ? <Alert kind={note.kind} message={note.text} /> : <pre className="message-body" data-testid="approval-suggestion">No AI suggestion.</pre>;
                  })()
                )}

                {d.state === 'PENDING' && (
                  <div className="btn-row" style={{ marginTop: 12 }}>
                    {!editing && d.proposedContent && (
                      <button className="btn primary" disabled={busy} onClick={() => setConfirm({ kind: 'approve', id: d.id })}>
                        Approve and send
                      </button>
                    )}
                    {!editing && (
                      <button className="btn" disabled={busy} onClick={() => setEditing(true)}>
                        {d.proposedContent ? 'Edit' : 'Write reply'}
                      </button>
                    )}
                    {editing && (
                      <>
                        <button className="btn primary" disabled={busy || !editText.trim()} onClick={() => setConfirm({ kind: 'edit', id: d.id })}>
                          Send my text
                        </button>
                        <button className="btn" disabled={busy} onClick={() => setEditing(false)}>
                          Cancel edit
                        </button>
                      </>
                    )}
                    {!editing && (
                      <button className="btn" disabled={busy || d.suggestion.state === 'GENERATING'} onClick={() => generate(d.id)}>
                        {d.suggestion.state === 'GENERATING' ? 'Generating…' : d.proposedContent ? 'New suggestion' : d.suggestion.state === 'FAILED' ? 'Retry suggestion' : 'Generate suggestion'}
                      </button>
                    )}
                    <button className="btn danger" disabled={busy} onClick={() => setConfirm({ kind: 'reject', id: d.id })}>
                      Reject
                    </button>
                  </div>
                )}
                {(d.state === 'APPROVED' || d.state === 'EDITED') && (
                  <div className="btn-row" style={{ marginTop: 12 }}>
                    <button className="btn primary" disabled={busy} onClick={() => setConfirm({ kind: 'send', id: d.id })}>
                      Send approved reply now
                    </button>
                    <button className="btn danger" disabled={busy} onClick={() => setConfirm({ kind: 'reject', id: d.id })}>
                      Cancel (do not send)
                    </button>
                  </div>
                )}
                {d.state === 'FAILED' && (
                  <div className="btn-row" style={{ marginTop: 12 }}>
                    <button className="btn" disabled={busy} onClick={() => setConfirm({ kind: 'retry', id: d.id })}>
                      Retry send
                    </button>
                  </div>
                )}
                {d.state === 'UNCERTAIN' && <Alert kind="warning" message="Delivery is uncertain. Check the conversation on LinkedIn, then resolve the message on the Conversations page. It is never retried automatically." />}
                <dl className="kv" style={{ marginTop: 12 }}>
                  <dt>Decided</dt>
                  <dd>{d.decidedAt ? `${fmtDate(d.decidedAt)} by ${d.decidedBy ?? '-'} (${d.channel})` : '-'}</dd>
                  <dt>Delivered</dt>
                  <dd>{fmtDate(d.deliveredAt)}</dd>
                  <dt>Profile</dt>
                  <dd className="mono">{d.linkedinProfileUrl ?? '-'}</dd>
                </dl>
              </Panel>
            </div>
          )}
        </div>
      </Panel>

      <ConfirmDialog
        open={confirm !== null}
        busy={busy}
        danger={confirm?.kind === 'reject'}
        title={
          confirm?.kind === 'approve'
            ? `Approve ${d?.code ?? ''} and send?`
            : confirm?.kind === 'edit'
              ? `Send your text for ${d?.code ?? ''}?`
              : confirm?.kind === 'reject'
                ? `Reject ${d?.code ?? ''}?`
                : `Send ${d?.code ?? ''} now?`
        }
        confirmLabel={confirm?.kind === 'reject' ? 'Reject' : 'Send'}
        onCancel={() => setConfirm(null)}
        onConfirm={runConfirmed}
      >
        {confirm?.kind === 'approve' && <p>The suggestion is sent to {d?.prospectName} exactly as shown, after the LinkedIn conversation is re-checked.</p>}
        {confirm?.kind === 'edit' && (
          <>
            <p>Your text is sent to {d?.prospectName} exactly as written (surrounding blank lines are removed):</p>
            <pre className="message-body small">{editText.trim()}</pre>
          </>
        )}
        {confirm?.kind === 'reject' && (
          <>
            <p>Nothing will ever be sent for this message.</p>
            <TextArea id="reject-reason" value={rejectReason} onChange={setRejectReason} rows={2} placeholder="Optional reason" />
          </>
        )}
        {(confirm?.kind === 'send' || confirm?.kind === 'retry') && <p>The approved text is sent now if the campaign, active hours, daily limit and pacing allow; otherwise it keeps waiting.</p>}
      </ConfirmDialog>
    </>
  );
}

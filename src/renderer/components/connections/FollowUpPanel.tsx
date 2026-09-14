import { useCallback, useEffect, useState } from 'react';
import { Panel } from '../layout/Panel';
import { Alert } from '../feedback/Alert';
import { Badge } from '../feedback/Badge';
import { getApi, unwrap, errorMessage, ApiError } from '../../api/client';
import type { FollowUpCandidateDetail, FollowUpListResult, FollowUpStatus } from '../../../shared/types/connections';
import type { FirstMessageSendResult } from '../../../shared/types/outreach';
import { fmtDate, outcomeKind } from '../outreach/outreach-labels';
import { FOLLOWUP_STATUS_LABEL, followUpKind } from './connection-labels';
import { ConversationThread } from './ConversationThread';

interface FollowUpPanelProps {
  refreshKey: number;
  onChanged: () => void;
}

type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; message: string; details?: string[] } | null;

/**
 * Follow-up candidates. Drafts are generated on request; sending is an
 * explicit operator action that runs the full guarded path (FOLLOW_UP mode).
 * The scheduler never sends follow-ups in this phase.
 */
export function FollowUpPanel({ refreshKey, onChanged }: FollowUpPanelProps): JSX.Element {
  const [list, setList] = useState<FollowUpListResult | null>(null);
  const [filter, setFilter] = useState<FollowUpStatus | ''>('');
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<FollowUpCandidateDetail | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastSend, setLastSend] = useState<FirstMessageSendResult | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await unwrap(getApi().followups.list({ limit: 200, offset: 0, status: filter || undefined })));
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, [filter]);

  const loadDetail = useCallback(async (id: number) => {
    try {
      setDetail(await unwrap(getApi().followups.getDetail(id)));
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);
  useEffect(() => {
    if (selected) void loadDetail(selected);
    else setDetail(null);
  }, [selected, loadDetail, refreshKey]);

  const run = async (label: string, fn: () => Promise<Notice>): Promise<void> => {
    setBusy(label);
    setNotice(null);
    try {
      setNotice(await fn());
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err), details: err instanceof ApiError ? err.details : undefined });
    } finally {
      setBusy(null);
      await load();
      if (selected) await loadDetail(selected);
      onChanged();
    }
  };

  const draft = (id: number): Promise<void> =>
    run('draft', async () => {
      const m = await unwrap(getApi().followups.draft(id));
      return { kind: 'success', message: `Follow-up draft v${m.version} generated (${m.followupStyle}). Review it, then send manually.` };
    });
  const skip = (id: number): Promise<void> =>
    run('skip', async () => {
      await unwrap(getApi().followups.skip(id, 'Skipped by the operator.'));
      return { kind: 'info', message: 'Candidate skipped.' };
    });
  const send = (id: number): Promise<void> =>
    run('send', async () => {
      const r = await unwrap(getApi().followups.sendNow(id));
      setLastSend(r);
      const kind = r.outcome === 'CONFIRMED' ? 'success' : r.outcome === 'FAILED' ? 'error' : 'warning';
      return { kind, message: `${r.outcome} (${r.code}): ${r.message}` };
    });

  const c = detail?.candidate;
  const canDraft = c && ['CANDIDATE', 'DRAFTED', 'FAILED', 'NOT_YET_ELIGIBLE', 'REQUIRES_REVIEW'].includes(c.status);
  const canSend = c && c.status === 'DRAFTED' && detail?.draft && detail.policy.eligible;

  return (
    <Panel
      title={`Follow-up candidates${list ? ` (${list.total})` : ''}`}
      hint="Created from OUTBOUND_NO_REPLY conversations. Nothing is sent automatically: generate a draft, review it, then send it yourself through the same guarded path."
      actions={
        <select className="select" value={filter} onChange={(e) => setFilter(e.target.value as FollowUpStatus | '')}>
          <option value="">All statuses</option>
          {(Object.keys(FOLLOWUP_STATUS_LABEL) as FollowUpStatus[]).map((s) => (
            <option key={s} value={s}>
              {FOLLOWUP_STATUS_LABEL[s]}
            </option>
          ))}
        </select>
      }
    >
      {notice && <Alert kind={notice.kind} message={notice.message} details={notice.details} />}
      <div className={`split-layout${selected ? ' with-detail' : ''}`}>
        <div className="table-wrap">
          {!list || list.items.length === 0 ? (
            <div className="empty">No follow-up candidates yet. They appear after a sync classifies conversations as "outbound, no reply".</div>
          ) : (
            <table className="table prospects">
              <thead>
                <tr>
                  <th>Contact</th>
                  <th>Stage</th>
                  <th>Status</th>
                  <th>Last outbound</th>
                  <th>Eligible at</th>
                  <th>Attempts</th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((item) => (
                  <tr key={item.id} className={item.id === selected ? 'selected' : undefined} onClick={() => setSelected(item.id)} data-testid={`followup-row-${item.id}`}>
                    <td>
                      <div className="cell-title">{item.prospectName}</div>
                      <div className="dim mono">{item.linkedinProfileUrl.replace('https://www.linkedin.com/in/', '/in/')}</div>
                    </td>
                    <td>{item.stage} → {item.stage + 1}</td>
                    <td>
                      <Badge kind={followUpKind(item.status)}>{FOLLOWUP_STATUS_LABEL[item.status]}</Badge>
                    </td>
                    <td className="nowrap">{fmtDate(item.lastOutboundAt)}</td>
                    <td className="nowrap">{fmtDate(item.eligibleAt)}</td>
                    <td>{item.attempts}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {detail && c && (
          <div className="detail-stack">
            <Panel
              title={`${detail.prospectName} · follow-up stage ${c.stage} → ${c.stage + 1}`}
              hint={c.statusReason ?? detail.policy.message}
              actions={
                <div className="btn-row">
                  <Badge kind={followUpKind(c.status)}>{FOLLOWUP_STATUS_LABEL[c.status]}</Badge>
                  <button className="btn small" onClick={() => setSelected(null)}>
                    Close
                  </button>
                </div>
              }
            >
              {!detail.policy.eligible && <Alert kind="warning" message={`Cannot send: ${detail.policy.message}`} />}
              {c.status === 'UNCERTAIN' && <Alert kind="warning" message="This follow-up is UNCERTAIN. Check LinkedIn and resolve it from the prospect's detail panel; it will never be retried automatically." />}
              <dl className="kv">
                <dt>Profile</dt>
                <dd className="mono">{detail.linkedinProfileUrl}</dd>
                <dt>Last outbound</dt>
                <dd>{fmtDate(c.lastOutboundAt)}</dd>
                <dt>Last inbound</dt>
                <dd>{fmtDate(c.lastInboundAt)}</dd>
                <dt>Eligible at</dt>
                <dd>{fmtDate(c.eligibleAt)}</dd>
                <dt>Attempts</dt>
                <dd>{c.attempts}</dd>
              </dl>
              {detail.draft ? (
                <>
                  <h3 style={{ margin: '12px 0 6px' }}>Draft v{detail.draft.version}</h3>
                  <pre className={`message-body${detail.draft.status === 'sent' ? ' sent' : ''}`} data-testid="followup-draft">
                    {detail.draft.messageText}
                  </pre>
                  <dl className="kv">
                    <dt>Style</dt>
                    <dd>{detail.draft.followupStyle ?? '-'}</dd>
                    <dt>Why this angle</dt>
                    <dd>{detail.draft.reasoningSummary ?? '-'}</dd>
                    <dt>Status</dt>
                    <dd>{detail.draft.status}{detail.draft.errorCode ? ` · ${detail.draft.errorCode}: ${detail.draft.errorMessage}` : ''}</dd>
                    <dt>Fingerprint</dt>
                    <dd className="mono">{detail.draft.sendFingerprint ?? '-'}</dd>
                  </dl>
                </>
              ) : (
                <div className="empty">No draft yet.</div>
              )}
              {lastSend && lastSend.prospectId === c.prospectId && (
                <div style={{ marginTop: 8 }}>
                  <Badge kind={outcomeKind(lastSend.outcome)}>{`Last send: ${lastSend.outcome}`}</Badge> <span className="dim">{lastSend.code}</span>
                </div>
              )}
              <div className="btn-row" style={{ marginTop: 12 }}>
                {canDraft && (
                  <button className="btn" onClick={() => void draft(c.id)} disabled={busy !== null}>
                    {busy === 'draft' ? 'Generating…' : detail.draft ? 'Regenerate follow-up draft' : 'Generate follow-up draft'}
                  </button>
                )}
                {canSend && (
                  <button className="btn primary" onClick={() => void send(c.id)} disabled={busy !== null} data-testid="followup-send">
                    {busy === 'send' ? 'Sending…' : 'Send follow-up now'}
                  </button>
                )}
                {!['SENT', 'UNCERTAIN', 'SKIPPED', 'OPTED_OUT'].includes(c.status) && (
                  <button className="btn danger" onClick={() => void skip(c.id)} disabled={busy !== null}>
                    Skip
                  </button>
                )}
              </div>
            </Panel>
            <Panel title="Conversation so far">
              <ConversationThread messages={detail.history} />
            </Panel>
          </div>
        )}
      </div>
    </Panel>
  );
}

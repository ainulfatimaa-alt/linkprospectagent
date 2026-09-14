import { useCallback, useEffect, useState } from 'react';
import { PageHeader } from '../../components/layout/PageHeader';
import { Panel } from '../../components/layout/Panel';
import { Alert } from '../../components/feedback/Alert';
import { Badge } from '../../components/feedback/Badge';
import { SyncPanel } from '../../components/connections/SyncPanel';
import { FollowUpPanel } from '../../components/connections/FollowUpPanel';
import { ConversationThread } from '../../components/connections/ConversationThread';
import { getApi, unwrap, errorMessage } from '../../api/client';
import type { ConnectionListResult, ConversationState, ConversationSummary } from '../../../shared/types/connections';
import { fmtDate } from '../../components/outreach/outreach-labels';
import { NEXT_ACTION_LABEL, STATE_LABEL, stateKind } from '../../components/connections/connection-labels';

type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; message: string } | null;

/**
 * Phase 3.5 - Existing Connections: resumable sync, classification totals,
 * per-connection routing, do-not-contact controls and follow-up candidates.
 * No action on this page sends anything except the explicit, guarded
 * "Send follow-up now" inside the follow-up panel.
 */
export function ExistingConnections(): JSX.Element {
  const [list, setList] = useState<ConnectionListResult | null>(null);
  const [state, setState] = useState<ConversationState | ''>('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<number | null>(null);
  const [summary, setSummary] = useState<ConversationSummary | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const bump = (): void => setRefreshKey((k) => k + 1);

  const load = useCallback(async () => {
    try {
      setList(await unwrap(getApi().connections.list({ limit: 500, offset: 0, state: state || undefined, search: search || undefined })));
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, [state, search]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    if (!selected) {
      setSummary(null);
      return;
    }
    void (async () => {
      try {
        setSummary(await unwrap(getApi().connections.getConversationSummary(selected)));
      } catch (err) {
        setNotice({ kind: 'error', message: errorMessage(err) });
      }
    })();
  }, [selected, refreshKey]);

  const act = async (fn: () => Promise<string>): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      setNotice({ kind: 'success', message: await fn() });
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setBusy(false);
      bump();
    }
  };

  const c = summary?.connection ?? null;

  return (
    <>
      <PageHeader title="Existing Connections" description="Discover your 1st-degree connections, classify each conversation, and route them: first message, follow-up candidate, reply (Phase 4), or do-not-contact. All outbound messages share one daily ramp." />

      <SyncPanel refreshKey={refreshKey} onChanged={bump} />

      {notice && <Alert kind={notice.kind} message={notice.message} />}

      <div className={`split-layout${selected ? ' with-detail' : ''}`} style={{ marginTop: 16 }}>
        <Panel
          title={`Connections${list ? ` (${list.total})` : ''}`}
          actions={
            <div className="filters">
              <input className="input" placeholder="Search name, company, headline, URL" value={search} onChange={(e) => setSearch(e.target.value)} />
              <select className="select" value={state} onChange={(e) => setState(e.target.value as ConversationState | '')}>
                <option value="">All states</option>
                {(Object.keys(STATE_LABEL) as ConversationState[]).map((s) => (
                  <option key={s} value={s}>
                    {STATE_LABEL[s]}
                  </option>
                ))}
              </select>
            </div>
          }
        >
          {!list ? (
            <div className="loading">Loading…</div>
          ) : list.items.length === 0 ? (
            <div className="empty">No connections discovered yet. Connect LinkedIn in Settings, then start the sync above.</div>
          ) : (
            <div className="table-wrap">
              <table className="table prospects">
                <thead>
                  <tr>
                    <th>Connection</th>
                    <th>Headline / company</th>
                    <th>Conversation</th>
                    <th>Next action</th>
                    <th>Last message</th>
                    <th>Synced</th>
                  </tr>
                </thead>
                <tbody>
                  {list.items.map((item) => (
                    <tr key={item.id} className={item.id === selected ? 'selected' : undefined} onClick={() => setSelected(item.id)} data-testid={`connection-row-${item.id}`}>
                      <td>
                        <div className="cell-title">{item.fullName || item.linkedinProfileUrl}</div>
                        <div className="dim mono">{item.linkedinProfileUrl.replace('https://www.linkedin.com/in/', '/in/')}</div>
                      </td>
                      <td>
                        <div>{item.headline || '-'}</div>
                        <div className="dim">{item.companyName}</div>
                      </td>
                      <td>
                        <Badge kind={stateKind(item.conversationState)}>{STATE_LABEL[item.conversationState]}</Badge>
                        {item.doNotContact && <Badge kind="error">DNC</Badge>}
                      </td>
                      <td>{NEXT_ACTION_LABEL[item.nextAction]}</td>
                      <td className="nowrap">{fmtDate(item.lastMessageAt)}</td>
                      <td className="nowrap">{fmtDate(item.historySyncedAt ?? item.lastSyncedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        {c && summary && (
          <div className="detail-stack">
            <Panel
              title={c.fullName || c.linkedinProfileUrl}
              hint={c.headline || 'No headline'}
              actions={
                <div className="btn-row">
                  <Badge kind={stateKind(c.conversationState)}>{STATE_LABEL[c.conversationState]}</Badge>
                  <Badge kind="neutral">{`Stage ${summary.stage}`}</Badge>
                  <button className="btn small" onClick={() => setSelected(null)}>
                    Close
                  </button>
                </div>
              }
            >
              <dl className="kv">
                <dt>Profile</dt>
                <dd className="mono">{c.linkedinProfileUrl}</dd>
                <dt>Classification</dt>
                <dd>{c.classificationReason ?? 'Not inspected yet.'}</dd>
                <dt>Next action</dt>
                <dd>{NEXT_ACTION_LABEL[c.nextAction]}</dd>
                <dt>Messages</dt>
                <dd>{c.messageCount} · last inbound {fmtDate(c.lastInboundAt)} · last outbound {fmtDate(c.lastOutboundAt)}</dd>
                <dt>Connected on</dt>
                <dd>{c.connectedOn ?? 'unknown'}</dd>
                <dt>Do not contact</dt>
                <dd>{c.doNotContact ? `yes${c.doNotContactReason ? ` - ${c.doNotContactReason}` : ''}` : 'no'}</dd>
                <dt>Prospect</dt>
                <dd>{c.prospectId ? `#${c.prospectId} (see Conversations)` : 'not created yet'}</dd>
              </dl>
              <div className="btn-row" style={{ marginTop: 12 }}>
                {c.doNotContact ? (
                  <button className="btn" onClick={() => void act(async () => { await unwrap(getApi().connections.setDoNotContact(c.id, false, null)); return 'Do-not-contact cleared.'; })} disabled={busy}>
                    Clear do-not-contact
                  </button>
                ) : (
                  <button className="btn danger" onClick={() => void act(async () => { await unwrap(getApi().connections.setDoNotContact(c.id, true, 'Marked by the operator.')); return 'Marked do-not-contact. This contact will never be messaged automatically.'; })} disabled={busy}>
                    Mark do not contact
                  </button>
                )}
                {(c.conversationState === 'UNCLEAR' || c.nextAction === 'manual_review') && !c.doNotContact && (
                  <button className="btn" onClick={() => void act(async () => { await unwrap(getApi().connections.markEligible(c.id)); return 'Marked eligible after review.'; })} disabled={busy}>
                    Mark eligible
                  </button>
                )}
              </div>
            </Panel>
            <Panel title="Conversation summary" hint="Recorded history (imported from LinkedIn during the sync plus anything sent by the app).">
              <ConversationThread messages={summary.messages} emptyText={c.conversationDiscovered ? 'No messages in either direction.' : 'Conversation not inspected yet - run the sync.'} />
            </Panel>
          </div>
        )}
      </div>

      <div style={{ marginTop: 16 }}>
        <FollowUpPanel refreshKey={refreshKey} onChanged={bump} />
      </div>
    </>
  );
}

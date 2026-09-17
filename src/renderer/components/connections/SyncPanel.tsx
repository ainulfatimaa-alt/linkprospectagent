import { useCallback, useEffect, useState } from 'react';
import { Panel } from '../layout/Panel';
import { Alert } from '../feedback/Alert';
import { Badge } from '../feedback/Badge';
import { getApi, unwrap, errorMessage } from '../../api/client';
import type { ConnectionStats, ConnectionSyncStatus } from '../../../shared/types/connections';
import { fmtDate } from '../outreach/outreach-labels';

interface SyncPanelProps {
  refreshKey: number;
  onChanged: () => void;
}

/** Existing-connection sync controls + the classification totals. Read-only browser work; never sends. */
export function SyncPanel({ refreshKey, onChanged }: SyncPanelProps): JSX.Element {
  const [status, setStatus] = useState<ConnectionSyncStatus | null>(null);
  const [stats, setStats] = useState<ConnectionStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const api = getApi().connections;
      const [s, st] = await Promise.all([unwrap(api.getSyncStatus()), unwrap(api.getStats())]);
      setStatus(s);
      setStats(st);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshKey]);

  useEffect(() => {
    const id = window.setInterval(() => void refresh(), status?.status === 'running' ? 5_000 : 20_000);
    return () => window.clearInterval(id);
  }, [refresh, status?.status]);

  const control = async (action: 'start' | 'resume' | 'pause' | 'batch' | 'discover' | 'history' | 'reverify' | 'reconcile'): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const api = getApi().connections;
      const next =
        action === 'start' ? await unwrap(api.startSync())
        : action === 'resume' ? await unwrap(api.resumeSync())
        : action === 'pause' ? await unwrap(api.pauseSync())
        : action === 'discover' ? await unwrap(api.runDiscoveryBatch())
        : action === 'history' ? await unwrap(api.runHistoryBatch())
        : action === 'reverify' ? await unwrap(api.runReverifyBatch())
        : action === 'reconcile' ? await unwrap(api.runReconcileBatch())
        : await unwrap(api.runBatchNow());
      setStatus(next);
      await refresh();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const running = status?.status === 'running';
  const toReverify = (stats?.unverifiedNeverContacted ?? 0) + (stats?.historyUnsettled ?? 0);
  const kind = status?.status === 'running' ? 'success' : status?.status === 'paused' || status?.status === 'error' ? 'warning' : status?.status === 'completed' ? 'info' : 'neutral';

  return (
    <Panel
      title="Existing connections sync"
      hint="Reads your 1st-degree connections list and each conversation in small, resumable batches. Read-only: nothing is sent. Pauses itself on any LinkedIn challenge and after a restart. A running campaign also tops itself up automatically from here, one small batch per scheduler cycle, whenever its supply of eligible prospects runs low."
      actions={status ? <Badge kind={kind}>{status.status}</Badge> : undefined}
    >
      {error && <Alert kind="error" message={error} />}
      {status?.pausedReason && status.status === 'paused' && <Alert kind="warning" message={status.pausedReason} />}
      {status?.lastError && <Alert kind="error" message={`Last error: ${status.lastError}`} />}

      <div className="stat-grid compact">
        <div className="stat-card">
          <div className="label">Total discovered</div>
          <div className="value">{stats?.total ?? '-'}</div>
          <div className="hint">{status ? `position ${status.cursor.offset}${status.listComplete ? ' · list complete' : ''}` : ''}</div>
        </div>
        <div className="stat-card">
          <div className="label">History checked</div>
          <div className="value">{stats ? `${stats.total - stats.pendingHistory} / ${stats.total}` : '-'}</div>
          <div className="hint">{stats ? `${stats.pendingHistory} not yet checked` : ''}</div>
        </div>
        <div className="stat-card">
          <div className="label">Never contacted</div>
          <div className="value">{stats?.neverContacted ?? '-'}</div>
          <div className="hint">{stats?.unverifiedNeverContacted ? `${stats.unverifiedNeverContacted} awaiting settled re-verification` : 'eligible for the first-message flow'}</div>
        </div>
        <div className="stat-card">
          <div className="label">Outbound, no reply</div>
          <div className="value">{stats?.outboundNoReply ?? '-'}</div>
          <div className="hint">follow-up candidates</div>
        </div>
        <div className="stat-card">
          <div className="label">Replied / active</div>
          <div className="value">{stats ? `${stats.inboundReply} / ${stats.activeConversation}` : '-'}</div>
          <div className="hint">routed to Phase 4, never cold-messaged</div>
        </div>
        <div className="stat-card">
          <div className="label">Opted out / unclear</div>
          <div className="value">{stats ? `${stats.optedOut} / ${stats.unclear}` : '-'}</div>
          <div className="hint">{stats ? `${stats.doNotContact} do-not-contact${stats.historyUnsettled ? ` · ${stats.historyUnsettled} unsettled history` : ''}` : ''}</div>
        </div>
      </div>

      <div className="btn-row" style={{ marginTop: 10 }}>
        <button className="btn primary" onClick={() => void control('discover')} disabled={busy || running || status?.batchInProgress}>
          Sync next batch ({status?.batchSize ?? '…'})
        </button>
        <button className="btn primary" onClick={() => void control('history')} disabled={busy || running || status?.batchInProgress || (stats?.pendingHistory ?? 0) === 0}>
          Check next batch ({status?.historyBatchSize ?? '…'})
        </button>
        {toReverify > 0 && (
          <button className="btn" onClick={() => void control('reverify')} disabled={busy || running || status?.batchInProgress}>
            Re-verify unsettled history ({Math.min(toReverify, status?.historyBatchSize ?? 0)})
          </button>
        )}
        {(stats?.replyReconcilePending ?? 0) > 0 && (
          <button className="btn" onClick={() => void control('reconcile')} disabled={busy || running || status?.batchInProgress}>
            Re-check replied conversations ({Math.min(stats?.replyReconcilePending ?? 0, 2)} of {stats?.replyReconcilePending})
          </button>
        )}
        <span className="dim">Syncing, history checking, re-verification and reply re-checks are read-only. No messages are sent from this screen.</span>
      </div>
      <div className="btn-row" style={{ marginTop: 6 }}>
        {!running && (status?.status === 'paused' ? (
          <button className="btn primary" onClick={() => void control('resume')} disabled={busy}>
            Resume sync
          </button>
        ) : (
          <button className="btn primary" onClick={() => void control('start')} disabled={busy}>
            {status?.status === 'completed' ? 'Sync again' : 'Sync connections'}
          </button>
        ))}
        {running && (
          <button className="btn" onClick={() => void control('pause')} disabled={busy}>
            Pause sync
          </button>
        )}
        <button className="btn small" onClick={() => void control('batch')} disabled={busy || status?.batchInProgress}>
          Run one batch now
        </button>
        <span className="dim">
          {status
            ? `Phase: ${status.phase} · position ${status.cursor.offset} · ${status.batchesRun} batch(es) · last ${fmtDate(status.lastBatchAt)} · ${status.batchSize} per batch every ${status.batchDelaySeconds} s${status.batchInProgress ? ' · batch running' : ''}`
            : ''}
        </span>
      </div>
    </Panel>
  );
}

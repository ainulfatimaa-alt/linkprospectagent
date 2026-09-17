import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge } from '../feedback/Badge';
import { Alert } from '../feedback/Alert';
import { getApi, unwrap, errorMessage } from '../../api/client';
import type { DailyRampStatus } from '../../../shared/types/ramp';
import type { SchedulerStatus } from '../../../shared/types/outreach';
import type { LinkedInSessionStatus } from '../../../shared/types/linkedin';
import { summarizeStatus } from '../linkedin/linkedin-status';
import { fmtDate } from './outreach-labels';

interface OutreachStatusBarProps {
  /** Bumped by the parent to force a refresh. */
  refreshKey: number;
}

/** Daily ramp counters + scheduler state + LinkedIn connection, refreshed every 15 s. */
export function OutreachStatusBar({ refreshKey }: OutreachStatusBarProps): JSX.Element {
  const [ramp, setRamp] = useState<DailyRampStatus | null>(null);
  const [scheduler, setScheduler] = useState<SchedulerStatus | null>(null);
  const [linkedin, setLinkedin] = useState<LinkedInSessionStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const api = getApi();
      const [r, s, l] = await Promise.all([unwrap(api.settings.getRampStatus()), unwrap(api.scheduler.getStatus()), unwrap(api.linkedin.getStatus())]);
      setRamp(r);
      setScheduler(s);
      setLinkedin(l);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshKey]);

  useEffect(() => {
    const id = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const control = async (action: 'runNow' | 'clearHalt'): Promise<void> => {
    setBusy(true);
    try {
      const api = getApi().scheduler;
      const next = action === 'runNow' ? await unwrap(api.runNow()) : await unwrap(api.clearHalt());
      setScheduler(next);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const li = linkedin ? summarizeStatus(linkedin) : null;

  return (
    <div className="status-bar">
      {error && <Alert kind="error" message={error} />}
      <div className="stat-grid compact">
        <div className="stat-card">
          <div className="label">Outbound today (all types)</div>
          <div className="value">
            {ramp ? `${ramp.messagesSentToday} / ${ramp.dailyMessageLimit}` : '-'}
          </div>
          <div className="hint">{ramp ? `${ramp.firstMessagesSentToday} first · ${ramp.followUpsSentToday} follow-up · day ${ramp.currentRampDay} · ${ramp.remainingMessagesToday} remaining` : ''}</div>
        </div>
        <div className="stat-card">
          <div className="label">Eligible / uncertain today</div>
          <div className="value">{ramp ? `${ramp.messagesEligibleToday} / ${ramp.messagesUncertainToday}` : '-'}</div>
          <div className="hint">{ramp ? (ramp.withinActiveHours ? 'Inside active hours' : 'Outside active hours') : ''}</div>
        </div>
        <div className="stat-card">
          <div className="label">Next eligible send</div>
          <div className="value small">{ramp?.nextEligibleSendAt ? fmtDate(ramp.nextEligibleSendAt) : ramp?.automationPaused ? 'Paused' : '-'}</div>
          <div className="hint">Last sent {fmtDate(ramp?.lastMessageSentAt ?? null)}</div>
        </div>
        <div className="stat-card">
          <div className="label">LinkedIn</div>
          <div className="value small">{li ? <Badge kind={li.kind}>{li.text}</Badge> : '-'}</div>
          <div className="hint">Manage in Settings → LinkedIn Automation</div>
        </div>
        <div className="stat-card">
          <div className="label">Campaign sending</div>
          <div className="value small">
            {scheduler ? (
              <Badge kind={scheduler.haltedReason ? 'warning' : scheduler.enabled ? 'success' : 'neutral'}>
                {scheduler.haltedReason ? 'Halted' : scheduler.enabled ? `Running: ${scheduler.campaignName ?? 'campaign'}` : 'No running campaign'}
              </Badge>
            ) : (
              '-'
            )}
            {scheduler?.sendInProgress && <Badge kind="info">Sending</Badge>}
          </div>
          <div className="hint">{scheduler?.lastCycleSummary ?? 'No cycle yet'}</div>
        </div>
      </div>
      {scheduler?.haltedReason && <Alert kind="warning" message={`Auto-sending halted: ${scheduler.haltedReason}`} />}
      {scheduler?.replenishment && (
        <div className="hint" style={{ marginTop: 6 }}>
          Audience supply: {scheduler.replenishment.supply} eligible/queued (tops up below {scheduler.replenishment.lowWater}, stops at {scheduler.replenishment.highWater})
          {scheduler.replenishment.active ? ' · replenishing' : ''}
          {scheduler.replenishment.exhausted ? ' · nothing more to discover' : ` · ${scheduler.replenishment.pendingHistory} discovered awaiting classification${scheduler.replenishment.discoveryComplete ? '' : ', more connections available'}`}
          {scheduler.replenishment.replyReconcilePending > 0 ? ` · ${scheduler.replenishment.replyReconcilePending} replied conversation(s) due for re-check` : ''}
          {scheduler.replenishment.lastAction ? ` · last: ${scheduler.replenishment.lastAction}` : ''}
        </div>
      )}
      {scheduler?.replenishment?.haltedReason && <Alert kind="warning" message={`Audience replenishment halted: ${scheduler.replenishment.haltedReason}`} />}
      <div className="btn-row">
        <Link to="/campaigns" className="btn small">
          Manage campaigns
        </Link>
        <button className="btn small" onClick={() => void control('runNow')} disabled={busy}>
          Run cycle now
        </button>
        {scheduler?.haltedReason && (
          <button className="btn small" onClick={() => void control('clearHalt')} disabled={busy}>
            Clear halt
          </button>
        )}
        <span className="dim">
          {scheduler ? `Last cycle ${fmtDate(scheduler.lastCycleAt)} · ${scheduler.confirmedSendsThisSession} confirmed / ${scheduler.draftsThisSession} drafted this session` : ''}
        </span>
      </div>
    </div>
  );
}

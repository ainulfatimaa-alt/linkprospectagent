import { useCallback, useEffect, useState } from 'react';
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

  const control = async (action: 'start' | 'stop' | 'runNow' | 'clearHalt'): Promise<void> => {
    setBusy(true);
    try {
      const api = getApi().scheduler;
      const next = action === 'start' ? await unwrap(api.start()) : action === 'stop' ? await unwrap(api.stop()) : action === 'runNow' ? await unwrap(api.runNow()) : await unwrap(api.clearHalt());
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
          <div className="label">Scheduler</div>
          <div className="value small">
            {scheduler ? (
              <Badge kind={scheduler.haltedReason ? 'warning' : scheduler.running ? 'success' : 'neutral'}>
                {scheduler.haltedReason ? 'Halted' : scheduler.running ? 'Running' : 'Stopped'}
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
      <div className="btn-row">
        {scheduler?.running ? (
          <button className="btn small" onClick={() => void control('stop')} disabled={busy}>
            Stop scheduler
          </button>
        ) : (
          <button className="btn small" onClick={() => void control('start')} disabled={busy}>
            Start scheduler
          </button>
        )}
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

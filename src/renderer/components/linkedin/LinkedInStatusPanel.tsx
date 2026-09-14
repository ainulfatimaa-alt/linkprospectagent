import { useCallback, useEffect, useRef, useState } from 'react';
import { Panel } from '../layout/Panel';
import { Alert } from '../feedback/Alert';
import { Badge } from '../feedback/Badge';
import { getApi, unwrap, errorMessage } from '../../api/client';
import type { LinkedInSessionStatus } from '../../../shared/types/linkedin';
import { STATE_LABEL, stateBadgeKind } from './linkedin-status';

function fmt(iso: string | null): string {
  if (!iso) return 'never';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

interface LinkedInStatusPanelProps {
  /** Called after any status change so parent pages (Settings) can refresh dependent data. */
  onStatusChange?: (status: LinkedInSessionStatus) => void;
}

/**
 * Settings > LinkedIn Automation status + controls. The only things the
 * renderer can do are: read status, open the login page, re-check, close.
 */
export function LinkedInStatusPanel({ onStatusChange }: LinkedInStatusPanelProps): JSX.Element {
  const [status, setStatus] = useState<LinkedInSessionStatus | null>(null);
  const [busy, setBusy] = useState<'open' | 'check' | 'close' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const changeRef = useRef(onStatusChange);
  changeRef.current = onStatusChange;

  const apply = useCallback((next: LinkedInSessionStatus) => {
    setStatus(next);
    changeRef.current?.(next);
  }, []);

  const refresh = useCallback(async () => {
    try {
      apply(await unwrap(getApi().linkedin.getStatus()));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [apply]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // While a login is in progress the main process is watching the browser; poll so the UI follows.
  useEffect(() => {
    if (!status?.loginInProgress) return;
    const id = window.setInterval(() => void refresh(), 3000);
    return () => window.clearInterval(id);
  }, [status?.loginInProgress, refresh]);

  const run = async (kind: 'open' | 'check' | 'close'): Promise<void> => {
    setBusy(kind);
    setError(null);
    try {
      const api = getApi().linkedin;
      const next = kind === 'open' ? await unwrap(api.openLogin()) : kind === 'check' ? await unwrap(api.checkConnection()) : await unwrap(api.closeBrowser());
      apply(next);
    } catch (err) {
      setError(errorMessage(err));
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  const state = status?.state ?? 'DISCONNECTED';
  const challenge = status?.sessionPaused && state !== 'CONNECTED';

  return (
    <Panel
      title="LinkedIn connection"
      hint="Sign in manually in the dedicated LinkedIn browser window. LinkProspect never stores your LinkedIn password or cookies."
      actions={<Badge kind={stateBadgeKind(state)}>{STATE_LABEL[state]}</Badge>}
    >
      {error && <Alert kind="error" message={error} />}
      {status?.lastError && !error && <Alert kind="error" message={status.lastError} />}
      {challenge && status?.sessionPausedReason && <Alert kind="warning" message={status.sessionPausedReason} />}
      {status?.loginInProgress && (
        <Alert kind="info" message="Waiting for you to finish signing in (including any 2FA or security verification) in the LinkedIn browser window." />
      )}
      {status?.automationPausedSetting && (
        <Alert kind="warning" message="Automation is paused (pauseAutomation = true). Clear it in the automation controls once LinkedIn is resolved." />
      )}

      <div className="btn-row" style={{ marginBottom: 14 }}>
        <button className="btn primary" onClick={() => void run('open')} disabled={busy !== null}>
          {busy === 'open' ? 'Opening...' : 'Open LinkedIn Login'}
        </button>
        <button className="btn" onClick={() => void run('check')} disabled={busy !== null}>
          {busy === 'check' ? 'Checking...' : 'Check Connection'}
        </button>
        <button className="btn" onClick={() => void run('close')} disabled={busy !== null || !status?.browserOpen}>
          {busy === 'close' ? 'Closing...' : 'Close LinkedIn Browser'}
        </button>
        <button className="btn small" onClick={() => void refresh()} disabled={busy !== null}>
          Refresh status
        </button>
      </div>

      {status && (
        <dl className="kv">
          <dt>Account state</dt>
          <dd>
            {status.state} {status.isAuthenticated ? '(authenticated)' : ''}
          </dd>
          <dt>Reason</dt>
          <dd>{status.reason}</dd>
          <dt>Browser</dt>
          <dd>
            {status.browserOpen ? 'open' : 'closed'} ({status.browserChannel})
          </dd>
          <dt>Current page</dt>
          <dd>{status.currentUrl ?? 'n/a'}</dd>
          <dt>Last checked</dt>
          <dd>{fmt(status.lastCheckedAt)}</dd>
          <dt>Session paused</dt>
          <dd>{status.sessionPaused ? `yes - ${status.sessionPausedReason ?? ''}` : 'no'}</dd>
          <dt>pauseAutomation setting</dt>
          <dd>{status.automationPausedSetting ? 'true (paused)' : 'false'}</dd>
          <dt>Profile path</dt>
          <dd>{status.profilePath}</dd>
        </dl>
      )}
    </Panel>
  );
}

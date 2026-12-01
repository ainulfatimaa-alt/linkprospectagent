import { useCallback, useEffect, useState } from 'react';
import { ConfirmDialog } from '../feedback/ConfirmDialog';
import { getApi, unwrap, errorMessage } from '../../api/client';
import { EMERGENCY_STOP_RELEASE_PHRASE } from '../../../shared/constants/app';

const CHANGED = 'emergency-stop-changed';

/** Live emergency-stop state. `null` = not known yet; callers must treat it as ON. */
export function useEmergencyStop(): { on: boolean | null; reload: () => void } {
  const [on, setOn] = useState<boolean | null>(null);
  const reload = useCallback(() => {
    unwrap(getApi().settings.getAll())
      .then((s) => setOn(s.pauseAutomation))
      .catch(() => setOn(null));
  }, []);
  useEffect(() => {
    reload();
    const timer = window.setInterval(reload, 5_000);
    window.addEventListener(CHANGED, reload);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(CHANGED, reload);
    };
  }, [reload]);
  return { on, reload };
}

/**
 * Always visible: whether anything can be sent on LinkedIn right now. Switching the stop ON is one click; releasing it
 * needs the typed phrase, pauses running campaigns and is checked again in the main process.
 */
export function EmergencyStopBar(): JSX.Element {
  const { on, reload } = useEmergencyStop();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setOpen(false);
      setTyped('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      reload();
      window.dispatchEvent(new Event(CHANGED));
    }
  };

  const off = on === false;
  return (
    <div className={`alert ${off ? 'warning' : 'success'}`} role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
      <span>
        <strong>Emergency stop {off ? 'OFF' : on ? 'ON' : 'state unknown (treated as ON)'}</strong>
        {' - '}
        {off ? 'LinkedIn messages can be sent by a running campaign or an approval.' : 'no LinkedIn message can be sent, whatever the campaign status.'}
        {error && <span> {error}</span>}
      </span>
      {off ? (
        <button className="btn danger small" disabled={busy} onClick={() => void run(() => unwrap(getApi().settings.update({ pauseAutomation: true })))}>
          Stop all sending now
        </button>
      ) : (
        <button className="btn small" disabled={busy || on === null} onClick={() => setOpen(true)}>
          Release…
        </button>
      )}
      <ConfirmDialog
        open={open}
        title="Release the emergency stop?"
        confirmLabel="Release"
        danger
        busy={busy}
        onConfirm={() => void run(() => unwrap(getApi().settings.releaseEmergencyStop(typed)))}
        onCancel={() => {
          setOpen(false);
          setTyped('');
          setError(null);
        }}
      >
        <p>Approved replies and Send Now can then reach real contacts. Any running campaign is set to Paused first; it sends only after you resume it separately.</p>
        <p>
          Type <strong>{EMERGENCY_STOP_RELEASE_PHRASE}</strong> to confirm:
        </p>
        <input className="input" aria-label="Release confirmation" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
        {error && <p>{error}</p>}
      </ConfirmDialog>
    </div>
  );
}

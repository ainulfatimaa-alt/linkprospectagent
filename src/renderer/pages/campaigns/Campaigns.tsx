import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { PageHeader } from '../../components/layout/PageHeader';
import { Panel } from '../../components/layout/Panel';
import { Alert } from '../../components/feedback/Alert';
import { Badge } from '../../components/feedback/Badge';
import { ConfirmDialog } from '../../components/feedback/ConfirmDialog';
import { useAsync } from '../../components/feedback/useAsync';
import { useEmergencyStop } from '../../components/layout/EmergencyStopBar';
import { getApi, unwrap, errorMessage } from '../../api/client';
import type { CampaignListItem } from '../../../shared/types/campaigns';
import { CAMPAIGN_STATUS_LABEL, campaignStatusKind } from '../../components/campaigns/campaign-labels';

type Pending = { kind: 'start' | 'pause' | 'resume'; campaign: CampaignListItem } | null;

/**
 * Campaign list: the client's home for outreach. Nothing on this page sends
 * a message; Start / Resume flip the campaign status after a LinkedIn health
 * check and the scheduler then works at its normal pace.
 */
export function Campaigns(): JSX.Element {
  const navigate = useNavigate();
  const { data, loading, error, reload } = useAsync(() => unwrap(getApi().campaigns.list()), []);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const stop = useEmergencyStop();
  const [notice, setNotice] = useState<{ kind: 'success' | 'error' | 'warning'; message: string } | null>(null);

  const confirm = async (): Promise<void> => {
    if (!pending) return;
    setBusy(true);
    setNotice(null);
    try {
      const api = getApi().campaigns;
      if (pending.kind === 'pause') {
        await unwrap(api.pause(pending.campaign.id));
        setNotice({ kind: 'success', message: `"${pending.campaign.name}" is paused. Nothing will be sent until you resume it.` });
      } else {
        const result = await unwrap(pending.kind === 'start' ? api.start(pending.campaign.id) : api.resume(pending.campaign.id));
        if (result.ok) setNotice({ kind: 'success', message: `"${pending.campaign.name}" is running. Messages go out gradually within the active hours.` });
        else setNotice({ kind: 'warning', message: `"${pending.campaign.name}" was not ${pending.kind === 'start' ? 'started' : 'resumed'}: ${result.problems.join(' ')}` });
      }
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setBusy(false);
      setPending(null);
      void reload();
    }
  };

  return (
    <>
      <PageHeader
        title="Campaigns"
        description="Create an outreach campaign, review its audience and schedule, then start it when you are ready. The first message only opens a conversation; nothing is pitched until the conversation supports it."
        actions={
          <button className="btn primary" onClick={() => navigate('/campaigns/new')}>
            New Campaign
          </button>
        }
      />
      {notice && <Alert kind={notice.kind} message={notice.message} />}
      {error && <Alert kind="error" message={error} />}

      <Panel
        title="Your campaigns"
        actions={
          <button className="btn small" onClick={() => void reload()} disabled={loading}>
            Refresh
          </button>
        }
      >
        {data && data.length === 0 && <p className="muted">No campaigns yet. Create one to start reconnecting with your existing LinkedIn connections.</p>}
        {data && data.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Campaign</th>
                  <th>Status</th>
                  <th>Today</th>
                  <th>Audience</th>
                  <th>Replies</th>
                  <th>Approvals</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {data.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <Link to={`/campaigns/${c.id}`} className="table-link">
                        {c.name}
                      </Link>
                      {c.safetyStopReason && <div className="muted small-text">{c.safetyStopReason}</div>}
                    </td>
                    <td>
                      <Badge kind={campaignStatusKind(c.status)}>{CAMPAIGN_STATUS_LABEL[c.status]}</Badge>
                    </td>
                    <td>
                      {c.sentToday} / {c.dailyLimit}
                    </td>
                    <td>{c.audienceCount}</td>
                    <td>{c.replies}</td>
                    <td>{c.pendingApprovals}</td>
                    <td className="cell-actions">
                      {c.status === 'DRAFT' && (
                        <button className="btn small primary" onClick={() => setPending({ kind: 'start', campaign: c })} disabled={busy}>
                          Start
                        </button>
                      )}
                      {c.status === 'RUNNING' && (
                        <button className="btn small" onClick={() => setPending({ kind: 'pause', campaign: c })} disabled={busy}>
                          Pause
                        </button>
                      )}
                      {(c.status === 'PAUSED' || c.status === 'SAFETY_STOPPED') && (
                        <button className="btn small primary" onClick={() => setPending({ kind: 'resume', campaign: c })} disabled={busy}>
                          Resume
                        </button>
                      )}
                      <Link to={`/campaigns/${c.id}`} className="btn small">
                        Open
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <ConfirmDialog
        open={pending !== null}
        title={pending?.kind === 'pause' ? 'Pause campaign?' : pending?.kind === 'resume' ? 'Resume campaign?' : 'Start campaign?'}
        confirmLabel={pending?.kind === 'pause' ? 'Pause' : pending?.kind === 'resume' ? 'Resume' : 'Start campaign'}
        busy={busy}
        onConfirm={() => void confirm()}
        onCancel={() => setPending(null)}
      >
        {pending && pending.kind !== 'pause' && (
          <p>
            Emergency stop: <strong>{stop.on === false ? 'OFF - real messages will be sent' : 'ON - the campaign will be refused; release the stop first'}</strong>
          </p>
        )}
        {pending?.kind === 'start' && (
          <p>
            LinkedIn will be checked first. If it is connected and healthy, <strong>{pending.campaign.name}</strong> starts sending conversation-first messages gradually within its active hours, beginning at Day 1 of the ramp.
          </p>
        )}
        {pending?.kind === 'pause' && (
          <p>
            <strong>{pending.campaign.name}</strong> stops sending immediately. Queued prospects and progress are kept; nothing is lost.
          </p>
        )}
        {pending?.kind === 'resume' && (
          <p>
            LinkedIn will be checked first. <strong>{pending.campaign.name}</strong> then continues at its normal pace - there is no catch-up burst for the time it was paused.
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}

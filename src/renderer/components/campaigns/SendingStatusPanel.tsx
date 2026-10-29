import { Panel } from '../layout/Panel';
import { Badge } from '../feedback/Badge';
import { fmtTime } from './campaign-labels';
import type { CampaignSendingStatus } from '../../../shared/types/campaigns';

/**
 * What the campaign is actually doing: the first gate that stops a send (not
 * merely "RUNNING"), the recipients that could be sent to, and the last
 * scheduler and send attempts as the app recorded them.
 */
export function SendingStatusPanel({ status, running }: { status: CampaignSendingStatus; running: boolean }): JSX.Element {
  const kind = status.canSendNow ? 'success' : status.waitingCode === 'PACING' || status.waitingCode === 'OUTSIDE_HOURS' || status.waitingCode === 'SENDING_NOW' || status.waitingCode === 'NOT_RUNNING' ? 'info' : 'warning';
  return (
    <Panel title="Sending status" hint={running ? 'Why the next message is (or is not) going out right now.' : undefined}>
      <p style={{ marginTop: 0 }}>
        <Badge kind={kind}>{status.canSendNow ? 'SEND ALLOWED NOW' : status.waitingCode.replace(/_/g, ' ')}</Badge> {status.waitingReason}
      </p>
      <div className="table-wrap">
        <table className="table">
          <tbody>
            <tr>
              <th>Next eligible send</th>
              <td>{status.nextEligibleSendAt ? fmtTime(status.nextEligibleSendAt) : status.canSendNow ? 'Now' : '—'}</td>
              <th>Last successful send</th>
              <td>{fmtTime(status.lastSuccessfulSendAt)}</td>
            </tr>
            <tr>
              <th>Ready to send</th>
              <td>{status.eligibleRecipients} recipient(s)</td>
              <th>Blocked / cooling down</th>
              <td>
                {status.blockedRecipients} need review · {status.coolingDownRecipients} cooling down
              </td>
            </tr>
            <tr>
              <th>Approved replies</th>
              <td>
                {status.approvedRepliesWaiting} queued · {status.approvedRepliesSentToday} sent today
              </td>
              <th>Last scheduler check</th>
              <td>
                {fmtTime(status.lastSchedulerCycleAt)}
                {status.lastSchedulerSummary && <div className="muted small-text">{status.lastSchedulerSummary}</div>}
              </td>
            </tr>
            <tr>
              <th>Last send attempt</th>
              <td colSpan={3}>{status.lastAttempt ? `${fmtTime(status.lastAttempt.at)} · ${status.lastAttempt.outcome} (${status.lastAttempt.code})` : '—'}</td>
            </tr>
            {status.latestActionableError && (
              <tr>
                <th>Latest problem</th>
                <td colSpan={3} className="small-text">
                  {status.latestActionableError}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

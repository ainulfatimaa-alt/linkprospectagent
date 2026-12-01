import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { PageHeader } from '../../components/layout/PageHeader';
import { Panel } from '../../components/layout/Panel';
import { Alert } from '../../components/feedback/Alert';
import { Badge } from '../../components/feedback/Badge';
import { ConfirmDialog } from '../../components/feedback/ConfirmDialog';
import { StatCard } from '../../components/cards/StatCard';
import { Field } from '../../components/forms/Field';
import { TextInput } from '../../components/forms/TextInput';
import { NumberInput } from '../../components/forms/NumberInput';
import { Toggle } from '../../components/forms/Toggle';
import { getApi, unwrap, errorMessage } from '../../api/client';
import type { CampaignMetrics, CampaignProspectRecord, CampaignProspectState, CampaignRecord, CampaignScheduleUpdate } from '../../../shared/types/campaigns';
import type { ProspectRecord } from '../../../shared/types/prospect';
import { LINKEDIN_HARD_DAILY_CEILING } from '../../../shared/constants/app';
import { describeActiveWindow, isOvernightWindow, validateActiveWindow } from '../../../shared/utils/active-hours';
import { CAMPAIGN_STATUS_LABEL, campaignStatusKind, fmtTime, linkedinKind, PROSPECT_STATE_LABEL, prospectStateKind, TIMEZONE_OPTIONS } from '../../components/campaigns/campaign-labels';
import { UiTimeoutError, withUiTimeout } from '../../api/ui-timeout';
import { SendingStatusPanel } from '../../components/campaigns/SendingStatusPanel';

/** Start / resume wait for a live LinkedIn check (bounded at 90 s in the app); the page stops waiting a little later. */
const LIFECYCLE_UI_TIMEOUT_MS = 120_000;

type Action = 'start' | 'pause' | 'resume' | 'schedule' | null;
type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; message: string } | null;
type Member = CampaignProspectRecord & { prospect: ProspectRecord | null };

const STATE_FILTERS: CampaignProspectState[] = ['QUEUED', 'ELIGIBLE', 'WAITING_FOR_APPROVAL', 'WAITING_FOR_REPLY', 'NEEDS_REVIEW', 'OPTED_OUT', 'COMPLETED', 'SKIPPED'];

/**
 * Campaign dashboard: status, safety, today's allowance, queue and controls.
 * Start / Pause / Resume and schedule edits are confirmed in-app; none of
 * them sends a message directly.
 */
export function CampaignDetail(): JSX.Element {
  const { id } = useParams();
  const campaignId = Number(id);
  const [campaign, setCampaign] = useState<CampaignRecord | null>(null);
  const [metrics, setMetrics] = useState<CampaignMetrics | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [filter, setFilter] = useState<CampaignProspectState | ''>('');
  const [notice, setNotice] = useState<Notice>(null);
  const [action, setAction] = useState<Action>(null);
  const [busy, setBusy] = useState(false);
  const [schedule, setSchedule] = useState<Required<Omit<CampaignScheduleUpdate, 'name'>> | null>(null);

  const load = useCallback(async () => {
    try {
      const api = getApi().campaigns;
      const [c, m, list] = await Promise.all([unwrap(api.get(campaignId)), unwrap(api.getMetrics(campaignId)), unwrap(api.listProspects({ campaignId, state: filter || undefined, limit: 200, offset: 0 }))]);
      setCampaign(c);
      setMetrics(m);
      setMembers(list);
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, [campaignId, filter]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const openSchedule = (): void => {
    if (!campaign) return;
    setSchedule({
      businessTimezone: campaign.businessTimezone,
      activeHoursStart: campaign.activeHoursStart,
      activeHoursEnd: campaign.activeHoursEnd,
      rampEnabled: campaign.rampEnabled,
      rampStartLimit: campaign.rampStartLimit,
      rampDailyIncrement: campaign.rampDailyIncrement,
      rampMaximum: campaign.rampMaximum,
      autoSendFirstMessage: campaign.autoSendFirstMessage,
      autoSendFollowUps: !campaign.requireApprovalAfterFirstMessage
    });
    setAction('schedule');
  };

  const run = async (): Promise<void> => {
    if (!campaign || !action) return;
    setBusy(true);
    setNotice(null);
    try {
      const api = getApi().campaigns;
      if (action === 'start' || action === 'resume') {
        const r = await withUiTimeout(unwrap(action === 'start' ? api.start(campaign.id) : api.resume(campaign.id)), LIFECYCLE_UI_TIMEOUT_MS);
        if (r.ok && r.alreadyInState) setNotice({ kind: 'info', message: `${campaign.name} was already running; nothing changed.` });
        else if (r.ok) setNotice({ kind: 'success', message: `${campaign.name} is running. Messages go out gradually within ${describeActiveWindow(campaign.activeHoursStart, campaign.activeHoursEnd, campaign.businessTimezone)}.` });
        else setNotice({ kind: 'warning', message: `Not ${action === 'start' ? 'started' : 'resumed'}: ${r.problems.join(' ')}` });
      } else if (action === 'pause') {
        await unwrap(api.pause(campaign.id));
        setNotice({ kind: 'success', message: 'Campaign paused. Nothing will be sent until you resume it; the queue is kept.' });
      } else if (action === 'schedule' && schedule) {
        await unwrap(api.update(campaign.id, schedule));
        setNotice({ kind: 'success', message: campaign.status === 'RUNNING' ? 'Schedule saved. These changes affect future sends only.' : 'Schedule saved.' });
      }
    } catch (err) {
      if (err instanceof UiTimeoutError) {
        // Not proof of failure: the app may still finish. Show the persisted state and let the operator decide.
        const fresh = await unwrap(getApi().campaigns.get(campaign.id)).catch(() => null);
        setNotice({
          kind: 'warning',
          message: `No answer after ${Math.round(LIFECYCLE_UI_TIMEOUT_MS / 1000)} s. That does not mean it failed: the campaign is currently ${fresh ? CAMPAIGN_STATUS_LABEL[fresh.status].toUpperCase() : 'unknown'}. The page keeps showing the real status; try again only if it is still not running.`
        });
      } else {
        setNotice({ kind: 'error', message: errorMessage(err) });
      }
    } finally {
      setBusy(false);
      setAction(null);
      void load();
    }
  };

  const refreshAudience = async (): Promise<void> => {
    if (!campaign) return;
    setBusy(true);
    try {
      const r = await unwrap(getApi().campaigns.refreshAudience(campaign.id));
      setNotice({ kind: 'info', message: `Audience refreshed: ${r.added} new prospect(s), ${r.audienceCount} in total.` });
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setBusy(false);
      void load();
    }
  };

  if (!campaign || !metrics) {
    return (
      <>
        <PageHeader title="Campaign" />
        {notice && <Alert kind={notice.kind} message={notice.message} />}
        <p className="muted">Loading…</p>
      </>
    );
  }

  // A start / resume still running in the app (e.g. after the page stopped waiting): no second attempt until it settles.
  const lifecycleBusy = busy || metrics.transitionInProgress === true;
  // The persisted scheduler halt is a safety state too: while it stands, nothing is sent automatically.
  const safetyOk = metrics.linkedinState === 'CONNECTED' && !metrics.linkedinSessionPaused && !metrics.automationPaused && !metrics.schedulerHalted;
  const safetyLabel = safetyOk ? 'OK' : metrics.schedulerHalted ? 'Scheduler halted' : metrics.automationPaused ? 'Automation paused' : metrics.linkedinSessionPaused ? 'Session paused' : 'Attention needed';
  const scheduleProblems: string[] = [];
  if (schedule) {
    const windowProblem = validateActiveWindow(schedule.activeHoursStart, schedule.activeHoursEnd);
    if (windowProblem) scheduleProblems.push(windowProblem);
    if (schedule.rampStartLimit > schedule.rampMaximum) scheduleProblems.push('The Day 1 limit cannot exceed the maximum.');
    if (schedule.rampMaximum < 1 || schedule.rampMaximum > LINKEDIN_HARD_DAILY_CEILING) scheduleProblems.push(`The maximum must be between 1 and ${LINKEDIN_HARD_DAILY_CEILING}.`);
  }

  return (
    <>
      <PageHeader
        title={campaign.name}
        description={`Existing LinkedIn connections · conversation-first · ${describeActiveWindow(campaign.activeHoursStart, campaign.activeHoursEnd, campaign.businessTimezone)}`}
        actions={
          <div className="btn-row">
            <Link to="/campaigns" className="btn small">
              All campaigns
            </Link>
            {campaign.status === 'DRAFT' && (
              <button className="btn primary" onClick={() => setAction('start')} disabled={lifecycleBusy}>
                {metrics.transitionInProgress ? 'Checking LinkedIn…' : 'Start Campaign'}
              </button>
            )}
            {campaign.status === 'RUNNING' && (
              <button className="btn" onClick={() => setAction('pause')} disabled={busy}>
                Pause Campaign
              </button>
            )}
            {(campaign.status === 'PAUSED' || campaign.status === 'SAFETY_STOPPED') && (
              <button className="btn primary" onClick={() => setAction('resume')} disabled={lifecycleBusy}>
                {metrics.transitionInProgress ? 'Checking LinkedIn…' : 'Resume Campaign'}
              </button>
            )}
            {campaign.status !== 'COMPLETED' && campaign.status !== 'STOPPED' && (
              <button className="btn" onClick={openSchedule} disabled={busy}>
                Edit Schedule
              </button>
            )}
          </div>
        }
      />

      <div className={`campaign-banner ${campaignStatusKind(campaign.status)}`}>
        <div className="campaign-banner-status">
          <Badge kind={campaignStatusKind(campaign.status)}>{CAMPAIGN_STATUS_LABEL[campaign.status].toUpperCase()}</Badge>
          <span className="muted">
            {campaign.status === 'RUNNING' && (metrics.withinActiveHours ? 'Inside active hours - sending at a natural pace.' : `Outside active hours - next window opens ${metrics.nextEligibleSendAt ? fmtTime(metrics.nextEligibleSendAt) : 'later'}.`)}
            {campaign.status === 'PAUSED' && `Paused ${fmtTime(campaign.pausedAt)}. Nothing is sent while paused.`}
            {campaign.status === 'DRAFT' && 'Not started yet. Nothing is sent until you press Start.'}
            {campaign.status === 'SAFETY_STOPPED' && 'Stopped automatically to protect the LinkedIn account.'}
            {(campaign.status === 'COMPLETED' || campaign.status === 'STOPPED') && `Ended ${fmtTime(campaign.completedAt)}.`}
          </span>
        </div>
        <div className="campaign-banner-health">
          <span>
            LinkedIn <Badge kind={linkedinKind(metrics.linkedinState)}>{metrics.linkedinState}</Badge>
          </span>
          <span>
            Safety <Badge kind={safetyOk ? 'success' : 'warning'}>{safetyLabel}</Badge>
          </span>
        </div>
      </div>
      {campaign.status === 'SAFETY_STOPPED' && campaign.safetyStopReason && <Alert kind="error" message={`Safety stop: ${campaign.safetyStopReason} Resolve it in the LinkedIn browser, check the connection from the Dashboard, then resume.`} />}
      {metrics.schedulerHalted && (
        <Alert
          kind="error"
          message={`Automatic sending is halted${metrics.schedulerHaltedAt ? ` since ${fmtTime(metrics.schedulerHaltedAt)}` : ''}: ${metrics.schedulerHaltReason ?? 'reason not recorded.'} Resolve it, then clear the halt from the Conversations page.`}
        />
      )}
      {notice && <Alert kind={notice.kind} message={notice.message} />}
      {metrics.sending && <SendingStatusPanel status={metrics.sending} running={campaign.status === 'RUNNING'} />}

      <div className="stat-grid">
        <StatCard label="Sent today" value={`${metrics.sentToday} / ${metrics.dailyLimit}`} hint={`${metrics.remainingToday} remaining · ramp day ${metrics.currentRampDay}`} />
        <StatCard label="First messages today" value={metrics.firstMessagesSentToday} hint={`${metrics.followUpsSentToday} follow-ups today`} />
        <StatCard label="Replies" value={metrics.replies} hint={`${metrics.pendingApprovals} waiting for you`} />
        <StatCard label="Queued" value={metrics.queued} hint={`${metrics.queuedFirstMessages} first message${metrics.queuedFirstMessages === 1 ? '' : 's'} · ${metrics.queuedFollowUps} follow-up${metrics.queuedFollowUps === 1 ? '' : 's'} · ${metrics.states.ELIGIBLE} eligible, not drafted yet`} />
        <StatCard label="Waiting for approval" value={metrics.states.WAITING_FOR_APPROVAL} hint={`${metrics.followUpsAwaitingApproval} follow-up draft${metrics.followUpsAwaitingApproval === 1 ? '' : 's'} · ${metrics.states.WAITING_FOR_APPROVAL - metrics.followUpsAwaitingApproval} replies to handle`} />
        <StatCard label="Waiting for reply" value={metrics.states.WAITING_FOR_REPLY} hint={metrics.autoSendFollowUps ? 'Auto-send no-reply follow-ups: ON' : 'Auto-send no-reply follow-ups: OFF'} />
        <StatCard label="Opted out" value={metrics.optedOut} hint="Never contacted again" />
        <StatCard label="Needs review" value={metrics.needsReview} />
        <StatCard label="Last sent" value={fmtTime(metrics.lastSentAt)} />
        <StatCard
          label="Next eligible send"
          value={campaign.status !== 'RUNNING' ? '—' : metrics.sending ? (metrics.sending.nextEligibleSendAt ? fmtTime(metrics.sending.nextEligibleSendAt) : metrics.sending.canSendNow ? 'Now' : 'Waiting') : fmtTime(metrics.nextEligibleSendAt)}
          hint={metrics.sending && campaign.status === 'RUNNING' ? metrics.sending.waitingReason : describeActiveWindow(campaign.activeHoursStart, campaign.activeHoursEnd, campaign.businessTimezone)}
        />
      </div>

      <Panel
        title="Prospects"
        hint={`${metrics.audienceCount} in this campaign · ${metrics.campaignConfirmedSends} message(s) sent by it so far`}
        actions={
          <div className="btn-row">
            <select className="select" value={filter} onChange={(e) => setFilter(e.target.value as CampaignProspectState | '')}>
              <option value="">All states</option>
              {STATE_FILTERS.map((s) => (
                <option key={s} value={s}>
                  {PROSPECT_STATE_LABEL[s]} ({metrics.states[s]})
                </option>
              ))}
            </select>
            <button className="btn small" onClick={() => void refreshAudience()} disabled={busy}>
              Refresh audience
            </button>
          </div>
        }
      >
        {members.length === 0 && <p className="muted">No prospects in this view.</p>}
        {members.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Title</th>
                  <th>State</th>
                  <th>Why</th>
                </tr>
              </thead>
              <tbody>
                {members.map((m) => (
                  <tr key={m.prospectId}>
                    <td>
                      {m.prospect ? (
                        <Link className="table-link" to={`/linkedin/conversations?prospect=${m.prospectId}`}>
                          {m.prospect.fullName}
                        </Link>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="muted">{m.prospect?.jobTitle || '—'}</td>
                    <td>
                      <Badge kind={prospectStateKind(m.state)}>{PROSPECT_STATE_LABEL[m.state]}</Badge>
                    </td>
                    <td className="muted small-text">{m.stateReason ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <ConfirmDialog open={action === 'start'} title="Start campaign?" confirmLabel="Start campaign" busy={busy} onConfirm={() => void run()} onCancel={() => setAction(null)}>
        <p>
          Emergency stop: <strong>{metrics.automationPaused ? 'ON - the campaign will be refused; release the stop first' : 'OFF - real messages will be sent'}</strong>
        </p>
        <p>
          LinkedIn is checked first. If it is connected and healthy, <strong>{campaign.name}</strong> begins at Day 1 of its ramp ({campaign.rampEnabled ? campaign.rampStartLimit : campaign.rampMaximum} per day) and sends gradually within {describeActiveWindow(campaign.activeHoursStart, campaign.activeHoursEnd, campaign.businessTimezone)}.
          {campaign.autoSendFirstMessage ? ' First messages are sent automatically.' : ' Auto-send is off: drafts wait for you to press Send Now.'}
          {campaign.requireApprovalAfterFirstMessage ? ' Follow-up drafts require your approval.' : ' Eligible no-reply follow-ups are sent automatically.'}
        </p>
      </ConfirmDialog>
      <ConfirmDialog open={action === 'pause'} title="Pause campaign?" confirmLabel="Pause" busy={busy} onConfirm={() => void run()} onCancel={() => setAction(null)}>
        <p>Sending stops immediately. Queued prospects and progress are kept, and replies you still need to approve stay where they are.</p>
      </ConfirmDialog>
      <ConfirmDialog open={action === 'resume'} title="Resume campaign?" confirmLabel="Resume" busy={busy} onConfirm={() => void run()} onCancel={() => setAction(null)}>
        <p>
          Emergency stop: <strong>{metrics.automationPaused ? 'ON - the campaign will be refused; release the stop first' : 'OFF - real messages will be sent'}</strong>
        </p>
        <p>LinkedIn is checked first. The campaign then continues at its normal pace - there is no catch-up burst for the time it was {campaign.status === 'SAFETY_STOPPED' ? 'stopped' : 'paused'}.</p>
      </ConfirmDialog>
      <ConfirmDialog open={action === 'schedule' && schedule !== null} title="Edit schedule" confirmLabel="Save schedule" busy={busy} onConfirm={() => void run()} onCancel={() => setAction(null)}>
        {schedule && (
          <>
            {campaign.status === 'RUNNING' && <Alert kind="warning" message="These changes affect future sends." />}
            <div className="form-grid">
              <Field label="Business timezone" htmlFor="s-tz">
                <input id="s-tz" className="input" list="s-tz-options" value={schedule.businessTimezone} onChange={(e) => setSchedule({ ...schedule, businessTimezone: e.target.value })} />
                <datalist id="s-tz-options">
                  {TIMEZONE_OPTIONS.map((tz) => (
                    <option key={tz} value={tz} />
                  ))}
                </datalist>
              </Field>
              <div />
              <Field label="Active hours start" htmlFor="s-start">
                <TextInput id="s-start" type="time" value={schedule.activeHoursStart} onChange={(v) => setSchedule({ ...schedule, activeHoursStart: v })} />
              </Field>
              <Field label="Active hours end" htmlFor="s-end" help={isOvernightWindow(schedule.activeHoursStart, schedule.activeHoursEnd) ? `Overnight window: active from ${schedule.activeHoursStart} until ${schedule.activeHoursEnd} the next day (${schedule.businessTimezone}).` : 'An end earlier than the start makes an overnight window (e.g. 18:00 to 01:00).'}>
                <TextInput id="s-end" type="time" value={schedule.activeHoursEnd} onChange={(v) => setSchedule({ ...schedule, activeHoursEnd: v })} />
              </Field>
              <Field label="Daily ramp" span2>
                <Toggle id="s-ramp" label="Ramp up gradually" checked={schedule.rampEnabled} onChange={(v) => setSchedule({ ...schedule, rampEnabled: v })} />
              </Field>
              <Field label="Day 1 limit" htmlFor="s-d1">
                <NumberInput id="s-d1" value={schedule.rampStartLimit} onChange={(v) => setSchedule({ ...schedule, rampStartLimit: v })} min={0} max={LINKEDIN_HARD_DAILY_CEILING} disabled={!schedule.rampEnabled} />
              </Field>
              <Field label="Daily increase" htmlFor="s-inc">
                <NumberInput id="s-inc" value={schedule.rampDailyIncrement} onChange={(v) => setSchedule({ ...schedule, rampDailyIncrement: v })} min={0} max={LINKEDIN_HARD_DAILY_CEILING} disabled={!schedule.rampEnabled} />
              </Field>
              <Field label="Maximum per day" htmlFor="s-max">
                <NumberInput id="s-max" value={schedule.rampMaximum} onChange={(v) => setSchedule({ ...schedule, rampMaximum: v })} min={1} max={LINKEDIN_HARD_DAILY_CEILING} />
              </Field>
              <Field label="Sending" span2>
                <Toggle id="s-auto" label="Send first messages automatically" checked={schedule.autoSendFirstMessage} onChange={(v) => setSchedule({ ...schedule, autoSendFirstMessage: v })} />
              </Field>
              <Field label="Auto-send no-reply follow-ups" span2>
                <Toggle
                  id="s-auto-followups"
                  label={schedule.autoSendFollowUps ? 'ON' : 'OFF'}
                  checked={schedule.autoSendFollowUps}
                  onChange={(v) => setSchedule({ ...schedule, autoSendFollowUps: v })}
                  help={schedule.autoSendFollowUps ? 'Automatically sends eligible follow-ups to contacts who have not replied. Replies still require handling. Only contacts you messaged who never answered are followed up, at most 2 times, 72 h apart, after a live re-check of the conversation.' : 'Follow-up drafts require approval before sending.'}
                />
              </Field>
            </div>
            {scheduleProblems.length > 0 && <Alert kind="warning" message={scheduleProblems.join(' ')} />}
            <p className="muted small-text">If the new hours put the campaign outside its window, it stays running and simply waits for the next eligible time. Nothing is ever changed automatically to get around the window.</p>
          </>
        )}
      </ConfirmDialog>
    </>
  );
}

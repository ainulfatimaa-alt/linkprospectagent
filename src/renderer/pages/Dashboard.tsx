import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { PageHeader } from '../components/layout/PageHeader';
import { Panel } from '../components/layout/Panel';
import { StatCard } from '../components/cards/StatCard';
import { Alert } from '../components/feedback/Alert';
import { ActivityTable } from '../components/tables/ActivityTable';
import { useAsync } from '../components/feedback/useAsync';
import { getApi, unwrap, errorMessage } from '../api/client';
import { LinkedInIndicator } from '../components/linkedin/LinkedInIndicator';
import { SocialConnections } from '../components/social/SocialConnections';
import { EMPTY_FILTER, toLeadFilter } from '../components/discovery/LeadFilterBar';
import { fmtTime } from '../components/campaigns/campaign-labels';
import { SOCIAL_PLATFORMS, SOCIAL_PLATFORM_LABEL } from '../../shared/types/social';
import { RESEARCH_RUN_STATUS_LABEL } from '../../shared/types/research';

async function loadDashboard() {
  const api = getApi();
  const [summary, errors, ramp, linkedin, campaigns, scheduler, approvals, discovery, social, research] = await Promise.all([
    unwrap(api.dashboard.getSummary()),
    unwrap(api.activity.list({ limit: 5, severity: 'error' })),
    unwrap(api.settings.getRampStatus()),
    unwrap(api.linkedin.getStatus()),
    unwrap(api.campaigns.list()),
    unwrap(api.scheduler.getStatus()),
    unwrap(api.approvals.stats()),
    unwrap(api.discovery.overview()),
    unwrap(api.social.connections()),
    unwrap(api.research.overview())
  ]);
  const live = campaigns.find((c) => c.status === 'RUNNING') ?? campaigns.find((c) => c.status === 'PAUSED' || c.status === 'SAFETY_STOPPED') ?? null;
  const metrics = live ? await unwrap(api.campaigns.getMetrics(live.id)) : null;
  return { summary, errors: errors.items, ramp, linkedin, live, metrics, scheduler, approvals, discovery, social, research };
}

/**
 * The client's home screen: LinkedIn outreach at a glance (with the real
 * reason when nothing is going out), today's leads, the social accounts and
 * the everyday actions. Technical configuration lives on the other pages.
 */
export function Dashboard(): JSX.Element {
  const { data, loading, error, reload } = useAsync(loadDashboard);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);
  const [prompt, setPrompt] = useState('');
  const navigate = useNavigate();
  const sending = data?.metrics?.sending ?? null;
  const lastResearch = data?.research.runs.find((r) => r.status !== 'draft' && r.status !== 'awaiting_review' && r.status !== 'running') ?? null;
  const awaitingResearch = data?.research.runs.filter((r) => r.status === 'awaiting_review').length ?? 0;

  const exportToday = async (): Promise<void> => {
    try {
      const r = await unwrap(getApi().reports.exportExcel(toLeadFilter({ ...EMPTY_FILTER, preset: 'today', dateField: 'discovered' })));
      if (r.saved && r.counts) setNotice({ kind: 'success', message: `Saved ${r.path}: ${r.counts.realEstate} property lead(s), ${r.counts.businesses} new business(es).` });
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  };

  return (
    <>
      <PageHeader
        title="Dashboard"
        description={data ? `Business day ${data.summary.businessDate} (${data.ramp.businessTimezone}). Scheduled work runs only while this app is open.` : 'Overview'}
        actions={
          <button className="btn small" onClick={() => void reload()} disabled={loading}>
            Refresh
          </button>
        }
      />
      {error && <Alert kind="error" message={error} />}
      {notice && <Alert kind={notice.kind} message={notice.message} />}
      {loading && !data && <div className="loading">Loading dashboard...</div>}
      {data && (
        <>
          <Panel title="Quick actions">
            <div className="btn-row">
              <Link className="btn primary" to="/research">
                Start AI Research
              </Link>
              <Link className="btn" to="/leads/real-estate">
                View Real Estate Leads
              </Link>
              <Link className="btn" to="/leads/new-business">
                View New Business Leads
              </Link>
              <Link className="btn" to="/approvals">
                Review Approvals{data.approvals.pending ? ` (${data.approvals.pending})` : ''}
              </Link>
              <button className="btn" onClick={() => void exportToday()}>
                Export Excel
              </button>
            </div>
          </Panel>

          <Panel title="LinkedIn" actions={data.live ? <Link className="btn small" to={`/campaigns/${data.live.id}`}>Open campaign</Link> : undefined}>
            <LinkedInIndicator status={data.linkedin} />
            {data.scheduler.haltedReason && <Alert kind="error" message={`Automatic sending is HALTED: ${data.scheduler.haltedReason} Clear it on the Conversations page after resolving.`} />}
            {sending && data.live?.status === 'RUNNING' && !sending.canSendNow && <Alert kind="warning" message={`Not sending right now: ${sending.waitingReason}`} />}
            <div className="stat-grid">
              <StatCard label="Campaign" value={data.live ? data.live.status : 'none'} hint={data.live ? data.live.name : 'Create one on the Campaigns page'} />
              <StatCard label="LinkedIn" value={data.linkedin.state === 'CONNECTED' ? 'Connected' : data.linkedin.state} hint={data.linkedin.browserOpen ? 'browser open' : 'browser closed'} />
              <StatCard label="Sent today" value={`${data.ramp.messagesSentToday} / ${data.ramp.dailyMessageLimit}`} hint="daily limit for all outbound messages" />
              <StatCard label="First messages today" value={data.ramp.firstMessagesSentToday} />
              <StatCard label="Follow-ups today" value={data.ramp.followUpsSentToday} />
              <StatCard label="Approved replies today" value={sending?.approvedRepliesSentToday ?? 0} />
              <StatCard label="Replies awaiting approval" value={data.approvals.pending} hint={`${data.approvals.queued} approved, queued to send`} />
              <StatCard label="Eligible recipients" value={sending?.eligibleRecipients ?? 0} hint="could be sent to now" />
              <StatCard label="Blocked recipients" value={sending?.blockedRecipients ?? 0} hint="need your review" />
              <StatCard label="In cooldown" value={sending?.coolingDownRecipients ?? 0} hint="stepping aside after a LinkedIn page problem" />
              <StatCard label="Uncertain today" value={data.ramp.messagesUncertainToday} hint="send result could not be confirmed" />
              <StatCard label="Last successful send" value={fmtTime(sending?.lastSuccessfulSendAt ?? data.ramp.lastMessageSentAt)} />
              <StatCard label="Last scheduler check" value={fmtTime(sending?.lastSchedulerCycleAt ?? null)} hint={sending?.lastSchedulerSummary ?? undefined} />
              <StatCard
                label="Next eligible send"
                value={data.live?.status !== 'RUNNING' ? '—' : sending ? (sending.nextEligibleSendAt ? fmtTime(sending.nextEligibleSendAt) : sending.canSendNow ? 'Now' : 'Waiting') : '—'}
                hint={data.live?.status === 'RUNNING' ? sending?.waitingReason : 'Campaign not running'}
              />
            </div>
            {sending && <div className="dim" style={{ marginTop: 8 }}>Reason: {sending.waitingReason}</div>}
            {sending?.latestActionableError && <Alert kind="warning" message={`Latest problem: ${sending.latestActionableError}`} />}
          </Panel>

          <Panel title="AI Lead Research" hint="Describe the leads you want in plain words. The next page shows the plan and the sources before anything is read.">
            <textarea className="input" rows={3} style={{ width: '100%' }} aria-label="Research request" placeholder="e.g. Find people in Dubai and Sharjah looking to rent apartments or villas, and new cafés and salons opening across the UAE." value={prompt} onChange={(e) => setPrompt(e.target.value)} />
            <div className="btn-row" style={{ marginTop: 8 }}>
              <button className="btn primary" disabled={!prompt.trim()} onClick={() => navigate(`/research?prompt=${encodeURIComponent(prompt.trim())}`)}>
                Start research
              </button>
              <button className="btn" disabled={!prompt.trim()} onClick={() => navigate(`/research?prompt=${encodeURIComponent(prompt.trim())}&daily=1`)}>
                Save as daily research
              </button>
              <Link className="btn" to="/leads/real-estate">
                View results
              </Link>
            </div>
          </Panel>

          <Panel title="Today's leads" actions={<Link className="btn small" to="/research">AI Lead Research</Link>}>
            {awaitingResearch > 0 && <Alert kind="info" message={`${awaitingResearch} daily research run(s) are prepared and wait for you to review and start them.`} />}
            {SOCIAL_PLATFORMS.filter((p) => data.social.platforms[p].queued > 0 && !data.social.platforms[p].running).map((p) => (
              <Alert key={p} kind="info" message={`${SOCIAL_PLATFORM_LABEL[p]} research is waiting for you on its advanced page. It never runs unattended.`} />
            ))}
            <div className="stat-grid">
              <StatCard label="Real estate leads today" value={data.discovery.counts.propertyLeadsToday} />
              <StatCard label="New business leads today" value={data.discovery.counts.businessLeadsToday} />
              <StatCard label="High priority today" value={data.discovery.counts.highPriorityToday} />
              <StatCard label="Last completed research" value={lastResearch ? `${lastResearch.code} · ${RESEARCH_RUN_STATUS_LABEL[lastResearch.status]}` : '—'} hint={lastResearch ? `${fmtTime(lastResearch.finishedAt)} · ${lastResearch.propertyLeads} property / ${lastResearch.businessLeads} business` : 'No research run yet'} />
              <StatCard label="Research awaiting review" value={awaitingResearch} />
            </div>
          </Panel>

          <Panel title="Social connections" hint="Facebook, Instagram and Reddit are read in your own signed-in browser windows; no API keys are needed.">
            <SocialConnections summary={data.social} compact />
          </Panel>

          {data.errors.length > 0 && (
            <Panel title="Recent errors" hint="Newest first. See the Activity page for details.">
              <ActivityTable items={data.errors} compact />
            </Panel>
          )}
        </>
      )}
    </>
  );
}

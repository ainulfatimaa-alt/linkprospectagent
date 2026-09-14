import { PageHeader } from '../components/layout/PageHeader';
import { Panel } from '../components/layout/Panel';
import { StatCard } from '../components/cards/StatCard';
import { Alert } from '../components/feedback/Alert';
import { ActivityTable } from '../components/tables/ActivityTable';
import { useAsync } from '../components/feedback/useAsync';
import { getApi, unwrap } from '../api/client';
import { LinkedInIndicator } from '../components/linkedin/LinkedInIndicator';

async function loadDashboard() {
  const api = getApi();
  const [summary, activity, ramp, linkedin] = await Promise.all([
    unwrap(api.dashboard.getSummary()),
    unwrap(api.activity.list({ limit: 10 })),
    unwrap(api.settings.getRampStatus()),
    unwrap(api.linkedin.getStatus())
  ]);
  return { summary, activity: activity.items, ramp, linkedin };
}

export function Dashboard(): JSX.Element {
  const { data, loading, error, reload } = useAsync(loadDashboard);

  return (
    <>
      <PageHeader
        title="Dashboard"
        description={data ? `Business day ${data.summary.businessDate} (${data.ramp.businessTimezone})` : 'Overview of all modules'}
        actions={
          <button className="btn small" onClick={() => void reload()} disabled={loading}>
            Refresh
          </button>
        }
      />
      {error && <Alert kind="error" message={error} />}
      {loading && !data && <div className="loading">Loading dashboard...</div>}
      {data && (
        <>
          <LinkedInIndicator status={data.linkedin} />
          <div className="stat-grid">
            <StatCard label="Pending Approvals" value={data.summary.pendingApprovals} hint="Approvals module: later phase" muted />
            <StatCard label="New LinkedIn Replies" value={data.summary.newLinkedInReplies} hint="LinkedIn module: Phase 2" muted />
            <StatCard
              label="Messages Sent Today"
              value={data.summary.messagesSentToday}
              hint={`Limit today: ${data.ramp.dailyMessageLimit} (ramp day ${data.ramp.currentRampDay})`}
            />
            <StatCard
              label="First Messages Sent"
              value={data.summary.firstMessagesSent}
              hint={`Remaining today: ${data.ramp.remainingMessagesToday}`}
            />
            <StatCard label="Posts Drafted" value={data.summary.postsDrafted} hint="Content module: later phase" muted />
            <StatCard label="Posts Published" value={data.summary.postsPublished} hint="Content module: later phase" muted />
            <StatCard label="New UAE Companies" value={data.summary.newUaeCompanies} hint="Intelligence: later phase" muted />
            <StatCard label="New Property Leads" value={data.summary.newPropertyLeads} hint="Intelligence: later phase" muted />
          </div>
          <Panel title="Recent Activity" hint="Newest first. See the Activity page for the full log.">
            <ActivityTable items={data.activity} compact />
          </Panel>
        </>
      )}
    </>
  );
}

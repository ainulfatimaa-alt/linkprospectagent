import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHeader } from '../../components/layout/PageHeader';
import { Panel } from '../../components/layout/Panel';
import { Alert } from '../../components/feedback/Alert';
import { Badge } from '../../components/feedback/Badge';
import { StatCard } from '../../components/cards/StatCard';
import { TextArea } from '../../components/forms/TextArea';
import { getApi, unwrap, errorMessage, ApiError } from '../../api/client';
import { fmtDate } from '../../components/outreach/outreach-labels';
import { SocialConnections, SOCIAL_PAGE } from '../../components/social/SocialConnections';
import type { DiscoveryJob, DiscoveryOverview, DiscoveryPlatform, DiscoverySourceKind, SourceHealth } from '../../../shared/types/discovery';
import { SOCIAL_PLATFORMS, SOCIAL_PLATFORM_LABEL, type SocialConnectionsSummary } from '../../../shared/types/social';

type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; message: string; details?: string[] } | null;

const KIND_LABEL: Record<DiscoverySourceKind, string> = {
  reddit_subreddit: 'Reddit subreddit',
  reddit_search: 'Reddit search',
  facebook_group: 'Facebook group',
  instagram_hashtag: 'Instagram hashtag',
  instagram_account: 'Instagram account',
  manual_import: 'Manual / CSV import'
};

function healthKind(h: SourceHealth): 'success' | 'warning' | 'error' | 'neutral' {
  return h === 'OK' ? 'success' : h === 'NOT_CONFIGURED' || h === 'RATE_LIMITED' || h === 'LOGIN_REQUIRED' || h === 'NOT_ACCESSIBLE' ? 'warning' : h === 'ERROR' || h === 'BLOCKED' ? 'error' : 'neutral';
}

/** Where leads come from: account connections, sources, runs and manual import. Nothing here posts or publishes anything. */
export function Discovery(): JSX.Element {
  const [overview, setOverview] = useState<DiscoveryOverview | null>(null);
  const [jobs, setJobs] = useState<DiscoveryJob[]>([]);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [social, setSocial] = useState<SocialConnectionsSummary | null>(null);
  const [pasteText, setPasteText] = useState('');
  const [pasteUrl, setPasteUrl] = useState('');
  const [pastePlatform, setPastePlatform] = useState<DiscoveryPlatform>('facebook');

  const load = useCallback(async () => {
    try {
      const api = getApi().discovery;
      const [o, j, c] = await Promise.all([unwrap(api.overview()), unwrap(api.listJobs(30)), unwrap(getApi().social.connections())]);
      setOverview(o);
      setJobs(j);
      setSocial(c);
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<Notice>): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      setNotice(await fn());
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err), details: err instanceof ApiError ? err.details : undefined });
    } finally {
      setBusy(false);
      await load();
    }
  };

  const runNow = (): Promise<void> =>
    act(async () => {
      const j = await unwrap(getApi().discovery.runNow());
      return { kind: j.status === 'completed' ? 'success' : 'warning', message: `${j.code} ${j.status}: ${j.classified} waiting post(s) classified, ${j.propertyLeads} property lead(s), ${j.businessLeads} business lead(s)${j.reportPath ? `; report saved to ${j.reportPath}` : ''}.`, details: j.errors };
    });
  const toggle = (id: number, enabled: boolean): Promise<void> => act(async () => (await unwrap(getApi().discovery.updateSource(id, { enabled })), null));
  const remove = (id: number): Promise<void> => act(async () => (await unwrap(getApi().discovery.removeSource(id)), { kind: 'info', message: 'Source removed.' }));
  const importOne = (): Promise<void> =>
    act(async () => {
      const r = await unwrap(getApi().discovery.importPosts([{ platform: pastePlatform, url: pasteUrl.trim() || null, text: pasteText }]));
      setPasteText('');
      setPasteUrl('');
      return { kind: r.imported || r.duplicates ? 'success' : 'warning', message: `Imported ${r.imported} (duplicates ${r.duplicates}, invalid ${r.invalid}): ${r.propertyLeads} property lead(s), ${r.businessLeads} business lead(s).`, details: r.problems };
    });
  const importCsv = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    const text = await file.text();
    await act(async () => {
      const r = await unwrap(getApi().discovery.importCsv(text));
      return { kind: 'success', message: `CSV: ${r.received} row(s), ${r.imported} imported, ${r.duplicates} duplicate, ${r.invalid} invalid -> ${r.propertyLeads} property and ${r.businessLeads} business lead(s).`, details: r.problems.slice(0, 10) };
    });
  };

  const c = overview?.credentials;
  return (
    <>
      <PageHeader
        title="Lead Discovery"
        description="Finds UAE property demand and new business openings in your Facebook groups, Instagram accounts and hashtags, and Reddit communities (researched in your own signed-in browser windows while you watch), and in posts you import."
        actions={
          <button className="btn small" onClick={() => void runNow()} disabled={busy || Boolean(overview?.runningJob)} title="Classifies posts still waiting (for example after an AI outage) and writes today's Excel report. Reads no platform.">
            {overview?.runningJob ? 'Running…' : busy ? 'Working…' : 'Classify waiting posts'}
          </button>
        }
      />
      {notice && <Alert kind={notice.kind} message={notice.message} details={notice.details} />}
      {overview && (
        <>
          <div className="stat-grid">
            <StatCard label="Property leads today" value={overview.counts.propertyLeadsToday} />
            <StatCard label="Business openings today" value={overview.counts.businessLeadsToday} />
            <StatCard label="High priority today" value={overview.counts.highPriorityToday} />
            <StatCard label="Waiting for classification" value={overview.counts.unclassifiedPosts} hint="Classified on the next run" />
            <StatCard label="Next daily queue" value={overview.nextScheduledAt ? fmtDate(overview.nextScheduledAt) : 'off'} hint={overview.nextScheduledAt ? 'Research is queued for you to start' : 'Enable in Settings > Lead discovery'} />
          </div>
          <Panel title="Social accounts" hint="Each platform is researched in its own signed-in browser window (separate profiles, no shared cookies). No API keys, tokens or developer accounts. A closed window shows DISCONNECTED: open it to check the saved sign-in.">
            {social && <SocialConnections summary={social} />}
            <div className="btn-row" style={{ marginTop: 8 }}>
              <Badge kind={c?.groq ? 'success' : 'warning'}>{c?.groq ? 'AI classification: on' : 'AI: off (rules only)'}</Badge>
              <Link className="table-link" to="/settings">AI key in Settings</Link>
            </div>
          </Panel>
          <Panel title="Sources" hint="Add sources on each platform's research page; they are read only during a research run you start there.">
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Source</th>
                    <th>Type</th>
                    <th>Target / keywords</th>
                    <th>Health</th>
                    <th>Last success</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {overview.sources.map((s) => (
                    <tr key={s.id}>
                      <td>{s.name}</td>
                      <td>{KIND_LABEL[s.kind]}</td>
                      <td className="mono">{s.kind === 'manual_import' ? '-' : `${s.target}${s.query ? ` · ${s.query}` : ''}`}</td>
                      <td>
                        <Badge kind={healthKind(s.health)}>{s.health}</Badge>
                        {s.healthDetail && <div className="dim small-text">{s.healthDetail}</div>}
                      </td>
                      <td className="nowrap">{fmtDate(s.lastSuccessAt)}</td>
                      <td className="cell-actions">
                        {s.kind !== 'manual_import' && (
                          <>
                            <button className="btn small" disabled={busy} onClick={() => void toggle(s.id, !s.enabled)}>
                              {s.enabled ? 'Disable' : 'Enable'}
                            </button>
                            <button className="btn small danger" disabled={busy} onClick={() => void remove(s.id)}>
                              Remove
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="btn-row" style={{ marginTop: 12 }}>
              {SOCIAL_PLATFORMS.map((p) => (
                <Link key={p} className="btn small" to={SOCIAL_PAGE[p]}>
                  Add {SOCIAL_PLATFORM_LABEL[p]} sources
                </Link>
              ))}
            </div>
          </Panel>
          <Panel title="Import posts you collected" hint="For WhatsApp groups, Facebook posts outside your configured groups, or any post you can see: paste it here, or upload a CSV with columns text, url, platform, date, author.">
            <div className="form-grid">
              <div className="span-2">
                <TextArea id="paste-text" value={pasteText} onChange={setPasteText} rows={4} placeholder="Paste the post text" />
              </div>
              <input className="input" value={pasteUrl} onChange={(e) => setPasteUrl(e.target.value)} placeholder="Link to the post (recommended)" aria-label="Post link" />
              <select className="select" value={pastePlatform} onChange={(e) => setPastePlatform(e.target.value as DiscoveryPlatform)} aria-label="Platform">
                <option value="facebook">Facebook</option>
                <option value="instagram">Instagram</option>
                <option value="reddit">Reddit</option>
                <option value="manual">Other</option>
              </select>
            </div>
            <div className="btn-row" style={{ marginTop: 8 }}>
              <button className="btn" disabled={busy || pasteText.trim().length < 10} onClick={() => void importOne()}>
                Import post
              </button>
              <label className="btn">
                Upload CSV…
                <input type="file" accept=".csv,text/csv" style={{ display: 'none' }} onChange={(e) => void importCsv(e.target.files?.[0])} />
              </label>
            </div>
          </Panel>
        </>
      )}
      <Panel title="Search history">
        {jobs.length === 0 ? (
          <div className="empty">No discovery runs yet.</div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Started</th>
                  <th>Source</th>
                  <th>Status</th>
                  <th>Retrieved</th>
                  <th>New</th>
                  <th>Duplicates</th>
                  <th>Leads</th>
                  <th>Problems</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((j) => (
                  <tr key={j.id}>
                    <td className="mono">{j.code}</td>
                    <td className="nowrap">{fmtDate(j.startedAt)}</td>
                    <td>{j.trigger === 'import' ? 'import' : typeof j.params.platform === 'string' ? `${SOCIAL_PLATFORM_LABEL[j.params.platform as keyof typeof SOCIAL_PLATFORM_LABEL] ?? j.params.platform} research` : j.params.classifyPendingOnly ? 'daily job' : j.trigger}</td>
                    <td>
                      <Badge kind={j.status === 'completed' ? 'success' : j.status === 'running' ? 'info' : j.status === 'partial' ? 'warning' : 'error'}>{j.status}</Badge>
                    </td>
                    <td>{j.retrieved}</td>
                    <td>{j.newPosts}</td>
                    <td>{j.duplicates}</td>
                    <td>{j.propertyLeads + j.businessLeads}</td>
                    <td className="small-text">{j.errors.slice(0, 2).join(' | ') || '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}

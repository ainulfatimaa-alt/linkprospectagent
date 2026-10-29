import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { PageHeader } from '../../components/layout/PageHeader';
import { Panel } from '../../components/layout/Panel';
import { Alert } from '../../components/feedback/Alert';
import { Badge } from '../../components/feedback/Badge';
import { Field } from '../../components/forms/Field';
import { ListInput } from '../../components/forms/ListInput';
import { NumberInput } from '../../components/forms/NumberInput';
import { TextArea } from '../../components/forms/TextArea';
import { Toggle } from '../../components/forms/Toggle';
import { SOCIAL_PAGE } from '../../components/social/SocialConnections';
import { EMPTY_FILTER, toLeadFilter } from '../../components/discovery/LeadFilterBar';
import { fmtDate } from '../../components/outreach/outreach-labels';
import { getApi, unwrap, errorMessage } from '../../api/client';
import {
  RESEARCH_RUN_STATUS_LABEL,
  SOURCE_ACCESS_LABEL,
  type FacebookGroupGateState,
  type PlatformDiagnostics,
  type PlatformRunOutcome,
  type ResearchOverview,
  type ResearchPlan,
  type ResearchRunDetail,
  type ResearchRunStatus,
  type ResearchRunSource
} from '../../../shared/types/research';
import { RESEARCH_CATEGORIES, RESEARCH_CATEGORY_LABEL, SOCIAL_PLATFORMS, SOCIAL_PLATFORM_LABEL, type SocialConnectionsSummary, type SocialPlatform } from '../../../shared/types/social';

const EXAMPLE =
  'Find UAE people actively looking to buy or rent apartments, villas, offices, or commercial property. Also find restaurants, cafés, spas, salons, clinics, gyms and retail businesses announcing new openings or branches. Focus on Dubai, Abu Dhabi and Sharjah. Use recent posts, show evidence and source links, and avoid advertisements from property agents.';

type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; message: string } | null;

const RUN_KIND: Record<ResearchRunStatus, 'info' | 'warning' | 'error' | 'success' | 'neutral'> = {
  draft: 'info',
  awaiting_review: 'warning',
  running: 'info',
  completed: 'success',
  partial: 'warning',
  restricted: 'error',
  failed: 'error',
  cancelled: 'neutral',
  interrupted: 'warning'
};

const OUTCOME_LABEL: Record<PlatformRunOutcome, string> = {
  completed: 'Completed',
  partial: 'Partial',
  restricted: 'Restricted (security check)',
  failed: 'Failed',
  not_connected: 'Not signed in - not examined',
  no_sources: 'No source selected - not examined',
  skipped: 'Not in plan',
  stopped: 'Stopped',
  pending: 'Waiting',
  running: 'Reading now…'
};

const FB_GATE_LABEL: Record<FacebookGroupGateState, string> = {
  not_required: 'Not in plan',
  ready: 'Ready',
  not_searched: 'Not searched yet',
  searching: 'Searching…',
  needs_selection: 'Select groups',
  none_found: 'No readable group found',
  not_connected: 'Not signed in',
  restricted: 'Stopped by Facebook',
  error: 'Search failed'
};

/**
 * The main lead-research screen: one plain-language request, an editable
 * plan, the sources the app suggests or finds on each platform's own search
 * page, then the existing supervised research in the visible, signed-in
 * windows. Advanced per-platform source lists stay on their own pages.
 */
export function AiResearch(): JSX.Element {
  const [prompt, setPrompt] = useState('');
  const [overview, setOverview] = useState<ResearchOverview | null>(null);
  const [run, setRun] = useState<ResearchRunDetail | null>(null);
  const [plan, setPlan] = useState<ResearchPlan | null>(null);
  const [connections, setConnections] = useState<SocialConnectionsSummary | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const [dailyForm, setDailyForm] = useState<DailyForm | null>(null);

  const load = useCallback(async () => {
    try {
      const api = getApi();
      const [o, c] = await Promise.all([unwrap(api.research.overview()), unwrap(api.social.connections())]);
      setOverview(o);
      setConnections(c);
      const current = o.active ?? null;
      if (current) setRun(current);
      else if (run) {
        const fresh = await unwrap(api.research.get(run.id));
        setRun(fresh);
      }
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  }, [run]);

  useEffect(() => {
    void load();
    const fast = run?.status === 'running' || run?.facebookGate.state === 'searching';
    const timer = window.setInterval(() => void load(), fast ? 3_000 : 15_000);
    return () => window.clearInterval(timer);
  }, [load, run?.status, run?.facebookGate.state]);

  useEffect(() => {
    if (run && (run.status === 'draft' || run.status === 'awaiting_review')) setPlan(run.plan);
  }, [run?.id, run?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const act = async (label: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(label);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setBusy(null);
      void load();
    }
  };

  const prepare = (text = prompt, openDaily = false): Promise<void> =>
    act('prepare', async () => {
      const r = await unwrap(getApi().research.createRun({ prompt: text }));
      setRun(r);
      setPlan(r.plan);
      if (openDaily) setDailyForm(dailyDefaults(r));
      const fbSearch = r.facebookGate.state === 'searching' ? " Facebook's group search is running in the Facebook window; the groups found are listed below for your review." : '';
      setNotice({ kind: 'info', message: `Research ${r.code} is prepared.${fbSearch} Check the plan and the sources, then press "Start research now".` });
    });

  // A request typed on the Dashboard arrives as ?prompt=...: prepare its plan straight away (nothing is read yet).
  useEffect(() => {
    const incoming = params.get('prompt');
    if (!incoming) return;
    setPrompt(incoming);
    const daily = params.get('daily') === '1';
    setParams({}, { replace: true });
    void prepare(incoming, daily);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const discoverAll = (): Promise<void> =>
    act('discover-all', async () => {
      if (!run) return;
      const messages: string[] = [];
      for (const p of SOCIAL_PLATFORMS.filter((x) => run.plan.platforms.includes(x))) {
        if (connections?.platforms[p].session.state !== 'CONNECTED') {
          messages.push(`${SOCIAL_PLATFORM_LABEL[p]}: not signed in - connect it to search for sources.`);
          continue;
        }
        const r = await unwrap(getApi().research.discoverSources({ runId: run.id, platform: p }));
        messages.push(`${SOCIAL_PLATFORM_LABEL[p]}: ${r.outcome === 'discovered' ? `${r.added} new source(s)` : r.detail ?? r.outcome}`);
      }
      setRun(await unwrap(getApi().research.get(run.id)));
      setNotice({ kind: 'info', message: messages.join(' · ') || 'No platform to search.' });
    });

  const savePlan = (): Promise<void> =>
    act('plan', async () => {
      if (!run || !plan) return;
      const r = await unwrap(getApi().research.updatePlan({ runId: run.id, plan }));
      setRun(r);
      setNotice({ kind: 'success', message: 'Plan saved.' });
    });

  const discover = (platform: SocialPlatform): Promise<void> =>
    act(`discover-${platform}`, async () => {
      if (!run) return;
      const r = await unwrap(getApi().research.discoverSources({ runId: run.id, platform }));
      setRun(await unwrap(getApi().research.get(run.id)));
      const label = SOCIAL_PLATFORM_LABEL[platform];
      if (r.outcome === 'discovered') setNotice({ kind: 'success', message: `${label}: ${r.added} new source(s) found.${r.detail ? ` ${r.detail}` : ''}` });
      else setNotice({ kind: r.outcome === 'restricted' ? 'error' : 'warning', message: `${label}: ${r.detail ?? 'no sources found.'}` });
    });

  const toggleSource = (s: ResearchRunSource, selected: boolean): Promise<void> =>
    act(`source-${s.id}`, async () => {
      setRun(await unwrap(getApi().research.setSourceSelected({ sourceId: s.id, selected })));
    });

  const start = (skipFacebook = false): Promise<void> =>
    act(skipFacebook ? 'start-without-facebook' : 'start', async () => {
      if (!run) return;
      const r = await unwrap(getApi().research.start({ runId: run.id, skipPlatforms: skipFacebook ? ['facebook'] : undefined }));
      setRun(r);
      if (r.status === 'running') setNotice({ kind: 'info', message: `Research started${skipFacebook ? ' without Facebook' : ''}. Each platform is read in its own visible window, one after another. You can stop at any time.` });
      // Not started: Facebook had no group, so its group search started first.
      else setNotice({ kind: 'warning', message: `Not started yet. ${r.facebookGate.message ?? 'Review the Facebook groups, then press Start research now again.'}` });
    });

  const saveDaily = (): Promise<void> =>
    act('daily', async () => {
      if (!run || !dailyForm) return;
      const s = await unwrap(
        getApi().research.saveDaily({ runId: run.id, name: dailyForm.name, dailyTime: dailyForm.time || null, exportFolder: dailyForm.folder || null, platforms: dailyForm.platforms, lookbackDays: dailyForm.lookbackDays })
      );
      setDailyForm(null);
      setNotice({
        kind: 'success',
        message: `Saved "${s.name}" as daily research. Every day at ${s.dailyTime ?? 'the daily time in Settings'} a run is PREPARED with these sources and waits for you to review and start it${s.exportFolder ? `; after you complete it, the day's Excel is saved to ${s.exportFolder}` : ''}. Scheduled work only happens while the app is open.`
      });
    });

  const chooseFolder = async (): Promise<void> => {
    try {
      const folder = await unwrap(getApi().research.chooseFolder());
      if (folder && dailyForm) setDailyForm({ ...dailyForm, folder });
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  };

  const exportToday = (): Promise<void> =>
    act('export', async () => {
      const r = await unwrap(getApi().reports.exportExcel(toLeadFilter({ ...EMPTY_FILTER, preset: 'today', dateField: 'discovered' })));
      if (r.saved && r.counts) setNotice({ kind: 'success', message: `Saved ${r.path}: ${r.counts.realEstate} property lead(s), ${r.counts.businesses} new business(es).` });
    });

  const editable = run !== null && (run.status === 'draft' || run.status === 'awaiting_review');
  const running = run?.status === 'running';
  const selectedCount = run ? run.sources.filter((s) => s.selected && run.plan.platforms.includes(s.platform)).length : 0;
  const pendingDaily = overview?.runs.filter((r) => r.status === 'awaiting_review') ?? [];
  const fbGate = run?.facebookGate ?? null;
  const fbSearching = fbGate?.state === 'searching';
  const fbConnected = connections?.platforms.facebook.session.state === 'CONNECTED';
  // Facebook in the plan with nothing to read: Start searches first (not_searched) or needs the operator's choice.
  const fbNeedsChoice = editable && fbGate !== null && fbGate.state !== 'ready' && fbGate.state !== 'not_required';
  const fbBlocksStart = fbNeedsChoice && fbGate.state !== 'not_searched';
  const notExamined = run && editable ? run.plan.platforms.filter((p) => run.sources.filter((s) => s.platform === p && s.selected).length === 0) : [];

  return (
    <>
      <PageHeader title="AI Lead Research" description="Describe the leads you want. The app plans the search, suggests sources on Facebook, Instagram and Reddit, and collects real posts with evidence and source links." />
      {notice && <Alert kind={notice.kind} message={notice.message} />}
      {pendingDaily.length > 0 && !running && (
        <Alert kind="warning" message={`${pendingDaily.length} daily research run(s) wait for your review: ${pendingDaily.map((r) => r.code).join(', ')}. Open one below and press Start.`} />
      )}

      <Panel title="What leads do you want to find today?">
        <TextArea id="ai-prompt" value={prompt} onChange={setPrompt} rows={5} placeholder={EXAMPLE} disabled={running} />
        <div className="btn-row" style={{ marginTop: 10 }}>
          <button className="btn primary" disabled={!prompt.trim() || busy !== null || running} onClick={() => void prepare()}>
            {busy === 'prepare' ? 'Preparing…' : 'Start research'}
          </button>
          {!prompt.trim() && (
            <button className="btn" onClick={() => setPrompt(EXAMPLE)} disabled={running}>
              Use the example
            </button>
          )}
          <button className="btn" disabled={!run || busy !== null} onClick={() => run && setDailyForm(dailyForm ? null : dailyDefaults(run))}>
            Save as daily research
          </button>
          <Link className="btn" to="/leads/real-estate">
            View results
          </Link>
          <button className="btn" disabled={busy !== null} onClick={() => void exportToday()}>
            {busy === 'export' ? 'Building…' : "Export today's Excel"}
          </button>
        </div>
        <p className="muted small-text">Nothing is posted, liked, joined or messaged. Private groups are never joined and security checks are never solved: research stops and tells you.</p>
      </Panel>

      {run && dailyForm && (
        <Panel title="Save as daily research" hint="Each day the app PREPARES a run with this request and the sources you selected, at the time below, and waits for you to review and start it. Nothing is read unattended, and scheduled work only happens while the app is open.">
          <div className="form-grid">
            <Field label="Name" htmlFor="daily-name">
              <input id="daily-name" className="input" value={dailyForm.name} maxLength={120} onChange={(e) => setDailyForm({ ...dailyForm, name: e.target.value })} />
            </Field>
            <Field label="Prepare every day at (UAE time)" htmlFor="daily-time">
              <input id="daily-time" className="input" type="time" value={dailyForm.time} onChange={(e) => setDailyForm({ ...dailyForm, time: e.target.value })} />
            </Field>
            <Field label="Platforms">
              <div>
                {SOCIAL_PLATFORMS.map((p) => (
                  <Toggle key={p} id={`daily-plat-${p}`} label={SOCIAL_PLATFORM_LABEL[p]} checked={dailyForm.platforms.includes(p)} onChange={(v) => setDailyForm({ ...dailyForm, platforms: v ? [...dailyForm.platforms, p] : dailyForm.platforms.filter((x) => x !== p) })} />
                ))}
              </div>
            </Field>
            <Field label="Posts from" htmlFor="daily-days">
              <select id="daily-days" className="select" value={dailyForm.lookbackDays} onChange={(e) => setDailyForm({ ...dailyForm, lookbackDays: Number(e.target.value) })}>
                <option value={1}>Today only</option>
                <option value={2}>Today and yesterday</option>
                <option value={7}>Last 7 days</option>
                <option value={30}>Last 30 days</option>
              </select>
            </Field>
            <Field label="Save the day's Excel to" span2>
              <div className="btn-row">
                <input className="input" style={{ flex: 1 }} value={dailyForm.folder} placeholder="No automatic file (export from Excel Reports)" readOnly aria-label="Export folder" />
                <button className="btn small" onClick={() => void chooseFolder()}>
                  Choose folder…
                </button>
                {dailyForm.folder && (
                  <button className="btn small" onClick={() => setDailyForm({ ...dailyForm, folder: '' })}>
                    Clear
                  </button>
                )}
              </div>
            </Field>
          </div>
          <div className="btn-row" style={{ marginTop: 10 }}>
            <button className="btn primary" disabled={busy !== null || dailyForm.platforms.length === 0} onClick={() => void saveDaily()}>
              {busy === 'daily' ? 'Saving…' : 'Save daily research'}
            </button>
            <button className="btn" onClick={() => setDailyForm(null)}>
              Cancel
            </button>
          </div>
        </Panel>
      )}

      {run && plan && (
        <Panel
          title={`Research plan · ${run.code}`}
          hint={`${RESEARCH_RUN_STATUS_LABEL[run.status]}${run.trigger === 'daily' ? ' · daily research' : ''}`}
          actions={
            editable ? (
              <button className="btn small" disabled={busy !== null} onClick={() => void savePlan()}>
                {busy === 'plan' ? 'Saving…' : 'Save plan changes'}
              </button>
            ) : undefined
          }
        >
          {plan.notes.length > 0 && (
            <ul className="small-text muted" style={{ marginTop: 0 }}>
              {plan.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
          <div className="form-grid">
            <Field label="Lead types" span2>
              <div className="btn-row" style={{ flexWrap: 'wrap' }}>
                {RESEARCH_CATEGORIES.map((c) => (
                  <Toggle key={c} id={`cat-${c}`} label={RESEARCH_CATEGORY_LABEL[c]} checked={plan.categories.includes(c)} disabled={!editable} onChange={(v) => setPlan({ ...plan, categories: v ? [...plan.categories, c] : plan.categories.filter((x) => x !== c) })} />
                ))}
              </div>
            </Field>
            <Field label="Locations (empty = all UAE)" htmlFor="plan-loc">
              <ListInput id="plan-loc" value={plan.locations} onChange={(v) => setPlan({ ...plan, locations: v })} disabled={!editable} placeholder="Dubai" />
            </Field>
            <Field label="Platforms">
              <div>
                {SOCIAL_PLATFORMS.map((p) => (
                  <Toggle key={p} id={`plat-${p}`} label={SOCIAL_PLATFORM_LABEL[p]} checked={plan.platforms.includes(p)} disabled={!editable} onChange={(v) => setPlan({ ...plan, platforms: v ? [...plan.platforms, p] : plan.platforms.filter((x) => x !== p) })} />
                ))}
              </div>
            </Field>
            <Field label="Posts published in the last (days)" htmlFor="plan-days">
              <div className="btn-row">
                {[
                  [1, 'Today'],
                  [2, 'Since yesterday'],
                  [7, '7 days'],
                  [30, '30 days']
                ].map(([d, label]) => (
                  <button key={d} className={`btn small${plan.lookbackDays === d ? ' primary' : ''}`} disabled={!editable} onClick={() => setPlan({ ...plan, lookbackDays: d as number })}>
                    {label}
                  </button>
                ))}
                <NumberInput id="plan-days" value={plan.lookbackDays} min={1} max={90} disabled={!editable} onChange={(v) => setPlan({ ...plan, lookbackDays: v })} />
              </div>
            </Field>
            <Field label="Minimum relevance (0-100)" htmlFor="plan-rel">
              <NumberInput id="plan-rel" value={plan.minRelevance} min={0} max={100} disabled={!editable} onChange={(v) => setPlan({ ...plan, minRelevance: v })} />
            </Field>
            <Field label="Posts read per source" htmlFor="plan-posts">
              <NumberInput id="plan-posts" value={plan.maxPostsPerSource} min={1} max={100} disabled={!editable} onChange={(v) => setPlan({ ...plan, maxPostsPerSource: v })} />
            </Field>
            <Field label="Facebook group searches" htmlFor="plan-fb">
              <ListInput id="plan-fb" value={plan.searchTerms.facebookGroups} disabled={!editable} onChange={(v) => setPlan({ ...plan, searchTerms: { ...plan.searchTerms, facebookGroups: v } })} />
            </Field>
            <Field label="Instagram hashtags" htmlFor="plan-ig">
              <ListInput id="plan-ig" value={plan.searchTerms.instagramHashtags} disabled={!editable} onChange={(v) => setPlan({ ...plan, searchTerms: { ...plan.searchTerms, instagramHashtags: v } })} />
            </Field>
            <Field label="Reddit communities" htmlFor="plan-rc">
              <ListInput id="plan-rc" value={plan.searchTerms.redditCommunities} disabled={!editable} onChange={(v) => setPlan({ ...plan, searchTerms: { ...plan.searchTerms, redditCommunities: v } })} />
            </Field>
            <Field label="Reddit search phrases" htmlFor="plan-rs">
              <ListInput id="plan-rs" value={plan.searchTerms.redditSearches} disabled={!editable} onChange={(v) => setPlan({ ...plan, searchTerms: { ...plan.searchTerms, redditSearches: v } })} />
            </Field>
          </div>
        </Panel>
      )}

      {run && (
        <Panel
          title="Sources"
          hint={`${selectedCount} selected. Suggested sources come from your request; "Find sources" searches the platform's own pages in its signed-in window.`}
          actions={
            editable ? (
              <div className="btn-row">
                <button className="btn" disabled={busy !== null} onClick={() => void discoverAll()}>
                  {busy === 'discover-all' ? 'Searching…' : 'Find sources on all connected platforms'}
                </button>
                <button className="btn primary" disabled={busy !== null || fbSearching || fbBlocksStart || (selectedCount === 0 && fbGate?.state !== 'not_searched')} onClick={() => void start()}>
                  {busy === 'start' ? 'Starting…' : fbSearching ? 'Searching Facebook groups…' : 'Start research now'}
                </button>
              </div>
            ) : running ? (
              <button className="btn" onClick={() => void act('stop', async () => void (await unwrap(getApi().research.stop())))}>
                Stop research
              </button>
            ) : undefined
          }
        >
          {fbNeedsChoice && fbGate && (
            <div className="callout" style={{ marginBottom: 14, padding: 12, border: '1px solid var(--border, #d0d7de)', borderRadius: 6 }}>
              <strong>Facebook groups</strong> <Badge kind={fbSearching ? 'info' : fbGate.state === 'not_searched' || fbGate.state === 'needs_selection' ? 'warning' : 'error'}>{FB_GATE_LABEL[fbGate.state]}</Badge>
              <p className="small-text" style={{ margin: '4px 0 8px' }}>
                {fbGate.message} You do not need to belong to a group to find it; private groups are listed but never joined. Facebook is never skipped unless you choose to start without it.
              </p>
              <div className="btn-row">
                {fbConnected ? (
                  <button className="btn primary" disabled={busy !== null || fbSearching} onClick={() => void discover('facebook')}>
                    {fbSearching || busy === 'discover-facebook' ? 'Searching Facebook…' : fbGate.state === 'not_searched' ? 'Find Facebook Groups' : 'Search Facebook again'}
                  </button>
                ) : (
                  <Link className="btn primary" to={SOCIAL_PAGE.facebook}>
                    Connect Facebook first
                  </Link>
                )}
                {!fbSearching && run.sources.some((s) => s.selected && s.platform !== 'facebook' && run.plan.platforms.includes(s.platform)) && (
                  <button className="btn" disabled={busy !== null} onClick={() => void start(true)}>
                    {busy === 'start-without-facebook' ? 'Starting…' : 'Start without Facebook'}
                  </button>
                )}
              </div>
            </div>
          )}
          {notExamined.length > 0 && selectedCount > 0 && (
            <Alert kind="warning" message={`No source selected for ${notExamined.map((p) => SOCIAL_PLATFORM_LABEL[p]).join(' and ')}: ${notExamined.length === 1 ? 'it' : 'they'} will be reported "not examined" and the run will be Partial.`} />
          )}
          {SOCIAL_PLATFORMS.filter((p) => run.plan.platforms.includes(p)).map((p) => {
            const session = connections?.platforms[p].session;
            const list = run.sources.filter((s) => s.platform === p);
            const result = run.platformResults.find((r) => r.platform === p);
            return (
              <div key={p} style={{ marginBottom: 18 }}>
                <div className="btn-row" style={{ alignItems: 'center' }}>
                  <strong>{SOCIAL_PLATFORM_LABEL[p]}</strong>
                  <Badge kind={session?.state === 'CONNECTED' ? 'success' : session?.state === 'CAPTCHA' || session?.state === 'CHECKPOINT' || session?.state === 'RESTRICTED' ? 'error' : 'warning'}>{session?.state ?? 'UNKNOWN'}</Badge>
                  {result && result.outcome !== 'pending' && <Badge kind={result.outcome === 'completed' ? 'success' : result.outcome === 'running' ? 'info' : 'warning'}>{OUTCOME_LABEL[result.outcome]}</Badge>}
                  {editable && (
                    <button className="btn small" disabled={busy !== null || (p === 'facebook' && fbSearching)} onClick={() => void discover(p)}>
                      {busy === `discover-${p}` || (p === 'facebook' && fbSearching) ? 'Searching…' : p === 'facebook' ? 'Find Facebook Groups' : `Find sources on ${SOCIAL_PLATFORM_LABEL[p]}`}
                    </button>
                  )}
                  {session?.state !== 'CONNECTED' && (
                    <Link className="btn small" to={SOCIAL_PAGE[p]}>
                      Connect {SOCIAL_PLATFORM_LABEL[p]}
                    </Link>
                  )}
                </div>
                {result?.detail && <p className="muted small-text">{result.detail}</p>}
                {list.length === 0 ? (
                  <p className="muted small-text">{p === 'facebook' ? 'No groups yet. Sign in to Facebook, then press "Find Facebook Groups".' : 'No sources yet.'}</p>
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Use</th>
                          <th>Source</th>
                          <th>Access</th>
                          <th>Relevance</th>
                          <th>Why</th>
                        </tr>
                      </thead>
                      <tbody>
                        {list.map((s) => {
                          const blocked = s.access === 'PRIVATE' || s.access === 'NOT_ACCESSIBLE';
                          return (
                            <tr key={s.id}>
                              <td>
                                <input type="checkbox" aria-label={`Use ${s.name}`} checked={s.selected} disabled={!editable || blocked || busy !== null} onChange={(e) => void toggleSource(s, e.target.checked)} />
                              </td>
                              <td>
                                <div>{s.name}</div>
                                <div className="muted small-text">{s.url}</div>
                                {s.description && <div className="muted small-text">{s.description}</div>}
                              </td>
                              <td>
                                <Badge kind={blocked ? 'error' : s.access === 'UNKNOWN' ? 'neutral' : 'success'}>{SOURCE_ACCESS_LABEL[s.access]}</Badge>
                                {s.audience && <div className="muted small-text">{s.audience}</div>}
                              </td>
                              <td>{s.relevance}</td>
                              <td className="muted small-text">
                                {s.origin === 'suggested' ? 'Suggested: ' : 'Found: '}
                                {s.reason}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
        </Panel>
      )}

      {run && !editable && (
        <Panel title={`Results · ${run.code}`} hint={`${RESEARCH_RUN_STATUS_LABEL[run.status]}${run.finishedAt ? ` · finished ${fmtDate(run.finishedAt)}` : ''}`}>
          <p>
            <Badge kind={RUN_KIND[run.status]}>{RESEARCH_RUN_STATUS_LABEL[run.status].toUpperCase()}</Badge> {run.propertyLeads} property lead(s) · {run.businessLeads} new business lead(s)
          </p>
          {run.error && run.status !== 'completed' && <Alert kind="warning" message={run.error} />}
          {run.diagnostics.length > 0 && <RunDiagnostics diagnostics={run.diagnostics} />}
          <div className="btn-row">
            <Link className="btn" to="/leads/real-estate">
              Real Estate Leads
            </Link>
            <Link className="btn" to="/leads/new-business">
              New Business Leads
            </Link>
            <button className="btn" onClick={() => setRun(null)}>
              New research
            </button>
          </div>
        </Panel>
      )}

      {overview && overview.saved.length > 0 && (
        <Panel title="Daily research" hint="Each day a run is prepared from yesterday's selected sources and waits for you. Reading happens only when you press Start, in the visible windows, while the app is open.">
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Daily</th>
                  <th>Prepared at</th>
                  <th>Platforms</th>
                  <th>Excel folder</th>
                  <th>Last prepared</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {overview.saved.map((s) => (
                  <tr key={s.id}>
                    <td>{s.name}</td>
                    <td>
                      <Toggle id={`saved-${s.id}`} label={s.enabled ? 'On' : 'Off'} checked={s.enabled} onChange={(v) => void act(`saved-${s.id}`, async () => void (await unwrap(getApi().research.setSavedEnabled({ savedId: s.id, enabled: v }))))} />
                    </td>
                    <td>{s.dailyTime ?? 'Settings time'}</td>
                    <td className="small-text">{s.plan.platforms.map((p) => SOCIAL_PLATFORM_LABEL[p]).join(', ')} · {s.plan.lookbackDays} day(s)</td>
                    <td className="small-text muted">{s.exportFolder ?? 'none'}</td>
                    <td className="muted">{s.lastQueuedDate ?? '—'}</td>
                    <td>
                      <button className="btn small" onClick={() => void act(`del-${s.id}`, async () => void (await unwrap(getApi().research.deleteSaved(s.id))))}>
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {overview && overview.runs.length > 0 && (
        <Panel title="Search history">
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Created</th>
                  <th>Request</th>
                  <th>Status</th>
                  <th>Leads</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {overview.runs.map((r) => (
                  <tr key={r.id}>
                    <td>{r.code}</td>
                    <td className="muted">{fmtDate(r.createdAt)}</td>
                    <td className="small-text">{r.prompt.length > 90 ? `${r.prompt.slice(0, 89)}…` : r.prompt}</td>
                    <td>
                      <Badge kind={RUN_KIND[r.status]}>{RESEARCH_RUN_STATUS_LABEL[r.status]}</Badge>
                    </td>
                    <td>
                      {r.propertyLeads} / {r.businessLeads}
                    </td>
                    <td>
                      <button className="btn small" onClick={() => void act(`open-${r.id}`, async () => setRun(await unwrap(getApi().research.get(r.id))))}>
                        Open
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </>
  );
}

interface DailyForm {
  name: string;
  time: string;
  platforms: SocialPlatform[];
  lookbackDays: number;
  folder: string;
}

function dailyDefaults(run: ResearchRunDetail): DailyForm {
  return { name: run.prompt.slice(0, 60), time: '07:00', platforms: [...run.plan.platforms], lookbackDays: run.plan.lookbackDays <= 1 ? 1 : 2, folder: '' };
}

/** POSTS EXAMINED -> RELEVANT POSTS -> VERIFIED / UNVERIFIED LEADS per platform, and why posts were not kept. */
function RunDiagnostics({ diagnostics }: { diagnostics: PlatformDiagnostics[] }): JSX.Element {
  return (
    <div style={{ margin: '10px 0' }}>
      {diagnostics.map((d) => (
        <div key={d.platform} style={{ marginBottom: 14 }}>
          <strong>{SOCIAL_PLATFORM_LABEL[d.platform]}</strong>
          <div className="small-text" style={{ margin: '4px 0' }}>
            {d.postsEncountered} posts examined → {d.postsInDateRange} in the date range → {d.relevantPosts} relevant → <strong>{d.verifiedLeads} verified</strong> / {d.unverifiedLeads} unverified lead(s)
          </div>
          <div className="muted small-text">
            Sources: {d.sourcesSuggested} suggested · {d.sourcesSelected} selected · {d.sourcesExamined} examined · {d.sourcesSkipped} skipped. Posts: {d.postsParsed} new · {d.duplicates} already seen · {d.postsClassified} classified. Not kept: {d.rejectedNotUae} not UAE · {d.rejectedNoSignal} no property/opening words · {d.rejectedCategory} adverts, promotions or other topics · {d.rejectedRelevanceOrScope} below relevance or outside the plan. Leads: {d.propertyLeads} real estate · {d.businessLeads} new business.
          </div>
          {d.restrictions.map((r) => (
            <div key={r} className="small-text" style={{ color: 'var(--warning, #9a6700)' }}>
              {r}
            </div>
          ))}
          {d.errors.map((e) => (
            <div key={e} className="small-text" style={{ color: 'var(--danger, #cf222e)' }}>
              {e}
            </div>
          ))}
          {d.sources.length > 0 && (
            <details>
              <summary className="small-text">Per source</summary>
              <table className="table">
                <thead>
                  <tr>
                    <th>Source</th>
                    <th>Result</th>
                    <th>Seen</th>
                    <th>In range</th>
                    <th>New</th>
                    <th>Duplicates</th>
                    <th>Note</th>
                  </tr>
                </thead>
                <tbody>
                  {d.sources.map((s) => (
                    <tr key={s.name}>
                      <td>{s.name}</td>
                      <td>{s.outcome}</td>
                      <td>{s.postsEncountered}</td>
                      <td>{s.postsInDateRange}</td>
                      <td>{s.newPosts}</td>
                      <td>{s.duplicates}</td>
                      <td className="muted small-text">{s.detail ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
        </div>
      ))}
    </div>
  );
}

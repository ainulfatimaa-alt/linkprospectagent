import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHeader } from '../../components/layout/PageHeader';
import { Panel } from '../../components/layout/Panel';
import { Alert } from '../../components/feedback/Alert';
import { Badge } from '../../components/feedback/Badge';
import { Field } from '../../components/forms/Field';
import { TextArea } from '../../components/forms/TextArea';
import { ListInput } from '../../components/forms/ListInput';
import { NumberInput } from '../../components/forms/NumberInput';
import { Toggle } from '../../components/forms/Toggle';
import { getApi, unwrap, errorMessage, ApiError } from '../../api/client';
import { fmtDate } from '../../components/outreach/outreach-labels';
import type { DiscoverySourceKind, SourceHealth } from '../../../shared/types/discovery';
import {
  RESEARCH_CATEGORIES,
  RESEARCH_CATEGORY_LABEL,
  SOCIAL_PLATFORM_LABEL,
  taskDisplayStatus,
  type ResearchCategory,
  type SocialAccountState,
  type SocialPlatform,
  type SocialResearchOverview,
  type SocialRunDisplayStatus
} from '../../../shared/types/social';
import { RESEARCH_SETTING_LIMITS, researchSettingsOf, researchSettingsUpdate, type PlatformResearchSettings } from '../../../shared/schemas/social-research-settings';

type Notice = { kind: 'success' | 'error' | 'warning' | 'info'; message: string; details?: string[] } | null;
type AddKind = Exclude<DiscoverySourceKind, 'manual_import'>;

interface PageCopy {
  title: string;
  description: string;
  notice: string;
  sourcesTitle: string;
  sourcesHint: string;
  kinds: { kind: AddKind; label: string; placeholder: string }[];
  /** Keywords field for Reddit sources. */
  keywords: boolean;
  maxPostsLabel: string;
  pauseLabel: string;
  pauseHelp: string;
  lookbackHelp: string;
}

const COPY: Record<SocialPlatform, PageCopy> = {
  facebook: {
    title: 'Facebook Groups',
    description: 'Research UAE property demand and new business openings in Facebook groups you choose, in your own signed-in Facebook window, while you watch.',
    notice:
      "No Facebook API, token or developer account is used. Research reads only posts your account can already see, in a visible window, and only when you start it. Nothing is ever posted, sent, liked, joined or requested. Facebook's terms restrict automated collection: use this only in groups and in ways you are allowed to.",
    sourcesTitle: 'Groups',
    sourcesHint: 'Groups you are already a member of (or public groups). LinkProspect never joins groups or reads member lists.',
    kinds: [{ kind: 'facebook_group', label: 'Group', placeholder: 'https://www.facebook.com/groups/…' }],
    keywords: false,
    maxPostsLabel: 'Posts read per group',
    pauseLabel: 'Pause after each scroll (seconds)',
    pauseHelp: 'Lets the feed load. A fixed pause; nothing is randomized or disguised.',
    lookbackHelp: 'Posts whose date Facebook does not show are kept.'
  },
  instagram: {
    title: 'Instagram',
    description: 'Research new business openings (restaurants, cafés, salons, spas, clinics, gyms, retail, new branches) and UAE property demand on Instagram accounts and hashtags you choose, in your own signed-in Instagram window, while you watch.',
    notice:
      "No Instagram API, token or developer account is used. Research opens only pages your account can already see (public accounts and hashtags, or accounts you follow), in a visible window, and only when you start it. Nothing is ever posted, liked, followed, commented or messaged. Instagram's terms restrict automated collection: use this only in ways you are allowed to.",
    sourcesTitle: 'Accounts and hashtags',
    sourcesHint: 'Business accounts to watch (e.g. malls, food bloggers, developers) and hashtags such as dubaicafe. Private accounts are reported as not accessible; LinkProspect never sends follow requests.',
    kinds: [
      { kind: 'instagram_account', label: 'Account', placeholder: 'username or https://www.instagram.com/username/' },
      { kind: 'instagram_hashtag', label: 'Hashtag', placeholder: 'hashtag without #, e.g. dubaicafe' }
    ],
    keywords: false,
    maxPostsLabel: 'Posts opened per account / hashtag',
    pauseLabel: 'Pause between pages (seconds)',
    pauseHelp: 'Each post is one page load; this fixed pause is waited before each. Nothing is randomized or disguised.',
    lookbackHelp: 'Instagram hashtag pages show popular posts, not the newest: older posts are skipped by this window.'
  },
  reddit: {
    title: 'Reddit',
    description: 'Research UAE buyers, renters, commercial property seekers and new business openings in subreddits and Reddit searches you choose, in your own signed-in Reddit window, while you watch.',
    notice:
      "No Reddit API, app credentials or developer account is used. Research reads only communities your account can already see, in a visible window, and only when you start it. Nothing is ever posted, voted, commented, joined or messaged. Reddit's terms restrict automated collection: use this only in ways you are allowed to.",
    sourcesTitle: 'Subreddits and searches',
    sourcesHint: 'A subreddit (its newest posts, optionally only those matching keywords) or a Reddit-wide keyword search. Private, quarantined and adult-only communities are reported as not accessible and never opened.',
    kinds: [
      { kind: 'reddit_subreddit', label: 'Subreddit', placeholder: 'subreddit, e.g. dubai or r/dubai' },
      { kind: 'reddit_search', label: 'Reddit search', placeholder: 'subreddit (empty = all of Reddit)' }
    ],
    keywords: true,
    maxPostsLabel: 'Posts opened per subreddit / search',
    pauseLabel: 'Pause between pages (seconds)',
    pauseHelp: 'Each listing page and each post is one page load; this fixed pause is waited before each. Nothing is randomized or disguised.',
    lookbackHelp: 'Reddit shows every post date; older posts are not opened.'
  }
};

const KIND_LABEL: Partial<Record<DiscoverySourceKind, string>> = {
  facebook_group: 'Group',
  instagram_account: 'Account',
  instagram_hashtag: 'Hashtag',
  reddit_subreddit: 'Subreddit',
  reddit_search: 'Search'
};

const PROPERTY_CATS = RESEARCH_CATEGORIES.slice(0, 5);
const BUSINESS_CATS = RESEARCH_CATEGORIES.slice(5);

export function stateKind(s: SocialAccountState): 'success' | 'warning' | 'error' | 'neutral' {
  return s === 'CONNECTED' ? 'success' : s === 'CHECKPOINT' || s === 'CAPTCHA' || s === 'TWO_FACTOR' || s === 'RESTRICTED' ? 'error' : s === 'DISCONNECTED' ? 'neutral' : 'warning';
}
function healthKind(h: SourceHealth): 'success' | 'warning' | 'error' | 'neutral' {
  return h === 'OK' ? 'success' : h === 'BLOCKED' || h === 'ERROR' ? 'error' : h === 'UNKNOWN' ? 'neutral' : 'warning';
}
export function runKind(s: SocialRunDisplayStatus): 'success' | 'warning' | 'error' | 'info' | 'neutral' {
  return s === 'COMPLETED' ? 'success' : s === 'PARTIAL' || s === 'DISCONNECTED' ? 'warning' : s === 'FAILED' || s === 'RESTRICTED' || s === 'INTERRUPTED' ? 'error' : s === 'RUNNING' || s === 'AWAITING_USER_REVIEW' ? 'info' : 'neutral';
}

/**
 * Research for one platform in the operator's own signed-in, visible browser
 * window: sign-in, sources, research settings and supervised runs. Runs start
 * only here (the daily schedule just queues them). Same page for Facebook,
 * Instagram and Reddit.
 */
export function SocialResearch({ platform }: { platform: SocialPlatform }): JSX.Element {
  const copy = COPY[platform];
  const label = SOCIAL_PLATFORM_LABEL[platform];
  const limits = RESEARCH_SETTING_LIMITS[platform];
  const [overview, setOverview] = useState<SocialResearchOverview | null>(null);
  const [form, setForm] = useState<PlatformResearchSettings | null>(null);
  const [dailyDiscovery, setDailyDiscovery] = useState<{ enabled: boolean; time: string } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [addKind, setAddKind] = useState<AddKind>(copy.kinds[0].kind);
  const [target, setTarget] = useState('');
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');

  const load = useCallback(
    async (withSettings = false) => {
      try {
        const api = getApi();
        setOverview(await unwrap(api.social.overview(platform)));
        if (withSettings) {
          const s = await unwrap(api.settings.getAll());
          setForm(researchSettingsOf(s, platform));
          setDailyDiscovery({ enabled: s.discoveryEnabled, time: s.discoveryDailyTime });
          setDirty(false);
        }
      } catch (err) {
        setNotice({ kind: 'error', message: errorMessage(err) });
      }
    },
    [platform]
  );

  useEffect(() => {
    void load(true);
  }, [load]);

  // Follow a running research task and the login watcher.
  const live = Boolean(overview?.running || overview?.session.loginInProgress);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [live, load]);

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

  const social = getApi().social;
  const connect = (): Promise<void> =>
    act(async () => ((await unwrap(social.openLogin(platform))).state === 'CONNECTED' ? { kind: 'success', message: `${label} is signed in.` } : { kind: 'info', message: `Sign in to ${label} in the window that opened. This page updates when you are signed in.` }));
  const check = (): Promise<void> =>
    act(async () => {
      const s = await unwrap(social.checkConnection(platform));
      return { kind: s.state === 'CONNECTED' ? 'success' : 'warning', message: `${label}: ${s.state}. ${s.reason}` };
    });
  const closeWindow = (): Promise<void> => act(async () => (await unwrap(social.closeBrowser(platform)), { kind: 'info', message: `${label} window closed. Your sign-in is kept for next time.` }));
  const disconnect = (): Promise<void> => {
    if (!window.confirm(`Disconnect ${label}? The ${label} window closes and LinkProspect's saved ${label} sign-in is removed from this computer. Your ${label} account itself is not changed, and leads already found are kept.`)) return Promise.resolve();
    return act(async () => (await unwrap(social.disconnect(platform)), { kind: 'info', message: `${label} disconnected. Use "Connect ${label}" to sign in again.` }));
  };
  const start = (taskId?: number): Promise<void> =>
    act(async () => {
      const t = await unwrap(social.startResearch(platform, taskId));
      return { kind: 'info', message: `${t.code} started. Watch the ${label} window; you can stop at any time.` };
    });
  const stop = (): Promise<void> => act(async () => (await unwrap(social.stopResearch(platform)), { kind: 'info', message: 'Stopping after the current step…' }));
  const cancel = (taskId: number): Promise<void> => act(async () => (await unwrap(social.cancelTask(platform, taskId)), { kind: 'info', message: 'Queued task cancelled.' }));
  const addSource = (): Promise<void> =>
    act(async () => {
      await unwrap(getApi().discovery.addSource({ kind: addKind, target, query: copy.keywords ? query.trim() || null : null, name: name.trim() || undefined }));
      setTarget('');
      setQuery('');
      setName('');
      return { kind: 'success', message: 'Source added.' };
    });
  const toggleSource = (id: number, enabled: boolean): Promise<void> => act(async () => (await unwrap(getApi().discovery.updateSource(id, { enabled })), null));
  const removeSource = (id: number): Promise<void> => act(async () => (await unwrap(getApi().discovery.removeSource(id)), { kind: 'info', message: 'Source removed. Leads already found are kept.' }));
  const save = (): Promise<void> =>
    act(async () => {
      if (!form) return null;
      await unwrap(getApi().settings.update(researchSettingsUpdate(platform, form)));
      await load(true);
      return { kind: 'success', message: 'Research settings saved.' };
    });

  const set = <K extends keyof PlatformResearchSettings>(key: K, value: PlatformResearchSettings[K]): void => {
    setForm((f) => (f ? { ...f, [key]: value } : f));
    setDirty(true);
  };
  const toggleCategory = (c: ResearchCategory, on: boolean): void => {
    if (!form) return;
    set('categories', on ? [...new Set([...form.categories, c])] : form.categories.filter((x) => x !== c));
  };

  const session = overview?.session;
  const enabledSources = overview?.sources.filter((g) => g.enabled).length ?? 0;
  const canStart = session?.state === 'CONNECTED' && enabledSources > 0 && !overview?.running && !busy;
  const running = overview?.running;
  const kindCopy = copy.kinds.find((k) => k.kind === addKind) ?? copy.kinds[0];
  const canAdd = addKind === 'reddit_search' ? query.trim().length > 0 : target.trim().length > 0;
  const id = (suffix: string): string => `${platform}-${suffix}`;

  return (
    <>
      <PageHeader
        title={copy.title}
        description={copy.description}
        actions={
          <button className="btn primary small" onClick={() => void start()} disabled={!canStart} title={session?.state !== 'CONNECTED' ? `Connect ${label} first` : enabledSources === 0 ? 'Add a source first' : undefined}>
            {running ? 'Research running…' : 'Start research now'}
          </button>
        }
      />
      <Alert kind="info" message={copy.notice} />
      {notice && <Alert kind={notice.kind} message={notice.message} details={notice.details} />}

      <Panel
        title={`${label} sign-in`}
        hint={`A dedicated browser profile used only for this research, separate from your other platforms. You sign in yourself; LinkProspect never sees your password and never solves security checks.`}
        actions={session && <Badge kind={stateKind(session.state)}>{session.state}</Badge>}
      >
        {session && (
          <>
            <p className="dim">{session.reason}</p>
            {session.loginInProgress && <p className="dim">Waiting for you to finish signing in…</p>}
            {session.lastError && <Alert kind="error" message={session.lastError} />}
            <div className="btn-row">
              <button className="btn primary" disabled={busy} onClick={() => void connect()}>
                Connect {label}
              </button>
              <button className="btn" disabled={busy} onClick={() => void check()}>
                Check connection
              </button>
              <button className="btn" disabled={busy || !session.browserOpen} onClick={() => void closeWindow()}>
                Close {label} window
              </button>
              <button className="btn danger" disabled={busy || Boolean(running)} onClick={() => void disconnect()}>
                Disconnect
              </button>
            </div>
            <dl className="kv" style={{ marginTop: 12 }}>
              <dt>Profile folder</dt>
              <dd className="mono">{session.profilePath}</dd>
              <dt>Last checked</dt>
              <dd>{fmtDate(session.lastCheckedAt)}</dd>
              <dt>Last seen signed in</dt>
              <dd>{session.lastConnectedAt ? fmtDate(session.lastConnectedAt) : 'not in this app session'}</dd>
            </dl>
          </>
        )}
      </Panel>

      <Panel title="Research runs" hint="Sources are read one after another in the window. A run is COMPLETED only when every source was read; a security check or limit makes it RESTRICTED, a sign-out DISCONNECTED, and unreadable sources PARTIAL or FAILED.">
        {running && (
          <Alert
            kind="info"
            message={`${running.taskCode}: ${running.phase === 'reading' ? `reading ${running.currentSource ?? '…'}` : running.phase} - source ${Math.min(running.sourcesDone + (running.phase === 'reading' ? 1 : 0), running.sourcesTotal)} of ${running.sourcesTotal}, ${running.postsSeen} post(s) seen${running.stopRequested ? ' - stopping…' : ''}`}
          />
        )}
        <div className="btn-row">
          {running && (
            <button className="btn danger" disabled={busy || running.stopRequested} onClick={() => void stop()}>
              Stop research
            </button>
          )}
        </div>
        {overview && overview.queued.length > 0 && (
          <div className="table-wrap" style={{ marginTop: 8 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Waiting task</th>
                  <th>Status</th>
                  <th>Queued</th>
                  <th>Sources</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {overview.queued.map((t) => (
                  <tr key={t.id}>
                    <td className="mono">
                      {t.code} ({t.trigger})
                    </td>
                    <td>
                      <Badge kind="info">AWAITING_USER_REVIEW</Badge>
                    </td>
                    <td className="nowrap">{fmtDate(t.createdAt)}</td>
                    <td>{t.sourceIds.length}</td>
                    <td className="cell-actions">
                      <button className="btn small primary" disabled={!canStart} onClick={() => void start(t.id)}>
                        Start
                      </button>
                      <button className="btn small" disabled={busy} onClick={() => void cancel(t.id)}>
                        Cancel
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {overview && overview.recent.length > 0 ? (
          <div className="table-wrap" style={{ marginTop: 8 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Started</th>
                  <th>Status</th>
                  <th>Sources read</th>
                  <th>Relevant posts</th>
                  <th>Leads</th>
                  <th>Problems</th>
                </tr>
              </thead>
              <tbody>
                {overview.recent.map((t) => {
                  const shown = taskDisplayStatus(t.status);
                  return (
                    <tr key={t.id}>
                      <td className="mono">
                        {t.code} ({t.trigger})
                      </td>
                      <td className="nowrap">{fmtDate(t.startedAt ?? t.createdAt)}</td>
                      <td>
                        <Badge kind={runKind(shown)}>{shown}</Badge>
                      </td>
                      <td>
                        {t.results.filter((r) => r.outcome === 'OK').length} / {t.results.length || t.sourceIds.length}
                      </td>
                      <td>{t.results.reduce((n, r) => n + r.postsInScope, 0)}</td>
                      <td>{t.propertyLeads + t.businessLeads}</td>
                      <td className="small-text">{t.error ?? (t.results.filter((r) => r.outcome !== 'OK').map((r) => `${r.name}: ${r.outcome}`).join(' | ') || '-')}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          !running && <div className="empty">No research has run yet.</div>
        )}
      </Panel>

      <Panel title={copy.sourcesTitle} hint={copy.sourcesHint}>
        {overview && overview.sources.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Type</th>
                  <th>Target</th>
                  <th>Status</th>
                  <th>Last read</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {overview.sources.map((g) => (
                  <tr key={g.id}>
                    <td>{g.name}</td>
                    <td>{KIND_LABEL[g.kind] ?? g.kind}</td>
                    <td className="mono">
                      {g.target}
                      {g.query ? ` · ${g.query}` : ''}
                    </td>
                    <td>
                      {!g.enabled ? <Badge kind="neutral">disabled</Badge> : <Badge kind={healthKind(g.health)}>{g.health}</Badge>}
                      {g.healthDetail && <div className="dim small-text">{g.healthDetail}</div>}
                    </td>
                    <td className="nowrap">{fmtDate(g.lastSuccessAt)}</td>
                    <td className="cell-actions">
                      <button className="btn small" disabled={busy} onClick={() => void toggleSource(g.id, !g.enabled)}>
                        {g.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button className="btn small danger" disabled={busy} onClick={() => void removeSource(g.id)}>
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="filters" style={{ marginTop: 12 }}>
          {copy.kinds.length > 1 && (
            <select className="select" value={addKind} onChange={(e) => setAddKind(e.target.value as AddKind)} aria-label="Source type">
              {copy.kinds.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.label}
                </option>
              ))}
            </select>
          )}
          <input className="input" value={target} onChange={(e) => setTarget(e.target.value)} placeholder={kindCopy.placeholder} aria-label="Source" />
          {copy.keywords && <input className="input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={addKind === 'reddit_search' ? 'search keywords (required)' : 'keywords (optional)'} aria-label="Keywords" />}
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (optional)" aria-label="Name" />
          <button className="btn" disabled={busy || !canAdd} onClick={() => void addSource()}>
            Add
          </button>
        </div>
      </Panel>

      {form && (
        <Panel
          title="Research settings"
          hint="Only posts inside the date window, matching your keywords and mentioning property or a business are saved. The AI then keeps only leads in your categories and locations, at or above the minimum score; every detail must appear in the post itself."
          actions={
            <button className="btn primary small" disabled={busy || !dirty} onClick={() => void save()}>
              Save settings
            </button>
          }
        >
          <div className="form-grid">
            <Field label="Research instructions" htmlFor={id('instructions')} span2 help="In your own words, e.g. 'Families looking to rent a 2-3 bedroom villa in Dubai, and new cafés or salons opening in Abu Dhabi.' Used to judge relevance only.">
              <TextArea id={id('instructions')} value={form.instructions} onChange={(v) => set('instructions', v)} rows={3} placeholder="What should the research look for?" />
            </Field>
            <Field label="Keywords (one per line)" htmlFor={id('keywords')} help="A post must contain at least one. Leave empty to consider every post with a property or business signal.">
              <ListInput id={id('keywords')} value={form.keywords} onChange={(v) => set('keywords', v)} rows={4} placeholder={'looking for\nrent\nnow open'} />
            </Field>
            <Field label="UAE locations (one per line)" htmlFor={id('locations')} help="Leads that name another location are dropped; leads without a location are kept. Empty = whole UAE.">
              <ListInput id={id('locations')} value={form.locations} onChange={(v) => set('locations', v)} rows={4} placeholder={'Dubai\nAbu Dhabi\nJVC'} />
            </Field>
            <Field label="Real-estate categories" span2>
              <div className="btn-row">
                {PROPERTY_CATS.map((c) => (
                  <label key={c} className="toggle">
                    <input type="checkbox" checked={form.categories.includes(c)} onChange={(e) => toggleCategory(c, e.target.checked)} /> <span>{RESEARCH_CATEGORY_LABEL[c]}</span>
                  </label>
                ))}
              </div>
            </Field>
            <Field label="New-business categories" span2>
              <div className="btn-row">
                {BUSINESS_CATS.map((c) => (
                  <label key={c} className="toggle">
                    <input type="checkbox" checked={form.categories.includes(c)} onChange={(e) => toggleCategory(c, e.target.checked)} /> <span>{RESEARCH_CATEGORY_LABEL[c]}</span>
                  </label>
                ))}
              </div>
            </Field>
            <Field label="Only posts from the last (days)" htmlFor={id('lookback')} help={copy.lookbackHelp}>
              <NumberInput id={id('lookback')} value={form.lookbackDays} min={1} max={limits.lookbackMax} onChange={(v) => set('lookbackDays', v)} />
            </Field>
            <Field label={copy.maxPostsLabel} htmlFor={id('maxPosts')}>
              <NumberInput id={id('maxPosts')} value={form.maxPosts} min={limits.maxPostsMin} max={limits.maxPostsMax} onChange={(v) => set('maxPosts', v)} />
            </Field>
            <Field label={copy.pauseLabel} htmlFor={id('pause')} help={copy.pauseHelp}>
              <NumberInput id={id('pause')} value={form.pauseSeconds} min={limits.pauseMin} max={limits.pauseMax} onChange={(v) => set('pauseSeconds', v)} />
            </Field>
            <Field label="Minimum lead score (0-100)" htmlFor={id('threshold')} help="Leads the AI scores below this are not stored (the post's classification is still kept).">
              <NumberInput id={id('threshold')} value={form.relevanceThreshold} min={0} max={100} onChange={(v) => set('relevanceThreshold', v)} />
            </Field>
            <div className="span-2">
              <Toggle
                id={id('daily')}
                label="Queue a research task every day"
                checked={form.dailyQueue}
                onChange={(v) => set('dailyQueue', v)}
                help={
                  dailyDiscovery?.enabled
                    ? `Queued at the daily discovery time (${dailyDiscovery.time}) and shown as AWAITING_USER_REVIEW. It waits here until you start it; it never runs unattended.`
                    : 'Needs daily discovery to be switched on (Settings > Lead discovery). The task waits here until you start it; it never runs unattended.'
                }
              />
            </div>
          </div>
          <p className="dim small-text">
            AI limits and the high-priority score are shared with the other sources: <Link to="/settings">Settings &gt; Lead discovery</Link>. Leads appear on Property Leads / New Businesses and in the Excel export (platform {label}).
          </p>
        </Panel>
      )}
    </>
  );
}

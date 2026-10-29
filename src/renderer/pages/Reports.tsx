import { useState } from 'react';
import { PageHeader } from '../components/layout/PageHeader';
import { Panel } from '../components/layout/Panel';
import { Alert } from '../components/feedback/Alert';
import { getApi, unwrap, errorMessage } from '../api/client';
import { EMPTY_FILTER, LeadFilterBar, localDate, toLeadFilter, type FilterState } from '../components/discovery/LeadFilterBar';
import type { LeadFilter } from '../../shared/types/discovery';
import type { ReportCountsView } from '../../shared/types/api';

/** Excel export of stored leads (five sheets): one click per common export, plus a filtered custom export. */
export function Reports(): JSX.Element {
  const [filter, setFilter] = useState<FilterState>({ ...EMPTY_FILTER, preset: 'custom', custom: { from: localDate(6), to: localDate(0) } });
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ what: string; path: string; counts: ReportCountsView } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const exportNow = async (what: string, f: LeadFilter): Promise<void> => {
    setBusy(what);
    setError(null);
    setResult(null);
    try {
      if (f.from && f.to && f.from > f.to) throw new Error('The start date is after the end date.');
      const r = await unwrap(getApi().reports.exportExcel(f));
      if (r.saved && r.path && r.counts) setResult({ what, path: r.path, counts: r.counts });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const range = toLeadFilter(filter);
  const btn = (what: string, f: LeadFilter, primary = false): JSX.Element => (
    <button className={`btn${primary ? ' primary' : ''}`} disabled={busy !== null} onClick={() => void exportNow(what, f)}>
      {busy === what ? 'Building…' : what}
    </button>
  );

  return (
    <>
      <PageHeader title="Excel Reports" description="Download your leads as an Excel workbook. Only real, stored leads are exported - an empty period gives empty sheets, never sample rows." />
      {error && <Alert kind="error" message={error} />}
      {result && (
        <Panel title="Saved">
          <Alert
            kind="success"
            message={`${result.what}: ${result.counts.realEstate} real estate lead(s), ${result.counts.businesses} new business lead(s), ${result.counts.highPriority} high priority, ${result.counts.jobs} research run(s). Saved to ${result.path}.`}
          />
          <button className="btn small" onClick={() => void unwrap(getApi().reports.reveal(result.path)).catch((e) => setError(errorMessage(e)))}>
            Show in folder
          </button>
        </Panel>
      )}
      <Panel title="Quick exports" hint="Today = leads found today (UAE time). Each workbook has five sheets: Real Estate Leads, New Business Openings, High Priority Leads, Source Summary and Search History.">
        <div className="btn-row">
          {btn("Export Today's Leads", { from: localDate(0), to: localDate(0), dateField: 'discovered' }, true)}
          {btn('Export Real Estate Leads', { leadTypes: ['property'] })}
          {btn('Export New Business Leads', { leadTypes: ['business'] })}
          {btn('Export All Leads', {})}
        </div>
      </Panel>
      <Panel title="Custom date range" hint="Choose the dates and whether they mean the post's publication date or the date LinkProspect found it. The other filters narrow the export further.">
        <LeadFilterBar value={filter} onChange={setFilter} categories={[]} categoryLabel="All categories" />
        <div className="btn-row" style={{ marginTop: 12 }}>
          {btn('Export Custom Date Range', range, true)}
          {btn('Real estate only', { ...range, leadTypes: ['property'] })}
          {btn('New businesses only', { ...range, leadTypes: ['business'] })}
        </div>
      </Panel>
      <Panel title="Daily reports">
        <div className="dim">
          A saved daily research can save its workbook to a folder you choose (AI Lead Research &gt; Daily research). Automatic workbooks never overwrite an existing file. Scheduled work only happens while the app is open.
        </div>
      </Panel>
    </>
  );
}

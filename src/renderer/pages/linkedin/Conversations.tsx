import { useCallback, useEffect, useState } from 'react';
import { PageHeader } from '../../components/layout/PageHeader';
import { Panel } from '../../components/layout/Panel';
import { Alert } from '../../components/feedback/Alert';
import { ProspectTable } from '../../components/outreach/ProspectTable';
import { ProspectDetailPanel } from '../../components/outreach/ProspectDetailPanel';
import { AddProspectForm } from '../../components/outreach/AddProspectForm';
import { ImportCsvPanel } from '../../components/outreach/ImportCsvPanel';
import { OutreachStatusBar } from '../../components/outreach/OutreachStatusBar';
import { getApi, unwrap, errorMessage } from '../../api/client';
import type { ProspectListResult } from '../../../shared/types/prospect';
import type { ProspectStatus } from '../../../shared/schemas/prospect.schema';
import { PROSPECT_STATUS_LABEL } from '../../components/outreach/outreach-labels';

type Mode = 'none' | 'add' | 'import';

/**
 * Phase 3 - LinkedIn Conversations / Prospects. Manual creation, CSV import,
 * Groq drafting, and the guarded "Send Now" (same path as the scheduler).
 */
export function Conversations(): JSX.Element {
  const [list, setList] = useState<ProspectListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mode, setMode] = useState<Mode>('none');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<ProspectStatus | ''>('');
  const [refreshKey, setRefreshKey] = useState(0);

  const load = useCallback(async () => {
    try {
      const result = await unwrap(getApi().prospects.list({ limit: 500, offset: 0, search: search || undefined, status: status || undefined }));
      setList(result);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [search, status]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // Keep the table in step with the scheduler while the page is open.
  useEffect(() => {
    const id = window.setInterval(() => void load(), 20_000);
    return () => window.clearInterval(id);
  }, [load]);

  const bump = (): void => setRefreshKey((k) => k + 1);

  return (
    <>
      <PageHeader
        title="LinkedIn Conversations"
        description="Prospects, AI-drafted first messages and guarded sending. Every send - manual or scheduled - passes the same 13 pre-send checks."
        actions={
          <>
            <button className="btn" onClick={() => setMode(mode === 'import' ? 'none' : 'import')}>
              Import CSV
            </button>
            <button className="btn primary" onClick={() => setMode(mode === 'add' ? 'none' : 'add')}>
              Add prospect
            </button>
          </>
        }
      />

      <OutreachStatusBar refreshKey={refreshKey} />

      {mode === 'add' && (
        <AddProspectForm
          onCreated={(p) => {
            setMode('none');
            setSelectedId(p.id);
            bump();
          }}
          onCancel={() => setMode('none')}
        />
      )}
      {mode === 'import' && <ImportCsvPanel onImported={bump} onClose={() => setMode('none')} />}

      <div className={`split-layout${selectedId ? ' with-detail' : ''}`}>
        <Panel
          title={`Prospects${list ? ` (${list.total})` : ''}`}
          actions={
            <div className="filters">
              <input className="input" placeholder="Search name, company, title, URL" value={search} onChange={(e) => setSearch(e.target.value)} />
              <select className="select" value={status} onChange={(e) => setStatus(e.target.value as ProspectStatus | '')}>
                <option value="">All statuses</option>
                {(Object.keys(PROSPECT_STATUS_LABEL) as ProspectStatus[]).map((s) => (
                  <option key={s} value={s}>
                    {PROSPECT_STATUS_LABEL[s]}
                  </option>
                ))}
              </select>
            </div>
          }
        >
          {error && <Alert kind="error" message={error} />}
          {!list && !error && <div className="loading">Loading…</div>}
          {list && <ProspectTable items={list.items} selectedId={selectedId} onSelect={setSelectedId} />}
        </Panel>

        {selectedId && <ProspectDetailPanel prospectId={selectedId} onChanged={bump} onClose={() => setSelectedId(null)} />}
      </div>
    </>
  );
}

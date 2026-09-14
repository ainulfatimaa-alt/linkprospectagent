import { useState } from 'react';
import { PageHeader } from '../components/layout/PageHeader';
import { Panel } from '../components/layout/Panel';
import { Alert } from '../components/feedback/Alert';
import { ActivityTable } from '../components/tables/ActivityTable';
import { Select } from '../components/forms/Select';
import { useAsync } from '../components/feedback/useAsync';
import { getApi, unwrap } from '../api/client';
import {
  ActivityCategorySchema,
  ActivitySeveritySchema,
  type ActivityCategory,
  type ActivitySeverity
} from '../../shared/schemas/activity.schema';

type CategoryFilter = ActivityCategory | 'all';
type SeverityFilter = ActivitySeverity | 'all';

const PAGE_SIZE = 100;

export function Activity(): JSX.Element {
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [severity, setSeverity] = useState<SeverityFilter>('all');
  const [page, setPage] = useState(0);

  const { data, loading, error, reload } = useAsync(
    () =>
      unwrap(
        getApi().activity.list({
          limit: PAGE_SIZE,
          offset: page * PAGE_SIZE,
          ...(category !== 'all' ? { category } : {}),
          ...(severity !== 'all' ? { severity } : {})
        })
      ),
    [category, severity, page]
  );

  const totalPages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;

  return (
    <>
      <PageHeader
        title="Activity"
        description="Audit log of everything the agent does. Secrets are never stored here."
        actions={
          <button className="btn small" onClick={() => void reload()} disabled={loading}>
            Refresh
          </button>
        }
      />
      {error && <Alert kind="error" message={error} />}
      <Panel>
        <div className="filters">
          <Select<CategoryFilter>
            id="filter-category"
            value={category}
            options={[
              { value: 'all', label: 'All categories' },
              ...ActivityCategorySchema.options.map((c) => ({ value: c, label: c }))
            ]}
            onChange={(v) => {
              setPage(0);
              setCategory(v);
            }}
          />
          <Select<SeverityFilter>
            id="filter-severity"
            value={severity}
            options={[
              { value: 'all', label: 'All severities' },
              ...ActivitySeveritySchema.options.map((s) => ({ value: s, label: s }))
            ]}
            onChange={(v) => {
              setPage(0);
              setSeverity(v);
            }}
          />
          <span className="dim">{data ? `${data.total} entries` : ''}</span>
          <span style={{ flex: 1 }} />
          <button className="btn small" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
            Previous
          </button>
          <span className="dim">
            Page {page + 1} / {totalPages}
          </span>
          <button className="btn small" disabled={page + 1 >= totalPages} onClick={() => setPage((p) => p + 1)}>
            Next
          </button>
        </div>
        {loading && !data ? <div className="loading">Loading activity...</div> : <ActivityTable items={data?.items ?? []} />}
      </Panel>
    </>
  );
}

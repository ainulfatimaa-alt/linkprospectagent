import { useState } from 'react';
import { getApi, unwrap, errorMessage } from '../../api/client';
import { Alert } from '../feedback/Alert';
import type { DiscoveryPlatform, LeadFilter } from '../../../shared/types/discovery';
import { UNKNOWN, zonedStamp } from '../../../shared/utils/leads';
import { REPORT_TZ, localDate } from './LeadFilterBar';

export const PLATFORM_LABEL: Record<DiscoveryPlatform, string> = { facebook: 'Facebook', instagram: 'Instagram', reddit: 'Reddit', manual: 'Manual import' };

/** "2026-10-26 14:05" in Asia/Dubai, or "Unknown" - a missing publication time is never filled in. */
export function stampText(iso: string | null): string {
  const s = zonedStamp(iso, REPORT_TZ);
  return s.date && s.time ? `${s.date} ${s.time}` : UNKNOWN;
}

export function PublishedCell({ iso }: { iso: string | null }): JSX.Element {
  const s = zonedStamp(iso, REPORT_TZ);
  if (!s.date) return <span className="dim">Unknown</span>;
  const today = s.date === localDate(0);
  return (
    <span className="nowrap" title={s.zone ?? undefined}>
      {s.date} {s.time}
      {today && <span className="dim"> · today</span>}
    </span>
  );
}

export function PostLink({ url }: { url: string | null }): JSX.Element {
  if (!url) return <span className="dim" title="The platform did not give a link to this single post. Group, profile and hashtag pages are never used instead.">No post link</span>;
  return (
    <a href={url} target="_blank" rel="noreferrer">
      Open original post
    </a>
  );
}

export const pct = (c: number | null): string => (c === null ? '-' : `${Math.round(c * 100)}%`);

interface ExportProps {
  kind: 'property' | 'business';
  filter: LeadFilter;
  selectedIds: number[];
}

/** Export selected / filtered / today's leads of one tab. The main process shows the save dialog. */
export function LeadExportBar({ kind, filter, selectedIds }: ExportProps): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; message: string; path?: string } | null>(null);
  const label = kind === 'property' ? 'real-estate' : 'new-business';

  const run = async (f: LeadFilter, what: string): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const r = await unwrap(getApi().reports.exportExcel({ ...f, leadTypes: [kind] }));
      if (r.saved && r.path && r.counts) {
        const n = kind === 'property' ? r.counts.realEstate : r.counts.businesses;
        setNotice({
          kind: 'success',
          message: n === 0 ? `No ${label} leads matched ${what}; the workbook saved to ${r.path} has headers only.` : `Exported ${what}: ${n} ${label} lead(s) saved to ${r.path}.`,
          path: r.path
        });
      }
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="btn-row">
        <button className="btn small" disabled={busy || selectedIds.length === 0} onClick={() => void run({ ids: selectedIds }, `${selectedIds.length} selected`)}>
          Export selected ({selectedIds.length})
        </button>
        <button className="btn small" disabled={busy} onClick={() => void run(filter, 'the filtered list')}>
          Export filtered
        </button>
        <button className="btn small primary" disabled={busy} onClick={() => void run({ from: localDate(0), to: localDate(0), dateField: 'discovered' }, "today's leads")}>
          {busy ? 'Building…' : "Export today's leads"}
        </button>
      </div>
      {notice && (
        <div style={{ marginTop: 8 }}>
          <Alert kind={notice.kind} message={notice.message} />
          {notice.path && (
            <button className="btn small" onClick={() => void unwrap(getApi().reports.reveal(notice.path!)).catch((e) => setNotice({ kind: 'error', message: errorMessage(e) }))}>
              Show in folder
            </button>
          )}
        </div>
      )}
    </div>
  );
}

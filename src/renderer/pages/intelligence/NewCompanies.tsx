import { useCallback, useEffect, useMemo, useState } from 'react';
import { PageHeader } from '../../components/layout/PageHeader';
import { Panel } from '../../components/layout/Panel';
import { Alert } from '../../components/feedback/Alert';
import { Badge } from '../../components/feedback/Badge';
import { getApi, unwrap, errorMessage } from '../../api/client';
import { BUSINESS_CATEGORY_OPTIONS, EMPTY_FILTER, LeadFilterBar, REPORT_TZ, toLeadFilter, verificationKind, type FilterState } from '../../components/discovery/LeadFilterBar';
import { LeadExportBar, PLATFORM_LABEL, PostLink, PublishedCell, pct, stampText } from '../../components/discovery/lead-ui';
import type { BusinessLead, BusinessLeadStatus, OpeningStatus } from '../../../shared/types/discovery';
import { OPENING_STATUS_LABEL, VERIFICATION_LABEL, businessCategoryLabel, zonedStamp } from '../../../shared/utils/leads';

const STATUSES: BusinessLeadStatus[] = ['new', 'reviewed', 'contacted', 'ignored'];

const statusKind = (s: OpeningStatus): 'success' | 'warning' | 'neutral' => (s === 'NEWLY_OPENED' || s === 'NEW_BRANCH' ? 'success' : s === 'COMING_SOON' ? 'neutral' : 'warning');

/** New Business Leads: genuine UAE opening announcements (restaurants, cafés, salons, spas, clinics, gyms, retail, new branches). */
export function NewCompanies(): JSX.Element {
  const [filter, setFilter] = useState<FilterState>(EMPTY_FILTER);
  const [items, setItems] = useState<BusinessLead[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<BusinessLead | null>(null);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);
  const query = useMemo(() => toLeadFilter(filter, 'business'), [filter]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await unwrap(getApi().discovery.businessLeads({ ...query, leadTypes: undefined, limit: 500 }));
      setItems(r.items);
      setTotal(r.total);
      setSelected((s) => (s ? r.items.find((x) => x.id === s.id) ?? null : null));
      setChecked((c) => new Set([...c].filter((id) => r.items.some((x) => x.id === id))));
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    } finally {
      setLoading(false);
    }
  }, [query]);
  useEffect(() => {
    void load();
  }, [load]);

  const setStatus = async (lead: BusinessLead, status: BusinessLeadStatus): Promise<void> => {
    try {
      await unwrap(getApi().discovery.setLeadStatus('business', lead.id, status));
      await load();
    } catch (err) {
      setNotice({ kind: 'error', message: errorMessage(err) });
    }
  };

  const toggle = (id: number): void => setChecked((c) => {
    const n = new Set(c);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });
  const allChecked = items.length > 0 && items.every((l) => checked.has(l.id));

  return (
    <>
      <PageHeader
        title="New Business Leads"
        description="Businesses opening in the UAE, from their own announcements on Facebook, Instagram and Reddit. Ordinary promotions are never counted as openings; an unclear announcement stays 'Possible opening – unverified'."
        actions={<LeadExportBar kind="business" filter={query} selectedIds={[...checked]} />}
      />
      {notice && <Alert kind={notice.kind} message={notice.message} />}
      <Panel title={`New business leads (${total})`} hint="Times are UAE time (Asia/Dubai). 'Published' is when the announcement was posted; 'Found' is when LinkProspect found it." actions={<LeadFilterBar value={filter} onChange={setFilter} categories={BUSINESS_CATEGORY_OPTIONS} categoryLabel="All businesses and statuses" />}>
        <div className={`split-layout${selected ? ' with-detail' : ''}`}>
          <div className="table-wrap">
            {loading && items.length === 0 ? (
              <div className="empty">Loading leads…</div>
            ) : items.length === 0 ? (
              <div className="empty">
                No new business leads for this filter. Try a wider date range, or start an <a href="#/research">AI Lead Research</a> run.
              </div>
            ) : (
              <table className="table prospects">
                <thead>
                  <tr>
                    <th>
                      <input type="checkbox" aria-label="Select all" checked={allChecked} onChange={() => setChecked(allChecked ? new Set() : new Set(items.map((l) => l.id)))} />
                    </th>
                    <th>Lead</th>
                    <th>Business</th>
                    <th>Category</th>
                    <th>Emirate / area</th>
                    <th>Opening status</th>
                    <th>Opening date</th>
                    <th>Platform</th>
                    <th>Published</th>
                    <th>Found</th>
                    <th>Confidence</th>
                    <th>Verification</th>
                    <th>Post</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((b) => (
                    <tr key={b.id} className={selected?.id === b.id ? 'selected' : undefined} onClick={() => setSelected(b)}>
                      <td onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" aria-label={`Select ${b.code}`} checked={checked.has(b.id)} onChange={() => toggle(b.id)} />
                      </td>
                      <td className="mono nowrap">
                        {b.code}
                        {b.highPriority && <div><Badge kind="success">priority</Badge></div>}
                      </td>
                      <td><strong>{b.businessName}</strong></td>
                      <td>{businessCategoryLabel(b)}</td>
                      <td>{[b.city, b.area].filter(Boolean).join(' / ') || <span className="dim">Not stated</span>}</td>
                      <td><Badge kind={statusKind(b.openingStatus)}>{OPENING_STATUS_LABEL[b.openingStatus]}</Badge></td>
                      <td>{b.openingDate ?? <span className="dim">Not stated</span>}</td>
                      <td>{PLATFORM_LABEL[b.platform]}</td>
                      <td><PublishedCell iso={b.postedAt} /></td>
                      <td className="nowrap">{stampText(b.discoveredAt)}</td>
                      <td>{pct(b.confidence)}</td>
                      <td><Badge kind={verificationKind(b.verification)}>{VERIFICATION_LABEL[b.verification]}</Badge></td>
                      <td onClick={(e) => e.stopPropagation()}><PostLink url={b.sourceUrl} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          {selected && <BusinessLeadDetail lead={selected} onClose={() => setSelected(null)} onStatus={(s) => void setStatus(selected, s)} />}
        </div>
      </Panel>
    </>
  );
}

function BusinessLeadDetail({ lead, onClose, onStatus }: { lead: BusinessLead; onClose: () => void; onStatus: (s: BusinessLeadStatus) => void }): JSX.Element {
  const pub = zonedStamp(lead.postedAt, REPORT_TZ);
  return (
    <div className="detail-stack">
      <Panel title={`${lead.code} · ${lead.businessName}`} actions={<button className="btn small" onClick={onClose}>Close</button>}>
        <div className="btn-row" style={{ marginBottom: 8 }}>
          <Badge kind={statusKind(lead.openingStatus)}>{OPENING_STATUS_LABEL[lead.openingStatus]}</Badge>
          <Badge kind={verificationKind(lead.verification)}>{VERIFICATION_LABEL[lead.verification]}</Badge>
          <span className="dim">score {lead.score} · confidence {pct(lead.confidence)}</span>
        </div>
        <h3 style={{ margin: '4px 0 6px' }}>Evidence (quoted from the announcement)</h3>
        <pre className="message-body">{lead.evidence ?? 'No direct quote - review the original post.'}</pre>
        <dl className="kv">
          <dt>Category</dt>
          <dd>{businessCategoryLabel(lead)}</dd>
          <dt>Emirate / area</dt>
          <dd>{[lead.city, lead.area].filter(Boolean).join(' / ') || 'Not stated'}</dd>
          <dt>Opening date</dt>
          <dd>{lead.openingDate ?? 'Not stated in the post'}</dd>
          <dt>Posted by</dt>
          <dd>{lead.author ?? 'Unknown'}</dd>
          <dt>Website</dt>
          <dd>{lead.website ? <a href={lead.website} target="_blank" rel="noreferrer">{lead.website}</a> : 'Not stated'}</dd>
          <dt>Social profile</dt>
          <dd>{lead.socialProfile ? <a href={lead.socialProfile} target="_blank" rel="noreferrer">{lead.socialProfile}</a> : 'Not stated'}</dd>
          <dt>Published</dt>
          <dd>{pub.date ? `${pub.date} ${pub.time} (${pub.zone})` : 'Unknown - the platform did not show when it was posted'}</dd>
          <dt>Found</dt>
          <dd>{stampText(lead.discoveredAt)} (Asia/Dubai)</dd>
          <dt>Platform</dt>
          <dd>{PLATFORM_LABEL[lead.platform]}</dd>
          <dt>Research run</dt>
          <dd>{lead.researchRunCode ?? '-'}</dd>
          <dt>Original post</dt>
          <dd><PostLink url={lead.sourceUrl} /></dd>
        </dl>
        {lead.postText && (
          <>
            <h3 style={{ margin: '12px 0 6px' }}>Original announcement</h3>
            <pre className="message-body">{lead.postText}</pre>
          </>
        )}
        <div className="btn-row" style={{ marginTop: 12 }}>
          <span className="dim">Status:</span>
          <select className="select" value={lead.status} onChange={(e) => onStatus(e.target.value as BusinessLeadStatus)} aria-label="Lead status">
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
      </Panel>
    </div>
  );
}

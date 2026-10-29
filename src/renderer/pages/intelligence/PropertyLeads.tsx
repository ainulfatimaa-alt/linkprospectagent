import { useCallback, useEffect, useMemo, useState } from 'react';
import { PageHeader } from '../../components/layout/PageHeader';
import { Panel } from '../../components/layout/Panel';
import { Alert } from '../../components/feedback/Alert';
import { Badge } from '../../components/feedback/Badge';
import { getApi, unwrap, errorMessage } from '../../api/client';
import { EMPTY_FILTER, LeadFilterBar, PROPERTY_CATEGORY_OPTIONS, toLeadFilter, verificationKind, type FilterState } from '../../components/discovery/LeadFilterBar';
import { LeadExportBar, PLATFORM_LABEL, PostLink, PublishedCell, pct, stampText } from '../../components/discovery/lead-ui';
import type { PropertyLead, PropertyLeadStatus } from '../../../shared/types/discovery';
import { PROPERTY_KIND_LABEL, VERIFICATION_LABEL, propertyLeadKind, zonedStamp } from '../../../shared/utils/leads';
import { REPORT_TZ } from '../../components/discovery/LeadFilterBar';

const STATUSES: PropertyLeadStatus[] = ['new', 'reviewed', 'contacted', 'converted', 'ignored'];

/** Real Estate Leads: people in the UAE looking to buy or rent (never agents' listings). */
export function PropertyLeads(): JSX.Element {
  const [filter, setFilter] = useState<FilterState>(EMPTY_FILTER);
  const [items, setItems] = useState<PropertyLead[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<PropertyLead | null>(null);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [notice, setNotice] = useState<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null);
  const query = useMemo(() => toLeadFilter(filter, 'property'), [filter]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await unwrap(getApi().discovery.propertyLeads({ ...query, leadTypes: undefined, limit: 500 }));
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

  const setStatus = async (lead: PropertyLead, status: PropertyLeadStatus): Promise<void> => {
    try {
      await unwrap(getApi().discovery.setLeadStatus('property', lead.id, status));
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
        title="Real Estate Leads"
        description="People in the UAE asking to buy or rent apartments, villas, offices or commercial property, found in Facebook, Instagram and Reddit posts. Agents' listings are never counted. Every lead quotes its evidence and links to the original post."
        actions={<LeadExportBar kind="property" filter={query} selectedIds={[...checked]} />}
      />
      {notice && <Alert kind={notice.kind} message={notice.message} />}
      <Panel title={`Real estate leads (${total})`} hint="Times are UAE time (Asia/Dubai). 'Published' is when the post was written; 'Found' is when LinkProspect found it." actions={<LeadFilterBar value={filter} onChange={setFilter} categories={PROPERTY_CATEGORY_OPTIONS} categoryLabel="All property categories" />}>
        <div className={`split-layout${selected ? ' with-detail' : ''}`}>
          <div className="table-wrap">
            {loading && items.length === 0 ? (
              <div className="empty">Loading leads…</div>
            ) : items.length === 0 ? (
              <div className="empty">
                No real estate leads for this filter. Try a wider date range, or start an <a href="#/research">AI Lead Research</a> run.
              </div>
            ) : (
              <table className="table prospects">
                <thead>
                  <tr>
                    <th>
                      <input type="checkbox" aria-label="Select all" checked={allChecked} onChange={() => setChecked(allChecked ? new Set() : new Set(items.map((l) => l.id)))} />
                    </th>
                    <th>Lead</th>
                    <th>Person</th>
                    <th>Requirement</th>
                    <th>Emirate / area</th>
                    <th>Budget</th>
                    <th>Platform</th>
                    <th>Published</th>
                    <th>Found</th>
                    <th>Confidence</th>
                    <th>Verification</th>
                    <th>Post</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((l) => (
                    <tr key={l.id} className={selected?.id === l.id ? 'selected' : undefined} onClick={() => setSelected(l)}>
                      <td onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" aria-label={`Select ${l.code}`} checked={checked.has(l.id)} onChange={() => toggle(l.id)} />
                      </td>
                      <td className="mono nowrap">
                        {l.code}
                        {l.highPriority && <div><Badge kind="success">priority</Badge></div>}
                      </td>
                      <td>{l.author ?? <span className="dim">Unknown</span>}</td>
                      <td>
                        <strong>{PROPERTY_KIND_LABEL[propertyLeadKind(l)]}</strong>
                        {l.requirements && <div className="dim">{l.requirements}</div>}
                      </td>
                      <td>{[l.city, l.area].filter(Boolean).join(' / ') || <span className="dim">Not stated</span>}</td>
                      <td>{l.budget ?? <span className="dim">Not stated</span>}</td>
                      <td>{PLATFORM_LABEL[l.platform]}</td>
                      <td><PublishedCell iso={l.postedAt} /></td>
                      <td className="nowrap">{stampText(l.discoveredAt)}</td>
                      <td>{pct(l.confidence)}</td>
                      <td><Badge kind={verificationKind(l.verification)}>{VERIFICATION_LABEL[l.verification]}</Badge></td>
                      <td onClick={(e) => e.stopPropagation()}><PostLink url={l.sourceUrl} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          {selected && <PropertyLeadDetail lead={selected} onClose={() => setSelected(null)} onStatus={(s) => void setStatus(selected, s)} />}
        </div>
      </Panel>
    </>
  );
}

function PropertyLeadDetail({ lead, onClose, onStatus }: { lead: PropertyLead; onClose: () => void; onStatus: (s: PropertyLeadStatus) => void }): JSX.Element {
  const pub = zonedStamp(lead.postedAt, REPORT_TZ);
  return (
    <div className="detail-stack">
      <Panel title={`${lead.code} · ${PROPERTY_KIND_LABEL[propertyLeadKind(lead)]}`} actions={<button className="btn small" onClick={onClose}>Close</button>}>
        <div className="btn-row" style={{ marginBottom: 8 }}>
          <Badge kind={verificationKind(lead.verification)}>{VERIFICATION_LABEL[lead.verification]}</Badge>
          <span className="dim">score {lead.score} · confidence {pct(lead.confidence)}{lead.mentions > 1 ? ` · seen ${lead.mentions} times` : ''}</span>
        </div>
        <h3 style={{ margin: '4px 0 6px' }}>Evidence (quoted from the post)</h3>
        <pre className="message-body">{lead.evidence ?? 'No direct quote - review the original post.'}</pre>
        <dl className="kv">
          <dt>Person or account</dt>
          <dd>{lead.author ?? 'Unknown'}</dd>
          <dt>Buy or rent</dt>
          <dd>{lead.intent === 'BUY' ? 'Buy' : lead.intent === 'RENT' ? 'Rent' : 'Not stated'}</dd>
          <dt>Property</dt>
          <dd>{[lead.bedrooms, lead.propertyType].filter(Boolean).join(' ') || 'Not stated'}</dd>
          <dt>Emirate / area</dt>
          <dd>{[lead.city, lead.area].filter(Boolean).join(' / ') || 'Not stated'}</dd>
          <dt>Budget</dt>
          <dd>{lead.budget ?? 'Not stated'}</dd>
          <dt>Move-in</dt>
          <dd>{lead.moveIn ?? 'Not stated'}</dd>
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
            <h3 style={{ margin: '12px 0 6px' }}>Original post</h3>
            <pre className="message-body">{lead.postText}</pre>
          </>
        )}
        <div className="btn-row" style={{ marginTop: 12 }}>
          <span className="dim">Status:</span>
          <select className="select" value={lead.status} onChange={(e) => onStatus(e.target.value as PropertyLeadStatus)} aria-label="Lead status">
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

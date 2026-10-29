import type { DiscoveryPlatform, LeadFilter, OpeningStatus } from '../../../shared/types/discovery';
import { PROPERTY_KIND_LABEL, OPENING_STATUS_LABEL, BUSINESS_CATEGORY_LABEL } from '../../../shared/utils/leads';
import { toBusinessDate } from '../../../shared/utils/time';

export type RangePreset = 'today' | 'yesterday' | '7d' | '30d' | 'all' | 'custom';

/** Client reporting time zone: "today" is the UAE calendar day, not this computer's. */
export const REPORT_TZ = 'Asia/Dubai';

/** Calendar date (YYYY-MM-DD) in the reporting time zone, `daysBack` days ago. */
export function localDate(daysBack = 0, now: Date = new Date()): string {
  const today = toBusinessDate(now, REPORT_TZ);
  const [y, m, d] = today.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - daysBack)).toISOString().slice(0, 10);
}

export function rangeFor(preset: RangePreset, custom: { from: string; to: string }): Pick<LeadFilter, 'from' | 'to'> {
  switch (preset) {
    case 'today':
      return { from: localDate(0), to: localDate(0) };
    case 'yesterday':
      return { from: localDate(1), to: localDate(1) };
    case '7d':
      return { from: localDate(6), to: localDate(0) };
    case '30d':
      return { from: localDate(29), to: localDate(0) };
    case 'custom':
      return { from: custom.from || null, to: custom.to || null };
    default:
      return { from: null, to: null };
  }
}

export interface FilterState {
  preset: RangePreset;
  custom: { from: string; to: string };
  /** Which date the range applies to. */
  dateField: 'published' | 'discovered';
  platform: DiscoveryPlatform | '';
  city: string;
  /** Property kind (real estate tab) or opening status / business category (new business tab). */
  category: string;
  minConfidence: string;
  verification: '' | 'verified' | 'unverified';
  highPriorityOnly: boolean;
}

export const EMPTY_FILTER: FilterState = { preset: '7d', custom: { from: '', to: '' }, dateField: 'discovered', platform: '', city: '', category: '', minConfidence: '', verification: '', highPriorityOnly: false };

const OPENING_STATUSES: OpeningStatus[] = ['NEWLY_OPENED', 'COMING_SOON', 'NEW_BRANCH', 'POSSIBLE_OPENING_UNVERIFIED'];

/** The lead query for a tab. `kind` decides how the category filter is interpreted. */
export function toLeadFilter(f: FilterState, kind: 'property' | 'business' | 'all' = 'all'): LeadFilter {
  const out: LeadFilter = {
    ...rangeFor(f.preset, f.custom),
    dateField: f.dateField,
    platforms: f.platform ? [f.platform] : undefined,
    city: f.city || null,
    highPriorityOnly: f.highPriorityOnly || undefined,
    minConfidence: f.minConfidence ? Number(f.minConfidence) : null,
    verification: f.verification === 'verified' ? ['EVIDENCED'] : f.verification === 'unverified' ? ['NEEDS_REVIEW', 'RULES_ONLY'] : undefined
  };
  if (f.category) {
    if (kind === 'property') out.propertyKind = f.category;
    else if (OPENING_STATUSES.includes(f.category as OpeningStatus)) out.openingStatuses = [f.category as OpeningStatus];
    else out.category = f.category;
  }
  if (kind !== 'all') out.leadTypes = [kind];
  return out;
}

const CITIES = ['Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Ras Al Khaimah', 'Fujairah', 'Umm Al Quwain', 'Al Ain'];

interface Props {
  value: FilterState;
  onChange: (f: FilterState) => void;
  categories: { value: string; label: string }[];
  categoryLabel?: string;
}

/** Date range (publication or discovery), platform, emirate, category, confidence and verification filters, shared by the lead tabs and Excel export. */
export function LeadFilterBar({ value, onChange, categories, categoryLabel = 'All categories' }: Props): JSX.Element {
  const set = <K extends keyof FilterState>(k: K, v: FilterState[K]): void => onChange({ ...value, [k]: v });
  return (
    <div className="filters">
      <select className="select" aria-label="Date range" value={value.preset} onChange={(e) => set('preset', e.target.value as RangePreset)}>
        <option value="today">Today</option>
        <option value="yesterday">Yesterday</option>
        <option value="7d">Last 7 days</option>
        <option value="30d">Last 30 days</option>
        <option value="all">All dates</option>
        <option value="custom">Custom range</option>
      </select>
      {value.preset !== 'all' && (
        <select className="select" aria-label="Date type" value={value.dateField} onChange={(e) => set('dateField', e.target.value as FilterState['dateField'])} title="Published: when the post was written. Found: when LinkProspect found it.">
          <option value="published">by post date</option>
          <option value="discovered">by date found</option>
        </select>
      )}
      {value.preset === 'custom' && (
        <>
          <input className="input" type="date" aria-label="From" value={value.custom.from} onChange={(e) => set('custom', { ...value.custom, from: e.target.value })} />
          <input className="input" type="date" aria-label="To" value={value.custom.to} onChange={(e) => set('custom', { ...value.custom, to: e.target.value })} />
        </>
      )}
      <select className="select" aria-label="Emirate" value={value.city} onChange={(e) => set('city', e.target.value)}>
        <option value="">All emirates</option>
        {CITIES.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
      <select className="select" aria-label="Platform" value={value.platform} onChange={(e) => set('platform', e.target.value as DiscoveryPlatform | '')}>
        <option value="">All platforms</option>
        <option value="facebook">Facebook</option>
        <option value="instagram">Instagram</option>
        <option value="reddit">Reddit</option>
        <option value="manual">Manual import</option>
      </select>
      <select className="select" aria-label="Category" value={value.category} onChange={(e) => set('category', e.target.value)}>
        <option value="">{categoryLabel}</option>
        {categories.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
      </select>
      <select className="select" aria-label="Confidence" value={value.minConfidence} onChange={(e) => set('minConfidence', e.target.value)}>
        <option value="">Any confidence</option>
        <option value="0.5">Confidence 50%+</option>
        <option value="0.7">Confidence 70%+</option>
        <option value="0.9">Confidence 90%+</option>
      </select>
      <select className="select" aria-label="Verification" value={value.verification} onChange={(e) => set('verification', e.target.value as FilterState['verification'])}>
        <option value="">Verified and unverified</option>
        <option value="verified">Verified only</option>
        <option value="unverified">Unverified only</option>
      </select>
      <label className="dim" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <input type="checkbox" checked={value.highPriorityOnly} onChange={(e) => set('highPriorityOnly', e.target.checked)} /> High priority only
      </label>
    </div>
  );
}

export const PROPERTY_CATEGORY_OPTIONS = (['apartment_buyer', 'apartment_renter', 'villa_buyer', 'villa_renter', 'office_buyer', 'office_renter', 'commercial_seeker', 'property_buyer', 'property_renter', 'property_seeker'] as const).map((k) => ({ value: k, label: PROPERTY_KIND_LABEL[k] }));

export const BUSINESS_CATEGORY_OPTIONS = [
  ...OPENING_STATUSES.map((s) => ({ value: s, label: `Status: ${OPENING_STATUS_LABEL[s]}` })),
  ...Object.entries(BUSINESS_CATEGORY_LABEL).map(([value, label]) => ({ value, label }))
];

export function verificationKind(v: string): 'success' | 'warning' | 'neutral' {
  return v === 'EVIDENCED' ? 'success' : v === 'NEEDS_REVIEW' ? 'warning' : 'neutral';
}

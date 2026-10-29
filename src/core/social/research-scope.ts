import type { ResearchCategory } from '../../shared/types/social';
import type { BusinessFinding, NormalizedPost, PropertyFinding } from '../discovery/lead-classifier';
import { postSignals } from '../discovery/text-signals';

/** What the operator asked a platform's research to look for (that platform's research settings). */
export interface ResearchScope {
  keywords: string[];
  locations: string[];
  categories: ResearchCategory[];
  lookbackDays: number;
}

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** Case-insensitive phrase match; an empty keyword list matches everything. */
export function matchesKeywords(text: string, keywords: string[]): boolean {
  const k = keywords.map(norm).filter(Boolean);
  if (k.length === 0) return true;
  const t = norm(text);
  return k.some((w) => t.includes(w));
}

/**
 * Should a post read in a research run be STORED at all? Only posts inside
 * the date window (unknown dates are kept: a page does not always show one),
 * matching the operator's keywords, and carrying a property or business
 * signal. Everything else (personal posts, chatter) is never saved.
 */
export function postInScope(post: NormalizedPost, scope: ResearchScope, now: Date): { inScope: boolean; reason: 'OK' | 'TOO_OLD' | 'NO_KEYWORD' | 'NO_SIGNAL' } {
  if (post.postedAt) {
    const age = now.getTime() - Date.parse(post.postedAt);
    if (Number.isFinite(age) && age > scope.lookbackDays * 86_400_000) return { inScope: false, reason: 'TOO_OLD' };
  }
  const text = [post.title, post.body].filter(Boolean).join('\n');
  if (!matchesKeywords(text, scope.keywords)) return { inScope: false, reason: 'NO_KEYWORD' };
  const s = postSignals(text);
  if (!s.property && !s.business) return { inScope: false, reason: 'NO_SIGNAL' };
  return { inScope: true, reason: 'OK' };
}

const BUSINESS: ResearchCategory[] = ['restaurant', 'cafe', 'spa', 'salon', 'clinic', 'gym', 'retail', 'new_branch'];

/** The research categories a property lead belongs to (several when the post does not say enough to pick one). */
export function propertyCategoriesOf(p: Pick<PropertyFinding, 'category' | 'intent' | 'propertyType'>): ResearchCategory[] {
  const type = (p.propertyType ?? '').toLowerCase();
  if (p.category === 'COMMERCIAL_PROPERTY_SEEKER' || /office|shop|retail|warehouse|showroom/.test(type)) return /office/.test(type) ? ['office'] : ['commercial', 'office'];
  if (/villa|townhouse/.test(type)) return ['villa'];
  const apartments: ResearchCategory[] = p.intent === 'BUY' ? ['apartment_buy'] : p.intent === 'RENT' ? ['apartment_rent'] : ['apartment_rent', 'apartment_buy'];
  return type ? apartments : [...apartments, 'villa'];
}

export function businessCategoriesOf(b: Pick<BusinessFinding, 'category' | 'status'>): ResearchCategory[] {
  const out: ResearchCategory[] = [];
  const c = (b.category ?? '').toLowerCase();
  if (c === 'bakery') out.push('cafe', 'restaurant');
  else if ((BUSINESS as string[]).includes(c)) out.push(c as ResearchCategory);
  if (b.status === 'NEW_BRANCH') out.push('new_branch');
  return out.length > 0 ? out : BUSINESS;
}

/** Does a lead's stated location match one of the operator's locations? Leads without a stated location are kept. */
export function locationMatches(city: string | null, area: string | null, locations: string[]): boolean {
  const wanted = locations.map(norm).filter(Boolean);
  if (wanted.length === 0 || (!city && !area)) return true;
  const have = [city, area].filter((x): x is string => Boolean(x)).map(norm);
  return wanted.some((w) => have.some((h) => h.includes(w) || w.includes(h)));
}

export function propertyLeadInScope(p: PropertyFinding, scope: ResearchScope): boolean {
  if (scope.categories.length > 0 && !propertyCategoriesOf(p).some((c) => scope.categories.includes(c))) return false;
  return locationMatches(p.city, p.area, scope.locations);
}

export function businessLeadInScope(b: BusinessFinding, scope: ResearchScope): boolean {
  if (scope.categories.length > 0 && !businessCategoriesOf(b).some((c) => scope.categories.includes(c))) return false;
  return locationMatches(b.city, b.area, scope.locations);
}


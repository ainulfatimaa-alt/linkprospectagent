import { BUSINESS_CATEGORIES, PROPERTY_CATEGORIES, type ResearchPlan } from '../../shared/types/research';
import { RESEARCH_CATEGORIES, SOCIAL_PLATFORMS, type ResearchCategory, type SocialPlatform } from '../../shared/types/social';
import { areasIn, citiesIn } from '../discovery/uae-geo';

/**
 * Turns the operator's plain-language research prompt into an editable
 * research plan. Deterministic and explainable on purpose: every category,
 * location and limit in the plan comes from words in the prompt or from a
 * documented default (listed in `notes`), so the plan never adds a
 * restriction the operator did not ask for and two runs of the same prompt
 * produce the same plan.
 */

export const PLAN_DEFAULTS = {
  lookbackDays: 7,
  minRelevance: 50,
  maxPostsPerSource: 25,
  maxSourcesPerPlatform: 6,
  maxSearchTerms: 16
} as const;

export const MAX_PROMPT_CHARS = 4000;

const has = (text: string, re: RegExp): boolean => re.test(text);

const PROPERTY_ANY = /\b(property|properties|real estate|realestate|housing|accommodation|home|homes|house|houses)\b/;
const RENT = /\b(rent|rental|renting|rents|lease|leasing|tenant|tenancy)\b/;
const BUY = /\b(buy|buying|buyer|buyers|purchase|purchasing|own|invest|investing|investment)\b/;
const APARTMENT = /\b(apartment|apartments|flat|flats|studio|studios|1 ?bhk|2 ?bhk|3 ?bhk|bedroom)\b/;
const VILLA = /\b(villa|villas|townhouse|townhouses)\b/;
const OFFICE = /\b(office|offices|workspace|co-?working)\b/;
const COMMERCIAL = /\b(commercial|warehouse|warehouses|showroom|showrooms|retail space|retail unit|shop space|shops? (?:for|to) (?:rent|lease))\b/;
const BUSINESS_ANY = /\b(new business|new businesses|business openings?|openings?|opening soon|grand opening|newly opened|launch(?:es|ing)?|coming soon)\b/;

const BUSINESS_WORDS: Record<Exclude<ResearchCategory, 'apartment_rent' | 'apartment_buy' | 'villa' | 'office' | 'commercial'>, RegExp> = {
  restaurant: /\b(restaurant|restaurants|eatery|eateries|dining|kitchen)\b/,
  cafe: /\b(caf[eé]s?|coffee shops?|coffee)\b/,
  spa: /\b(spa|spas|wellness)\b/,
  salon: /\b(salon|salons|barber|barbers|beauty)\b/,
  clinic: /\b(clinic|clinics|dental|medical cent(?:er|re)s?|aesthetic)\b/,
  gym: /\b(gym|gyms|fitness|studio for (?:yoga|pilates))\b/,
  retail: /\b(retail (?:business|businesses|store|stores|brand|brands|shop|shops)|stores?|boutiques?)\b/,
  new_branch: /\b(new branch|new branches|branch|branches|new location|new outlet|outlets?)\b/
};

const PLATFORM_WORDS: Record<SocialPlatform, RegExp> = {
  facebook: /\b(facebook|fb)\b/,
  instagram: /\b(instagram|insta|ig)\b/,
  reddit: /\b(reddit|subreddit|subreddits)\b/
};

/** Reddit communities with real UAE traffic, per city (suggestions only; each is checked when it is read). */
const REDDIT_COMMUNITIES: Record<string, string[]> = {
  Dubai: ['dubai'],
  'Abu Dhabi': ['abudhabi'],
  Sharjah: ['sharjah'],
  UAE: ['UAE']
};

/** Lookback in days from the prompt's own words, or null when it names none. */
export function lookbackFromPrompt(text: string): number | null {
  const t = text.toLowerCase();
  const n = /\b(?:last|past|previous)\s+(\d{1,3})\s*(day|days|week|weeks|month|months)\b/.exec(t);
  if (n) {
    const v = Number(n[1]);
    const unit = n[2].startsWith('day') ? 1 : n[2].startsWith('week') ? 7 : 30;
    return Math.min(90, Math.max(1, v * unit));
  }
  if (/\b(today|last 24 hours|past 24 hours|yesterday)\b/.test(t)) return /\byesterday\b/.test(t) ? 2 : 1;
  if (/\b(this week|last week|past week|weekly)\b/.test(t)) return 7;
  if (/\b(this month|last month|past month)\b/.test(t)) return 30;
  return null;
}

/** Quoted phrases ("..." or “...”) the operator explicitly wants in every post. */
export function quotedPhrases(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/["“”]([^"“”]{2,60})["“”]/g)) {
    const p = m[1].trim();
    if (p && !out.includes(p.toLowerCase())) out.push(p.toLowerCase());
  }
  return out.slice(0, 10);
}

/** The research categories the prompt asks for (empty when it names none). */
export function categoriesFromPrompt(text: string): ResearchCategory[] {
  const t = text.toLowerCase();
  const out = new Set<ResearchCategory>();
  const rent = has(t, RENT);
  const buy = has(t, BUY);
  const anyProperty = has(t, PROPERTY_ANY);

  if (has(t, APARTMENT)) {
    if (rent || !buy) out.add('apartment_rent');
    if (buy || !rent) out.add('apartment_buy');
  }
  if (has(t, VILLA)) out.add('villa');
  if (has(t, OFFICE) && !/\bnew offices? open/.test(t)) out.add('office');
  if (has(t, COMMERCIAL)) out.add('commercial');
  // "property" alone (no specific type) means every property category.
  if (anyProperty && ![...out].some((c) => PROPERTY_CATEGORIES.includes(c))) for (const c of PROPERTY_CATEGORIES) out.add(c);

  for (const [category, re] of Object.entries(BUSINESS_WORDS) as [ResearchCategory, RegExp][]) {
    if (has(t, re)) out.add(category);
  }
  // "new businesses / openings" without a named kind means every business category.
  if (has(t, BUSINESS_ANY) && ![...out].some((c) => BUSINESS_CATEGORIES.includes(c) && c !== 'new_branch')) {
    for (const c of BUSINESS_CATEGORIES) out.add(c);
  }
  return RESEARCH_CATEGORIES.filter((c) => out.has(c));
}

/** UAE cities and areas the prompt names, cities first, in canonical spelling. */
export function locationsFromPrompt(text: string): string[] {
  const cities = citiesIn(text);
  const areas = areasIn(text).map((a) => a.area);
  const out: string[] = [];
  for (const l of [...cities, ...areas]) if (!out.includes(l)) out.push(l);
  return out;
}

export function platformsFromPrompt(text: string): SocialPlatform[] {
  const t = text.toLowerCase();
  const named = SOCIAL_PLATFORMS.filter((p) => PLATFORM_WORDS[p].test(t));
  // "only on Reddit" / "just Instagram" restricts; merely mentioning a platform does not exclude the others.
  if (named.length > 0 && /\b(only|just|exclusively)\b/.test(t)) return named;
  return [...SOCIAL_PLATFORMS];
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

function uniq(list: string[], max: number): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const v = raw.trim().replace(/\s+/g, ' ');
    if (v && !out.some((o) => o.toLowerCase() === v.toLowerCase())) out.push(v);
    if (out.length >= max) break;
  }
  return out;
}

const GROUP_TERMS: Partial<Record<ResearchCategory, (loc: string) => string[]>> = {
  apartment_rent: (l) => [`${l} apartment rentals`, `${l} flats for rent`],
  apartment_buy: (l) => [`${l} property buyers`, `${l} apartments for sale`],
  villa: (l) => [`${l} villa rent`, `${l} villa seekers`],
  office: (l) => [`${l} office space`],
  commercial: (l) => [`${l} commercial property`, `${l} property requirements`],
  restaurant: (l) => [`${l} restaurant openings`, `${l} foodies`],
  cafe: (l) => [`${l} new cafes`],
  spa: (l) => [`${l} spa`],
  salon: (l) => [`${l} beauty salon`],
  clinic: (l) => [`${l} clinics`],
  gym: (l) => [`${l} fitness`],
  retail: (l) => [`${l} new shops`],
  new_branch: (l) => [`${l} business openings`]
};

/**
 * Hashtag builders per category. Business tags carry an opening word where a
 * widely used one exists (#newrestaurantdubai, #grandopeningdubai). Property
 * tags are mostly agents' listings: they are suggested, scored lower and every
 * post is still checked, so adverts never count as demand.
 */
const HASHTAGS: Partial<Record<ResearchCategory, (loc: string) => string[]>> = {
  restaurant: (l) => [`newrestaurant${l}`, `${l}restaurants`],
  cafe: (l) => [`newcafe${l}`, `${l}cafe`],
  spa: (l) => [`${l}spa`],
  salon: (l) => [`newsalon${l}`, `${l}salon`],
  clinic: (l) => [`newclinic${l}`, `${l}clinic`],
  gym: (l) => [`newgym${l}`, `${l}gym`],
  retail: (l) => [`newstore${l}`, `${l}shopping`],
  new_branch: (l) => [`grandopening${l}`, `nowopen${l}`, `comingsoon${l}`],
  apartment_rent: (l) => [`${l}apartmentforrent`, `${l}rentals`],
  apartment_buy: (l) => [`${l}apartmentforsale`],
  villa: (l) => [`${l}villaforrent`],
  office: (l) => [`${l}officespace`],
  commercial: (l) => [`${l}commercialproperty`]
};

const REDDIT_SEARCHES: Partial<Record<ResearchCategory, string[]>> = {
  apartment_rent: ['looking for apartment', 'looking for a flat', 'apartment hunting'],
  apartment_buy: ['buying apartment', 'buy property'],
  villa: ['looking for villa', 'villa rent'],
  office: ['looking for office', 'office space'],
  commercial: ['commercial property', 'shop space'],
  restaurant: ['new restaurant', 'just opened'],
  cafe: ['new cafe'],
  spa: ['new spa'],
  salon: ['new salon'],
  clinic: ['new clinic'],
  gym: ['new gym'],
  retail: ['new store', 'new shop'],
  new_branch: ['grand opening', 'opening soon', 'new branch']
};

/**
 * Round-robin so the first entries already cover every category AND every
 * location: tier t of category i uses location (i + t) mod n, then the
 * remaining locations follow. A capped list is therefore never all one kind
 * (the first live run suggested only restaurant hashtags).
 */
function spread(categories: ResearchCategory[], places: string[], make: (c: ResearchCategory, loc: string) => string[]): string[] {
  const per = categories.map((c, i) => places.map((_, k) => places[(i + k) % places.length]).map((loc) => make(c, loc)));
  const out: string[] = [];
  const depth = Math.max(0, ...per.flatMap((byLoc) => byLoc.map((l) => l.length)));
  for (let t = 0; t < depth; t++) for (let k = 0; k < places.length; k++) for (const byLoc of per) if (t < byLoc[k].length) out.push(byLoc[k][t]);
  return out;
}

/** Interleave lists one item at a time ([a1,b1,a2,b2,...]). */
function interleaveLists(lists: string[][]): string[] {
  const out: string[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}

/** Platform search terms for the plan's categories and locations (deterministic, capped). */
export function searchTermsFor(categories: ResearchCategory[], locations: string[]): ResearchPlan['searchTerms'] {
  const cities = locations.filter((l) => ['Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Ras Al Khaimah', 'Fujairah', 'Umm Al Quwain', 'Al Ain'].includes(l));
  const places = cities.length > 0 ? cities : locations.length > 0 ? locations : ['UAE', 'Dubai'];
  const max = PLAN_DEFAULTS.maxSearchTerms;
  // Business openings first: they are the categories Instagram and Facebook pages actually carry.
  const ordered = [...categories.filter((c) => BUSINESS_CATEGORIES.includes(c)), ...categories.filter((c) => PROPERTY_CATEGORIES.includes(c))];
  const byDemandFirst = [...categories.filter((c) => PROPERTY_CATEGORIES.includes(c)), ...categories.filter((c) => BUSINESS_CATEGORIES.includes(c))];

  const facebookGroups = uniq(interleaveLists([spread(byDemandFirst.filter((c) => PROPERTY_CATEGORIES.includes(c)), places, (c, l) => GROUP_TERMS[c]?.(l) ?? []), spread(ordered.filter((c) => BUSINESS_CATEGORIES.includes(c)), places, (c, l) => GROUP_TERMS[c]?.(l) ?? [])]), max);
  const instagramHashtags = uniq(spread(ordered, places, (c, l) => HASHTAGS[c]?.(slug(l)) ?? []), max);
  const instagramAccounts = uniq(spread(ordered.filter((c) => BUSINESS_CATEGORIES.includes(c) && c !== 'new_branch'), places, (c, loc) => [`new ${c} ${loc}`]), max);
  const redditCommunities = uniq([...places.flatMap((p) => REDDIT_COMMUNITIES[p] ?? []), 'UAE'], max);
  // Property and business phrases interleaved, so a capped list still searches both; within each, one phrase per
  // category in turn (flattened per category, the cap cut villa, office and commercial phrases off entirely).
  const phrasesOf = (cats: ResearchCategory[]): string[] => interleaveLists(cats.map((c) => REDDIT_SEARCHES[c] ?? []));
  const redditSearches = uniq(interleaveLists([phrasesOf(byDemandFirst.filter((c) => PROPERTY_CATEGORIES.includes(c))), phrasesOf(ordered.filter((c) => BUSINESS_CATEGORIES.includes(c)))]), max);
  return { facebookGroups, instagramHashtags, instagramAccounts, redditCommunities, redditSearches };
}

export class PromptInterpretationError extends Error {}

/**
 * Build the plan. Throws PromptInterpretationError only when the prompt is
 * empty or too long; a prompt that names no category still gets a plan (both
 * goals, explained in the notes) so the operator can edit it.
 */
export function interpretResearchPrompt(prompt: string, overrides: { minRelevance?: number } = {}): ResearchPlan {
  const text = prompt.trim();
  if (!text) throw new PromptInterpretationError('Describe the leads you want to find.');
  if (text.length > MAX_PROMPT_CHARS) throw new PromptInterpretationError(`The research request is too long (${text.length}/${MAX_PROMPT_CHARS} characters).`);
  const notes: string[] = [];

  let categories = categoriesFromPrompt(text);
  if (categories.length === 0) {
    categories = [...PROPERTY_CATEGORIES, ...BUSINESS_CATEGORIES];
    notes.push('No specific kind of lead was named, so the plan looks for both property demand and new business openings. Untick what you do not need.');
  }

  const locations = locationsFromPrompt(text);
  if (locations.length === 0) notes.push('No emirate or area was named, so posts from anywhere in the UAE are kept.');

  const lookback = lookbackFromPrompt(text);
  const lookbackDays = lookback ?? PLAN_DEFAULTS.lookbackDays;
  if (lookback === null) notes.push(`No date range was named, so posts from the last ${PLAN_DEFAULTS.lookbackDays} days are used. Posts without a visible date are kept and marked for review.`);

  const platforms = platformsFromPrompt(text);
  if (platforms.length < SOCIAL_PLATFORMS.length) notes.push(`Only ${platforms.join(', ')} will be researched, as requested.`);

  const requiredPhrases = quotedPhrases(text);
  if (requiredPhrases.length > 0) notes.push(`Only posts containing ${requiredPhrases.map((p) => `"${p}"`).join(' or ')} are kept (quoted in your request).`);

  const minRelevance = overrides.minRelevance ?? PLAN_DEFAULTS.minRelevance;
  notes.push(`Every lead needs a quoted evidence sentence and a source link; leads scoring below ${minRelevance}/100 are not kept.`);
  if (categories.some((c) => PROPERTY_CATEGORIES.includes(c))) notes.push('Agents\' and developers\' listing adverts are never counted as property demand.');
  if (categories.some((c) => BUSINESS_CATEGORIES.includes(c))) notes.push('Ordinary promotions are not counted as openings; unclear announcements are marked "possible opening - unverified".');

  return {
    prompt: text,
    categories,
    locations,
    lookbackDays,
    requiredPhrases,
    platforms,
    minRelevance,
    maxPostsPerSource: PLAN_DEFAULTS.maxPostsPerSource,
    maxSourcesPerPlatform: PLAN_DEFAULTS.maxSourcesPerPlatform,
    searchTerms: searchTermsFor(categories, locations),
    notes
  };
}

/** Clamp an operator-edited plan to safe bounds (the renderer is not trusted). */
export function normalizePlan(plan: ResearchPlan): ResearchPlan {
  const clampInt = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(Number.isFinite(v) ? v : lo)));
  const list = (l: string[], max = 20): string[] => uniq(l.map((x) => x.slice(0, 80)), max);
  return {
    ...plan,
    prompt: plan.prompt.slice(0, MAX_PROMPT_CHARS),
    categories: RESEARCH_CATEGORIES.filter((c) => plan.categories.includes(c)),
    locations: list(plan.locations),
    lookbackDays: clampInt(plan.lookbackDays, 1, 90),
    requiredPhrases: list(plan.requiredPhrases, 10).map((p) => p.toLowerCase()),
    platforms: SOCIAL_PLATFORMS.filter((p) => plan.platforms.includes(p)),
    minRelevance: clampInt(plan.minRelevance, 0, 100),
    maxPostsPerSource: clampInt(plan.maxPostsPerSource, 1, 100),
    maxSourcesPerPlatform: clampInt(plan.maxSourcesPerPlatform, 1, 20),
    searchTerms: {
      facebookGroups: list(plan.searchTerms.facebookGroups),
      instagramHashtags: list(plan.searchTerms.instagramHashtags.map((h) => h.replace(/^#/, '').replace(/[^\p{L}\p{N}_]/gu, ''))),
      instagramAccounts: list(plan.searchTerms.instagramAccounts),
      redditCommunities: list(plan.searchTerms.redditCommunities.map((r) => r.replace(/^\/?r\//i, '').replace(/[^A-Za-z0-9_]/g, ''))),
      redditSearches: list(plan.searchTerms.redditSearches)
    },
    notes: list(plan.notes, 20)
  };
}

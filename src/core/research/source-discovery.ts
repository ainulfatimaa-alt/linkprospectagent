import type { ResearchPlan, ResearchSourceCandidate, SourceAccess } from '../../shared/types/research';
import { BUSINESS_CATEGORIES, PROPERTY_CATEGORIES } from '../../shared/types/research';
import type { ResearchCategory } from '../../shared/types/social';
import { SUBREDDIT_RE, redditListingUrl } from '../reddit/reddit-page';
import { instagramAccountUrl, instagramHashtagUrl } from '../instagram/instagram-page';
import { groupUrl } from '../facebook/facebook-page';

/**
 * Source discovery for one-prompt research: turns a plan into candidate
 * sources, and the results of a platform's own search page into scored
 * candidates. Pure functions plus self-contained in-page extractors (they are
 * serialized into the page by page.evaluate and only READ what the page
 * shows). Nothing here decides that a source contains real leads: a source is
 * only a place to look, and every post is still classified on its own.
 */

const CATEGORY_WORDS: Record<ResearchCategory, string[]> = {
  apartment_rent: ['rent', 'rental', 'rentals', 'apartment', 'apartments', 'flat', 'flats', 'room', 'rooms', 'housing', 'tenant', 'accommodation'],
  apartment_buy: ['buy', 'buyers', 'property', 'properties', 'real estate', 'apartment', 'investment'],
  villa: ['villa', 'villas', 'townhouse'],
  office: ['office', 'offices', 'workspace', 'coworking'],
  commercial: ['commercial', 'shop', 'shops', 'warehouse', 'retail space', 'showroom'],
  restaurant: ['restaurant', 'restaurants', 'food', 'foodie', 'foodies', 'dining', 'eat'],
  cafe: ['cafe', 'cafes', 'café', 'coffee'],
  spa: ['spa', 'wellness', 'massage'],
  salon: ['salon', 'beauty', 'hair', 'nails', 'barber'],
  clinic: ['clinic', 'clinics', 'dental', 'medical', 'aesthetic'],
  gym: ['gym', 'fitness', 'yoga', 'pilates', 'crossfit'],
  retail: ['shop', 'shops', 'store', 'stores', 'boutique', 'shopping'],
  new_branch: ['opening', 'openings', 'new', 'launch', 'grand opening', 'coming soon', 'business']
};

const LOCATION_WORDS: Record<string, string[]> = {
  Dubai: ['dubai', 'dxb'],
  'Abu Dhabi': ['abu dhabi', 'abudhabi', 'auh'],
  Sharjah: ['sharjah'],
  Ajman: ['ajman'],
  UAE: ['uae', 'emirates']
};

/** Words that mark a source as an agents' advert board rather than a place where people ask. */
const AGENT_BOARD = /\b(agents? only|brokers? only|listings? only|for agents|brokers network|agents network)\b/i;

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ');

/**
 * How relevant a source looks for the plan (0-100), from its name and
 * description only, with the reason shown to the operator. Category words
 * count most, a matching location next; agents-only boards are marked down.
 */
export function scoreSource(plan: Pick<ResearchPlan, 'categories' | 'locations'>, name: string, description: string | null): { relevance: number; reason: string } {
  const text = norm(`${name} ${description ?? ''}`);
  const cats = plan.categories.filter((c) => CATEGORY_WORDS[c].some((w) => text.includes(w)));
  const places = (plan.locations.length > 0 ? plan.locations : ['UAE', 'Dubai', 'Abu Dhabi', 'Sharjah']).filter((l) => (LOCATION_WORDS[l] ?? [l.toLowerCase()]).some((w) => text.includes(w)));
  let score = 20 + Math.min(50, cats.length * 25) + (places.length > 0 ? 25 : 0);
  const reasons: string[] = [];
  if (cats.length > 0) reasons.push(`mentions ${cats.slice(0, 3).join(', ').replace(/_/g, ' ')}`);
  if (places.length > 0) reasons.push(`names ${places.slice(0, 2).join(', ')}`);
  if (AGENT_BOARD.test(text)) {
    score -= 40;
    reasons.push('looks like an agents-only listing board');
  }
  if (reasons.length === 0) reasons.push('matched the search, but its name does not name your categories or locations');
  return { relevance: Math.max(0, Math.min(100, score)), reason: reasons.join('; ') };
}

const quote = (t: string): string => (/\s/.test(t) ? `"${t}"` : t);

/** Phrases about housing / premises (property demand) as opposed to business openings. */
const PROPERTY_PHRASE = /\b(apartment|apartments|flat|flats|villa|villas|office|offices|rent|rental|buy|buying|property|properties|room|studio|commercial|warehouse|lease|shop space)\b/i;

/**
 * Reddit search query: the phrases OR-ed (Reddit's own search syntax), at most `max` of them. Eight keeps one
 * phrase for each property type (rent, buy, villa, office, commercial) in a capped plan.
 */
export function redditQueryFor(plan: Pick<ResearchPlan, 'searchTerms'>, kind: 'property' | 'business' | 'all' = 'all', max = 8): string {
  const terms = plan.searchTerms.redditSearches.filter((t) => kind === 'all' || (kind === 'property') === PROPERTY_PHRASE.test(t));
  return terms.slice(0, max).map(quote).join(' OR ');
}

/** The Reddit queries a plan needs: one for property demand and one for openings, each only when the plan asks for it. */
export function redditQueriesFor(plan: Pick<ResearchPlan, 'searchTerms' | 'categories'>): { label: string; query: string }[] {
  const out: { label: string; query: string }[] = [];
  const property = plan.categories.some((c) => PROPERTY_CATEGORIES.includes(c)) ? redditQueryFor(plan, 'property') : '';
  const business = plan.categories.some((c) => BUSINESS_CATEGORIES.includes(c)) ? redditQueryFor(plan, 'business') : '';
  if (property) out.push({ label: 'property requests', query: property });
  if (business) out.push({ label: 'new businesses', query: business });
  if (out.length === 0) {
    const any = redditQueryFor(plan);
    if (any) out.push({ label: 'your phrases', query: any });
  }
  return out;
}

const SEARCH_LOCATION: Record<string, string> = { Dubai: 'dubai', 'Abu Dhabi': '"abu dhabi"', Sharjah: 'sharjah', Ajman: 'ajman', UAE: 'uae' };

/**
 * Sources the plan itself suggests, without opening a browser: Reddit's UAE
 * communities searched separately for property requests and for new
 * businesses, a Reddit-wide search limited to the plan's locations, and
 * Instagram hashtags across every requested category. Their access is
 * UNKNOWN until they are read - a hashtag is never assumed to contain real
 * leads.
 */
export function suggestedSources(plan: ResearchPlan): ResearchSourceCandidate[] {
  const out: ResearchSourceCandidate[] = [];
  if (plan.platforms.includes('reddit')) {
    const queries = redditQueriesFor(plan);
    const subs = plan.searchTerms.redditCommunities.filter((s) => SUBREDDIT_RE.test(s)).slice(0, plan.maxSourcesPerPlatform);
    // Community outer, query inner: a capped selection covers both property requests and openings.
    for (const sub of subs) {
      for (const { label, query } of queries) {
        const scored = scoreSource(plan, `r/${sub}`, null);
        out.push({
          platform: 'reddit',
          kind: 'reddit_search',
          target: sub,
          query,
          name: `r/${sub} · ${label}`,
          url: redditListingUrl({ kind: 'reddit_search', target: sub, query }, plan.lookbackDays),
          description: `Newest posts in r/${sub} matching: ${query}`,
          access: 'UNKNOWN',
          audience: null,
          relevance: Math.max(scored.relevance, 55),
          reason: `UAE community; searched for ${label}`,
          origin: 'suggested'
        });
      }
    }
    for (const { label, query } of queries) {
      // Reddit-wide: the same phrases, but only together with a requested location (posts are still checked for a UAE signal).
      const places = (plan.locations.length > 0 ? plan.locations : ['UAE', 'Dubai']).map((l) => SEARCH_LOCATION[l] ?? (/\s/.test(l) ? `"${l.toLowerCase()}"` : l.toLowerCase())).slice(0, 4);
      const wide = `(${places.join(' OR ')}) (${query})`;
      out.push({
        platform: 'reddit',
        kind: 'reddit_search',
        target: 'all',
        query: wide,
        name: `All of Reddit · ${label}`,
        url: redditListingUrl({ kind: 'reddit_search', target: 'all', query: wide }, plan.lookbackDays),
        description: `Newest posts anywhere on Reddit matching: ${wide}`,
        access: 'UNKNOWN',
        audience: null,
        relevance: 50,
        reason: `Reddit-wide search for ${label} naming your locations; most results are outside the UAE and are filtered out`,
        origin: 'suggested'
      });
    }
  }
  if (plan.platforms.includes('instagram')) {
    for (const tag of plan.searchTerms.instagramHashtags) {
      const scored = scoreSource(plan, tag, null);
      const property = /(apartment|villa|office|commercial|rentals|forrent|forsale|property)/i.test(tag);
      out.push({
        platform: 'instagram',
        kind: 'instagram_hashtag',
        target: tag,
        query: '',
        name: `#${tag}`,
        url: instagramHashtagUrl(tag),
        description: null,
        access: 'UNKNOWN',
        audience: null,
        // Property hashtags are dominated by agents' listings: offered, but not pre-selected.
        relevance: property ? Math.min(scored.relevance, 40) : scored.relevance,
        reason: property
          ? `hashtag built from your request; ${scored.reason}. Mostly agents' listings on Instagram - adverts are never counted as demand, so it is not pre-selected`
          : `hashtag built from your request; ${scored.reason}. A hashtag is mostly promotions - each post is still checked`,
        origin: 'suggested'
      });
    }
  }
  return out;
}

/** Candidates worth pre-selecting: readable, relevant enough, best first, capped per platform. */
export function preselect(candidates: ResearchSourceCandidate[], maxPerPlatform: number): Set<string> {
  const keep = new Set<string>();
  const byPlatform = new Map<string, ResearchSourceCandidate[]>();
  for (const c of candidates) {
    if (c.access === 'PRIVATE' || c.access === 'NOT_ACCESSIBLE' || c.relevance < 45) continue;
    byPlatform.set(c.platform, [...(byPlatform.get(c.platform) ?? []), c]);
  }
  for (const list of byPlatform.values()) {
    for (const c of [...list].sort((a, b) => b.relevance - a.relevance).slice(0, maxPerPlatform)) keep.add(candidateKey(c));
  }
  return keep;
}

export function candidateKey(c: Pick<ResearchSourceCandidate, 'kind' | 'target' | 'query'>): string {
  return `${c.kind}|${c.target.toLowerCase()}|${c.query}`;
}

// ---------------------------------------------------------------------------
// Facebook: group search results (https://www.facebook.com/search/groups/?q=...)

export interface RawFacebookGroupResult {
  href: string;
  name: string;
  /** The result card's visible lines (privacy, members, activity, description, button labels). */
  lines: string[];
}

/** In-page: the group results Facebook's own search page lists. Read-only; no clicks. */
export function extractFacebookGroupSearchInPage(): { hasResults: boolean; groups: RawFacebookGroupResult[]; textSample: string } {
  const main = document.querySelector('[role="main"]') || document.body;
  const out: RawFacebookGroupResult[] = [];
  const seen = new Set<string>();
  const skip = /^(feed|discover|joins|create|search|notifications|your_groups|learn|categories)$/i;
  for (const a of Array.from(main.querySelectorAll<HTMLAnchorElement>('a[href*="/groups/"]'))) {
    const m = /\/groups\/([^/?#]+)/.exec(a.getAttribute('href') || '');
    if (!m || skip.test(m[1])) continue;
    const id = decodeURIComponent(m[1]);
    const name = (a.innerText || a.textContent || '').trim().split('\n')[0].trim();
    if (!name || name.length < 3 || seen.has(id)) continue;
    // The result card: the nearest ancestor that holds more than the name (bounded walk).
    let card: HTMLElement | null = a;
    for (let i = 0; i < 8 && card && card.parentElement; i++) {
      card = card.parentElement;
      const t = card.innerText || '';
      if (t.length > name.length + 25 && /member|public|private|group/i.test(t)) break;
    }
    const lines = ((card && card.innerText) || '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && l !== name)
      .slice(0, 8);
    seen.add(id);
    out.push({ href: a.href, name, lines });
    if (out.length >= 30) break;
  }
  const text = ((document.body && document.body.innerText) || '').slice(0, 2000).toLowerCase();
  return { hasResults: out.length > 0, groups: out, textSample: text };
}

/** Facebook's own group pages (feed, discover, ...) are never sources. */
const FACEBOOK_GROUP_SYSTEM_PATHS = /^(feed|discover|joins|create|search|notifications|your_groups|learn|categories)$/i;

/** Facebook group search results -> candidates. Private groups the account is not in are kept visible but never pre-selected. */
export function normalizeFacebookGroupResults(raw: RawFacebookGroupResult[], plan: Pick<ResearchPlan, 'categories' | 'locations'>): ResearchSourceCandidate[] {
  const out: ResearchSourceCandidate[] = [];
  for (const r of raw) {
    const m = /\/groups\/([^/?#]+)/.exec(r.href);
    if (!m) continue;
    const id = decodeURIComponent(m[1]);
    if (!/^[A-Za-z0-9._-]{2,100}$/.test(id) || FACEBOOK_GROUP_SYSTEM_PATHS.test(id)) continue;
    const meta = r.lines.join(' · ');
    const member = /\b(joined|you(?:'|’)re a member|member since)\b/i.test(meta);
    const isPrivate = /\bprivate group\b|\bprivate\b/i.test(meta);
    const access: SourceAccess = member ? 'MEMBER' : isPrivate ? 'PRIVATE' : /\bpublic\b/i.test(meta) ? 'PUBLIC' : 'UNKNOWN';
    const audience = /([\d.,]+\s*[KkMm]?\s+members?)/.exec(meta)?.[1] ?? null;
    const description = r.lines.find((l) => l.length > 30 && !/members?|public|private|posts? a (?:day|week)|^join$|^visit$/i.test(l)) ?? null;
    const scored = scoreSource(plan, r.name, description);
    out.push({
      platform: 'facebook',
      kind: 'facebook_group',
      target: id,
      query: '',
      name: r.name.slice(0, 120),
      url: groupUrl(id),
      description,
      access,
      audience,
      relevance: scored.relevance,
      reason: access === 'PRIVATE' ? `${scored.reason}; private group you are not a member of - LinkProspect never joins groups` : scored.reason,
      origin: 'discovered'
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reddit: community search (https://old.reddit.com/subreddits/search?q=...)

export interface RawRedditCommunity {
  name: string;
  title: string;
  description: string;
  subscribers: string | null;
  over18: boolean;
}

/** In-page: the communities old.reddit.com's own community search lists. */
export function extractRedditCommunitySearchInPage(): { hasResults: boolean; communities: RawRedditCommunity[]; textSample: string } {
  const out: RawRedditCommunity[] = [];
  for (const el of Array.from(document.querySelectorAll('.search-result-subreddit, #siteTable > .thing.subreddit'))) {
    const link = el.querySelector<HTMLAnchorElement>('a.search-title, a.title');
    const href = link ? link.getAttribute('href') || '' : '';
    const m = /\/r\/([A-Za-z0-9_]{2,21})/.exec(href);
    if (!m) continue;
    const desc = el.querySelector('.search-result-body, .description, .md');
    const subs = el.querySelector('.search-subscribers, .score .number, .subscribers .number');
    out.push({
      name: m[1],
      title: link ? (link.innerText || '').trim() : m[1],
      description: desc ? ((desc as HTMLElement).innerText || '').trim().slice(0, 300) : '',
      subscribers: subs ? ((subs as HTMLElement).innerText || '').trim() : null,
      over18: Boolean(el.querySelector('.nsfw-stamp')) || /over18|nsfw/.test(el.className)
    });
    if (out.length >= 25) break;
  }
  const text = ((document.body && document.body.innerText) || '').slice(0, 2000).toLowerCase();
  return { hasResults: out.length > 0 || Boolean(document.querySelector('.search-result-listing, #siteTable')), communities: out, textSample: text };
}

export function normalizeRedditCommunities(raw: RawRedditCommunity[], plan: ResearchPlan): ResearchSourceCandidate[] {
  const q = redditQueryFor(plan);
  return raw
    .filter((r) => SUBREDDIT_RE.test(r.name) && r.name.toLowerCase() !== 'all')
    .map((r): ResearchSourceCandidate => {
      const scored = scoreSource(plan, `${r.name} ${r.title}`, r.description);
      const kind = q ? 'reddit_search' : 'reddit_subreddit';
      return {
        platform: 'reddit',
        kind,
        target: r.name,
        query: q,
        name: q ? `r/${r.name} · search` : `r/${r.name}`,
        url: redditListingUrl({ kind, target: r.name, query: q || null }, plan.lookbackDays),
        description: r.description || null,
        // Adult-content communities are never opened (LinkProspect never confirms the gate).
        access: r.over18 ? 'NOT_ACCESSIBLE' : 'PUBLIC',
        audience: r.subscribers ? (/member|subscriber|reader/i.test(r.subscribers) ? r.subscribers : `${r.subscribers} members`) : null,
        relevance: r.over18 ? 0 : scored.relevance,
        reason: r.over18 ? 'adult-content community - never opened' : scored.reason,
        origin: 'discovered'
      };
    });
}

// ---------------------------------------------------------------------------
// Instagram: hashtag pages and the search panel

/** In-page: what an Instagram hashtag page shows (post links only; nothing is opened). */
export function extractInstagramTagPageInPage(): { postLinks: number; textSample: string } {
  const links = new Set<string>();
  for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/p/"], a[href*="/reel/"]'))) links.add(a.getAttribute('href') || '');
  return { postLinks: links.size, textSample: ((document.body && document.body.innerText) || '').slice(0, 2000).toLowerCase() };
}

export interface RawInstagramAccountResult {
  username: string;
  lines: string[];
}

/** In-page: accounts listed in Instagram's search panel after the operator-visible search box was filled. */
export function extractInstagramSearchPanelInPage(): { accounts: RawInstagramAccountResult[] } {
  const out: RawInstagramAccountResult[] = [];
  const seen = new Set<string>();
  const reserved = /^(explore|reels|direct|accounts|p|reel|stories|about|legal|developer|web|challenge|emails)$/i;
  for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href^="/"][role="link"], div[role="dialog"] a[href^="/"], a[href^="/"]'))) {
    const m = /^\/([A-Za-z0-9._]{1,30})\/?$/.exec(a.getAttribute('href') || '');
    if (!m || reserved.test(m[1]) || seen.has(m[1].toLowerCase())) continue;
    const lines = (a.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0 || lines[0].toLowerCase() !== m[1].toLowerCase()) continue;
    seen.add(m[1].toLowerCase());
    out.push({ username: m[1], lines: lines.slice(1, 4) });
    if (out.length >= 20) break;
  }
  return { accounts: out };
}

export function normalizeInstagramAccounts(raw: RawInstagramAccountResult[], plan: ResearchPlan): ResearchSourceCandidate[] {
  return raw.map((r) => {
    const description = r.lines.join(' · ') || null;
    const scored = scoreSource(plan, r.username, description);
    return {
      platform: 'instagram' as const,
      kind: 'instagram_account' as const,
      target: r.username,
      query: '',
      name: `@${r.username}`,
      url: instagramAccountUrl(r.username),
      description,
      access: 'UNKNOWN' as const,
      audience: null,
      relevance: scored.relevance,
      reason: scored.reason,
      origin: 'discovered' as const
    };
  });
}

/** Is the plan asking for property demand, business openings, or both (for messages). */
export function planGoals(plan: Pick<ResearchPlan, 'categories'>): { property: boolean; business: boolean } {
  return { property: plan.categories.some((c) => PROPERTY_CATEGORIES.includes(c)), business: plan.categories.some((c) => BUSINESS_CATEGORIES.includes(c)) };
}

import type { OpeningStatus, PropertyCategory } from '../../shared/types/discovery';
import { UAE_AREAS, areasIn, citiesIn } from './uae-geo';

/**
 * Deterministic text signals. They decide which posts are worth an AI call,
 * supply the evidence phrases the AI result must be grounded in, and provide
 * a complete (if conservative) rules-only classification when no AI is
 * configured. Every match is a literal phrase in the post.
 */

const any = (patterns: RegExp[], text: string): RegExpExecArray | null => {
  for (const p of patterns) {
    const m = p.exec(text);
    if (m) return m;
  }
  return null;
};

/** Short area aliases that are too generic to mean "UAE" on their own. */
const GENERIC_AREA_ALIASES = new Set(['marina', 'downtown', 'the palm', 'yas', 'jumeirah']);

export function uaeSignal(text: string): boolean {
  if (citiesIn(text).length > 0 || /\b(uae|u\.a\.e\.?|emirates)\b/i.test(text)) return true;
  return areasIn(text).some(({ area }) => UAE_AREAS[area].aliases.some((a) => !GENERIC_AREA_ALIASES.has(a) && new RegExp(`\\b${a}\\b`, 'i').test(text)));
}

// --- real estate --------------------------------------------------------------

/** First-person demand: someone is LOOKING for a property. */
export const DEMAND_PATTERNS: RegExp[] = [
  /\b(looking|searching|hunting)\s+(for|to\s+(rent|buy|lease|purchase))\b/i,
  /\b(i|we)\s+(need|want|require|am\s+looking|are\s+looking)\b/i,
  /\bneed(ed)?\s+(a|an|urgent|urgently)?\s*(\d\s*(br|bhk|bed(room)?s?)|studio|apartment|flat|villa|room|office|shop|warehouse|townhouse|place)\b/i,
  /\b(want|wanting|planning)\s+to\s+(rent|buy|lease|purchase|move)\b/i,
  /\b(any|anyone\s+(know|have|has))\b.{0,60}\b(apartment|flat|villa|studio|room|office|shop|warehouse|townhouse|place)\b.{0,40}\b(for\s+rent|available|to\s+rent|for\s+sale)\b/i,
  /\b(recommend|suggest)\b.{0,40}\b(area|community|building|neighbourhood|neighborhood)\b.{0,40}\b(to\s+live|to\s+rent|to\s+buy|for\s+(a\s+)?family)\b/i,
  /\b(iso|wtb|wanted)\b[:\s]/i,
  /\b(budget\s+(is|of|around|up\s+to)|my\s+budget)\b/i
];

/** Marketing: someone is OFFERING a property. */
export const ADVERT_PATTERNS: RegExp[] = [
  // A landlord / seller looking for a counterparty is offering, not looking for, a property.
  /\b(looking|searching)\s+for\s+(a\s+|new\s+)?(tenants?|buyers?|investors?|flat\s?mates?|room\s?mates?|occupants?)\b/i,
  /\b(for\s+rent|for\s+sale|available\s+(now|for\s+rent|immediately))\b.{0,80}\b(call|whatsapp|contact|dm|inbox)\b/i,
  /\b(rera|brn|orn|permit\s+no|dld\s+permit)\b/i,
  /\b(no\s+commission|zero\s+commission|0%\s+commission|direct\s+from\s+(the\s+)?(owner|developer))\b/i,
  /\b(payment\s+plan|handover\s+in|off[-\s]?plan|book\s+(now|your\s+unit)|limited\s+units)\b/i,
  /\b(spacious|luxurious|brand\s+new)\b.{0,60}\b(for\s+rent|for\s+sale|available)\b/i
];
export const AGENT_PATTERNS: RegExp[] = [/\b(real\s+estate\s+(agent|broker|consultant)|property\s+consultant|i\s+am\s+an?\s+(agent|broker)|our\s+agency|listing\s+of\s+the\s+day)\b/i];

const PROPERTY_WORDS = /\b(apartments?|flats?|villas?|studios?|townhouses?|penthouses?|rooms?|bedspaces?|partitions?|\d\s*(br|bhk|bed(room)?s?)|offices?|shops?|retail\s+space|warehouses?|showrooms?|land|plots?|propert(y|ies)|listings?|real\s+estate)\b/i;
const COMMERCIAL_WORDS = /\b(office|shop|retail\s+space|warehouse|showroom|commercial|restaurant\s+space|kiosk|clinic\s+space|labou?r\s+camp)\b/i;
const BUY_WORDS = /\b(buy|buying|purchase|purchasing|own|mortgage|invest|investment|for\s+sale)\b/i;
const RENT_WORDS = /\b(rent|renting|rental|lease|leasing|tenant|yearly|monthly|cheques?)\b/i;

export function propertyTypeIn(text: string): string | null {
  const m = /\b(\d\s*(?:br|bhk|bed(?:room)?s?)\s+)?(apartment|flat|villa|studio|townhouse|penthouse|room|bedspace|partition|office|shop|retail space|warehouse|showroom|land|plot)\b/i.exec(text);
  return m ? m[2].toLowerCase() : null;
}

export function bedroomsIn(text: string): string | null {
  if (/\bstudio\b/i.test(text)) return 'Studio';
  const m = /\b(\d)\s*(br|bhk|bed(room)?s?|b\/r)\b/i.exec(text) ?? /\b(one|two|three|four|five)\s+bed(room)?s?\b/i.exec(text);
  if (!m) return null;
  const words: Record<string, string> = { one: '1', two: '2', three: '3', four: '4', five: '5' };
  return `${words[m[1].toLowerCase()] ?? m[1]} BR`;
}

/** A budget only as literally written in the post (currency + amount, or amount + currency / k / per year). */
export function budgetIn(text: string): string | null {
  const m =
    /\b(aed|dhs?|dirhams?)\s?\d[\d,.]*\s?(k|m|million)?\b/i.exec(text) ??
    /\b\d[\d,.]*\s?(k|m|million)?\s?(aed|dhs?|dirhams?)\b/i.exec(text) ??
    /\b(budget|max|maximum|up\s+to|around)\s*(of\s*)?:?\s*\d[\d,.]*\s?(k|m|million)?\b/i.exec(text);
  return m ? m[0].trim() : null;
}

export function moveInIn(text: string): string | null {
  const m = /\b(move|moving|shift|shifting|start(ing)?)\s+(in\s+)?(on|from|by|in|before|after)?\s*(asap|immediately|urgently|next\s+(week|month)|this\s+(week|month)|(january|february|march|april|may|june|july|august|september|october|november|december)(\s+\d{1,2})?|\d{1,2}(st|nd|rd|th)?\s+(of\s+)?(january|february|march|april|may|june|july|august|september|october|november|december))\b/i.exec(text);
  return m ? m[0].trim() : null;
}

export interface PropertyRuleResult {
  category: PropertyCategory;
  intent: 'BUY' | 'RENT' | null;
  evidence: string | null;
}

/** Rules-only property classification. Demand wins only when it is literally first-person demand. */
export function classifyPropertyByRules(text: string): PropertyRuleResult {
  if (!PROPERTY_WORDS.test(text)) return { category: 'IRRELEVANT', intent: null, evidence: null };
  const demand = any(DEMAND_PATTERNS, text);
  const advert = any(ADVERT_PATTERNS, text);
  const agent = any(AGENT_PATTERNS, text);
  const intent: 'BUY' | 'RENT' | null = BUY_WORDS.test(text) && !RENT_WORDS.test(text) ? 'BUY' : RENT_WORDS.test(text) ? 'RENT' : BUY_WORDS.test(text) ? 'BUY' : null;
  if (demand && !advert && !agent) {
    const category: PropertyCategory = COMMERCIAL_WORDS.test(text) ? 'COMMERCIAL_PROPERTY_SEEKER' : intent === 'BUY' ? 'PROPERTY_BUYER' : 'PROPERTY_RENTER';
    return { category, intent, evidence: sentenceAround(text, demand.index) };
  }
  if (agent) return { category: 'AGENT_PROMOTION', intent, evidence: sentenceAround(text, agent.index) };
  if (advert) return { category: 'PROPERTY_ADVERTISEMENT', intent, evidence: sentenceAround(text, advert.index) };
  return { category: 'GENERAL_DISCUSSION', intent, evidence: null };
}

export function hasDemandEvidence(text: string): boolean {
  return any(DEMAND_PATTERNS, text) !== null;
}
export function hasAdvertEvidence(text: string): boolean {
  return any(ADVERT_PATTERNS, text) !== null || any(AGENT_PATTERNS, text) !== null;
}

// --- new business openings ---------------------------------------------------

export const OPENING_EVIDENCE: Record<'NEWLY_OPENED' | 'COMING_SOON' | 'NEW_BRANCH', RegExp[]> = {
  // `\s*` also matches the hashtag forms (#NowOpen, #GrandOpening, #ComingSoon).
  NEWLY_OPENED: [/\b(now\s*open|now\s+opened|just\s+opened|newly\s+opened|grand\s*opening|soft\s*opening|officially\s+open(ed)?|opened\s+(its|our)\s+doors|we('|’)?re\s+(now\s+)?open|we\s+are\s+(now\s+)?open|opening\s+day\s+(is\s+)?today)\b/i],
  COMING_SOON: [/\b(coming\s*soon|opening\s*soon|launching\s+soon|opens?\s+(on|this|next)\b|opening\s+(on|this|next|in)\b|stay\s+tuned\s+for\s+(our\s+)?opening|set\s+to\s+open|will\s+(be\s+)?open(ing)?)\b/i],
  NEW_BRANCH: [/\b(new\s+branch|new\s+location|new\s+outlet|second\s+branch|third\s+branch|another\s+branch|newest\s+branch|now\s+(also\s+)?in\s+(dubai|abu\s+dhabi|sharjah|ajman|jlt|jvc|marina|downtown|business\s+bay|al\s+barsha))\b/i]
};

export const BUSINESS_CATEGORIES: Record<string, RegExp> = {
  restaurant: /\b(restaurant|bistro|eatery|grill|diner|steakhouse|kitchen)\b/i,
  cafe: /\b(caf[eé]|coffee\s+(shop|house|bar)|roastery|tea\s+house)\b/i,
  bakery: /\b(bakery|patisserie|boulangerie|pastry)\b/i,
  spa: /\b(spa|massage|wellness\s+cent(er|re)|hammam)\b/i,
  salon: /\b(salon|barber(shop)?|beauty\s+(cent(er|re)|lounge|parlou?r)|nail\s+(bar|studio)|hair\s+studio)\b/i,
  clinic: /\b(clinic|dental|dentist|medical\s+cent(er|re)|aesthetic|physiotherapy|polyclinic)\b/i,
  gym: /\b(gym|fitness\s+(studio|club|cent(er|re))|crossfit|pilates|yoga\s+studio|boxing\s+club)\b/i,
  retail: /\b(store|boutique|shop|showroom|concept\s+store|outlet|supermarket|pharmacy)\b/i
};

export function businessCategoryIn(text: string): string | null {
  for (const [category, re] of Object.entries(BUSINESS_CATEGORIES)) if (re.test(text)) return category;
  return null;
}

/**
 * Any word that could point at an opening at all. A post with none of these
 * ("Discover the flavours of ... at X") is an ordinary promotion: it is never
 * labelled even a *possible* opening.
 */
export const OPENING_CUE = /\b(new|newly|newest|open|opens|opened|opening|launch(?:ed|es|ing)?|coming|soon|stay\s+tuned|getting\s+ready|debut\w*|introducing|branch|branches|outlet)\b|#(now\s*open|coming\s*soon|grand\s*opening|new\w*)/i;

export function hasOpeningCue(text: string): boolean {
  return OPENING_CUE.test(text);
}

/** The opening status the text literally supports (strongest first), or null. */
export function openingEvidenceIn(text: string): { status: 'NEWLY_OPENED' | 'COMING_SOON' | 'NEW_BRANCH'; evidence: string } | null {
  for (const status of ['NEW_BRANCH', 'NEWLY_OPENED', 'COMING_SOON'] as const) {
    const m = any(OPENING_EVIDENCE[status], text);
    if (m) return { status, evidence: sentenceAround(text, m.index) };
  }
  return null;
}

/** Rules-only opening classification. */
export function classifyOpeningByRules(text: string): { status: OpeningStatus; category: string | null; evidence: string | null } {
  const category = businessCategoryIn(text);
  const opening = openingEvidenceIn(text);
  if (!category && !opening) return { status: 'IRRELEVANT', category: null, evidence: null };
  if (opening && category) return { status: opening.status, category, evidence: opening.evidence };
  if (opening) return { status: 'POSSIBLE_OPENING_UNVERIFIED', category, evidence: opening.evidence };
  return { status: 'ESTABLISHED_BUSINESS', category, evidence: null };
}

export function openingDateIn(text: string): string | null {
  const m =
    /\b(\d{1,2}(st|nd|rd|th)?\s+(of\s+)?(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)(\s+\d{4})?)\b/i.exec(text) ??
    /\b((jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)\s+\d{1,2}(st|nd|rd|th)?(,?\s+\d{4})?)\b/i.exec(text) ??
    /\b(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})\b/.exec(text);
  return m ? m[1].trim() : null;
}

/** Public URLs literally present in the post. */
export function urlsIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)].map((m) => m[0].replace(/[.,!?;:]+$/, ''));
}

// --- prefilter -----------------------------------------------------------------

export interface PostSignals {
  uae: boolean;
  property: boolean;
  business: boolean;
}

/** Cheap gate before any AI call: a post with none of these cannot become a lead. */
export function postSignals(text: string): PostSignals {
  return {
    uae: uaeSignal(text),
    property: PROPERTY_WORDS.test(text) && (RENT_WORDS.test(text) || BUY_WORDS.test(text) || hasDemandEvidence(text)),
    business: businessCategoryIn(text) !== null || openingEvidenceIn(text) !== null
  };
}

/** The sentence (or a bounded window) around a match, used as a literal evidence quote. */
export function sentenceAround(text: string, index: number, max = 240): string {
  const start = Math.max(0, text.lastIndexOf('\n', index) + 1, ...['. ', '! ', '? '].map((d) => text.lastIndexOf(d, index) + 2).filter((i) => i > 1));
  const endCandidates = ['\n', '. ', '! ', '? '].map((d) => text.indexOf(d, index)).filter((i) => i >= 0);
  const end = endCandidates.length ? Math.min(...endCandidates) + 1 : text.length;
  const s = text.slice(start, end).trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

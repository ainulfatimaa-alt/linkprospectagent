export type DiscoveryPlatform = 'reddit' | 'facebook' | 'instagram' | 'manual';
export type DiscoverySourceKind = 'reddit_subreddit' | 'reddit_search' | 'facebook_group' | 'instagram_hashtag' | 'instagram_account' | 'manual_import';
export type SourceHealth = 'UNKNOWN' | 'OK' | 'NOT_CONFIGURED' | 'ERROR' | 'RATE_LIMITED' | 'LOGIN_REQUIRED' | 'BLOCKED' | 'NOT_ACCESSIBLE';

export interface DiscoverySource {
  id: number;
  platform: DiscoveryPlatform;
  kind: DiscoverySourceKind;
  name: string;
  /** Subreddit name (or "all" for a Reddit-wide search), Facebook group id/slug, Instagram hashtag (no #) or username. */
  target: string;
  /** Search keywords (Reddit search, or a search inside a subreddit). */
  query: string | null;
  enabled: boolean;
  health: SourceHealth;
  healthDetail: string | null;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  createdAt: string;
}

export type PropertyCategory = 'PROPERTY_BUYER' | 'PROPERTY_RENTER' | 'COMMERCIAL_PROPERTY_SEEKER' | 'PROPERTY_ADVERTISEMENT' | 'AGENT_PROMOTION' | 'GENERAL_DISCUSSION' | 'IRRELEVANT';
export type OpeningStatus = 'COMING_SOON' | 'NEWLY_OPENED' | 'NEW_BRANCH' | 'POSSIBLE_OPENING_UNVERIFIED' | 'ESTABLISHED_BUSINESS' | 'IRRELEVANT';
/** EVIDENCED: the required evidence phrase is quoted from the post. NEEDS_REVIEW: plausible but not evidenced. RULES_ONLY: no AI was available; keyword rules only. */
export type LeadVerification = 'EVIDENCED' | 'NEEDS_REVIEW' | 'RULES_ONLY';
export type PropertyLeadStatus = 'new' | 'reviewed' | 'contacted' | 'converted' | 'ignored';
export type BusinessLeadStatus = 'new' | 'reviewed' | 'contacted' | 'ignored';

export const PROPERTY_ACTIONABLE: readonly PropertyCategory[] = ['PROPERTY_BUYER', 'PROPERTY_RENTER', 'COMMERCIAL_PROPERTY_SEEKER'];
export const OPENING_ACTIONABLE: readonly OpeningStatus[] = ['COMING_SOON', 'NEWLY_OPENED', 'NEW_BRANCH'];

export interface PropertyLead {
  id: number;
  code: string;
  category: PropertyCategory;
  intent: 'BUY' | 'RENT' | null;
  propertyType: string | null;
  city: string | null;
  area: string | null;
  budget: string | null;
  bedrooms: string | null;
  moveIn: string | null;
  requirements: string | null;
  platform: DiscoveryPlatform;
  sourceUrl: string | null;
  author: string | null;
  postedAt: string | null;
  discoveredAt: string;
  evidence: string | null;
  score: number;
  confidence: number | null;
  verification: LeadVerification;
  status: PropertyLeadStatus;
  mentions: number;
  highPriority: boolean;
  jobId: number | null;
  /** AI research run (AR-n) or discovery job (JOB-n) that found the post. */
  researchRunCode: string | null;
  /** The post text as collected (bounded), for the lead details view. */
  postText: string | null;
}

export interface BusinessLead {
  id: number;
  code: string;
  businessName: string;
  category: string | null;
  openingStatus: OpeningStatus;
  openingDate: string | null;
  city: string | null;
  area: string | null;
  website: string | null;
  socialProfile: string | null;
  platform: DiscoveryPlatform;
  sourceUrl: string | null;
  postedAt: string | null;
  discoveredAt: string;
  evidence: string | null;
  score: number;
  confidence: number | null;
  verification: LeadVerification;
  status: BusinessLeadStatus;
  mentions: number;
  highPriority: boolean;
  jobId: number | null;
  /** The account that published the post (for an opening, often the business itself). */
  author: string | null;
  researchRunCode: string | null;
  postText: string | null;
}

export interface DiscoveryJob {
  id: number;
  code: string;
  trigger: 'scheduled' | 'manual' | 'import';
  businessDate: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'interrupted';
  params: Record<string, unknown>;
  startedAt: string;
  finishedAt: string | null;
  retrieved: number;
  newPosts: number;
  duplicates: number;
  classified: number;
  qualified: number;
  propertyLeads: number;
  businessLeads: number;
  failures: number;
  sourceResults: SourceRunResult[];
  errors: string[];
  reportPath: string | null;
}

export interface SourceRunResult {
  sourceId: number | null;
  name: string;
  platform: DiscoveryPlatform;
  health: SourceHealth;
  retrieved: number;
  newPosts: number;
  duplicates: number;
  qualified: number;
  error: string | null;
}

export interface LeadFilter {
  /** Inclusive ISO date (YYYY-MM-DD), business timezone, on the date chosen by `dateField`. */
  from?: string | null;
  to?: string | null;
  /** Which date `from`/`to` apply to: when the post was published, or when LinkProspect found it (default). */
  dateField?: 'discovered' | 'published';
  verification?: LeadVerification[];
  /** 0-1. */
  minConfidence?: number | null;
  /** Client-facing property kind (see shared/utils/leads PropertyLeadKind). */
  propertyKind?: string | null;
  openingStatuses?: OpeningStatus[];
  /** Export only these leads (selected rows). */
  ids?: number[];
  /** Workbook contents: both lead types (default) or only one. */
  leadTypes?: ('property' | 'business')[];
  platforms?: DiscoveryPlatform[];
  city?: string | null;
  category?: string | null;
  highPriorityOnly?: boolean;
  statuses?: string[];
  limit?: number;
  offset?: number;
}

export interface DiscoveryOverview {
  sources: DiscoverySource[];
  /** Only the AI key: social platforms need no API credentials (they are researched in the operator's browser sessions). */
  credentials: { groq: boolean };
  lastJob: DiscoveryJob | null;
  runningJob: DiscoveryJob | null;
  nextScheduledAt: string | null;
  counts: { propertyLeadsToday: number; businessLeadsToday: number; highPriorityToday: number; unclassifiedPosts: number };
}

export interface ManualImportItem {
  platform: DiscoveryPlatform;
  url: string | null;
  text: string;
  author?: string | null;
  postedAt?: string | null;
}

export interface ImportSummary {
  received: number;
  imported: number;
  duplicates: number;
  invalid: number;
  problems: string[];
  jobId: number | null;
  propertyLeads: number;
  businessLeads: number;
}

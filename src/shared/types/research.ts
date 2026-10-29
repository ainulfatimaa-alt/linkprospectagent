import type { DiscoverySourceKind } from './discovery';
import type { ResearchCategory, SocialPlatform, SocialTaskStatus } from './social';

/**
 * One-prompt AI lead research. The operator writes what they want in plain
 * language; the app turns it into an editable research plan, suggests and
 * discovers sources on each platform (in the operator's own signed-in, visible
 * browser windows), and runs the existing supervised research for the sources
 * the operator keeps selected. Nothing here bypasses a platform's own access
 * rules: private groups are never joined, challenges are never solved.
 */

export const PROPERTY_CATEGORIES: ResearchCategory[] = ['apartment_rent', 'apartment_buy', 'villa', 'office', 'commercial'];
export const BUSINESS_CATEGORIES: ResearchCategory[] = ['restaurant', 'cafe', 'spa', 'salon', 'clinic', 'gym', 'retail', 'new_branch'];

export interface ResearchPlan {
  /** The operator's words, verbatim. */
  prompt: string;
  categories: ResearchCategory[];
  /** Canonical UAE cities / areas named in the prompt. Empty = anywhere in the UAE. */
  locations: string[];
  /** How far back a post may be (days). */
  lookbackDays: number;
  /** Extra phrases a post must contain (only quoted phrases from the prompt; empty = no extra restriction). */
  requiredPhrases: string[];
  /** Platforms the run covers. */
  platforms: SocialPlatform[];
  /** Minimum AI relevance score (0-100) for a lead to be kept. */
  minRelevance: number;
  /** Posts read per source, and sources per platform (research limits). */
  maxPostsPerSource: number;
  maxSourcesPerPlatform: number;
  /** Platform search terms used to find sources (editable). */
  searchTerms: {
    facebookGroups: string[];
    instagramHashtags: string[];
    instagramAccounts: string[];
    redditCommunities: string[];
    redditSearches: string[];
  };
  /** Plain-language explanations of the defaults the plan applied (shown to the operator). */
  notes: string[];
}

/** What the platform says about whether this account can read a source. Never guessed. */
export type SourceAccess = 'PUBLIC' | 'MEMBER' | 'PRIVATE' | 'NOT_ACCESSIBLE' | 'UNKNOWN';

export const SOURCE_ACCESS_LABEL: Record<SourceAccess, string> = {
  PUBLIC: 'Public',
  MEMBER: 'You are a member',
  PRIVATE: 'Private - not readable (LinkProspect never joins)',
  NOT_ACCESSIBLE: 'Not accessible',
  UNKNOWN: 'Checked when read'
};

/** A source found on a platform's own search page, or suggested from the plan (checked when it is read). */
export interface ResearchSourceCandidate {
  platform: SocialPlatform;
  kind: DiscoverySourceKind;
  /** Group id/slug, hashtag (no #), username, subreddit, or "all" for a Reddit-wide search. */
  target: string;
  /** Search words (Reddit searches); empty string when none. */
  query: string;
  name: string;
  url: string;
  description: string | null;
  access: SourceAccess;
  /** e.g. "12K members" as the platform showed it; never computed. */
  audience: string | null;
  relevance: number;
  reason: string;
  origin: 'discovered' | 'suggested';
}

export interface ResearchRunSource extends ResearchSourceCandidate {
  id: number;
  runId: number;
  selected: boolean;
  /** The discovery source the run reads (set when the run starts). */
  discoverySourceId: number | null;
  createdAt: string;
}

/**
 * draft: plan prepared, waiting for the operator to review sources and press Start.
 * awaiting_review: a daily run prepared by the scheduler (same as draft, but created automatically).
 */
export type ResearchRunStatus = 'draft' | 'awaiting_review' | 'running' | 'completed' | 'partial' | 'restricted' | 'failed' | 'cancelled' | 'interrupted';

export const RESEARCH_RUN_STATUS_LABEL: Record<ResearchRunStatus, string> = {
  draft: 'Ready to start',
  awaiting_review: 'Awaiting your review',
  running: 'Running',
  completed: 'Completed',
  partial: 'Partial',
  restricted: 'Restricted',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted'
};

/** What happened on one platform in a run. Only `completed` means every selected source was fully read. */
export type PlatformRunOutcome = 'completed' | 'partial' | 'restricted' | 'failed' | 'not_connected' | 'no_sources' | 'skipped' | 'stopped' | 'pending' | 'running';

export interface PlatformRunResult {
  platform: SocialPlatform;
  outcome: PlatformRunOutcome;
  taskId: number | null;
  taskCode: string | null;
  taskStatus: SocialTaskStatus | null;
  sourcesSelected: number;
  sourcesRead: number;
  propertyLeads: number;
  businessLeads: number;
  detail: string | null;
}

export interface ResearchRun {
  id: number;
  code: string;
  prompt: string;
  plan: ResearchPlan;
  status: ResearchRunStatus;
  trigger: 'manual' | 'daily';
  savedSearchId: number | null;
  businessDate: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  platformResults: PlatformRunResult[];
  propertyLeads: number;
  businessLeads: number;
  error: string | null;
}

export interface ResearchRunDetail extends ResearchRun {
  sources: ResearchRunSource[];
  /** The platform currently being worked on while the run is running. */
  currentPlatform: SocialPlatform | null;
  /** Per-platform counts explaining what was read and why posts were not kept (empty before the run starts). */
  diagnostics: PlatformDiagnostics[];
  /** Whether Facebook (when in the plan) has a group to read before the run may start. */
  facebookGate: FacebookGroupGate;
}

/**
 * Facebook groups before a run starts. A plan with Facebook never starts with
 * Facebook silently unread: without a selected group the app searches
 * Facebook's own group search (signed in), lists what it found for review, or
 * explains why there is nothing - and the operator either selects groups or
 * explicitly starts without Facebook.
 *
 * not_required: Facebook is not in the plan (or the run has started).
 * ready: at least one group is selected.
 * not_searched: signed in, not searched yet - pressing Start searches first.
 * searching: Facebook's group search is running now.
 * needs_selection: readable groups were found but none is selected.
 * none_found / not_connected / restricted / error: nothing to read, with the reason.
 */
export type FacebookGroupGateState = 'not_required' | 'ready' | 'not_searched' | 'searching' | 'needs_selection' | 'none_found' | 'not_connected' | 'restricted' | 'error';

export interface FacebookGroupGate {
  state: FacebookGroupGateState;
  message: string | null;
  /** Facebook groups listed for this run, readable ones, and selected ones. */
  groups: number;
  readable: number;
  selected: number;
}

/** One source as it was actually read in a run. */
export interface SourceDiagnostics {
  name: string;
  outcome: string;
  postsEncountered: number;
  postsInDateRange: number;
  newPosts: number;
  duplicates: number;
  detail: string | null;
}

/**
 * What one platform's part of a run really did, from stored records only:
 * POSTS EXAMINED -> RELEVANT POSTS -> VERIFIED / UNVERIFIED LEADS, plus the
 * reasons posts were rejected. Nothing here is estimated.
 */
export interface PlatformDiagnostics {
  platform: SocialPlatform;
  sourcesSuggested: number;
  sourcesSelected: number;
  sourcesExamined: number;
  sourcesSkipped: number;
  /** Posts visible on the source pages that were read. */
  postsEncountered: number;
  /** Of those, posts inside the plan's date range (and containing any required phrase). */
  postsInDateRange: number;
  /** New posts stored and parsed (after removing posts seen before). */
  postsParsed: number;
  duplicates: number;
  /** Posts the classifier looked at in this run. */
  postsClassified: number;
  rejectedNotUae: number;
  rejectedNoSignal: number;
  /** Adverts, agent promotions, general discussion, established businesses, irrelevant. */
  rejectedCategory: number;
  /** Looked like a lead but scored below the minimum relevance or fell outside the plan's scope. */
  rejectedRelevanceOrScope: number;
  /** Relevant posts: classified as a property request or an opening. */
  relevantPosts: number;
  propertyLeads: number;
  businessLeads: number;
  verifiedLeads: number;
  unverifiedLeads: number;
  errors: string[];
  restrictions: string[];
  sources: SourceDiagnostics[];
}

export interface SavedResearch {
  id: number;
  name: string;
  prompt: string;
  plan: ResearchPlan;
  daily: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastQueuedDate: string | null;
  /** HH:MM (business time zone) when the day's run is prepared; null = the app-wide daily time. */
  dailyTime: string | null;
  /** Folder for the day's Excel workbook once the day's run is completed; null = no automatic file. */
  exportFolder: string | null;
}

export interface StartResearchOptions {
  /** Platforms the operator explicitly chose to leave unread (reported "not examined"; never applied silently). */
  skipPlatforms?: SocialPlatform[];
}

export interface SourceDiscoveryResult {
  platform: SocialPlatform;
  /** What the discovery could do: discovered on the platform, only suggestions (window not signed in), or stopped. */
  outcome: 'discovered' | 'suggested_only' | 'restricted' | 'error';
  added: number;
  detail: string | null;
}

export interface ResearchOverview {
  runs: ResearchRun[];
  saved: SavedResearch[];
  /** The run in progress, if any. */
  active: ResearchRunDetail | null;
}

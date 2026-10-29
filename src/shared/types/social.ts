import type { DiscoverySource } from './discovery';

/**
 * Social research in the operator's own signed-in browser sessions
 * (Facebook groups, Instagram accounts / hashtags, Reddit communities). No
 * API, token or developer account: each platform has its own dedicated,
 * visible browser profile, the operator signs in by hand, and research runs
 * only when the operator starts it.
 */
export const SOCIAL_PLATFORMS = ['facebook', 'instagram', 'reddit'] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

export const SOCIAL_PLATFORM_LABEL: Record<SocialPlatform, string> = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  reddit: 'Reddit'
};

/** Prefix of a research task code (FB-12, IG-13, RD-14). */
export const SOCIAL_TASK_PREFIX: Record<SocialPlatform, string> = {
  facebook: 'FB',
  instagram: 'IG',
  reddit: 'RD'
};

/** Account state of a dedicated research browser, from the page the operator sees. */
export type SocialAccountState = 'DISCONNECTED' | 'LOGIN_REQUIRED' | 'CONNECTED' | 'CHECKPOINT' | 'CAPTCHA' | 'TWO_FACTOR' | 'RESTRICTED' | 'UNKNOWN';

export function isSocialChallenge(state: SocialAccountState): boolean {
  return state === 'CHECKPOINT' || state === 'CAPTCHA' || state === 'TWO_FACTOR' || state === 'RESTRICTED';
}

export interface SocialStateResult {
  state: SocialAccountState;
  isAuthenticated: boolean;
  reason: string;
  currentUrl: string | null;
  detectedAt: string;
}

export interface SocialSessionStatus {
  platform: SocialPlatform;
  state: SocialAccountState;
  isAuthenticated: boolean;
  reason: string;
  browserOpen: boolean;
  loginInProgress: boolean;
  lastCheckedAt: string | null;
  /** Last time this app session saw the account signed in (in memory; the window must be open to check). */
  lastConnectedAt: string | null;
  lastError: string | null;
  profilePath: string;
}

/** Research categories the operator can select (real estate and new-business). Shared by all platforms. */
export const RESEARCH_CATEGORIES = [
  'apartment_rent',
  'apartment_buy',
  'villa',
  'office',
  'commercial',
  'restaurant',
  'cafe',
  'spa',
  'salon',
  'clinic',
  'gym',
  'retail',
  'new_branch'
] as const;
export type ResearchCategory = (typeof RESEARCH_CATEGORIES)[number];

export const RESEARCH_CATEGORY_LABEL: Record<ResearchCategory, string> = {
  apartment_rent: 'Apartment to rent',
  apartment_buy: 'Apartment to buy',
  villa: 'Villa (buy or rent)',
  office: 'Office space',
  commercial: 'Other commercial property',
  restaurant: 'New restaurants',
  cafe: 'New cafés',
  spa: 'New spas',
  salon: 'New salons',
  clinic: 'New clinics',
  gym: 'New gyms',
  retail: 'New retail businesses',
  new_branch: 'New branches'
};

/**
 * One source's outcome in a research run. Anything other than OK means the
 * source was NOT fully researched and the run cannot be reported as completed.
 */
export type SourceReadOutcome = 'OK' | 'NOT_ACCESSIBLE' | 'LOGIN_REQUIRED' | 'BLOCKED' | 'RATE_LIMITED' | 'LAYOUT_UNRECOGNIZED' | 'STOPPED' | 'NOT_RUN' | 'ERROR';

export interface SocialSourceResult {
  sourceId: number;
  name: string;
  /** Group id, account, hashtag or subreddit (with the search keywords, if any). */
  target: string;
  outcome: SourceReadOutcome;
  postsSeen: number;
  postsInScope: number;
  newPosts: number;
  duplicates: number;
  detail: string | null;
}

/**
 * queued: waiting for the operator (shown as AWAITING_USER_REVIEW).
 * disconnected: stopped because the account was signed out / the window closed.
 * restricted: stopped by a security check, restriction or rate limit.
 */
export type SocialTaskStatus = 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'disconnected' | 'restricted' | 'cancelled' | 'interrupted' | 'superseded';

export interface SocialResearchTask {
  id: number;
  platform: SocialPlatform;
  code: string;
  trigger: 'scheduled' | 'manual';
  businessDate: string;
  status: SocialTaskStatus;
  sourceIds: number[];
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  jobId: number | null;
  results: SocialSourceResult[];
  propertyLeads: number;
  businessLeads: number;
  error: string | null;
}

/** The run states the operator sees. */
export type SocialRunDisplayStatus = 'AWAITING_USER_REVIEW' | 'RUNNING' | 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'DISCONNECTED' | 'RESTRICTED' | 'CANCELLED' | 'INTERRUPTED' | 'SUPERSEDED';

export function taskDisplayStatus(status: SocialTaskStatus): SocialRunDisplayStatus {
  return status === 'queued' ? 'AWAITING_USER_REVIEW' : (status.toUpperCase() as SocialRunDisplayStatus);
}

export interface SocialResearchProgress {
  platform: SocialPlatform;
  taskId: number;
  taskCode: string;
  currentSource: string | null;
  sourcesDone: number;
  sourcesTotal: number;
  postsSeen: number;
  stopRequested: boolean;
  phase: 'checking' | 'reading' | 'classifying' | 'finishing';
}

export interface SocialResearchOverview {
  platform: SocialPlatform;
  session: SocialSessionStatus;
  sources: DiscoverySource[];
  queued: SocialResearchTask[];
  running: SocialResearchProgress | null;
  recent: SocialResearchTask[];
}

/** Connection status of every platform at a glance (Settings, Dashboard, Sources & Runs). */
export interface SocialConnectionsSummary {
  platforms: Record<SocialPlatform, { session: SocialSessionStatus; enabledSources: number; queued: number; running: boolean }>;
}

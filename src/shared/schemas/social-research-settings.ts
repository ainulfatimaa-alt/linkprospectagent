import type { AppSettings } from './settings.schema';
import type { ResearchCategory, SocialPlatform } from '../types/social';

/** A platform's research settings, under one shape (the stored keys differ per platform). */
export interface PlatformResearchSettings {
  instructions: string;
  keywords: string[];
  locations: string[];
  categories: ResearchCategory[];
  lookbackDays: number;
  maxPosts: number;
  pauseSeconds: number;
  relevanceThreshold: number;
  dailyQueue: boolean;
}

type KeyOf<T> = { [K in keyof AppSettings]: AppSettings[K] extends T ? K : never }[keyof AppSettings];

export interface ResearchSettingKeys {
  instructions: KeyOf<string>;
  keywords: KeyOf<string[]>;
  locations: KeyOf<string[]>;
  categories: KeyOf<ResearchCategory[]>;
  lookbackDays: KeyOf<number>;
  maxPosts: KeyOf<number>;
  pauseSeconds: KeyOf<number>;
  relevanceThreshold: KeyOf<number>;
  dailyQueue: KeyOf<boolean>;
}

export const RESEARCH_SETTING_KEYS: Record<SocialPlatform, ResearchSettingKeys> = {
  facebook: {
    instructions: 'facebookResearchInstructions',
    keywords: 'facebookResearchKeywords',
    locations: 'facebookResearchLocations',
    categories: 'facebookResearchCategories',
    lookbackDays: 'facebookLookbackDays',
    maxPosts: 'facebookMaxPostsPerGroup',
    pauseSeconds: 'facebookScrollPauseSeconds',
    relevanceThreshold: 'facebookRelevanceThreshold',
    dailyQueue: 'facebookDailyQueue'
  },
  instagram: {
    instructions: 'instagramResearchInstructions',
    keywords: 'instagramResearchKeywords',
    locations: 'instagramResearchLocations',
    categories: 'instagramResearchCategories',
    lookbackDays: 'instagramLookbackDays',
    maxPosts: 'instagramMaxPostsPerSource',
    pauseSeconds: 'instagramPauseSeconds',
    relevanceThreshold: 'instagramRelevanceThreshold',
    dailyQueue: 'instagramDailyQueue'
  },
  reddit: {
    instructions: 'redditResearchInstructions',
    keywords: 'redditResearchKeywords',
    locations: 'redditResearchLocations',
    categories: 'redditResearchCategories',
    lookbackDays: 'redditLookbackDays',
    maxPosts: 'redditMaxPostsPerSource',
    pauseSeconds: 'redditPauseSeconds',
    relevanceThreshold: 'redditRelevanceThreshold',
    dailyQueue: 'redditDailyQueue'
  }
};

/** Input limits shown in the UI (the schema enforces the same ranges). */
export const RESEARCH_SETTING_LIMITS: Record<SocialPlatform, { lookbackMax: number; maxPostsMin: number; maxPostsMax: number; pauseMin: number; pauseMax: number }> = {
  facebook: { lookbackMax: 30, maxPostsMin: 5, maxPostsMax: 200, pauseMin: 2, pauseMax: 30 },
  instagram: { lookbackMax: 60, maxPostsMin: 5, maxPostsMax: 100, pauseMin: 3, pauseMax: 60 },
  reddit: { lookbackMax: 60, maxPostsMin: 5, maxPostsMax: 100, pauseMin: 2, pauseMax: 60 }
};

export function researchSettingsOf(s: AppSettings, platform: SocialPlatform): PlatformResearchSettings {
  const k = RESEARCH_SETTING_KEYS[platform];
  return {
    instructions: s[k.instructions],
    keywords: s[k.keywords],
    locations: s[k.locations],
    categories: s[k.categories],
    lookbackDays: s[k.lookbackDays],
    maxPosts: s[k.maxPosts],
    pauseSeconds: s[k.pauseSeconds],
    relevanceThreshold: s[k.relevanceThreshold],
    dailyQueue: s[k.dailyQueue]
  };
}

/** The settings update that stores `values` under the platform's keys. */
export function researchSettingsUpdate(platform: SocialPlatform, values: PlatformResearchSettings): Partial<AppSettings> {
  const k = RESEARCH_SETTING_KEYS[platform];
  return {
    [k.instructions]: values.instructions,
    [k.keywords]: values.keywords,
    [k.locations]: values.locations,
    [k.categories]: values.categories,
    [k.lookbackDays]: values.lookbackDays,
    [k.maxPosts]: values.maxPosts,
    [k.pauseSeconds]: values.pauseSeconds,
    [k.relevanceThreshold]: values.relevanceThreshold,
    [k.dailyQueue]: values.dailyQueue
  };
}

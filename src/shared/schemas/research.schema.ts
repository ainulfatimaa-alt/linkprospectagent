import { z } from 'zod';
import { RESEARCH_CATEGORIES, SOCIAL_PLATFORMS } from '../types/social';

/** Renderer input for one-prompt research. The plan is clamped again in the main process (normalizePlan). */
const terms = z.array(z.string().max(80)).max(20);

export const ResearchPlanSchema = z
  .object({
    prompt: z.string().max(4000),
    categories: z.array(z.enum(RESEARCH_CATEGORIES)).max(RESEARCH_CATEGORIES.length),
    locations: terms,
    lookbackDays: z.number().int().min(1).max(90),
    requiredPhrases: z.array(z.string().max(80)).max(10),
    platforms: z.array(z.enum(SOCIAL_PLATFORMS)).max(3),
    minRelevance: z.number().int().min(0).max(100),
    maxPostsPerSource: z.number().int().min(1).max(100),
    maxSourcesPerPlatform: z.number().int().min(1).max(20),
    searchTerms: z.object({ facebookGroups: terms, instagramHashtags: terms, instagramAccounts: terms, redditCommunities: terms, redditSearches: terms }).strict(),
    notes: z.array(z.string().max(500)).max(20)
  })
  .strict();

export const ResearchPromptSchema = z.object({ prompt: z.string().trim().min(1).max(4000), plan: ResearchPlanSchema.optional() }).strict();
export const ResearchRunIdSchema = z.number().int().positive();
export const ResearchUpdatePlanSchema = z.object({ runId: ResearchRunIdSchema, plan: ResearchPlanSchema }).strict();
export const ResearchDiscoverSchema = z.object({ runId: ResearchRunIdSchema, platform: z.enum(SOCIAL_PLATFORMS) }).strict();
export const ResearchSourceSelectSchema = z.object({ sourceId: z.number().int().positive(), selected: z.boolean() }).strict();
export const ResearchStartSchema = z.object({ runId: ResearchRunIdSchema, skipPlatforms: z.array(z.enum(SOCIAL_PLATFORMS)).max(3).optional() }).strict();
const DailyTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');
const Folder = z.string().trim().max(500);
export const ResearchSaveDailySchema = z
  .object({
    runId: ResearchRunIdSchema,
    name: z.string().trim().max(120).optional(),
    dailyTime: DailyTime.nullable().optional(),
    exportFolder: Folder.nullable().optional(),
    platforms: z.array(z.enum(['facebook', 'instagram', 'reddit'])).min(1).max(3).optional(),
    lookbackDays: z.number().int().min(1).max(90).optional()
  })
  .strict();
export const ResearchUpdateSavedSchema = z
  .object({ savedId: z.number().int().positive(), name: z.string().trim().max(120).optional(), dailyTime: DailyTime.nullable().optional(), exportFolder: Folder.nullable().optional(), enabled: z.boolean().optional() })
  .strict();
export const ResearchSavedEnabledSchema = z.object({ savedId: z.number().int().positive(), enabled: z.boolean() }).strict();

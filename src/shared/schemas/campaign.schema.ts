import { z } from 'zod';
import { LINKEDIN_HARD_DAILY_CEILING } from '../constants/app';
import { CAMPAIGN_AUDIENCE_TYPES } from '../types/campaigns';

const timeHHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be a time in HH:MM (24h) format');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a date in YYYY-MM-DD format');
const limit = z.number().int().min(0).max(LINKEDIN_HARD_DAILY_CEILING);

export const CampaignCreateSchema = z
  .object({
    name: z.string().trim().min(1, 'Campaign name is required.').max(120),
    audienceType: z.enum(CAMPAIGN_AUDIENCE_TYPES).default('EXISTING_CONNECTIONS'),
    businessTimezone: z.string().trim().min(1).optional(),
    activeHoursStart: timeHHMM.optional(),
    activeHoursEnd: timeHHMM.optional(),
    rampEnabled: z.boolean().optional(),
    rampStartLimit: limit.optional(),
    rampDailyIncrement: limit.optional(),
    rampMaximum: limit.optional(),
    rampStartDate: isoDate.nullable().optional(),
    autoSendFirstMessage: z.boolean().optional(),
    autoSendFollowUps: z.boolean().optional()
  })
  .strict();

export const CampaignScheduleUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    businessTimezone: z.string().trim().min(1).optional(),
    activeHoursStart: timeHHMM.optional(),
    activeHoursEnd: timeHHMM.optional(),
    rampEnabled: z.boolean().optional(),
    rampStartLimit: limit.optional(),
    rampDailyIncrement: limit.optional(),
    rampMaximum: limit.optional(),
    autoSendFirstMessage: z.boolean().optional(),
    autoSendFollowUps: z.boolean().optional()
  })
  .strict();

export const CampaignIdSchema = z.object({ campaignId: z.number().int().positive() }).strict();
export const CampaignUpdateRequestSchema = z.object({ campaignId: z.number().int().positive(), update: CampaignScheduleUpdateSchema }).strict();
export const CampaignProspectsQuerySchema = z
  .object({
    campaignId: z.number().int().positive(),
    state: z.enum(['ELIGIBLE', 'QUEUED', 'ACTIVE', 'WAITING_FOR_REPLY', 'WAITING_FOR_APPROVAL', 'OPTED_OUT', 'NEEDS_REVIEW', 'COMPLETED', 'SKIPPED']).optional(),
    limit: z.number().int().min(1).max(500).default(100),
    offset: z.number().int().min(0).default(0)
  })
  .strict();

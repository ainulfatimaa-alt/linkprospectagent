import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const PlatformSchema = z.enum(['reddit', 'facebook', 'instagram', 'manual']);

export const LeadFilterSchema = z
  .object({
    from: isoDate.nullable().optional(),
    to: isoDate.nullable().optional(),
    platforms: z.array(PlatformSchema).max(4).optional(),
    city: z.string().trim().max(60).nullable().optional(),
    category: z.string().trim().max(60).nullable().optional(),
    highPriorityOnly: z.boolean().optional(),
    dateField: z.enum(['discovered', 'published']).optional(),
    verification: z.array(z.enum(['EVIDENCED', 'NEEDS_REVIEW', 'RULES_ONLY'])).max(3).optional(),
    minConfidence: z.number().min(0).max(1).nullable().optional(),
    propertyKind: z.string().trim().max(40).nullable().optional(),
    openingStatuses: z.array(z.enum(['COMING_SOON', 'NEWLY_OPENED', 'NEW_BRANCH', 'POSSIBLE_OPENING_UNVERIFIED'])).max(4).optional(),
    ids: z.array(z.number().int().positive()).max(5000).optional(),
    leadTypes: z.array(z.enum(['property', 'business'])).min(1).max(2).optional(),
    statuses: z.array(z.enum(['new', 'reviewed', 'contacted', 'converted', 'ignored'])).max(5).optional(),
    limit: z.number().int().min(1).max(5000).optional(),
    offset: z.number().int().min(0).optional()
  })
  .strict();

export const AddSourceSchema = z
  .object({
    kind: z.enum(['reddit_subreddit', 'reddit_search', 'facebook_group', 'instagram_hashtag', 'instagram_account']),
    name: z.string().trim().max(120).optional(),
    target: z.string().trim().min(1).max(500),
    query: z.string().trim().max(500).nullable().optional()
  })
  .strict();

export const UpdateSourceSchema = z
  .object({ sourceId: z.number().int().positive(), name: z.string().trim().min(1).max(120).optional(), query: z.string().trim().max(500).nullable().optional(), enabled: z.boolean().optional() })
  .strict();

export const ImportItemsSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            platform: PlatformSchema,
            url: z.string().trim().max(2000).nullable(),
            text: z.string().max(20_000),
            author: z.string().trim().max(200).nullable().optional(),
            postedAt: z.string().trim().max(40).nullable().optional()
          })
          .strict()
      )
      .min(1)
      .max(2000)
  })
  .strict();

export const ImportCsvSchema = z.object({ csv: z.string().min(1).max(5_000_000) }).strict();

export const LeadStatusSchema = z
  .object({ kind: z.enum(['property', 'business']), leadId: z.number().int().positive(), status: z.enum(['new', 'reviewed', 'contacted', 'converted', 'ignored']) })
  .strict()
  .refine((v) => v.kind === 'property' || v.status !== 'converted', { message: 'Business leads have no "converted" status.' });

export const SecretSetSchema = z.object({ name: z.enum(['groqApiKey', 'redditClientId', 'redditClientSecret', 'metaAccessToken']), value: z.string().min(1).max(4096) }).strict();
export const SecretNameSchema = z.object({ name: z.enum(['groqApiKey', 'redditClientId', 'redditClientSecret', 'metaAccessToken']) }).strict();

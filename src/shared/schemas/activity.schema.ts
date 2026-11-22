import { z } from 'zod';

export const ActivitySeveritySchema = z.enum(['info', 'warning', 'error']);
export type ActivitySeverity = z.infer<typeof ActivitySeveritySchema>;

export const ActivityCategorySchema = z.enum([
  'system',
  'database',
  'settings',
  'persona',
  'groq',
  'linkedin',
  'whatsapp',
  'approval',
  'scheduler',
  'campaign',
  'intelligence',
  'meetings'
]);
export type ActivityCategory = z.infer<typeof ActivityCategorySchema>;

export const ActivityListQuerySchema = z
  .object({
    limit: z.number().int().min(1).max(500).default(100),
    offset: z.number().int().min(0).default(0),
    category: ActivityCategorySchema.optional(),
    severity: ActivitySeveritySchema.optional()
  })
  .strict();
export type ActivityListQuery = z.infer<typeof ActivityListQuerySchema>;

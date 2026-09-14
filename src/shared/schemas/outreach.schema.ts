import { z } from 'zod';
import { OpenerStyleSchema } from './persona.schema';

/**
 * The exact JSON contract the model must return for a first message. The
 * `reasoningSummary` is a one- or two-sentence, user-facing rationale ("Led
 * with their fintech role because..."); we never ask for or store hidden
 * chain-of-thought.
 */
export const FirstMessageDraftSchema = z
  .object({
    message: z.string().trim().min(1, 'message is empty').max(4000),
    openerStyle: z.preprocess(
      (v) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s_]+/g, '-') : v),
      OpenerStyleSchema
    ),
    approach: z.preprocess((v) => (typeof v === 'string' ? v.trim().toUpperCase() : v), z.enum(['DIRECT', 'INDIRECT'])),
    reasoningSummary: z.string().trim().min(1).max(600)
  })
  .strict();
export type FirstMessageDraft = z.infer<typeof FirstMessageDraftSchema>;

export const DraftRequestSchema = z.object({ prospectId: z.number().int().positive() }).strict();
export const SendNowRequestSchema = z.object({ prospectId: z.number().int().positive() }).strict();
export const UncertainResolutionSchema = z
  .object({ messageId: z.number().int().positive(), resolution: z.enum(['sent', 'not_sent']) })
  .strict();

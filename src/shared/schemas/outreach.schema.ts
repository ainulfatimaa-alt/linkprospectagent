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
    reasoningSummary: z.string().trim().min(1).max(600),
    /** Fact keys the model says it relied on; cross-checked against the supplied grounding. */
    prospectFactsUsed: z.array(z.string().trim().max(60)).max(20),
    /** Statements the model admits are not directly supported. Must be empty for a valid stage-0 draft. */
    inferredClaims: z.array(z.string().trim().max(300)).max(20)
  })
  .strict();
export type FirstMessageDraft = z.infer<typeof FirstMessageDraftSchema>;

export const DraftRequestSchema = z.object({ prospectId: z.number().int().positive() }).strict();
export const SendNowRequestSchema = z.object({ prospectId: z.number().int().positive() }).strict();
export const RejectDraftRequestSchema = z.object({ prospectId: z.number().int().positive(), reasonCode: z.string().trim().min(1).max(60).regex(/^[A-Z0-9_]+$/), note: z.string().trim().min(1).max(500) }).strict();
export type RejectDraftRequest = z.infer<typeof RejectDraftRequestSchema>;
export const ConnectionListQuerySchema = z
  .object({
    limit: z.number().int().min(1).max(1000).default(200),
    offset: z.number().int().min(0).default(0),
    state: z.enum(['NEVER_CONTACTED', 'OUTBOUND_NO_REPLY', 'INBOUND_REPLY', 'OPTED_OUT', 'ACTIVE_CONVERSATION', 'UNCLEAR', 'UNKNOWN']).optional(),
    nextAction: z.enum(['first_message', 'followup_candidate', 'reply_candidate', 'conversation_candidate', 'manual_review', 'do_not_contact', 'pending_sync', 'none']).optional(),
    search: z.string().trim().max(200).optional()
  })
  .strict();
export const SyncBatchRequestSchema = z.object({ batchSize: z.number().int().min(1).max(50).optional() }).strict();
/**
 * Read-only stale OUTBOUND_NO_REPLY refresh: batch 1-25 (default 10), staleness threshold 0-720 h (default 24).
 * `connectionIds` (diagnostics / controlled canary): read only these 1-25 distinct connections, each still subject to
 * every selection rule; it replaces the batch selection, so it cannot be combined with `batchSize`.
 */
export const StaleOutboundRefreshRequestSchema = z
  .object({
    batchSize: z.number().int().min(1).max(25).optional(),
    olderThanHours: z.number().min(0).max(720).optional(),
    connectionIds: z
      .array(z.number().int().positive())
      .min(1)
      .max(25)
      .refine((ids) => new Set(ids).size === ids.length, 'connectionIds must not contain duplicates.')
      .optional()
  })
  .strict()
  .refine((r) => r.connectionIds === undefined || r.batchSize === undefined, 'connectionIds cannot be combined with batchSize.');
export const ConnectionIdSchema = z.object({ connectionId: z.number().int().positive() }).strict();
export const DoNotContactSchema = z.object({ connectionId: z.number().int().positive(), on: z.boolean(), reason: z.string().trim().max(300).nullable().default(null) }).strict();
export const FollowUpListQuerySchema = z
  .object({
    limit: z.number().int().min(1).max(500).default(200),
    offset: z.number().int().min(0).default(0),
    status: z.enum(['CANDIDATE', 'NOT_YET_ELIGIBLE', 'DRAFTED', 'REQUIRES_REVIEW', 'OPTED_OUT', 'SKIPPED', 'SENT', 'FAILED', 'UNCERTAIN']).optional()
  })
  .strict();
export const CandidateIdSchema = z.object({ candidateId: z.number().int().positive() }).strict();
export const FollowUpSkipSchema = z.object({ candidateId: z.number().int().positive(), reason: z.string().trim().min(1).max(300) }).strict();

export const UncertainResolutionSchema = z
  .object({ messageId: z.number().int().positive(), resolution: z.enum(['sent', 'not_sent']) })
  .strict();

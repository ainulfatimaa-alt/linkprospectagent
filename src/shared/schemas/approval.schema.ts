import { z } from 'zod';
import { APPROVAL_STATES } from '../types/approvals';

export const ApprovalListQuerySchema = z
  .object({
    states: z.array(z.enum(APPROVAL_STATES as unknown as [string, ...string[]])).max(10).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).optional()
  })
  .strict()
  .optional();

export const ApprovalIdSchema = z.object({ approvalId: z.number().int().positive() }).strict();

export const ApprovalRejectSchema = z.object({ approvalId: z.number().int().positive(), reason: z.string().trim().max(500).nullable().optional() }).strict();

/** The operator's replacement text; sent exactly as written (only surrounding whitespace is removed). */
export const ApprovalEditSchema = z.object({ approvalId: z.number().int().positive(), text: z.string().min(1).max(8000) }).strict();

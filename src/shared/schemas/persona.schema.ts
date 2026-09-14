import { z } from 'zod';

const shortText = z.string().trim().max(200);
const longText = z.string().trim().max(5000);
const stringList = z.array(z.string().trim().min(1).max(200)).max(50);

export const PersonaToneSchema = z.enum(['professional', 'friendly', 'direct', 'consultative', 'casual']);
export const MessageLengthSchema = z.enum(['short', 'medium', 'long']);
export const OpenerStyleSchema = z.enum(['question', 'compliment', 'insight', 'mutual-context', 'direct-value']);
export const ApproachTypeSchema = z.enum(['soft', 'value-first', 'direct', 'relationship']);
export const FollowupStyleSchema = z.enum(['gentle', 'value-add', 'direct', 'none']);
export const PostingStyleSchema = z.enum(['educational', 'storytelling', 'insight', 'promotional', 'mixed']);

export const PersonaSchema = z.object({
  senderName: shortText.default(''),
  companyName: shortText.default(''),
  role: shortText.default(''),
  targetCustomer: longText.default(''),
  industries: stringList.default([]),
  geographicFocus: stringList.default(['UAE']),
  tone: PersonaToneSchema.default('professional'),
  messageLength: MessageLengthSchema.default('short'),
  preferredOpenerStyle: OpenerStyleSchema.default('mutual-context'),
  approachType: ApproachTypeSchema.default('value-first'),
  prohibitedWording: stringList.default([]),
  ctaRules: longText.default(''),
  examples: z.array(z.string().trim().min(1).max(2000)).max(20).default([]),
  followupStyle: FollowupStyleSchema.default('value-add'),
  postingStyle: PostingStyleSchema.default('insight'),
  rawPersonaText: z.string().max(20_000).default('')
});

export type Persona = z.infer<typeof PersonaSchema>;

/** Persona as returned to the renderer, including persistence metadata. */
export interface PersonaRecord extends Persona {
  id: number;
  updatedAt: string;
}

export const PersonaUpdateSchema = PersonaSchema.partial().strict();
export type PersonaUpdate = z.infer<typeof PersonaUpdateSchema>;

export const DEFAULT_PERSONA: Persona = PersonaSchema.parse({});

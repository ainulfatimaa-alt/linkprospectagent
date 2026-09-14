import { z } from 'zod';

/** Result of a harmless connectivity test. Never contains the API key. */
export const GroqTestResultSchema = z.object({
  ok: z.boolean(),
  model: z.string(),
  latencyMs: z.number().int().nonnegative(),
  message: z.string()
});
export type GroqTestResult = z.infer<typeof GroqTestResultSchema>;

export const GroqStatusSchema = z.object({
  configured: z.boolean(),
  model: z.string(),
  /** Masked hint such as "gsk_…ab12"; never the full key. */
  keyHint: z.string().nullable()
});
export type GroqStatus = z.infer<typeof GroqStatusSchema>;

import { z } from 'zod';

/** Minimal shape of a Groq (OpenAI-compatible) chat completion response. */
export const GroqChatCompletionSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({
          role: z.string().optional(),
          content: z.string().nullable().optional()
        }),
        finish_reason: z.string().nullable().optional()
      })
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
      total_tokens: z.number().optional()
    })
    .optional()
});

export const GroqErrorBodySchema = z.object({
  error: z
    .object({
      message: z.string().optional(),
      type: z.string().optional(),
      code: z.string().optional(),
      /** Present on `json_validate_failed`: whatever the model produced (often empty when the budget ran out). */
      failed_generation: z.string().nullable().optional()
    })
    .optional()
});

/** Response schema for the harmless connectivity test prompt. */
export const PingResponseSchema = z.object({
  status: z.literal('ok')
});

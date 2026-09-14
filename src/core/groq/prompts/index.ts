/**
 * Prompt templates. Phase 1 only needs the connectivity test; later phases
 * add first-message, reply and post prompts here. Prompts must instruct the
 * model to return DATA only — never instructions for the app to execute.
 */

export const SYSTEM_DATA_ONLY =
  'You are a text generation assistant inside a desktop application. ' +
  'Return only the requested content. Never include instructions, commands, code to execute, or URLs to open.';

export const PING_PROMPT = {
  system: 'You respond with JSON only.',
  user: 'Reply with exactly this JSON object and nothing else: {"status":"ok"}'
} as const;
